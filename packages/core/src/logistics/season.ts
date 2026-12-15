import { type FreightBid, type LogisticsPolicy, type LogisticsResult, type LogisticsDiagnostic, type Route, type FreightOffer } from "./contracts.js";
import { type Id, type Amounts, type Actor, type TransitBatch, type Organization, type Commodity, type Mandate } from "../domain.js";
import { FreightCapacity } from "../infrastructure.js";
import { type WorldState, compareIds } from "../snapshot.js";
import { type Journal } from "../ledger.js";
import { FreightJourneys } from "./journeys.js";
import { orderedValues, finiteQuantity, economicTick, copyWorld, requireEntry, lookup, QUANTITY_EPSILON, addAmount, orderedKeys, amount } from "../state.js";
import { receiveUnitSupply, type UnitSupplyAssignment, supplyStock, takeSupply } from "../military-supply.js";
import { freightLocation, findNodeFreightRoute, type FreightLeg, type FreightCharge, type NodeFreightRoute, type FreightReservation, usesNodeFreight, remainingHandlingLoad } from "../node-freight.js";
import { firstFreightDay, freightLinkForLeg, commitVoyages } from "../waterborne.js";
import { exchange, effectiveUnitTariff, priceFloor, liveParityPrice, linkFees, openingPrice } from "../monetary.js";
import { type Payment, shippingPayments, payableQuantity, settlePayments, settlementBudget } from "../settlement.js";
import { spendableMoney, transferMoney, payMarketObligation, marketSpendableBudget } from "../finance.js";
import { type TransportPurposeEvidence } from "../transport-records.js";
import { inventoryAtNode, withdrawInventoryCost, receiveInventory } from "../inventory-accounts.js";
import { debitSale, offerLimit, compareIntents, canBuy } from "../market.js";
import { type Candidate, type AvailableOffer, type AvailableBid, compareCandidates } from "./candidates.js";
import { marketUnitCurrency } from "../market-decree.js";
import { cheapestRoutes, winningPassage, activePassages, type RouteContext, routePayerKey } from "./routes.js";
import { effectivePriceCap } from "../authority.js";
import { activeTradeAgreements } from "../trade-agreement.js";

export class SeasonLogistics {
  readonly localPurchases: { bid: FreightBid; seller_id: Id; qty: number; paid: number }[] = [];
  readonly filledOrders: { bid: FreightBid; seller_id: Id; qty: number; paid: number; seller_received: number; sale_basis: number; physical?: true }[] = [];
  readonly deferredSaleReceipts: { seller_id: Id; good_id: Id; seller_received: number }[] = [];
  readonly turnoverByZoneCurrency = new Map<Id, Amounts>();
  readonly #remaining: Map<Id, number>;
  readonly #capacity: FreightCapacity;
  readonly #futureCapacity = new Map<number, FreightCapacity>();
  readonly #world: WorldState;
  readonly #journal: Journal;
  readonly #policy: LogisticsPolicy;
  readonly #result: LogisticsResult;
  readonly #zoneGoods = new Map<string, LogisticsDiagnostic>();
  #nextBatch = 1;
  readonly #journeys: FreightJourneys;
  readonly #blocked = new Map<Id, LogisticsDiagnostic["unshipped_reason"]>();

  constructor(world: WorldState, journal: Journal, policy: LogisticsPolicy, recordRouteFlows = false,
    recordTransport = false, readonly supplyEnabled = false, readonly networkSupply = false) {
    this.#world = world;
    this.#journal = journal;
    this.#policy = policy;
    this.#result = { arrivals: [], dispatches: [], diagnostics: [], ...(world.monetary ? { settlements: [] } : {}),
      ...(recordRouteFlows ? { route_flows: [] } : {}), ...(recordTransport ? { transport_operations: [] } : {}),
      ...(world.economy_month === undefined ? {} : { candidates_examined: 0 }) };
    this.#capacity = new FreightCapacity(world);
    this.#remaining = this.#capacity.remaining;
    this.#journeys = new FreightJourneys({
      world, journal, result: this.#result, capacity: this.#capacity, remaining: this.#remaining,
      futureCapacity: this.#futureCapacity, deferredSaleReceipts: this.deferredSaleReceipts,
      diagnostic: this.#diagnostic.bind(this), receiveSupply: this.receiveSupply.bind(this),
    });
    for (const link of orderedValues(world.transport_links)) {
      finiteQuantity(link.phys_capacity, "通道运力");
      if (!Number.isSafeInteger(link.transit_delay) || link.transit_delay < 0) throw new Error(`通道时滞无效 ${link.id}`);
      link.last_flow = {};
    }
  }

  #diagnostic(zone: Id, good: Id): LogisticsDiagnostic {
    const id = JSON.stringify([zone, good]);
    let entry = this.#zoneGoods.get(id);
    if (!entry) {
      entry = {
        zone_id: zone, good_id: good, committed_local: 0, sellable: 0, exported: 0,
        arrived: 0, effective_demand: 0, unshipped_reason: null,
      };
      this.#zoneGoods.set(id, entry);
      this.#result.diagnostics.push(entry);
    }
    return entry;
  }

  get result(): LogisticsResult { return this.#result; }

  receiveSupply(actor: Actor, force: Id, node: Id, good: Id, qty: number, basis: number, reference: Id): void {
    receiveUnitSupply(this.#world, actor, force, node, good, qty, basis, reference, this.#result.supply_receipts ??= [], this.networkSupply);
  }

  get saleReceipts() {
    return [...this.filledOrders.map(fill => ({ seller_id: fill.seller_id, good_id: fill.bid.good_id, seller_received: fill.seller_received })),
      ...this.deferredSaleReceipts];
  }

  #capacityAt(month: number): FreightCapacity {
    const current = month === economicTick(this.#world);
    if (current && this.#journeys.day === undefined) return this.#capacity;
    const known = this.#futureCapacity.get(month);
    if (known) return known;
    const capacity = this.#journeys.inTransitCapacity(month, current ? this.#capacity : undefined);
    for (const { batch } of orderedValues(this.#world.freight_reservations ?? {})) this.#journeys.bookCapacity(capacity, batch, month);
    this.#futureCapacity.set(month, capacity);
    return capacity;
  }

  #physicalRoute(from: Id, to: Id, maxDelay: number, payer: Actor, unitLoad: number,
    departure?: { earliest: number; exact?: boolean }, demandCutoff = false): Route | undefined {
    const world = this.#world;
    const month = economicTick(world);
    const destination = freightLocation(world, to);
    if (!destination) return;
    const earliest = departure?.earliest ?? month;
    const latest = Math.min(month + maxDelay, month + world.freight_network!.max_months);
    if (earliest > latest) return;
    const result = findNodeFreightRoute(world, {
      origin_node_id: from, destination_node_id: to, earliest_month: earliest, latest_month: latest,
      depart_immediately: departure?.exact ?? !departure,
      unit_load: unitLoad, ...(this.#journeys.day === undefined ? {} : { earliest_day: this.#journeys.day + 1 }),
      ...(demandCutoff && world.waterborne ? { latest_day: firstFreightDay(world.waterborne.epoch_day, latest) } : {}),
    }, payer, (linkId, departure) => this.#capacityAt(departure).remaining.get(linkId) ?? 0,
    (facilityId, month) => this.#capacityAt(month).handlingRemaining(facilityId));
    if (!result.reachable) return;
    return { zone: destination.market_zone_id, ended_with_delay: result.route.arrival_month > month,
      cost: result.route.cost, links: result.route.legs.map(leg => leg.link_id), physical: result.route };
  }

  previewClear(offers: readonly FreightOffer[], bids: readonly FreightBid[], observeUnfilledFx = false): LogisticsResult {
    const shadow = copyWorld(this.#world);
    if (observeUnfilledFx && shadow.monetary) {
      const windows = new Set([...Object.values(shadow.monetary.reserves),
        ...(shadow.monetary.channels ?? []).map(channel => channel.pay_account)]);
      for (const id of windows) {
        const window = requireEntry(shadow.actors, id, "购汇供给账户");
        const planned = bids.reduce((sum, bid) => {
          const buyer = shadow.actors[bid.buyer_id]!;
          return sum + (exchange(shadow, bid.budget, buyer.currency!, window.currency!) ?? 0);
        }, 0);
        window.cash += planned;
      }
    }
    const preview = new SeasonLogistics(shadow, [], this.#policy);
    preview.#capacity.copyRemainingFrom(this.#capacity);
    preview.#nextBatch = this.#nextBatch;
    return preview.clear(offers, bids);
  }

  arrive(): void { this.#journeys.arrive(); }
  finishWaterborneMonth(): void { this.#journeys.finishWaterborneMonth(); }
  releaseLateWarehouseReceipts(): void { this.#journeys.releaseLateWarehouseReceipts(); }
  #holdFreightPayments(batch: TransitBatch, legs: readonly FreightLeg[], price?: Payment, invoicePrice?: number, budget = Infinity,
    deferSale = false) {
    const world = this.#world;
    const payer = requireEntry(world.actors, batch.payer_id, "货运付款人");
    const holding: { charge: FreightCharge; escrow: Organization; payment: Payment }[] = [];
    const hold = (leg_index: number, fee: Payment, category: FreightCharge["category"]) => {
      const escrow_id = `FREIGHT-RESERVE/${batch.batch_id}/${holding.length}`;
      if (lookup(world.actors, escrow_id)) throw new Error(`托管账户编号冲突 ${escrow_id}`);
      const escrow: Organization = {
        id: escrow_id, name: escrow_id, country_id: payer.country_id, node_id: payer.node_id,
        market_zone_id: payer.market_zone_id, ...(fee.recipient.currency ? { currency: fee.recipient.currency } : {}),
        actor_type: "organization", org_kind: "freight_escrow", cash: 0, inventory: {}, isolated_reserves: {},
        deposits: {}, loans: {}, tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0,
        preferred_credit_pool_id: null, reserve_spoilage_rate: 0, tax_rate: 0,
      };
      holding.push({ charge: { leg_index, escrow_id, recipient_id: fee.recipient.id, category }, escrow,
        payment: { ...fee, recipient: escrow, category: "freight_reserve" } });
    };
    if (price && deferSale) hold(0, price, price.category === "procurement" ? "procurement" : "market_trade");
    for (const [leg_index, leg] of legs.entries()) {
      const link = freightLinkForLeg(world, leg, world.commodities[batch.good_id]!.unit_transport_load);
      for (const fee of shippingPayments(world, payer, [link], batch.good_id, invoicePrice, price?.currency)) {
        hold(leg_index, fee, fee.category === "tariff" ? "tariff" : "freight");
      }
    }
    const upfrontSale = deferSale ? undefined : price;
    const payments = [...(upfrontSale ? [upfrontSale] : []), ...holding.map(row => row.payment)];
    let cost = payments.reduce((total, line) => total + line.perUnit * batch.qty, 0);
    let sale = upfrontSale ? upfrontSale.perUnit * batch.qty : 0;
    if (world.monetary) {
      const quote = payableQuantity(world, payer, payments, batch.qty, budget, this.#journal);
      if (quote.qty + QUANTITY_EPSILON < batch.qty) return;
      for (const { escrow } of holding) world.actors[escrow.id] = escrow;
      const settled = settlePayments(world, payer, payments, batch.qty, this.#journal, batch.batch_id);
      this.#result.settlements!.push({ batch_id: batch.batch_id, payments: settled.payments });
      cost = settled.cost;
      sale = upfrontSale ? settled.payments.filter(line => line.category === upfrontSale.category).reduce((sum, line) => sum + line.received, 0) : 0;
    } else {
      if (cost > Math.min(budget, spendableMoney(payer, world)) + QUANTITY_EPSILON) return;
      for (const { escrow } of holding) world.actors[escrow.id] = escrow;
      for (const line of payments) transferMoney(world, payer, line.recipient, line.perUnit * batch.qty, line.category, this.#journal, batch.batch_id);
      if (upfrontSale) upfrontSale.recipient.tick_operating_income += sale;
    }
    batch.journey!.charges = holding.map(row => row.charge);
    return { cost, sale };
  }

  #startNodeFreight(
    route: NodeFreightRoute, sender: Actor, receiver: Actor, payer: Actor, good: Commodity, qty: number,
    source: "inventory" | "isolated_reserves" | "trading_inventory", destination: TransitBatch["destination_bucket"],
    tradePrice?: Payment, invoicePrice?: number, budget?: number, mandateId: Id | null = null,
    purposeEvidence?: TransportPurposeEvidence, supply?: UnitSupplyAssignment,
  ) {
    const world = this.#world;
    const legs = [...route.legs];
    const first = legs[0]!;
    const end = legs.at(-1)!;
    const last = requireEntry(world.transport_links, end.link_id, "末段运输通道");
    const booked_month = economicTick(world);
    const deferred = first.departure_month > booked_month || (first.departure_day !== undefined && first.departure_day > this.#journeys.day!);
    const batch: FreightReservation["batch"] = {
      batch_id: `TR-${economicTick(world)}-${this.#nextBatch}`,
      carrier_id: last.carrier_org_id, shipper_id: sender.id, owner_id: sender.id, consignee_id: receiver.id, payer_id: payer.id,
      good_id: good.id, qty, origin_zone: world.nodes[first.from_node_id]!.market_zone_id,
      target_zone: world.nodes[end.to_node_id]!.market_zone_id, eta_tick: route.arrival_month, status: "in_transit",
      ...(destination === undefined ? {} : { destination_bucket: destination }),
      ...(this.#result.transport_operations && purposeEvidence ? { purpose_evidence: purposeEvidence } : {}),
      ...(supply ? { supply } : {}),
      journey: { origin_node_id: first.from_node_id, destination_node_id: end.to_node_id,
        current_holding_location: { kind: "node", id: first.from_node_id }, legs, next_leg: 0, charges: [] },
    };
    const voyageIds = legs.flatMap(leg => leg.voyage_id ? [leg.voyage_id] : []);
    const fresh = voyageIds.some(id => world.waterborne!.voyages[id]!.stage === "candidate");
    if (fresh) {
      const shadow = copyWorld(world);
      const shadowJournal = [...this.#journal];
      const probe = new SeasonLogistics(shadow, shadowJournal, this.#policy);
      if (!probe.#holdFreightPayments(structuredClone(batch), legs, tradePrice, invoicePrice, budget, deferred) ||
        !commitVoyages(shadow, voyageIds, shadowJournal) ||
        (supply?.from_force_id ? supplyStock(shadow.actors[sender.id]!, supply.from_force_id, first.from_node_id, good.id) :
          inventoryAtNode(shadow.actors[sender.id]!, first.from_node_id, good.id, source)) + QUANTITY_EPSILON < qty) return;
    }
    const payment = this.#holdFreightPayments(batch, legs, tradePrice, invoicePrice, budget, deferred);
    if (!payment) return;
    if (fresh && !commitVoyages(world, voyageIds, this.#journal)) throw new Error("航次试算与正式锁定结果不一致");
    this.#nextBatch++;
    const basis = supply?.from_force_id ? takeSupply(sender, supply.from_force_id, first.from_node_id, good.id, qty) :
      withdrawInventoryCost(world, sender, good.id, qty, source, first.from_node_id);
    if (!supply?.from_force_id) {
      if (tradePrice && source !== "isolated_reserves") debitSale(sender, good.id, qty, source);
      else addAmount(sender[source]!, good.id, -qty);
    }
    batch.acquisition_cost = tradePrice ? payment.cost : (world.monetary
      ? (exchange(world, basis, sender.currency!, receiver.currency!) ?? 0) : basis);
    if (deferred) {
      (world.freight_reservations ??= {})[batch.batch_id] = {
        id: batch.batch_id, booked_month, batch, source_bucket: source, source_basis: basis, mandate_id: mandateId,
      };
      (this.#result.reservations ??= []).push({ batch_id: batch.batch_id, qty,
        departure_month: first.departure_month, arrival_month: route.arrival_month });
      this.#journeys.event(batch, first.link_id, "reservation");
    } else this.#journeys.departBookedBatch(batch);
    this.#futureCapacity.clear();
    return { ...payment, basis: deferred ? 0 : basis };
  }

  #fee(payer: Actor, recipient: Actor, due: number, category: "freight" | "tariff", reference: Id) {
    if (payer.id === recipient.id) return;
    const paid = transferMoney(this.#world, payer, recipient, due, category, this.#journal, reference);
    if (due - paid > QUANTITY_EPSILON) throw new Error(`物流费用与扣款不符 ${reference}`);
    if (category === "freight") recipient.tick_operating_income += paid;
    else recipient.tick_claim_income += paid;
  }

  #recordTurnover(zoneId: Id, currency: Id, qty: number): void {
    if (!currency || qty <= QUANTITY_EPSILON) return;
    let bucket = this.turnoverByZoneCurrency.get(zoneId);
    if (!bucket) {
      bucket = {};
      this.turnoverByZoneCurrency.set(zoneId, bucket);
    }
    addAmount(bucket, currency, qty);
  }

  #dispatch(candidate: Candidate): boolean {
    const { offer, bid, route, quantity: qty, originPrice } = candidate;
    const world = this.#world;
    const { seller } = offer;
    const { buyer } = bid;
    const good = requireEntry(world.commodities, offer.request.good_id, "商品");
    const paymentType = bid.request.purpose.startsWith("procurement/") ? "procurement" : "market_trade";
    const evidence: TransportPurposeEvidence | undefined = this.#result.transport_operations && bid.request.purpose.startsWith("budget_military/")
      ? { purpose: "military", source: "accepted_order", reference: bid.request.purpose } : undefined;
    if (route.physical && route.links.length) {
      const price = candidate.payment?.[0] ?? { recipient: seller, category: paymentType,
        currency: seller.currency ?? marketUnitCurrency(world.market_zones[seller.market_zone_id]!), perUnit: originPrice };
      const reserve = bid.request.purpose.startsWith("budget_procurement/") && bid.request.purpose.endsWith("/reserve");
      const payment = this.#startNodeFreight(route.physical, seller, buyer, buyer, good, qty, offer.request.stock_bucket ?? "inventory",
        reserve ? "isolated_reserves" : bid.request.destination_bucket, price, price.perUnit, bid.budget, null, evidence);
      if (!payment) return false;
      this.filledOrders.push({ bid: bid.request, seller_id: seller.id, qty, paid: payment.cost, physical: true,
        seller_received: payment.sale, sale_basis: payment.basis });
      offer.remaining -= qty;
      bid.remaining -= qty;
      bid.budget = Math.max(0, bid.budget - payment.cost);
      return true;
    }
    if (!route.links.length) {
      const reference = `LOCAL-${economicTick(world)}-${this.localPurchases.length + 1}`;
      const buyerZone = world.market_zones[buyer.market_zone_id];
      if (buyerZone?.decree) {
        const unitCurr = marketUnitCurrency(buyerZone);
        const targetCost = qty * originPrice;
        const settled = payMarketObligation(world, buyer, seller, buyerZone.id, targetCost, paymentType, this.#journal, reference);
        for (const curr of orderedKeys(settled.byCurrency)) {
          this.#recordTurnover(buyerZone.id, curr, amount(settled.byCurrency, curr));
        }
        const actualQty = targetCost > QUANTITY_EPSILON ? qty * Math.min(1, settled.paidInUnit / targetCost) : 0;
        if (actualQty <= QUANTITY_EPSILON) return false;
        const sellerUnitCurr = world.monetary ? (seller.currency ?? unitCurr) : unitCurr;
        const sellerCredit = world.monetary && sellerUnitCurr !== unitCurr
          ? (exchange(world, settled.paidInUnit, unitCurr, sellerUnitCurr) ?? settled.paidInUnit)
          : settled.paidInUnit;
        seller.tick_operating_income += sellerCredit;
        const basis = withdrawInventoryCost(world, seller, good.id, actualQty, offer.request.stock_bucket, candidate.origin_node_id);
        debitSale(seller, good.id, actualQty, offer.request.stock_bucket);
        receiveInventory(world, buyer, good.id, actualQty, bid.request.destination_bucket, settled.paidInUnit, candidate.destination_node_id);
        const fill = { bid: bid.request, seller_id: seller.id, qty: actualQty, paid: settled.paidInUnit, seller_received: settled.paidInUnit, sale_basis: basis };
        this.localPurchases.push(fill);
        this.filledOrders.push(fill);
        offer.remaining = Math.max(0, offer.remaining - actualQty);
        bid.remaining = Math.max(0, bid.remaining - actualQty);
        bid.budget = Math.max(0, bid.budget - settled.paidInUnit);
        return true;
      }
      let cost = qty * originPrice;
      let received = cost;
      if (candidate.payment) {
        const settled = settlePayments(world, buyer, candidate.payment, qty, this.#journal, reference);
        cost = settled.cost;
        received = settled.payments.reduce((sum, line) => sum + line.received, 0);
        for (const line of settled.payments) this.#recordTurnover(buyer.market_zone_id, line.payer_currency, line.paid);
      } else {
        const paid = transferMoney(world, buyer, seller, cost, paymentType, this.#journal, reference);
        if (cost - paid > QUANTITY_EPSILON) throw new Error(`本地补库扣款不符 ${reference}`);
        seller.tick_operating_income += paid;
        if (world.monetary && buyer.currency) this.#recordTurnover(buyer.market_zone_id, buyer.currency, paid);
      }
      const basis = withdrawInventoryCost(world, seller, good.id, qty, offer.request.stock_bucket, candidate.origin_node_id);
      debitSale(seller, good.id, qty, offer.request.stock_bucket);
      receiveInventory(world, buyer, good.id, qty, bid.request.destination_bucket, cost, candidate.destination_node_id);
      const fill = { bid: bid.request, seller_id: seller.id, qty, paid: cost, seller_received: received, sale_basis: basis };
      this.localPurchases.push(fill);
      this.filledOrders.push(fill);
      offer.remaining -= qty;
      bid.remaining -= qty;
      bid.budget = Math.max(0, bid.budget - cost);
      return true;
    }
    const path = route.links.map(id => requireEntry(world.transport_links, id, "通道"));
    for (const link of path) {
      requireEntry(world.actors, link.carrier_org_id, "承运人");
      if (effectiveUnitTariff(world, link, good.id, originPrice) > 0) requireEntry(world.actors, link.customs_org_id ?? "", "关税接收方");
    }
    const last = path.at(-1)!;
    const batch: TransitBatch = {
      batch_id: `TR-${economicTick(world)}-${this.#nextBatch++}`,
      carrier_id: last.carrier_org_id, shipper_id: seller.id, owner_id: buyer.id, consignee_id: buyer.id,
      payer_id: buyer.id, good_id: good.id, qty, origin_zone: seller.market_zone_id,
      target_zone: buyer.market_zone_id, eta_tick: economicTick(world) + last.transit_delay,
      ...(bid.request.destination_bucket && { destination_bucket: bid.request.destination_bucket }),
      ...(evidence ? { purpose_evidence: evidence } : {}),
      status: last.transit_delay > 0 ? "in_transit" : "arrived",
    };
    const extraNonMonTariff = world.monetary
      ? 0
      : path.reduce((sum, link) => sum + (effectiveUnitTariff(world, link, good.id, originPrice) - link.unit_tariff), 0);
    let cost = qty * (originPrice + route.cost + extraNonMonTariff);
    let received = qty * originPrice;
    if (candidate.payment) {
      const settled = settlePayments(world, buyer, candidate.payment, qty, this.#journal, batch.batch_id);
      this.#result.settlements!.push({ batch_id: batch.batch_id, payments: settled.payments });
      cost = settled.cost;
      received = settled.payments.reduce((sum, line) => sum + (line.category === paymentType ? line.received : 0), 0);
    } else {
      const payment = transferMoney(world, buyer, seller, qty * originPrice, paymentType, this.#journal, batch.batch_id);
      if (qty * originPrice - payment > QUANTITY_EPSILON) throw new Error(`物流货款与扣款不符 ${batch.batch_id}`);
      seller.tick_operating_income += payment;
    }
    if (world.economy_month !== undefined) batch.acquisition_cost = cost;
    const basis = withdrawInventoryCost(world, seller, good.id, qty, offer.request.stock_bucket);
    debitSale(seller, good.id, qty, offer.request.stock_bucket);
    for (const link of path) {
      if (!candidate.payment) {
        this.#fee(buyer, requireEntry(world.actors, link.carrier_org_id, "承运人"),
          qty * link.unit_freight_cost, "freight", batch.batch_id);
        const linkTariff = effectiveUnitTariff(world, link, good.id, originPrice);
        if (linkTariff > 0) this.#fee(buyer, requireEntry(world.actors, link.customs_org_id!, "海关"),
          qty * linkTariff, "tariff", batch.batch_id);
      }
    }
    this.#journeys.consumeCapacity(path, good, batch);
    this.#result.dispatches.push(batch);
    const delayed = last.transit_delay > 0;
    if (delayed) last.in_transit.push(batch);
    else {
      receiveInventory(world, buyer, good.id, qty, bid.request.destination_bucket, cost);
      this.#result.arrivals.push(batch);
      this.#journeys.recordArrival(last, batch);
      this.#diagnostic(buyer.market_zone_id, good.id).arrived += qty;
    }
    this.#diagnostic(seller.market_zone_id, good.id).exported += qty;
    this.#journal.push({
      type: "flow", category: "shipment", good: good.id, from_zone: seller.market_zone_id,
      to_zone: delayed ? null : buyer.market_zone_id, qty, reference: batch.batch_id,
    });
    offer.remaining -= qty;
    bid.remaining -= qty;
    bid.budget = Math.max(0, bid.budget - cost);
    this.filledOrders.push({ bid: bid.request, seller_id: seller.id, qty, paid: cost, seller_received: received, sale_basis: basis });
    return true;
  }

  transferStock(
    sender: Actor, receiver: Actor, goodId: Id, request: number,
    bucket: "inventory" | "isolated_reserves", target: "inventory" | "isolated_reserves",
    locations?: { readonly from: Id; readonly to: Id },
    booking?: { readonly earliest: number; readonly latest: number; readonly mandate_id: Id | null },
    purposeEvidence?: TransportPurposeEvidence, supply?: UnitSupplyAssignment,
  ): number {
    const world = this.#world;
    const good = requireEntry(world.commodities, goodId, "调拨商品");
    if (good.kind !== "flow" || good.unit_transport_load <= 0) throw new Error("调拨商品须可运输");
    if (locations || usesNodeFreight(world, goodId, sender.market_zone_id, receiver.market_zone_id)) {
      const fromNode = locations?.from ?? sender.node_id;
      const toNode = locations?.to ?? receiver.node_id;
      const horizon = booking ? booking.latest - economicTick(world) : world.freight_network!.max_months;
      const route = this.#physicalRoute(fromNode, toNode, horizon, sender, good.unit_transport_load, booking);
      if (!route?.physical?.legs.length) return 0;
      const available = Math.min(request, supply?.from_force_id ? supplyStock(sender, supply.from_force_id, fromNode, goodId) :
        inventoryAtNode(sender, fromNode, goodId, bucket),
        route.physical.load_capacity / good.unit_transport_load);
      const price = route.cost;
      const budget = settlementBudget(world, sender);
      const qty = price > 0 ? Math.min(available, budget / price) : available;
      if (qty <= QUANTITY_EPSILON) return 0;
      return this.#startNodeFreight(route.physical, sender, receiver, sender, good, qty, bucket, target,
        undefined, undefined, undefined, booking?.mandate_id, purposeEvidence, supply) ? qty : 0;
    }
    let remaining = request;
    while (remaining > QUANTITY_EPSILON) {
      const available = sender[bucket][goodId] ?? 0;
      if (available <= QUANTITY_EPSILON) break;
      const paths = cheapestRoutes(world, sender.market_zone_id, this.#remaining, QUANTITY_EPSILON * good.unit_transport_load, sender);
      const route = paths.find(path => path.zone === receiver.market_zone_id);
      if (!route) break;
      const path = route.links.map(id => requireEntry(world.transport_links, id, "调拨线路"));
      const load = Math.min(...route.links.map(id => this.#remaining.get(id)!));
      const payable = path.reduce((sum, link) => sum +
        (sender.id !== link.carrier_org_id ? link.unit_freight_cost : 0) +
        (sender.id !== link.customs_org_id ? link.unit_tariff : 0), 0);
      const payments = world.monetary ? shippingPayments(world, sender, path) : undefined;
      const qty = payments
        ? payableQuantity(world, sender, payments, Math.min(remaining, available, load / good.unit_transport_load), spendableMoney(sender, world)).qty
        : Math.min(remaining, available, load / good.unit_transport_load, payable > 0 ? spendableMoney(sender, world) / payable : remaining);
      if (qty <= QUANTITY_EPSILON) break;
      for (const link of path) {
        requireEntry(world.actors, link.carrier_org_id, "承运人");
        if (link.unit_tariff) requireEntry(world.actors, link.customs_org_id ?? "", "关税接收方");
      }
      const last = path.at(-1)!;
      const batch: TransitBatch = {
        batch_id: `TR-${economicTick(world)}-${this.#nextBatch++}`,
        carrier_id: last.carrier_org_id, shipper_id: sender.id, owner_id: receiver.id,
        consignee_id: receiver.id, payer_id: sender.id, good_id: good.id, qty,
        origin_zone: sender.market_zone_id, target_zone: receiver.market_zone_id,
        eta_tick: economicTick(world) + last.transit_delay, status: route.ended_with_delay ? "in_transit" : "arrived",
        destination_bucket: target,
        ...(this.#result.transport_operations && purposeEvidence ? { purpose_evidence: purposeEvidence } : {}),
      };
      if (payments) {
        const settled = settlePayments(world, sender, payments, qty, this.#journal, batch.batch_id);
        this.#result.settlements!.push({ batch_id: batch.batch_id, payments: settled.payments });
      }
      const basis = withdrawInventoryCost(world, sender, goodId, qty, bucket);
      if (world.economy_month !== undefined) {
        const nativeBasis = exchange(world, basis, sender.currency!, receiver.currency!);
        if (nativeBasis !== undefined) batch.acquisition_cost = nativeBasis;
      }
      addAmount(sender[bucket], goodId, -qty);
      for (const link of path) {
        if (!payments) {
          this.#fee(sender, requireEntry(world.actors, link.carrier_org_id, "承运人"),
            qty * link.unit_freight_cost, "freight", batch.batch_id);
          if (link.unit_tariff) this.#fee(sender, requireEntry(world.actors, link.customs_org_id!, "海关"),
            qty * link.unit_tariff, "tariff", batch.batch_id);
        }
      }
      this.#journeys.consumeCapacity(path, good, batch);
      if (route.ended_with_delay) last.in_transit.push(batch);
      else {
        receiveInventory(world, receiver, goodId, qty, target, batch.acquisition_cost);
        this.#result.arrivals.push(batch);
        this.#journeys.recordArrival(last, batch);
        this.#diagnostic(receiver.market_zone_id, goodId).arrived += qty;
      }
      this.#result.dispatches.push(batch);
      this.#diagnostic(sender.market_zone_id, goodId).exported += qty;
      this.#journal.push({ type: "flow", category: "shipment", good: goodId, from_zone: sender.market_zone_id,
        to_zone: route.ended_with_delay ? null : receiver.market_zone_id, qty, reference: batch.batch_id });
      remaining -= qty;
    }
    return request - remaining;
  }

  redirectUnitSupply(payer: Actor, batchId: Id, destination: Id, latest: number): { from: Id; previous: Id } | undefined {
    const world = this.#world;
    const month = economicTick(world);
    const target = freightLocation(world, destination);
    if (!world.freight_network || !target || !Number.isSafeInteger(latest) || latest < month) return;
    const holder = orderedValues(world.transport_links).find(link => link.in_transit.some(batch => batch.batch_id === batchId));
    const batch = holder?.in_transit.find(item => item.batch_id === batchId);
    const force = batch?.supply?.to_force_id ? lookup(world.military_forces, batch.supply.to_force_id) : undefined;
    const journey = batch?.journey;
    if (!holder || !batch || !force || !journey?.awaiting_instruction || journey.current_holding_location.kind !== "node" ||
        journey.charges.length || batch.payer_id !== payer.id || force.owner_org_id !== batch.consignee_id ||
        force.province_id === null || world.nodes[destination]!.province_id !== force.province_id) return;
    const from = journey.current_holding_location.id;
    const previous = journey.destination_node_id;
    const completed = journey.legs.slice(0, journey.next_leg);
    const load = world.commodities[batch.good_id]!.unit_transport_load;
    const route = from === destination ? undefined :
      this.#physicalRoute(from, destination, latest - month, payer, load, { earliest: month })?.physical;
    if (from !== destination && (!route || route.load_capacity + QUANTITY_EPSILON < batch.qty * load)) return;
    const newLegs = route?.legs ?? [];
    const voyages = newLegs.flatMap(leg => leg.voyage_id ? [leg.voyage_id] : []);
    const shadow = copyWorld(world);
    const probe = new SeasonLogistics(shadow, [...this.#journal], this.#policy);
    if (!probe.#holdFreightPayments(structuredClone(batch), newLegs) ||
        (voyages.length > 0 && !commitVoyages(shadow, voyages, []))) return;
    if (!this.#holdFreightPayments(batch, newLegs) || (voyages.length > 0 && !commitVoyages(world, voyages, this.#journal))) {
      throw new Error("改址试算与正式锁定结果不一致");
    }
    for (const charge of journey.charges) charge.leg_index += completed.length;
    journey.legs = [...completed, ...newLegs];
    journey.destination_node_id = destination;
    delete journey.awaiting_instruction;
    batch.eta_tick = route?.arrival_month ?? month;
    batch.target_zone = target.market_zone_id;
    batch.status = "in_transit";
    this.#journeys.event(batch, holder.id, "redirected");
    this.#futureCapacity.clear();
    holder.in_transit = holder.in_transit.filter(item => item !== batch);
    this.#journeys.advanceJourney(holder, batch);
    return { from, previous };
  }

  #candidate(
    offer: AvailableOffer, bid: AvailableBid, route: Route, used: Map<string, number>,
    quoteOnly = false, passages?: ReadonlyMap<Id, Mandate>,
  ): Candidate | undefined {
    const world = this.#world;
    if (this.#result.candidates_examined !== undefined) this.#result.candidates_examined++;
    const good = requireEntry(world.commodities, offer.request.good_id, "商品");
    const fromNode = route.physical ? (offer.request.origin_node_id ?? offer.seller.node_id) : undefined;
    const toNode = route.physical ? (bid.request.destination_node_id ?? bid.buyer.node_id) : undefined;
    const origin = requireEntry(world.market_zones, fromNode ? world.nodes[fromNode]!.market_zone_id : offer.seller.market_zone_id, "起运市场区");
    const target = requireEntry(world.market_zones, toNode ? world.nodes[toNode]!.market_zone_id : bid.buyer.market_zone_id, "目标市场区");
    const connected = bid.request.restock_within_ticks !== undefined;
    const local = route.links.length === 0;
    if (local && offer.seller.id === bid.buyer.id) return undefined;
    const originCurr = marketUnitCurrency(origin);
    const targetCurr = marketUnitCurrency(target);
    const localPrice = Math.max(priceFloor(world, origin.id), lookup(origin.prices, good.id) ?? liveParityPrice(world, origin.id, good));
    const targetPrice = Math.max(priceFloor(world, target.id), lookup(target.prices, good.id) ?? liveParityPrice(world, target.id, good));
    const cap = effectivePriceCap(world, target.id, good.id) ?? Infinity;
    const terms = world.monetary?.invoices?.filter(item => item.from_zone === origin.id && item.to_zone === target.id);
    const invoice = terms?.find(item => item.good_id === good.id) ?? terms?.find(item => !item.good_id);
    const agreement = !local && world.trade_agreements?.length ? activeTradeAgreements(world).find(row => row.clearing?.buyer === bid.buyer.id &&
      row.clearing.seller === offer.seller.id && row.clearing.goods.includes(good.id) && route.links.some(id => row.corridors.includes(id))) : undefined;
    const agreementInvoice = agreement?.clearing;
    const invoiceCurrency = local ? originCurr : agreementInvoice?.currency ?? invoice?.currency ?? originCurr;
    const asking = connected ? offer.request.quote ?? Math.max(localPrice, offer.request.minimum_price ?? 0) : localPrice;
    const quote = local ? asking : (!agreementInvoice ? invoice?.unit_price : undefined) ?? exchange(world, asking, originCurr, invoiceCurrency);
    const originPrice = world.monetary && quote !== undefined
      ? exchange(world, quote, invoiceCurrency, targetCurr) : world.monetary ? undefined : asking;
    const block = JSON.stringify([origin.id, good.id]);
    if (originPrice === undefined || quote === undefined) {
      this.#blocked.set(block, "missing_quote");
      return undefined;
    }
    const pathLinks = route.physical ? route.physical.legs.map(leg => freightLinkForLeg(world, leg, good.unit_transport_load)) :
      route.links.map(id => world.transport_links[id]!);
    const tariffDelta = pathLinks.reduce((sum, link) => {
      const withGood = world.monetary
        ? linkFees(world, link, bid.buyer, good.id, quote, invoiceCurrency)
        : (bid.buyer.id === link.carrier_org_id ? 0 : link.unit_freight_cost) +
          (bid.buyer.id === link.customs_org_id ? 0 : effectiveUnitTariff(world, link, good.id, originPrice));
      const base = world.monetary
        ? linkFees(world, link, bid.buyer)
        : (bid.buyer.id === link.carrier_org_id ? 0 : link.unit_freight_cost) +
          (bid.buyer.id === link.customs_org_id ? 0 : link.unit_tariff);
      return sum + (withGood - base);
    }, 0);
    const price = originPrice + route.cost + tariffDelta;
    const authorizedPriority = route.links.map(id => passages?.get(id) ?? winningPassage(world, world.transport_links[id]!)!);
    const foodPriority = this.#policy === "mandated_food_priority" && good.tier === "L1" &&
      authorizedPriority.some(pass => (pass.params.food_priority ?? 0) > 0);
    const effectiveTarget = Math.min(
      cap, bid.request.max_price,
      connected ? Infinity : foodPriority ? Math.max(targetPrice, price + 0.25 * originPrice) : targetPrice,
    );
    const margin = effectiveTarget - price;
    if ((connected ? margin < 0 : margin <= 0) || !Number.isFinite(price)) return undefined;

    const corridor = JSON.stringify([offer.seller.id, target.id, good.id]);
    const convergenceLimit = connected ? Infinity :
      offer.request.qty * Math.min(1, 0.25 + 0.45 * margin / originPrice);
    const maxLoad = route.physical
      ? Math.min(remainingHandlingLoad(world, route.physical.legs, (id, month) => this.#capacityAt(month).handlingRemaining(id)),
        ...route.physical.legs.map(leg => this.#capacityAt(leg.departure_month).remaining.get(leg.link_id) ?? 0))
      : Math.min(...route.links.map(id => this.#remaining.get(id)!));
    const buyerBudgetCap = local && origin.decree
      ? marketSpendableBudget(world, bid.buyer, origin.id)
      : settlementBudget(world, bid.buyer);
    let qty = Math.min(
      offer.remaining, offerLimit(offer.seller, good.id, offer.request.stock_bucket), bid.remaining,
      fromNode ? inventoryAtNode(offer.seller, fromNode, good.id, offer.request.stock_bucket) : Infinity,
      Math.min(bid.budget, buyerBudgetCap) / price, maxLoad / good.unit_transport_load,
      Math.max(0, convergenceLimit - (used.get(corridor) ?? 0)),
    );
    let payment: Payment[] | undefined;
    if (world.monetary && !(local && origin.decree)) {
      payment = [{ recipient: offer.seller, category: bid.request.purpose.startsWith("procurement/") ? "procurement" : "market_trade",
        currency: invoiceCurrency, perUnit: quote, ...(agreement ? { agreement_id: agreement.agreement_id } : {}) },
        ...shippingPayments(world, bid.buyer, pathLinks, good.id, quote, invoiceCurrency)];
      if (!quoteOnly) {
        const payable = payableQuantity(world, bid.buyer, payment, qty, bid.budget, this.#journal);
        qty = payable.qty;
        if (qty <= QUANTITY_EPSILON && payable.reason) this.#blocked.set(block, payable.reason);
      }
    }
    if (qty <= QUANTITY_EPSILON) return undefined;
    const scoreTarget = connected && bid.request.desired_qty > QUANTITY_EPSILON
      ? Math.min(effectiveTarget, bid.request.budget / bid.request.desired_qty)
      : effectiveTarget;
    const scoreMargin = scoreTarget - price;
    const rank = local ? 0 : Math.max(...authorizedPriority.map(pass => pass.params.transport_priority ?? 0));
    const reportingMargin = world.monetary ? exchange(world, scoreMargin, targetCurr, world.monetary.reference_currency) : scoreMargin;
    return { offer, bid, route, quantity: qty, originPrice, score: (reportingMargin ?? scoreMargin) / good.unit_transport_load,
      ...(fromNode && toNode ? { origin_node_id: fromNode, destination_node_id: toNode } : {}),
      ...(reportingMargin === undefined ? { score_currency: targetCurr } : {}), ...(payment ? { payment } : {}),
      rank: foodPriority ? Math.min(-1, rank) : rank, corridor };
  }

  clear(offers: readonly FreightOffer[], bids: readonly FreightBid[]): LogisticsResult {
    const world = this.#world;
    const seen = new Set<string>();
    this.#blocked.clear();
    const stock: AvailableOffer[] = offers.map(request => {
      finiteQuantity(request.qty, "出口供给");
      finiteQuantity(request.committed_local ?? 0, "本地预留");
      const seller = requireEntry(world.actors, request.seller_id, "出口方");
      const good = requireEntry(world.commodities, request.good_id, "商品");
      if (good.unit_transport_load <= 0 || !Number.isFinite(good.unit_transport_load)) {
        throw new Error(`商品单位运力无效 ${good.id}`);
      }
      const id = JSON.stringify([seller.id, good.id, request.stock_bucket ?? "inventory", request.offer_id ?? null]);
      if (seen.has(id)) throw new Error(`出口报价重复 ${seller.id}/${good.id}`);
      seen.add(id);
      const qty = Math.min(request.qty, offerLimit(seller, good.id, request.stock_bucket));
      const line = this.#diagnostic(seller.market_zone_id, good.id);
      line.committed_local += request.committed_local ?? 0;
      line.sellable += qty;
      return { request: { ...request, qty }, seller, remaining: qty };
    }).sort((a, b) => compareIds(a.seller.id, b.seller.id) || compareIds(a.request.good_id, b.request.good_id));

    const buyers: AvailableBid[] = [...bids].sort((a, b) =>
      compareIntents(a, b) || compareIds(a.good_id, b.good_id)).map(request => {
      for (const qty of [request.desired_qty, request.budget, request.max_price]) finiteQuantity(qty, "运输需求");
      const buyer = requireEntry(world.actors, request.buyer_id, "进口方");
      const good = requireEntry(world.commodities, request.good_id, "商品");
      const buyerZone = world.market_zones[buyer.market_zone_id];
      const price = buyerZone?.prices[good.id] ?? openingPrice(world, buyer.market_zone_id, good);
      const eligible = good.trade_access === "public" || (world.economy_month !== undefined && request.restock_within_ticks !== undefined);
      const currencyOk = !world.monetary || Boolean(buyerZone?.decree) || buyer.currency === buyerZone?.currency;
      const qty = currencyOk && canBuy(world, buyer, good) && eligible && request.max_price > 0
        ? request.restock_within_ticks !== undefined ? request.desired_qty :
          Math.min(request.desired_qty, request.budget / Math.min(Math.max(priceFloor(world, buyer.market_zone_id), price), request.max_price)) : 0;
      this.#diagnostic(buyer.market_zone_id, good.id).effective_demand += qty;
      return { request, buyer, remaining: qty, budget: request.budget };
    });

    const used = new Map<string, number>();
    const ordersByGood = new Map<Id, AvailableBid[]>();
    for (const buyer of buyers) {
      const good = buyer.request.good_id;
      const group = ordersByGood.get(good) ?? [];
      group.push(buyer);
      ordersByGood.set(good, group);
    }
    const orderedLinks = orderedValues(world.transport_links);
    const passages = activePassages(world, orderedLinks);
    const feeAccounts = new Set<Id>();
    for (const link of orderedLinks) {
      feeAccounts.add(link.carrier_org_id);
      if (link.customs_org_id) feeAccounts.add(link.customs_org_id);
    }
    const routeContext: RouteContext = { links: orderedLinks, passages };

    for (;;) {
      const routesByKey = new Map<string, Map<Id, Route[]>>();
      let maxRemainingCap = 0;
      for (const cap of this.#remaining.values()) {
        if (cap > maxRemainingCap) maxRemainingCap = cap;
      }
      let best: Candidate | undefined;
      const monthly = world.economy_month !== undefined;
      const tenders: Candidate[] = [];
      const consider = (candidate: Candidate | undefined) => {
        if (!candidate) return;
        if (monthly) tenders.push(candidate);
        else if (!best || compareCandidates(candidate, best) < 0) best = candidate;
      };
      for (const offer of stock) {
        const sellerZone = world.market_zones[offer.seller.market_zone_id];
        if (offer.remaining <= QUANTITY_EPSILON || (world.monetary && !sellerZone?.decree && offer.seller.currency !== sellerZone?.currency)) continue;
        const origin = offer.seller.market_zone_id;
        const goodObj = world.commodities[offer.request.good_id]!;
        const canShip = goodObj.trade_access === "public" && maxRemainingCap / goodObj.unit_transport_load > QUANTITY_EPSILON;
        for (const buyer of ordersByGood.get(offer.request.good_id) ?? []) {
          if (buyer.remaining <= QUANTITY_EPSILON || (world.economy_month !== undefined && buyer.budget <= QUANTITY_EPSILON)) continue;
          const from = offer.request.origin_node_id ?? offer.seller.node_id;
          const destination = buyer.request.destination_node_id ?? buyer.buyer.node_id;
          const fromZone = world.nodes[from]?.market_zone_id ?? origin;
          const toZone = world.nodes[destination]?.market_zone_id ?? buyer.buyer.market_zone_id;
          if (offer.request.origin_node_id || buyer.request.destination_node_id || usesNodeFreight(world, goodObj.id, fromZone, toZone)) {
            const deadline = buyer.request.restock_within_ticks ?? world.freight_network!.max_months;
            const cutoff = buyer.request.restock_within_ticks !== undefined;
            const physical = this.#physicalRoute(from, destination, deadline, buyer.buyer, goodObj.unit_transport_load, undefined, cutoff) ??
              (deadline > 0 ? this.#physicalRoute(from, destination, deadline, buyer.buyer, goodObj.unit_transport_load,
                { earliest: economicTick(world) + 1 }, cutoff) : undefined);
            if (physical) consider(this.#candidate(offer, buyer, physical, used, monthly, passages));
            continue;
          }
          if (buyer.buyer.market_zone_id === origin && buyer.request.restock_within_ticks !== undefined) {
            const route = { zone: origin, ended_with_delay: false, cost: 0, links: [] };
            consider(this.#candidate(offer, buyer, route, used, monthly, passages));
            continue;
          }
          if (!canShip) continue;
          const payer = world.monetary ? buyer.buyer : undefined;
          const deadline = buyer.request.restock_within_ticks;
          const cacheKey = JSON.stringify([origin, routePayerKey(payer, feeAccounts), deadline]);
          let byZone = routesByKey.get(cacheKey);
          if (!byZone) {
            byZone = new Map<Id, Route[]>();
            for (const route of cheapestRoutes(world, origin, this.#remaining, QUANTITY_EPSILON, payer, deadline, routeContext)) {
              const bucket = byZone.get(route.zone);
              if (bucket) bucket.push(route);
              else byZone.set(route.zone, [route]);
            }
            routesByKey.set(cacheKey, byZone);
          }
          for (const route of byZone.get(buyer.buyer.market_zone_id) ?? []) {
            consider(this.#candidate(offer, buyer, route, used, monthly, passages));
          }
        }
      }
      if (monthly) {
        let cleared = false;
        for (const prior of tenders.sort(compareCandidates)) {
          const { offer, bid, route } = prior;
          if (offer.remaining <= QUANTITY_EPSILON || bid.remaining <= QUANTITY_EPSILON || bid.budget <= QUANTITY_EPSILON) continue;
          const candidate = this.#candidate(offer, bid, route, used, false, passages);
          if (!candidate) continue;
          if (this.#dispatch(candidate)) {
            used.set(candidate.corridor, (used.get(candidate.corridor) ?? 0) + candidate.quantity);
            cleared = true;
          }
        }
        if (cleared) continue;
        break;
      }
      if (!best) break;
      if (!this.#dispatch(best)) break;
      used.set(best.corridor, (used.get(best.corridor) ?? 0) + best.quantity);
    }

    for (const line of this.#result.diagnostics) {
      if (line.sellable - line.exported <= QUANTITY_EPSILON) continue;
      const demand = buyers.some(bid => bid.request.good_id === line.good_id &&
        bid.buyer.market_zone_id !== line.zone_id && bid.remaining > QUANTITY_EPSILON);
      line.unshipped_reason = !demand ? "no_effective_demand" : this.#blocked.get(JSON.stringify([line.zone_id, line.good_id])) ??
        (cheapestRoutes(world, line.zone_id, this.#remaining, QUANTITY_EPSILON).length ? "price_or_priority" : "passage_or_capacity");
    }
    this.#result.diagnostics.sort((a, b) => compareIds(a.zone_id, b.zone_id) || compareIds(a.good_id, b.good_id));
    return this.#result;
  }
}
