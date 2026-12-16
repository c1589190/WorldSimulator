import { type WorldState, compareIds } from "../snapshot.js";
import { type Opportunity, reserveWindow, type HouseholdPortfolio, popWealth, householdRiskSurplus, liveGoodsParity, convert, fxWallet } from "./wealth.js";
import { orderedValues, orderedKeys, amount, economicTick, QUANTITY_EPSILON, population, operationIndex } from "../state.js";
import { sameCurrency, exchange, currencyScale, currencyAuthority } from "../monetary.js";
import { type Id, type Pop, type ProductionUnit } from "../domain.js";
import { referencePrice, inputRetention } from "../rounds.js";
import { type EconomyPolicies } from "../policies.js";
import { type Journal } from "../ledger.js";
import { effectiveMandates } from "../authority.js";
import { resolveMarketDecree } from "../market-decree.js";
import { payableQuantity, settlePayments } from "../settlement.js";
import { lendingCapacity, transferMoney, originateLoan, spendableMoney, depositCash } from "../finance.js";
import { beginExpansion } from "../transitions.js";
import { FreightCapacity } from "../infrastructure.js";
import { cheapestRoutes } from "../logistics.js";
import { offerLimit } from "../market.js";
import { installedScale } from "../production.js";

function industryReturns(world: WorldState): Extract<Opportunity, { kind: "industry" }>[] {
  const results: Extract<Opportunity, { kind: "industry" }>[] = [];
  for (const unit of orderedValues(world.units)) {
    const plan = unit.expansion;
    if (!plan || unit.line_state !== "ACTIVE" || unit.last_installed_scale <= 0 || unit.last_scale <= 0) continue;
    const operator = world.actors[unit.operator_id]!;
    const contractor = world.actors[plan.contractor];
    if (operator.actor_type !== "organization" || !contractor || operator.id === contractor.id ||
      !sameCurrency(world, operator, contractor) || !(plan.cost_per_capacity > 0)) continue;
    const recipe = world.recipes[unit.active_recipe_id]!;
    const value = (basket: Record<Id, number>) => orderedKeys(basket).reduce((sum, good) =>
      sum + amount(basket, good) * referencePrice(world, unit.market_zone_id, good), 0);
    const wage = unit.labor_bindings.reduce((sum, binding) => sum + binding.wage_accrued, 0) / unit.last_scale;
    const collateralCost = plan.cost_per_capacity + value(plan.material_per_capacity);
    const shortfall = world.market_zones[unit.market_zone_id]!.funded_shortfall ?? {};
    const unmet = orderedKeys(recipe.flow_outputs).reduce((sum, good) => sum + Math.min(amount(shortfall, good),
      unit.last_installed_scale * amount(recipe.flow_outputs, good)) * referencePrice(world, unit.market_zone_id, good), 0);
    const rate = (value(recipe.flow_outputs) - value(recipe.flow_inputs) - wage - plan.maintenance_per_capacity +
      unmet / (4 * unit.last_installed_scale)) / collateralCost;
    if (rate > 0) results.push({ kind: "industry", rate, unit, quantity: unit.last_installed_scale * plan.scale_fraction });
  }
  return results;
}

function startInvestment(
  world: WorldState, pop: Pop, choice: Extract<Opportunity, { kind: "industry" }>, budget: number,
  policies: EconomyPolicies, journal: Journal,
): boolean {
  const { unit } = choice;
  const terms = unit.expansion!;
  const enterprise = world.actors[unit.operator_id]!;
  if (enterprise.actor_type !== "organization") return false;
  const disclosure = effectiveMandates(world, "construction_disclosure", unit.market_zone_id)[0];
  const visibleAfter = disclosure?.params.delay_months ?? 1;
  const recipe = world.recipes[unit.active_recipe_id]!;
  const publicPipeline = disclosure ? orderedValues(world.expansion_orders).filter(order => order.operator_id === enterprise.id &&
    (order.started_month ?? -Infinity) + visibleAfter <= economicTick(world))
    .reduce((sum, order) => sum + order.delta_capacity / recipe.fund_per_scale, 0) : 0;
  const popDecree = resolveMarketDecree(world, pop.market_zone_id);
  const banFx = policies.ban_portfolio_exchange ?? popDecree.ban_portfolio_exchange;
  const same = sameCurrency(world, enterprise, pop);
  const rate = same ? 1 : exchange(world, 1, pop.currency!, enterprise.currency!);
  if (!rate || (!same && (banFx || !reserveWindow(world, pop.currency!, enterprise.currency!)))) return false;
  const payment = { category: "transfer" as const, currency: enterprise.currency!, recipient: enterprise, perUnit: 1 };
  const funding = same ? budget : payableQuantity(world, pop, [payment], budget * rate, budget).qty;
  if (orderedValues(world.expansion_orders).some(order => world.funds[order.fund_id]?.owner_id === pop.id &&
    order.operator_id === enterprise.id)) return false;
  const original = world.funds[unit.bound_fund_ids[0] ?? ""];
  if (!original || !Number.isSafeInteger(terms.months) || terms.months < 1) return false;
  const pool = enterprise.preferred_credit_pool_id ? world.actors[enterprise.preferred_credit_pool_id] : undefined;
  const bank = pool?.actor_type === "credit_pool" && sameCurrency(world, pool, enterprise) ? pool : undefined;
  const capitalCost = terms.cost_per_capacity;
  const value = Math.max(capitalCost * 0.35, original.valuation_per_unit);
  const entDecree = resolveMarketDecree(world, enterprise.market_zone_id);
  const ltvLimit = policies.ltv_limit ?? entDecree.ltv_limit;
  const debtPerCapacity = Math.min(capitalCost * 0.75, value * (ltvLimit ?? 0.7));
  const plannedCapacity = Math.max(0, choice.quantity * recipe.fund_per_scale - publicPipeline * recipe.fund_per_scale);
  const leverage = bank ? lendingCapacity(bank, plannedCapacity * debtPerCapacity) : 0;
  let quantity = Math.min(plannedCapacity, (funding + leverage) / capitalCost, funding / (capitalCost - debtPerCapacity));
  for (const [good, need] of Object.entries(terms.material_per_capacity)) {
    if (need > 0) quantity = Math.min(quantity, Math.max(0, amount(enterprise.inventory, good) - inputRetention(world, enterprise, good)) / need);
  }
  const minScale = unit.last_installed_scale > 0 ? 0.05 * unit.last_installed_scale * recipe.fund_per_scale : QUANTITY_EPSILON;
  if (quantity <= QUANTITY_EPSILON || quantity < minScale) return false;
  const debt = Math.min(leverage, quantity * debtPerCapacity);
  const own = quantity * capitalCost - debt;
  if (own <= QUANTITY_EPSILON) return false;
  const id = `BATCH/${economicTick(world)}/${unit.id}/${pop.id}`;
  if (world.funds[id]) throw new Error("扩建批次重复 " + id);
  const fund = { ...original, id, capacity: 0, owner_id: pop.id, bound_project_id: null,
    valuation_per_unit: value, replacement_value: capitalCost, maturity_month: economicTick(world) + terms.months,
    batch_unit_id: id, batch_cash: 0, upkeep: { contractor: terms.contractor, cost_per_capacity: terms.maintenance_per_capacity,
      ...(terms.maintenance_material_per_capacity ? { material_per_capacity: { ...terms.maintenance_material_per_capacity } } : {}) } };
  delete fund.control_shares;
  if (terms.dividend_fraction !== undefined) fund.dividend_fraction = terms.dividend_fraction;
  const batch: ProductionUnit = { ...structuredClone(unit), id, bound_fund_ids: [id],
    last_scale: 0, last_installed_scale: 0, last_outputs: {}, last_wc_borrowed: 0 };
  delete batch.expansion;
  delete batch.planned_scale;
  if (world.production_version === 2) {
    batch.last_shortfall_scale = 0;
    batch.last_bottleneck = "";
  }
  for (const binding of batch.labor_bindings) {
    binding.id = id + "/" + binding.id;
    if (world.production_version === 2) {
      // 新设备只继承用工条件，不能复制来源单位已履行的工时与支付。
      binding.requested_workers *= quantity * unit.line_efficiency / recipe.fund_per_scale / unit.last_installed_scale;
      binding.approved_workers = binding.contracted_hours = binding.actual_hours_worked = 0;
      binding.guaranteed_pay = binding.wage_accrued = binding.wage_paid_stage1 = 0;
    } else binding.requested_workers *= quantity / unit.last_installed_scale;
  }
  let equity = own;
  if (same) transferMoney(world, pop, enterprise, own, "transfer", journal, id);
  else {
    const scale = 10 ** world.monetary!.currencies[enterprise.currency!]!.decimals;
    equity = Math.ceil((own - QUANTITY_EPSILON) * scale) / scale;
    if (equity <= 0 || payableQuantity(world, pop, [payment], equity, budget).qty < equity - QUANTITY_EPSILON) return false;
    const settled = settlePayments(world, pop, [payment], equity, journal, id);
    equity = settled.payments[0]!.received;
  }
  world.funds[id] = fund;
  world.units[id] = batch;
  if (bank && debt > QUANTITY_EPSILON) originateLoan(world, bank, enterprise, debt, {
    term: terms.term_months, amortization: 1 / terms.term_months, resolution: "collateral_seizure",
    collateral: id, liquidateCollateral: true, overdueThreshold: 1, limitedRecourse: true,
  }, journal);
  const started = beginExpansion(world, id, { order_id: id, fund_id: id,
    material_per_capacity: terms.material_per_capacity, cash_per_capacity: capitalCost,
    payout_actor_id: terms.contractor, build_ticks: terms.months, qty: quantity }, journal);
  if (quantity - started > QUANTITY_EPSILON) throw new Error("投产批次资金或材料未完整到位 " + id);
  const order = world.expansion_orders[id]!;
  order.started_month = economicTick(world);
  if (terms.work_per_capacity && terms.construction_wage) order.construction = { contractor: terms.contractor,
    required: quantity * terms.work_per_capacity, completed: 0, wage: terms.construction_wage };
  world.op_log.push({ op_id: id, tick: world.tick, actor_id: pop.id, mandate_id: null, op_type: "HouseholdInvestment",
    summary: "住户对行业批次实缴出资", payload: { unit: unit.id, batch: id, equity, debt, quantity,
      currency: enterprise.currency ?? null, expected_return: choice.rate, disclosed_pipeline: publicPipeline,
      disclosure: disclosure?.id ?? null, month: economicTick(world) } });
  return true;
}

export function allocateHouseholdCapital(world: WorldState, policies: EconomyPolicies, journal: Journal): HouseholdPortfolio {
  const result: HouseholdPortfolio = { buy: [], sell: [], fx: [] };
  const industrial = industryReturns(world);
  const actors = orderedValues(world.actors);
  const populations = actors.filter((actor): actor is Pop => actor.actor_type === "pop");
  const wealthByPop = new Map<Id, { total: number; ownedCapital: number; perCapita: number }>();
  const zoneMeanWealth = new Map<Id, { mean: number; count: number }>();
  for (const pop of populations) {
    const info = popWealth(world, pop);
    const people = Math.max(1, population(pop));
    wealthByPop.set(pop.id, { ...info, perCapita: info.total / people });
  }
  const zones = orderedValues(world.market_zones);
  for (const zone of zones) {
    const residents = populations.filter(pop => pop.market_zone_id === zone.id);
    const totalPeople = residents.reduce((sum, pop) => sum + Math.max(1, population(pop)), 0);
    const totalWealth = residents.reduce((sum, pop) => sum + (wealthByPop.get(pop.id)?.total ?? 0), 0);
    zoneMeanWealth.set(zone.id, { mean: totalPeople > 0 ? totalWealth / totalPeople : 0, count: residents.length });
  }
  const linkCapacity = new FreightCapacity(world).remaining;
  const routeCache = new Map<string, ReturnType<typeof cheapestRoutes>>();
  const zoneSellable = new Map<string, number>();
  const zoneDemand = new Map<string, number>();
  const zgKey = (zoneId: Id, goodId: Id) => JSON.stringify([zoneId, goodId]);
  const publicGoods = orderedValues(world.commodities).filter(good => good.kind === "flow" && good.trade_access === "public");
  for (const actor of actors) {
    if (actor.actor_type === "pop") {
      const people = population(actor);
      for (const basket of [actor.l1_per_capita, actor.l2_per_capita, actor.l3_per_capita]) {
        for (const goodId of orderedKeys(basket)) {
          const need = people * amount(basket, goodId);
          if (need > 0) zoneDemand.set(zgKey(actor.market_zone_id, goodId), (zoneDemand.get(zgKey(actor.market_zone_id, goodId)) ?? 0) + need);
        }
      }
    } else if (actor.actor_type === "external_market") {
      for (const goodId of orderedKeys(actor.buy_caps)) {
        const cap = amount(actor.buy_caps, goodId);
        if (cap > 0) zoneDemand.set(zgKey(actor.market_zone_id, goodId), (zoneDemand.get(zgKey(actor.market_zone_id, goodId)) ?? 0) + cap);
      }
    }
    if (actor.actor_type === "organization" && actor.org_kind === "inventory_investor") continue;
    for (const good of publicGoods) {
      const ownNeed = actor.actor_type === "pop"
        ? population(actor) * (amount(actor.l1_per_capita, good.id) + amount(actor.l2_per_capita, good.id) + amount(actor.l3_per_capita, good.id))
        : 0;
      const sellable = Math.max(0, offerLimit(actor, good.id) - ownNeed - inputRetention(world, actor, good.id));
      if (sellable > QUANTITY_EPSILON) {
        const key = zgKey(actor.market_zone_id, good.id);
        zoneSellable.set(key, (zoneSellable.get(key) ?? 0) + sellable);
      }
    }
  }
  for (const unit of orderedValues(world.units)) {
    if (unit.line_state !== "ACTIVE") continue;
    const recipe = world.recipes[unit.active_recipe_id];
    if (!recipe) continue;
    const scale = installedScale(world, unit, recipe);
    if (scale <= QUANTITY_EPSILON) continue;
    for (const goodId of orderedKeys(recipe.flow_inputs)) {
      const req = scale * amount(recipe.flow_inputs, goodId);
      if (req > 0) zoneDemand.set(zgKey(unit.market_zone_id, goodId), (zoneDemand.get(zgKey(unit.market_zone_id, goodId)) ?? 0) + req);
    }
  }
  for (const pop of populations) {
    const zone = world.market_zones[pop.market_zone_id]!;
    const pool = pop.preferred_credit_pool_id ? world.actors[pop.preferred_credit_pool_id] : undefined;
    const account = pool?.actor_type === "credit_pool" && sameCurrency(world, pool, pop) ? pool : undefined;
    const { liquid, needCost, fullBasket, obligations, surplus: riskSurplus } = householdRiskSurplus(world, pop);
    const popInfo = wealthByPop.get(pop.id)!;
    const zoneStats = zoneMeanWealth.get(zone.id)!;
    const riskEligible = riskSurplus > QUANTITY_EPSILON && (
      fullBasket <= QUANTITY_EPSILON ||
      zoneStats.count <= 1 ||
      popInfo.perCapita >= 1.8 * zoneStats.mean ||
      popInfo.ownedCapital / Math.max(1, population(pop)) >= 1.8 * zoneStats.mean
    );
    const decree = resolveMarketDecree(world, zone.id);
    const banFx = Boolean(policies.ban_portfolio_exchange ?? decree.ban_portfolio_exchange);
    const banInv = Boolean(policies.ban_inventory_investment ?? decree.ban_inventory_investment);
    const ltvLimit = policies.ltv_limit ?? decree.ltv_limit;
    const options: Opportunity[] = riskEligible ? industrial.filter(choice => {
      const issuer = world.actors[choice.unit.operator_id]!;
      return sameCurrency(world, issuer, pop) || (!banFx && pop.currency && issuer.currency &&
        reserveWindow(world, pop.currency, issuer.currency));
    }) : [];
    if (account && !account.liquidity_suspended) options.push({ kind: "deposit", rate: account.deposit_interest_rate, pool: account });
    if (policies.inventory_tax !== undefined) for (const good of orderedKeys(pop.trading_inventory ?? {})) {
      const { rate, recipient } = policies.inventory_tax;
      const treasury = world.actors[recipient];
      if (treasury && sameCurrency(world, pop, treasury)) transferMoney(world, pop, treasury,
        amount(pop.trading_inventory ?? {}, good) * referencePrice(world, zone.id, good) * rate, "tax", journal, good);
    }
    for (const good of publicGoods) {
      const quote = referencePrice(world, zone.id, good.id);
      const previous = amount(zone.price_history.at(-2) ?? {}, good.id) || quote;
      const local = populations.filter(resident => resident.market_zone_id === zone.id);
      const need = local.reduce((sum, resident) => sum + population(resident) * amount(resident.l1_per_capita, good.id), 0);
      const missed = local.reduce((sum, resident) =>
        sum + population(resident) * amount(resident.l1_per_capita, good.id) * (1 - resident.l1_satisfaction), 0);
      const storageLoss = good.storage_loss ?? 0.01;
      const taxRate = policies.inventory_tax?.rate ?? 0;
      const localMomentum = quote / previous - 1 + (need > 0 ? missed / need : 0) - storageLoss - taxRate;
      const qty = amount(pop.trading_inventory ?? {}, good.id);
      const collateral = orderedValues(world.actors).reduce((total, lender) => lender.actor_type !== "credit_pool" ? total :
        total + Object.values(lender.loans_out).filter(loan => loan.borrower_id === pop.id && loan.inventory_collateral === good.id)
          .reduce((sum, loan) => sum + loan.principal, 0), 0);
      const forced = collateral > qty * quote * (ltvLimit ?? 0.7);
      const unitCost = qty > QUANTITY_EPSILON ? amount(pop.inventory_costs?.trading_inventory ?? {}, good.id) / qty : 0;
      const netPrice = quote * Math.max(0, 1 - storageLoss - taxRate);
      const arbitrageRealize = qty > QUANTITY_EPSILON && unitCost > QUANTITY_EPSILON && (
        (quote <= previous && netPrice > unitCost * 1.05) ||
        netPrice > unitCost * 1.30
      );
      if (qty > 0 && (forced || localMomentum <= 0 || arbitrageRealize)) {
        const askFloor = !forced && unitCost > QUANTITY_EPSILON && netPrice > unitCost
          ? Math.min(quote * 0.95, Math.max(unitCost * 1.10, (unitCost + quote) * 0.5))
          : undefined;
        result.sell.push({ seller_id: pop.id, zone: zone.id, good: good.id, qty, forced, ...(askFloor !== undefined && { minimum_price: askFloor }) });
        if (forced) world.op_log.push({ op_id: `MARGIN/${economicTick(world)}/${operationIndex(world)}`, tick: world.tick,
          actor_id: pop.id, mandate_id: null, op_type: "ForcedInventorySale", summary: "商业存货跌破维持担保比例，提交现货卖单",
          payload: { good: good.id, qty, secured_debt: collateral, marked_value: qty * quote } });
        if (forced) continue;
      }
      let bestArb: { rate: number; source_zone: Id; landed_cost: number; max_qty: number; max_price: number } | undefined;
      const localResaleDemand = zoneDemand.get(zgKey(zone.id, good.id)) ?? 0;
      if (riskEligible && !banInv && localResaleDemand > QUANTITY_EPSILON && good.unit_transport_load > 0) {
        for (const src of zones) {
          if (src.id === zone.id) continue;
          const supplyQty = zoneSellable.get(zgKey(src.id, good.id)) ?? 0;
          if (supplyQty <= QUANTITY_EPSILON) continue;
          const crossCurrency = Boolean(world.monetary && src.currency !== zone.currency);
          if (crossCurrency && banFx) continue;
          if (crossCurrency) {
            const win = reserveWindow(world, zone.currency, src.currency);
            const minUnit = 1 / (currencyScale(world, src.currency) ?? 1e6);
            if (!win || spendableMoney(win, world) < minUnit) continue;
          }
          const routeKey = JSON.stringify([src.id, world.monetary ? pop.currency ?? "" : ""]);
          let paths = routeCache.get(routeKey);
          if (!paths) {
            paths = cheapestRoutes(world, src.id, linkCapacity, QUANTITY_EPSILON, world.monetary ? pop : undefined, 1);
            routeCache.set(routeKey, paths);
          }
          const route = paths.find(path => path.zone === zone.id);
          if (!route) continue;
          const srcPrice = referencePrice(world, src.id, good.id);
          const originLocal = world.monetary ? exchange(world, srcPrice, src.currency, zone.currency) : srcPrice;
          if (!originLocal || originLocal <= 0) continue;
          const landedCost = originLocal + route.cost;
          if (landedCost <= QUANTITY_EPSILON) continue;
          const netResale = quote * Math.max(0, 1 - storageLoss - taxRate);
          const arbRate = (netResale - landedCost) / landedCost;
          if (arbRate <= 0.02) continue;
          const routeCap = Math.min(...route.links.map(id => (linkCapacity.get(id) ?? 0) / good.unit_transport_load));
          const maxQty = Math.min(supplyQty, routeCap, localResaleDemand);
          if (maxQty <= QUANTITY_EPSILON) continue;
          const maxPrice = Math.min(netResale * 0.99, landedCost * (1 + Math.min(0.25, arbRate * 0.5)));
          if (maxPrice > landedCost && (!bestArb || arbRate > bestArb.rate)) {
            bestArb = { rate: arbRate, source_zone: src.id, landed_cost: landedCost, max_qty: maxQty, max_price: maxPrice };
          }
        }
      }
      const bestRate = Math.max(localMomentum, bestArb?.rate ?? -Infinity);
      if (riskEligible && !banInv && bestRate > 0) {
        options.push({
          kind: "goods", good: good.id, rate: bestRate, quote,
          ...(bestArb && bestArb.rate > localMomentum && { arbitrage: {
            source_zone: bestArb.source_zone, landed_cost: bestArb.landed_cost,
            max_qty: bestArb.max_qty, max_price: bestArb.max_price,
          } }),
        });
      }
    }
    const money = world.monetary;
    if (money && pop.currency && !banFx) for (const code of orderedKeys(money.currencies)) {
      if (code === pop.currency) continue;
      if (currencyAuthority(world, code)?.fx_regime === "fixed") continue;
      const price = exchange(world, 1, code, pop.currency);
      const history = money.rate_history?.at(-2);
      const old = history?.[code] && history[pop.currency] ? history[code]! / history[pop.currency]! : price;
      const book = money.order_book?.[code];
      const pressure = book && book.demand + book.supply > QUANTITY_EPSILON
        ? 0.25 * (book.demand - book.supply) / (book.demand + book.supply) : 0;
      if (!price || !old) continue;
      const parity = liveGoodsParity(world, pop.currency, code);
      // When target currency overshoots real goods purchasing power (parity < 1), valuation drag pulls back chasing and triggers profit-taking.
      const valuationDrag = parity !== undefined && parity < 1 ? 0.35 * Math.log(parity) : 0;
      const rate = 0.5 * (price / old - 1) + pressure + valuationDrag;
      const win = reserveWindow(world, pop.currency, code);
      const minUnit = 1 / (currencyScale(world, code) ?? 1e6);
      if (riskEligible && rate > 0 && win && spendableMoney(win, world) >= minUnit) options.push({ kind: "currency", rate, code });
      const wallet = pop.foreign_wallets?.[code] && world.actors[pop.foreign_wallets[code]!];
      if (wallet && rate < 0 && spendableMoney(wallet, world) > QUANTITY_EPSILON) convert(world, wallet, pop, spendableMoney(wallet, world), journal, result.fx);
    }
    const depositBudget = Math.max(0, liquid - needCost * 1.25 - obligations) * (pop.reinvestment_rate ?? pop.savings_propensity);
    const budget = riskEligible ? riskSurplus * (pop.reinvestment_rate ?? 0.8) : depositBudget;
    if (budget <= QUANTITY_EPSILON) continue;
    options.sort((a, b) => b.rate - a.rate || compareIds(a.kind, b.kind));
    for (const option of options) {
      if (option.rate < 0) break;
      if (option.kind === "industry") {
        if (startInvestment(world, pop, option, budget, policies, journal)) break;
      } else if (option.kind === "goods") {
        const arb = option.arbitrage;
        const maxPrice = arb ? arb.max_price : option.quote * (1 + option.rate);
        const alreadyHeld = amount(pop.trading_inventory ?? {}, option.good);
        const advance = account && !account.liquidity_suspended ? lendingCapacity(account, Math.max(0,
          alreadyHeld * option.quote * (ltvLimit ?? 0.55) - amount(pop.loans, account.id))) : 0;
        const credit = account && advance > QUANTITY_EPSILON ? originateLoan(world, account, pop, advance,
          { inventoryCollateral: option.good, overdueThreshold: 1 }, journal)?.principal ?? 0 : 0;
        const desiredQty = arb ? Math.min(arb.max_qty, (budget + credit) / arb.landed_cost) : (budget + credit) / option.quote;
        result.buy.push({ buyer_id: pop.id, zone: zone.id, good: option.good, purpose: "inventory_position",
          priority_tier: 2, intent_seq: 0, budget: budget + credit, max_price: maxPrice, desired_qty: desiredQty });
        world.op_log.push({ op_id: `STOCK/${economicTick(world)}/${operationIndex(world)}`, tick: world.tick, actor_id: pop.id,
          mandate_id: null, op_type: "HouseholdInventoryOrder",
          summary: arb ? "住户将可用资本用于跨区商品套利" : "住户将可用资本用于现货持仓",
          payload: { good: option.good, budget: budget + credit, expected_return: option.rate, month: economicTick(world),
            ...(arb && { arbitrage_source_zone: arb.source_zone, landed_cost: arb.landed_cost }),
            visible_industry_return: Math.max(0, ...options.flatMap(candidate => candidate.kind === "industry" ? [candidate.rate] : [])) } });
        break;
      } else if (option.kind === "currency") {
        const target = fxWallet(world, pop, option.code);
        const qty = exchange(world, budget, pop.currency!, option.code);
        if (qty) convert(world, pop, target, qty, journal, result.fx);
        break;
      } else {
        depositCash(pop, option.pool, Math.min(pop.cash, depositBudget), journal, world);
        break;
      }
    }
  }
  return result;
}
