import { SKILL_ORDER, type Amounts, type Id, type SkillCounts } from "./domain.js";
import { inventoryLocations } from "./inventory-accounts.js";
import { liquidMoney, poolGap, poolLoans } from "./finance.js";
import type { Journal } from "./ledger.js";
import { currencyScale } from "./monetary.js";
import type { WorldState } from "./snapshot.js";
import { lockedVoyageFuel } from "./waterborne.js";
import { addAmount, amount, lookup, orderedKeys, orderedValues, population, QUANTITY_EPSILON, requireEntry, sumAmounts, zeroSkills } from "./state.js";

interface Balances {
  readonly flow: Amounts;
  readonly zoneFlow: Amounts;
  readonly funds: Amounts;
  readonly projects: Amounts;
  readonly liquid: Amounts;
  readonly population: number;
  readonly baseCash: number;
  readonly cashByCurrency: Amounts;
}

function key(a: Id, b: Id): string { return JSON.stringify([a, b]); }

export class ConservationError extends Error {
  constructor(readonly metric: string, readonly subject: string, readonly delta: number) {
    super(`守恒失败 ${metric} ${subject} 差额 ${delta}`);
    this.name = "ConservationError";
  }
}

function assertDelta(metric: string, subject: string, delta: number, tolerance = QUANTITY_EPSILON): number {
  if (!Number.isFinite(delta) || Math.abs(delta) > tolerance) throw new ConservationError(metric, subject, delta);
  return Math.abs(delta);
}

export function takeBalances(world: WorldState): Balances {
  const flow: Amounts = {};
  const zoneFlow: Amounts = {};
  const funds: Amounts = {};
  const projects: Amounts = {};
  const liquid: Amounts = {};
  let baseCash = 0;
  const cashByCurrency: Amounts = {};
  let headcount = 0;
  const physicalGoods = new Set(Object.values(world.freight_network?.markets ?? {}).flat());
  for (const route of orderedValues(world.waterborne?.waterways ?? {})) physicalGoods.add(route.fuel_good_id);
  for (const actor of orderedValues(world.actors)) {
    baseCash += actor.cash;
    if (world.monetary) {
      addAmount(cashByCurrency, actor.currency!, actor.cash);
      addAmount(liquid, key(actor.id, actor.currency!), liquidMoney(actor));
      for (const code of orderedKeys(actor.cash_by_currency ?? {})) {
        const qty = amount(actor.cash_by_currency ?? {}, code);
        baseCash += qty;
        addAmount(cashByCurrency, code, qty);
        addAmount(liquid, key(actor.id, code), qty);
      }
    } else {
      addAmount(liquid, actor.id, liquidMoney(actor));
    }
    if (actor.actor_type === "pop") headcount += population(actor);
    for (const bucket of ["inventory", "isolated_reserves", "trading_inventory"] as const) for (const good of orderedKeys(actor[bucket] ?? {})) {
      const qty = amount(actor[bucket] ?? {}, good);
      addAmount(flow, good, qty);
      if (physicalGoods.has(good)) {
        for (const [nodeId, held] of inventoryLocations(actor, good, bucket)) {
          addAmount(zoneFlow, key(requireEntry(world.nodes, nodeId, "实体库存节点").market_zone_id, good), held);
        }
      } else addAmount(zoneFlow, key(actor.market_zone_id, good), qty);
    }
    for (const stores of Object.values(actor.unit_supply_stock ?? {})) for (const [node, stock] of Object.entries(stores)) {
      const zone = requireEntry(world.nodes, node, "部队仓位").market_zone_id;
      for (const [good, qty] of Object.entries(stock.quantities)) {
        addAmount(flow, good, qty);
        addAmount(zoneFlow, key(zone, good), qty);
      }
    }
  }
  for (const force of orderedValues(world.military_forces)) {
    const zone = world.actors[force.owner_org_id]?.market_zone_id;
    if (!zone) throw new Error(`编制所有人缺少市场区 ${force.id}`);
    for (const good of orderedKeys(force.equipment_stock)) {
      const qty = amount(force.equipment_stock, good);
      addAmount(flow, good, qty);
      addAmount(zoneFlow, key(zone, good), qty);
    }
  }
  for (const link of orderedValues(world.transport_links)) {
    for (const batch of link.in_transit) addAmount(flow, batch.good_id, batch.qty);
  }
  for (const { batch } of orderedValues(world.freight_reservations ?? {})) {
    const node = requireEntry(world.nodes, batch.journey.origin_node_id, "预约货物锁存节点");
    addAmount(flow, batch.good_id, batch.qty);
    addAmount(zoneFlow, key(node.market_zone_id, batch.good_id), batch.qty);
  }
  for (const { good, qty, node } of lockedVoyageFuel(world)) {
    addAmount(flow, good, qty);
    addAmount(zoneFlow, key(world.nodes[node]!.market_zone_id, good), qty);
  }
  for (const asset of orderedValues(world.funds)) addAmount(funds, key(asset.node_id, asset.fund_type), asset.capacity);
  for (const project of orderedValues(world.projects)) {
    if (project.status === "IN_PROGRESS") addAmount(projects, project.id, project.accumulated_progress);
  }
  return { flow, zoneFlow, funds, projects, liquid, population: headcount, baseCash, cashByCurrency };
}

type Reconcile = (id: string, opening: number, closing: number, residual: number) => boolean;

function compareBalances(metric: string, open: Amounts, close: Amounts, changes: Amounts, reconcile?: Reconcile): number {
  const keys = [...new Set([...Object.keys(open), ...Object.keys(close), ...Object.keys(changes)])].sort();
  return keys.reduce((largest, id) => Math.max(largest,
    balanceDelta(metric, id, amount(open, id), amount(close, id), amount(changes, id), reconcile)), 0);
}

function balanceDelta(metric: string, id: string, opening: number, closing: number, change = 0, reconcile?: Reconcile): number {
  // Opening and closing totals accumulate entries independently before reconciliation.
  const roundoff = 16 * Number.EPSILON * Math.max(Math.abs(opening), Math.abs(closing), Math.abs(change));
  const tolerance = Math.max(QUANTITY_EPSILON, roundoff);
  const delta = closing - opening - change;
  if (Math.abs(delta) > tolerance && reconcile?.(id, opening, closing, Math.abs(delta))) return Math.abs(delta);
  return assertDelta(metric, id, delta, tolerance);
}

// 大额融资和偿付可以在同月抵消。仅当常规检查失败，才用该账户原币的逐笔整数凭证重建中间余额。
function verifyMinorLedger(world: WorldState, journal: Journal, id: string, opening: number, closing: number, residual: number) {
  const [actor, currency] = JSON.parse(id) as [Id, Id];
  const scale = currencyScale(world, currency);
  if (!scale || residual >= Math.min(1e-5, 0.5 / scale)) return false;
  let balance = Math.round(opening * scale);
  if (!Number.isSafeInteger(balance)) return false;
  let peak = Math.abs(balance);
  for (const event of journal) {
    if (event.type !== "money" || event.currency !== currency) continue;
    for (const [party, delta, sign] of [[event.payer, event.payer_liquid_delta, -1], [event.payee, event.payee_liquid_delta, 1]] as const) {
      if (party !== actor || delta === 0) continue;
      const units = event.minor_units;
      if (units === undefined || !Number.isSafeInteger(units) || units <= 0 ||
        event.qty !== units / scale || delta !== sign * event.qty) return false;
      balance += sign * units;
      if (!Number.isSafeInteger(balance)) return false;
      peak = Math.max(peak, Math.abs(balance));
    }
  }
  return balance === Math.round(closing * scale) && residual <= 16 * Number.EPSILON * (peak / scale);
}

function financialAudit(world: WorldState): { net_fin_err: number; pool_gap: number; contract_err: number } {
  let contractErr = 0;
  let gap = 0;
  let net = 0;
  const netByCurrency: Amounts = {};
  const magnitudeByCurrency: Amounts = {};
  const actors = orderedValues(world.actors);
  const pools = actors.filter(actor => actor.actor_type === "credit_pool");
  for (const actor of actors) {
    const balance = sumAmounts(actor.deposits) - sumAmounts(actor.loans);
    net += balance;
    if (world.monetary) {
      addAmount(netByCurrency, actor.currency!, balance);
      addAmount(magnitudeByCurrency, actor.currency!, sumAmounts(actor.deposits) + sumAmounts(actor.loans));
    }
    for (const id of [...orderedKeys(actor.deposits), ...orderedKeys(actor.loans)]) {
      if (world.actors[id]?.actor_type !== "credit_pool") throw new Error(`金融镜像引用非信用池 ${actor.id}/${id}`);
    }
  }
  for (const pool of pools) {
    const depositTotal = sumAmounts(pool.deposits_in);
    const balance = poolLoans(pool) - depositTotal;
    net += balance;
    if (world.monetary) {
      addAmount(netByCurrency, pool.currency!, balance);
      addAmount(magnitudeByCurrency, pool.currency!, poolLoans(pool) + depositTotal);
    }
    const poolRoundoff = 16 * Number.EPSILON * Math.max(liquidMoney(pool), poolLoans(pool),
      depositTotal, sumAmounts(pool.loans), Math.abs(pool.capital_equity));
    gap = Math.max(gap, assertDelta("pool_gap", pool.id, poolGap(pool), Math.max(QUANTITY_EPSILON, poolRoundoff)));
    if (pool.reserve_ratio >= 1) {
      gap = Math.max(gap, assertDelta("pool_gap", `${pool.id}/准备金`, Math.max(0, depositTotal - pool.cash)));
    }
    const loanByBorrower: Amounts = {};
    for (const id of orderedKeys(pool.loans_out)) {
      const loan = pool.loans_out[id]!;
      if (loan.loan_id !== id || !lookup(world.actors, loan.borrower_id) || loan.principal < 0) {
        throw new Error(`贷款合同无效 ${pool.id}/${id}`);
      }
      addAmount(loanByBorrower, loan.borrower_id, loan.principal);
    }
    for (const depositor of orderedKeys(pool.deposits_in)) {
      if (!lookup(world.actors, depositor)) throw new Error(`存款合同引用不存在的主体 ${pool.id}/${depositor}`);
    }
    for (const actor of actors) {
      contractErr = Math.max(contractErr,
        assertDelta("contract_err", `${pool.id}/${actor.id}/存款`, amount(actor.deposits, pool.id) - amount(pool.deposits_in, actor.id)),
        assertDelta("contract_err", `${pool.id}/${actor.id}/贷款`, amount(actor.loans, pool.id) - amount(loanByBorrower, actor.id)));
    }
  }
  const measured = world.economy_month !== undefined && world.monetary
    ? orderedKeys(netByCurrency).reduce((largest, code) => Math.max(largest, assertDelta("net_fin_err", code, netByCurrency[code]!,
        Math.max(QUANTITY_EPSILON, 16 * Number.EPSILON * amount(magnitudeByCurrency, code)))), 0)
    : world.monetary ? compareBalances("net_fin_err", {}, netByCurrency, {}) : assertDelta("net_fin_err", "全世界", net);
  return { net_fin_err: measured, pool_gap: gap, contract_err: contractErr };
}

function allocationAudit(world: WorldState): number {
  const forceCounts = new Map<Id, SkillCounts>();
  const schoolCounts = new Map<Id, SkillCounts>();
  const youth = new Map<Id, number>();
  function accrue(groups: Map<Id, SkillCounts>, pop: Id, tier: keyof SkillCounts, qty: number) {
    const counts = groups.get(pop) ?? zeroSkills();
    counts[tier] += qty;
    groups.set(pop, counts);
  }
  for (const force of orderedValues(world.military_forces)) {
    if (world.actors[force.pop_id]?.actor_type !== "pop") throw new Error(`兵源群体不存在 ${force.id}`);
    accrue(forceCounts, force.pop_id, force.skill_tier, force.headcount);
  }
  for (const cohort of orderedValues(world.school_reservoirs)) {
    if (world.actors[cohort.pop_id]?.actor_type !== "pop") throw new Error(`在读群体不存在 ${cohort.id}`);
    if (cohort.from_youth) youth.set(cohort.pop_id, (youth.get(cohort.pop_id) ?? 0) + cohort.headcount);
    else if (cohort.source_tier) accrue(schoolCounts, cohort.pop_id, cohort.source_tier, cohort.headcount);
    else throw new Error(`脱产在读缺少来源技能 ${cohort.id}`);
  }
  let err = 0;
  for (const pop of orderedValues(world.actors)) {
    if (pop.actor_type !== "pop") continue;
    err = Math.max(err, assertDelta("alloc_err", `${pop.id}/青少年`, Math.max(0, (youth.get(pop.id) ?? 0) - pop.youth)));
    for (const tier of SKILL_ORDER) {
      const military = pop.alloc_military[tier];
      const training = pop.alloc_in_training[tier];
      const active = pop.alloc_active_labor[tier];
      const idle = pop.alloc_idle_domestic[tier];
      const workforce = pop.working_age_by_tier[tier];
      const roundoff = Math.max(QUANTITY_EPSILON, 4 * Number.EPSILON * workforce);
      err = Math.max(err,
        assertDelta("alloc_err", `${pop.id}/${tier}/现役`, military - (forceCounts.get(pop.id)?.[tier] ?? 0)),
        assertDelta("alloc_err", `${pop.id}/${tier}/在读`, training - (schoolCounts.get(pop.id)?.[tier] ?? 0)),
        assertDelta("alloc_err", `${pop.id}/${tier}/四去向`, military + training + active + idle - workforce, roundoff),
        assertDelta("alloc_err", `${pop.id}/${tier}/负数`, Math.min(0, military, training, active, idle)));
    }
  }
  return err;
}

export function verifyTurn(world: WorldState, open: Balances, journal: Journal): Amounts {
  const close = takeBalances(world);
  const flow: Amounts = {};
  const zoneFlow: Amounts = {};
  const funds: Amounts = {};
  const projects: Amounts = {};
  const liquid: Amounts = {};
  const issued: Amounts = {};
  let people = 0;
  for (const event of journal) {
    if (event.type === "flow") {
      if (event.from_zone !== null) addAmount(zoneFlow, key(event.from_zone, event.good), -event.qty);
      if (event.to_zone !== null) addAmount(zoneFlow, key(event.to_zone, event.good), event.qty);
      if (event.category !== "receipt" && event.category !== "shipment" && event.category !== "transfer" &&
        event.category !== "reserve") {
        addAmount(flow, event.good, event.from_zone === null ? event.qty : -event.qty);
      }
    } else if (event.type === "money") {
      if (world.monetary && (!event.currency || !lookup(world.monetary.currencies, event.currency))) {
        throw new Error("流水币种无效 " + event.reference);
      }
      if (event.payer !== null) addAmount(liquid, world.monetary ? key(event.payer, event.currency!) : event.payer, event.payer_liquid_delta);
      if (event.payee !== null) addAmount(liquid, world.monetary ? key(event.payee, event.currency!) : event.payee, event.payee_liquid_delta);
      if (event.base_delta !== undefined) {
        if (!world.monetary || !event.currency) throw new Error("基础货币发行缺少原币");
        addAmount(issued, event.currency, event.base_delta);
      }
    } else if (event.type === "fund") addAmount(funds, key(event.node, event.fund_type), event.delta);
    else if (event.type === "project") addAmount(projects, event.project, event.delta);
    else people += event.delta;
  }
  // 大人口的开闭账各自求和后相减，允许其数量级上的浮点舍入。
  const populationTolerance = Math.max(QUANTITY_EPSILON, 4 * Number.EPSILON * Math.max(open.population, close.population));
  let verifiedResidual = 0;
  const reconcile: Reconcile = (id, opening, closing, residual) => {
    if (!world.monetary || !verifyMinorLedger(world, journal, id, opening, closing, residual)) return false;
    verifiedResidual = Math.max(verifiedResidual, residual);
    return true;
  };
  const balances = {
    tick: world.tick, flow_err: compareBalances("flow_err", open.flow, close.flow, flow),
    base_cash_err: world.monetary ? compareBalances("base_cash_err", open.cashByCurrency, close.cashByCurrency, issued) :
      balanceDelta("base_cash_err", "全世界", open.baseCash, close.baseCash),
    ...(world.monetary ? Object.fromEntries(orderedKeys(world.monetary.currencies).map(code => ["cash_err/" + code,
      balanceDelta("base_cash_err", code, amount(open.cashByCurrency, code), amount(close.cashByCurrency, code), amount(issued, code))])) : {}),
    ...financialAudit(world),
    fund_err: compareBalances("fund_err", open.funds, close.funds, funds),
    pop_err: assertDelta("pop_err", "全世界", close.population - open.population - people, populationTolerance),
    alloc_err: allocationAudit(world), proj_err: compareBalances("proj_err", open.projects, close.projects, projects),
    actor_cf_err: compareBalances("actor_cf_err", open.liquid, close.liquid, liquid, reconcile),
    zone_flow_err: compareBalances("zone_flow_err", open.zoneFlow, close.zoneFlow, zoneFlow),
  };
  if (world.economy_month !== undefined) {
    for (const actor of orderedValues(world.actors)) {
      for (const id of orderedKeys(actor.public_bonds ?? {})) {
        const debtor = requireEntry(world.actors, id, "国债债务人");
        assertDelta("contract_err", actor.id + "/" + id + "/国债", amount(actor.public_bonds ?? {}, id) -
          amount(debtor.public_debt ?? {}, actor.id));
      }
      for (const id of orderedKeys(actor.public_debt ?? {})) {
        const creditor = requireEntry(world.actors, id, "国债持有人");
        assertDelta("contract_err", actor.id + "/" + id + "/本金", amount(actor.public_debt ?? {}, id) -
          amount(creditor.public_bonds ?? {}, actor.id));
      }
      for (const bucket of ["inventory", "trading_inventory", "isolated_reserves"] as const) {
        const book = actor.inventory_costs?.[bucket];
        if (!book) continue;
        for (const good of orderedKeys(book)) {
          const locSum = orderedKeys(actor.location_inventory_costs ?? {}).reduce((sum, node) =>
            sum + amount(actor.location_inventory_costs?.[node]?.[bucket] ?? {}, good), 0);
          const tol = Math.max(QUANTITY_EPSILON, 16 * Number.EPSILON * Math.max(Math.abs(amount(book, good)), Math.abs(locSum)));
          assertDelta("flow_err", `${actor.id}/${bucket}/${good}/地点成本`, locSum - amount(book, good), tol);
        }
      }
    }
    const residuals = { base_cash_float_residual: balances.base_cash_err, flow_float_residual: balances.flow_err,
      net_fin_float_residual: balances.net_fin_err };
    const report: Amounts = { ...balances, ...residuals,
      ...(verifiedResidual > 0 && { actor_cf_minor_verified_residual: verifiedResidual }) };
    for (const metric of ["base_cash_err", "flow_err", "net_fin_err"]) report[metric] = 0;
    for (const [key, value] of Object.entries(balances)) if (key !== "tick" && value <= QUANTITY_EPSILON) report[key] = 0;
    return report;
  }
  return balances;
}
