import { dispatch } from "../history/receipts.js";
import { strategicCapacity, type CanonicalWorldSnapshot, type CapacityReport, type Id, type LogisticsResult, type TurnPreview } from "@worldsim/core";
import type { BriefingPacket, QueryView, SeatReceipt, TimelineNode, WorkbenchLedger, WorkbenchMeasurements, CountryEconomyView, EconomyTimePoint, MarketDetailView, VisibilityScope } from "../contracts.js";
import { capacityCatalog, capacitySnapshot } from "../ledger-projection.js";
import { currenciesAt, settlementsAt } from "../currency-view.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore } from "../store.js";
import { economyAccess, economyAccounts, economyBanks, economyGoods, economyPoint, economyUnits, fxReserve, marketLinks, marketPopulation, privateSettlementAccount } from "../economy-projection.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { HistoryLedger } from "../history/ledger.js";
import type { BriefingAccess } from "../briefing/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { HistoryHandover } from "../history/handover.js";
import type { QueryTransport } from "./transport.js";
import { seatAudience } from "../projection-helpers.js";


function externalCashFlows(world: CanonicalWorldSnapshot, months: number, logistics?: LogisticsResult): NonNullable<WorkbenchLedger["external_cash_flows"]> {
  if (!world.monetary || months <= 0) return [];
  const totals = new Map<string, { country_id: Id; currency: Id; inflows: number; outflows: number }>();
  const post = (country_id: Id, currency: Id, field: "inflows" | "outflows", qty: number) => {
    const key = JSON.stringify([country_id, currency]);
    const total = totals.get(key) ?? { country_id, currency, inflows: 0, outflows: 0 };
    total[field] += qty;
    totals.set(key, total);
  };
  for (const ledger of world.sam_snapshots.slice(-months)) for (const [category, entries] of Object.entries(ledger)) {
    if (["market_trade", "procurement", "freight", "tariff", "fx"].includes(category.split("/")[0] ?? "")) continue;
    const currency = category.slice(category.lastIndexOf("/") + 1);
    if (!Object.hasOwn(world.monetary.currencies, currency)) continue;
    for (const [pair, qty] of Object.entries(entries)) {
      const [payer, payee] = JSON.parse(pair) as [Id, Id];
      const from = world.actors[payer];
      const to = world.actors[payee];
      if (!from || !to || from.country_id === to.country_id) continue;
      post(from.country_id, currency, "outflows", qty);
      post(to.country_id, currency, "inflows", qty);
    }
  }
  const byBatch = new Map(logistics?.dispatches.map(batch => [batch.batch_id, batch]));
  for (const record of logistics?.settlements ?? []) {
    const dispatch = byBatch.get(record.batch_id);
    const from = dispatch && world.actors[dispatch.payer_id];
    if (!from) continue;
    for (const payment of record.payments) {
      const to = world.actors[payment.recipient_id];
      if (!to || from.country_id === to.country_id) continue;
      post(from.country_id, payment.payer_currency, "outflows", payment.paid);
      post(to.country_id, payment.recipient_currency, "inflows", payment.received);
    }
  }
  return [...totals.values()];
}
interface Dependencies {
  readonly store: CampaignStore;
  readonly measurements: () => WorkbenchMeasurements | undefined;
  readonly identityAccess: Pick<IdentityAccess, "credentialRole" | "mustHead" | "branchBinding">;
  readonly historyLedger: Pick<HistoryLedger, "readAncestor">;
  readonly briefingAccess: Pick<BriefingAccess, "briefingAccess">;
  readonly settlementSources: Pick<SettlementSources, "economyReceipt" | "economyJournal">;
  readonly historyHandover: Pick<HistoryHandover, "reportWorld" | "operations">;
  readonly queryTransport: Pick<QueryTransport, "seatTransportMap">;
}

export class QueryEconomy {
  readonly #economyPoints = new Map<string, Map<string, EconomyTimePoint>>();

  constructor(private readonly deps: Dependencies) {}

  ledgerContext(token: string, branch: Id, nodeHash?: string): {
    node: TimelineNode; role: "host" | "seat" | "spectator"; scope?: VisibilityScope; packet?: BriefingPacket;
  } {
    const role = this.deps.identityAccess.credentialRole(token);
    if (role !== "seat") return { node: nodeHash === undefined ? this.deps.identityAccess.mustHead(branch) : this.deps.historyLedger.readAncestor(branch, nodeHash), role };
    const binding = this.deps.identityAccess.branchBinding(token, branch);
    const access = this.deps.briefingAccess.briefingAccess(binding).find(item => nodeHash === undefined || item.packet.base_node_hash === nodeHash);
    if (!access) throw new RuntimeError("ERR_SCOPE");
    return { ...access, role };
  }

  ledgerView(token: string, branch: Id, nodeHash?: string): WorkbenchLedger {
    return this.deps.store.transaction(() => {
      const { node, scope, packet, role } = this.ledgerContext(token, branch, nodeHash);
      const economicMonth = node.snapshot.economy_month;
      const rows = node.snapshot.sna_actor_logs.filter(row => {
        const actor = typeof row.actor_id === "string" ? node.snapshot.actors[row.actor_id] : undefined;
        if (role !== "host" && actor && privateSettlementAccount(actor)) return false;
        return row.tick === node.snapshot.tick && (economicMonth === undefined || row.month === economicMonth) &&
          (!scope || scope.allowed_query_views.includes("sna") &&
          typeof row.actor_id === "string" && scope.owned_actor_ids.includes(row.actor_id));
      });
      if (node.snapshot.monetary && node.snapshot.tick === 0) {
        const openingAccounts = scope ? scope.allowed_query_views.includes("accounts") ? (packet?.views.accounts ?? []).map(row => row.id) : []
          : Object.keys(node.snapshot.actors);
        for (const id of openingAccounts) {
          const actor = node.snapshot.actors[id];
          if (!actor || (role !== "host" && privateSettlementAccount(actor))) continue;
          rows.push({ tick: 0, actor_id: id, cash: actor.cash, currency: actor.currency! });
        }
      }
      const catalog = scope && packet
        ? scope.allowed_query_views.includes("capacity") ? capacityCatalog(capacitySnapshot(node.snapshot, scope, packet))
          : { countries: [], goods: [] } : capacityCatalog(node.snapshot);
      const seatIds = role === "seat" ? [scope!.seat_id] : role === "host"
        ? this.deps.store.settings(branch).seats.filter(seat => seat.tier === 2).map(seat => seat.seat_id) : [];
      const actors = Object.fromEntries(rows.flatMap(row => {
        const id = row.actor_id;
        const actor = typeof id === "string" && Object.hasOwn(node.snapshot.actors, id) ? node.snapshot.actors[id] : undefined;
        return actor ? [[actor.id, { name: actor.name, country_id: actor.country_id }]] : [];
      }));
      const measurements = this.deps.measurements();
      const currency = measurements?.account_currency;
      const goods = catalog.goods.map(good => {
        const unit = measurements?.good_units?.[good.id];
        return unit ? { ...good, unit } : good;
      });
      let moneyFields = {};
      let closedMonths = 0;
      let quarterLogistics: LogisticsResult | undefined;
      const money = role === "seat" ? packet?.monetary : currenciesAt(node.snapshot);
      if (money) {
        const visibleCountries = new Set(Object.values(actors).map(actor => actor.country_id));
        const currencies = new Map<Id, Set<Id>>();
        for (const zone of Object.values(node.snapshot.market_zones)) {
          if (role === "seat" && !visibleCountries.has(zone.country_id)) continue;
          const codes = currencies.get(zone.country_id) ?? new Set();
          codes.add(zone.currency);
          currencies.set(zone.country_id, codes);
        }
        const published = scope && this.deps.store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?",
          node.node_hash, seatAudience(scope.seat_id));
        const result: { logistics?: LogisticsResult; settlements?: SeatReceipt["settlements"]; months?: TurnPreview["months"] } | undefined =
          scope ? published && json(published, "receipt_json") : this.deps.settlementSources.economyReceipt(node.node_hash);
        closedMonths = result?.months?.length ?? 0;
        quarterLogistics = result?.logistics;
        const permitted = scope?.allowed_query_views.includes("logistics") ? new Set(scope.owned_actor_ids) : undefined;
        const recorded = scope ? permitted ? (result?.settlements ?? []) : [] :
          settlementsAt(node.snapshot, result?.logistics, undefined, role === "host");
        const settlements = role === "spectator" ? recorded.map(row => ({ ...row,
          payments: row.payments.map(({ recipient_id: _recipient, ...payment }) => payment) })) : recorded;
        const tradeConstraints = (result?.logistics?.diagnostics ?? []).flatMap(row => {
          const market = node.snapshot.market_zones[row.zone_id];
          return row.unshipped_reason && market ? [{ country_id: market.country_id, market: market.name, good_id: row.good_id,
            reason: row.unshipped_reason }] : [];
        });
        moneyFields = { monetary: money, settlements, audience: role, trade_constraints: tradeConstraints,
          currencies_by_country: Object.fromEntries([...currencies].map(([country, codes]) => [country, [...codes].sort()])) };
      }
      const industryFields = {
        ...(economicMonth === undefined ? {} : { economy_month: economicMonth,
        external_cash_flows: scope ? [] : externalCashFlows(this.deps.historyHandover.reportWorld(node), closedMonths, quarterLogistics),
        ...(role === "host" && node.snapshot.monetary?.order_book && { fx_book: node.snapshot.monetary.order_book }),
        equity_flows: this.deps.historyHandover.operations(node).flatMap(op => {
          if (op.tick !== node.snapshot.tick || op.op_type !== "HouseholdInvestment" ||
            typeof op.payload.unit !== "string" || typeof op.payload.equity !== "number" || typeof op.payload.currency !== "string" ||
            typeof op.payload.month !== "number") return [];
          const investor = node.snapshot.actors[op.actor_id];
          const unit = node.snapshot.units[op.payload.unit];
          const enterprise = unit && node.snapshot.actors[unit.operator_id];
          if (!investor || !unit || !enterprise || investor.country_id === enterprise.country_id ||
            (scope && (!scope.allowed_query_views.includes("sna") || !scope.owned_actor_ids.some(id => id === investor.id || id === enterprise.id)))) return [];
          return [{ month: op.payload.month, from: investor.country_id, to: enterprise.country_id,
            market: node.snapshot.market_zones[enterprise.market_zone_id]!.name, industry: unit.name, equity: op.payload.equity,
            currency: op.payload.currency }];
        }),
        }),
        industries: Object.values(node.snapshot.actors).flatMap(actor => {
          if ((role !== "host" && fxReserve(actor)) ||
            (scope && (!scope.allowed_query_views.includes("sna") || !scope.owned_actor_ids.includes(actor.id)))) return [];
          const production = Object.values(node.snapshot.units).filter(unit => unit.operator_id === actor.id);
          const projects = Object.values(node.snapshot.expansion_orders).filter(order => order.operator_id === actor.id);
          const industry = actor.actor_type === "organization" ? actor.industry_id : undefined;
          if (!industry && !production.length && !projects.length) return [];
          const accounts = rows.find(row => row.actor_id === actor.id);
          const batches = Object.values(node.snapshot.funds).filter(fund => fund.operator_id === actor.id && fund.batch_unit_id)
            .flatMap(fund => {
              const build = node.snapshot.expansion_orders[fund.id];
              if (!build && fund.capacity <= 0) return [];
              const owner = node.snapshot.actors[fund.owner_id];
              const debt = Object.values(node.snapshot.actors).reduce((sum, holder) => holder.actor_type !== "credit_pool" ? sum :
                sum + Object.values(holder.loans_out).filter(loan => loan.collateral_fund_id === fund.id).reduce((total, loan) => total + loan.principal, 0), 0);
              return [{ id: fund.id, owner: owner && (!scope || scope.owned_actor_ids.includes(owner.id)) ? owner.name : "登记产权方",
                phase: build ? "building" as const : "producing" as const, capacity: build?.delta_capacity ?? fund.capacity,
                cash: fund.batch_cash ?? 0, debt, ...(build?.construction && { completed_hours: build.construction.completed,
                  required_hours: build.construction.required }) }];
            });
          return [{ id: actor.id, name: actor.name, country_id: actor.country_id,
            market: node.snapshot.market_zones[actor.market_zone_id]?.name ?? actor.market_zone_id,
            industry: industry ? node.snapshot.commodities[industry]?.name ?? industry :
              [...new Set(production.flatMap(unit => Object.keys(node.snapshot.recipes[unit.active_recipe_id]?.flow_outputs ?? {})))]
                .map(id => node.snapshot.commodities[id]?.name ?? id).join("、") || "生产服务",
            currency: actor.currency ?? currency ?? "",
            cash: actor.cash, deposits: Object.values(actor.deposits).reduce((a, b) => a + b, 0),
            loans: Object.values(actor.loans).reduce((a, b) => a + b, 0),
            installed: production.reduce((sum, unit) => sum + unit.last_installed_scale, 0),
            running: production.reduce((sum, unit) => sum + unit.last_scale, 0),
            building: projects.reduce((sum, project) => sum + project.delta_capacity, 0),
            wages: node.snapshot.sna_unit_logs.reduce((sum, row) => row.month === economicMonth && row.operator_id === actor.id
              ? sum + Number(row.wages_paid ?? 0) : sum, 0),
            revenue: Number(accounts?.operating_income ?? 0),
            concentration: actor.actor_type === "organization"
              ? Object.values(actor.control_blocks ?? {}).reduce((sum, share) => sum + share ** 2, 0) : 0,
            batches,
          }];
        }),
      };
      return { turn: node.snapshot.tick, rows, actors, ...moneyFields, ...industryFields,
        ...(currency ? { currency } : {}), ...catalog, goods, seat_ids: seatIds };
    });
  }

  private economyHistory(token: string, branch: Id, countryId: Id | undefined, nodeHash: string | undefined, limit: number, market?: Id) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 120) throw new RuntimeError("ERR_INVALID_INPUT");
    const { node, role, scope, packet } = this.ledgerContext(token, branch, nodeHash);
    const world = node.snapshot;
    const country = market && Object.hasOwn(world.market_zones, market) ? world.market_zones[market]?.country_id : countryId;
    const access = economyAccess(world, role, scope, packet);
    if (scope && !["accounts", "sna", "capacity", "map"].some(view => scope.allowed_query_views.includes(view as QueryView))) {
      throw new RuntimeError("ERR_SCOPE");
    }
    if (!country || !access.country(country) || (market && !access.market(market))) throw new RuntimeError("ERR_SCOPE");
    const cacheKey = JSON.stringify([role, country, market]);
    const packets = scope ? new Map(this.deps.briefingAccess.briefingAccess(this.deps.identityAccess.branchBinding(token, branch))
      .map(item => [item.packet.base_node_hash, item])) : undefined;
    if (scope && !this.deps.store.hasAncestor(this.deps.identityAccess.mustHead(branch).node_hash, node.node_hash)) throw new RuntimeError("ERR_SCOPE");
    const hashes = this.deps.store.lineage(node.node_hash, packets ? -1 : limit)
      .filter(item => !packets || packets.has(item.node_hash)).slice(-limit);
    const series = hashes.flatMap(({ node_hash }) => {
      if (scope && packets) {
        const historical = node_hash === node.node_hash ? node : this.deps.store.lookupNode(node_hash);
        if (!historical) return [];
        const historicalAccess = packets.get(node_hash)!;
        const allowed = node_hash === node.node_hash ? access :
          economyAccess(historical.snapshot, role, historicalAccess.scope, historicalAccess.packet);
        return allowed.country(country) && (!market || allowed.market(market)) ? [economyPoint(historical, allowed, country, market)] : [];
      }
      const cached = this.#economyPoints.get(node_hash) ?? new Map<string, EconomyTimePoint>();
      this.#economyPoints.delete(node_hash);
      this.#economyPoints.set(node_hash, cached);
      if (this.#economyPoints.size > 128) this.#economyPoints.delete(this.#economyPoints.keys().next().value!);
      const existing = cached.get(cacheKey);
      if (existing) return [existing];
      const historical = node_hash === node.node_hash ? node : this.deps.store.lookupNode(node_hash);
      if (!historical) return [];
      const point = economyPoint(historical, node_hash === node.node_hash ? access : economyAccess(historical.snapshot, role), country, market);
      if (cached.size >= 128) cached.delete(cached.keys().next().value!);
      cached.set(cacheKey, point);
      return [point];
    });
    if (!series.length) throw new RuntimeError("ERR_SCOPE");
    return { node, role, access, series: structuredClone(series) };
  }

  countryEconomyView(token: string, branch: Id, country: Id, nodeHash?: string, limit = 24): CountryEconomyView {
    return this.deps.store.transaction(() => {
      const { node, role, access, series } = this.economyHistory(token, branch, country, nodeHash, limit);
      const world = this.deps.historyHandover.reportWorld(node);
      const current = series.at(-1)!;
      const canReadFiscal = access.fiscal(country);
      const state = canReadFiscal ? world.state_economy?.[country] : undefined;
      const fiscal = canReadFiscal ? (world.fiscal_reports ?? []).filter(row => row.country_id === country).slice(-limit) : [];
      const countryZoneIds = new Set(Object.values(world.market_zones)
        .filter(z => z.country_id === country && access.market(z.id)).map(z => z.id));
      const marketReports = canReadFiscal
        ? (world.market_reports ?? []).filter(row => countryZoneIds.has(row.zone_id)).slice(-limit * Math.max(1, countryZoneIds.size))
        : [];
      const recorded = access.scoped ? undefined : this.deps.settlementSources.economyReceipt(node.node_hash);
      const settlements = settlementsAt(world, recorded?.logistics, undefined, role !== "spectator")
        .filter(row => row.from_country === country || row.to_country === country);
      const diagnostics = (recorded?.logistics?.diagnostics ?? []).flatMap(row => {
        const market = world.market_zones[row.zone_id];
        return row.unshipped_reason && market?.country_id === country ? [{ country_id: country, market: market.name,
          good_id: row.good_id, reason: row.unshipped_reason }] : [];
      });
      const units = economyUnits(world, access, country, undefined, access.scoped ? undefined : this.deps.settlementSources.economyJournal(node));
      const ids = [...series.flatMap(point => [...Object.keys(point.output), ...point.markets.flatMap(market => Object.keys(market.prices ?? {}))]),
        ...units.flatMap(unit => [...Object.keys(unit.recipe?.flow_outputs ?? {}), ...Object.keys(unit.recipe?.flow_inputs ?? {}),
          ...Object.keys(unit.inventory)]), ...settlements.map(row => row.good_id), ...diagnostics.map(row => row.good_id)];
      const safeState = role !== "host" && state ? { ...state, sovereign_bonds: Object.fromEntries(
        Object.entries(state.sovereign_bonds).filter(([, bond]) => {
          const holder = world.actors[bond.holder_id];
          return !holder || !fxReserve(holder);
        })) } : state;
      const unitsMeta = {
        currency: current.markets.find(m => m.currency)?.currency ?? (typeof fiscal.at(-1)?.currency === "string" ? String(fiscal.at(-1)!.currency) : null),
        policy_rate_period: "monthly_decimal" as const,
        policy_rate_example: "0.005 ≈ 年化 6%，硬上限 0.25",
        satisfaction_scale: "0..1（1 为充分满足，0 为完全危机）",
        fx_direction: "USD_per_local（1 单位本币可兑换美元数，如 0.082471 USD/ITL）",
        wage_basis: "本国货币/工时（或按人口月度统计口径）",
        good_units: this.deps.measurements()?.good_units ?? {},
      };
      return { audience: role, country_id: country, current, series, goods: economyGoods(world, ids, this.deps.measurements()),
        ...(access.money ? { monetary: access.money } : {}), ...(safeState ? { state_economy: safeState } : {}),
        fiscal_reports: fiscal, ...(marketReports.length ? { market_reports: marketReports } : {}),
        banks: economyBanks(world, access, country), units, accounts: economyAccounts(world, access, country),
        units_meta: unitsMeta,
        external: { ...(role === "host" && world.monetary?.order_book ? { fx_book: world.monetary.order_book } : {}),
          settlements: role === "spectator" ? settlements.map(row => ({ ...row,
            payments: row.payments.map(({ recipient_id: _recipient, ...payment }) => payment) })) : settlements,
          external_cash_flows: recorded ? externalCashFlows(world, recorded.months?.length ?? 0, recorded.logistics)
            .filter(row => row.country_id === country) : [], trade_constraints: diagnostics },
      };
    });
  }

  marketDetailView(token: string, branch: Id, market: Id, nodeHash?: string, limit = 24): MarketDetailView {
    return this.deps.store.transaction(() => {
      const { node, access, series } = this.economyHistory(token, branch, undefined, nodeHash, limit, market);
      const world = this.deps.historyHandover.reportWorld(node);
      const zone = world.market_zones[market]!;
      const summary = series.at(-1)?.markets[0];
      if (!summary) throw new RuntimeError("ERR_SCOPE");
      const canReadZoneFiscal = access.marketFiscal(market);
      const commodities = Object.entries(summary.prices ?? {}).map(([good_id, price]) => {
        const history = series.map(point => ({ node: point.node, price: point.markets[0]?.prices?.[good_id] ?? null,
          reference_price: point.markets[0]?.reference_prices[good_id] ?? null }));
        const previous = history.at(-2)?.price;
        const ration = canReadZoneFiscal ? Object.fromEntries(Object.entries(zone.ration_tiers[good_id] ?? {})
          .filter(([id]) => !world.actors[id] || access.permit(world.actors[id]!))) : {};
        return { good_id, price, reference_price: summary.reference_prices[good_id] ?? null,
          change: previous && previous > 0 ? price / previous - 1 : null,
          funded_shortfall: canReadZoneFiscal ? zone.funded_shortfall?.[good_id] ?? null : null,
          price_cap: canReadZoneFiscal ? (zone.decree?.price_caps[good_id] ?? zone.price_caps[good_id] ?? null) : null,
          ration, history };
      });
      const report = access.scoped || access.spectator ? undefined : this.deps.settlementSources.economyReceipt(node.node_hash)?.logistics;
      const safePacket = access.packet?.map ? { ...access.packet, map: this.deps.queryTransport.seatTransportMap(token, branch, access.packet) } : access.packet;
      const links = marketLinks(node, safePacket === access.packet ? access : { ...access, packet: safePacket! }, market, report, report && node.parent_node_hash
        ? this.deps.store.lookupNode(node.parent_node_hash)?.snapshot : undefined);
      const units = economyUnits(world, access, zone.country_id, market, access.scoped ? undefined : this.deps.settlementSources.economyJournal(node));
      const regulation = canReadZoneFiscal ? world.state_economy?.[zone.country_id]?.regulation : undefined;
      const zoneReports = canReadZoneFiscal
        ? (world.market_reports ?? []).filter(row => row.zone_id === market).slice(-limit)
        : [];
      const goods = economyGoods(world, [...commodities.map(row => row.good_id),
        ...units.flatMap(unit => [...Object.keys(unit.recipe?.flow_outputs ?? {}), ...Object.keys(unit.recipe?.flow_inputs ?? {}),
          ...Object.keys(unit.inventory)]), ...links.flatMap(link => [...link.batches.map(batch => batch.good_id),
            ...Object.keys(link.activity?.dispatched ?? {}), ...Object.keys(link.activity?.arrived ?? {})])], this.deps.measurements());
      return { market: summary, node: series.at(-1)!.node, reference_currency: access.money?.reference ?? null,
        goods, commodities, units, population: marketPopulation(world, access, market),
        banks: economyBanks(world, access, zone.country_id, market), links,
        ...(regulation ? { regulation } : {}),
        ...(zone.decree ? { decree: zone.decree } : {}),
        ...(zoneReports.length ? { market_reports: zoneReports } : {}) };
    });
  }

  capacityView(token: string, branch: Id, country: Id, good: Id, nodeHash?: string): CapacityReport {
    return this.deps.store.transaction(() => {
      const { node, scope, packet } = this.ledgerContext(token, branch, nodeHash);
      if (scope && !scope.allowed_query_views.includes("capacity")) throw new RuntimeError("ERR_SCOPE");
      const world = scope && packet ? capacitySnapshot(node.snapshot, scope, packet) : node.snapshot;
      const catalog = capacityCatalog(world);
      if (!catalog.countries.includes(country) || !catalog.goods.some(item => item.id === good)) throw new RuntimeError("ERR_SCOPE");
      return strategicCapacity(world, country, good);
    });
  }
}
