import { operationIndex } from "./state.js";
import { effectiveMandates } from "./authority.js";
import { spendableMoney, transferMoney } from "./finance.js";
import type { Actor, Id } from "./domain.js";
import type { Journal } from "./ledger.js";
import type { LogisticsResult } from "./logistics.js";
import { exchange } from "./monetary.js";
import { payableQuantity, settlePayments, type Payment } from "./settlement.js";
import { compareIds, type WorldState } from "./snapshot.js";
import { finiteQuantity, requireEntry, QUANTITY_EPSILON } from "./state.js";

export interface PortfolioExchangePolicy {
  readonly actor_id: Id;
  readonly currency: Id;
  readonly claim_id: Id;
  readonly lead_ticks: number;
  readonly reserve_coverage_trigger?: number;
}

interface FundingIntent {
  readonly order: PortfolioExchangePolicy;
  readonly payer: Actor;
  readonly wallet: Actor;
  readonly mandate: Id;
  readonly reserve: Id | undefined;
  readonly due: number;
  readonly requested: number;
}

function collectIntents(world: WorldState, orders: readonly PortfolioExchangePolicy[]): FundingIntent[] {
  const seen = new Set<string>();
  const intents: FundingIntent[] = [];
  const ordered = orders.map(order => {
    const claim = requireEntry(world.claims, order.claim_id, "账面外币应付");
    const due = requireEntry(world.mandates, claim.mandate_id ?? "", "外币应付款期限").starts_at_tick;
    finiteQuantity(claim.arrears, "拟支付外币金额");
    if (order.reserve_coverage_trigger !== undefined) finiteQuantity(order.reserve_coverage_trigger, "外储覆盖触发比");
    if (!Number.isSafeInteger(due) || due < 1 ||
      !Number.isSafeInteger(order.lead_ticks) || order.lead_ticks < 0 || claim.rule_type !== "foreign_payable") {
      throw new Error("购汇期限或应付款类型无效");
    }
    return { order, claim, due };
  }).sort((a, b) => a.due - b.due || compareIds(a.order.actor_id, b.order.actor_id) ||
    compareIds(a.order.currency, b.order.currency));
  for (const { order, claim, due } of ordered) {
    const key = JSON.stringify([order.actor_id, order.currency]);
    if (seen.has(key)) throw new Error("重复外币资金目标 " + key);
    seen.add(key);
    if (world.tick < due - order.lead_ticks || !claim.active || claim.arrears <= QUANTITY_EPSILON) continue;
    const payer = requireEntry(world.actors, order.actor_id, "购汇资金持有人");
    const permit = effectiveMandates(world, "portfolio_exchange", payer.id).find(row =>
      row.principal_id === payer.id && row.agent_id === payer.id);
    if (!permit) continue;
    const walletId = payer.foreign_wallets?.[order.currency];
    const wallet = walletId ? requireEntry(world.actors, walletId, "外币子账户") : undefined;
    if (!wallet || wallet.id !== claim.payer_id) throw new Error("购汇须使用已登记的外币子账户 " + key);
    const money = world.monetary!;
    const reserve = money.channels ? money.channels.find(channel =>
      channel.from === payer.currency && channel.to === wallet.currency)?.pay_account : money.reserves[order.currency];
    const requested = Math.max(0, claim.arrears - spendableMoney(wallet));
    if (requested > QUANTITY_EPSILON) intents.push({ order, payer, wallet, mandate: permit.id, reserve, due, requested });
  }
  return intents;
}

export interface FxMarketPolicy {
  readonly regime: "floating" | "fixed" | "managed";
  readonly regimes_by_currency?: Readonly<Record<Id, "floating" | "fixed" | "managed">>;
  readonly upper_rates?: Readonly<Record<Id, number>>;
  readonly lower_rates?: Readonly<Record<Id, number>>;
  readonly adjustment?: number;
  readonly reporting_currency?: Id;
  readonly interventions?: readonly { mandate_id: Id; asset_account: Id; amount: number; operation: "supply" | "withdraw" }[];
}

export function applyFxPolicy(world: WorldState, policy: FxMarketPolicy, journal: Journal, firstMonth: boolean): void {
  const money = world.monetary;
  if (!money) throw new Error("汇率制度须使用多币账本");
  if (policy.reporting_currency !== undefined) {
    requireEntry(money.currencies, policy.reporting_currency, "报表币种");
    money.reporting_currency = policy.reporting_currency;
  }
  if (!firstMonth) return;
  for (const instruction of policy.interventions ?? []) {
    if (policy.regime !== "managed") throw new Error("外汇干预需要管理浮动制度");
    finiteQuantity(instruction.amount, "外汇干预额度");
    const grant = requireEntry(world.mandates, instruction.mandate_id, "外汇干预授权");
    const account = requireEntry(world.actors, instruction.asset_account, "干预资金账户");
    const window = requireEntry(world.actors, grant.target_ref, "外汇清算窗口");
    if (window.actor_type !== "organization" || window.org_kind !== "fx_reserve" || account.id === window.id ||
      account.currency !== window.currency || (!Object.values(money.reserves).includes(window.id) &&
        !money.channels?.some(channel => channel.pay_account === window.id)) || grant.agent_id !== account.id ||
      !effectiveMandates(world, "fx_intervention", window.id).some(active => active.id === grant.id)) throw new Error("干预资金或授权无效");
    const spent = world.op_log.filter(op => op.mandate_id === grant.id && op.op_type === "FXIntervention" && op.tick === world.tick)
      .reduce((sum, op) => sum + Number(op.payload.paid), 0);
    const supplied = instruction.operation === "supply";
    const reference = `FXINTERVENTION/${world.tick}/${operationIndex(world)}`;
    const paid = transferMoney(world, supplied ? account : window, supplied ? window : account,
      Math.min(instruction.amount, Math.max(0, (grant.params.maximum ?? 0) - spent)), "fx", journal, reference);
    world.op_log.push({ op_id: reference, tick: world.tick, actor_id: account.id, mandate_id: grant.id, op_type: "FXIntervention",
      summary: "在既有资金与权限内调配外汇清算库存", payload: { paid, window: window.id, operation: instruction.operation } });
  }
}

export interface FxPressure {
  readonly code: Id;
  readonly demand: number;
  readonly supply: number;
  readonly reserve_id?: Id;
  readonly source_sale?: boolean;
}

export function clearedCurrencySales(market: LogisticsResult): FxPressure[] {
  return (market.settlements ?? []).flatMap(settlement => settlement.payments.flatMap(payment => {
    const first = payment.conversions[0];
    return first ? [{ code: first.from, demand: 0, supply: first.sold, source_sale: true }] : [];
  }));
}

export function exchangePortfolioBalances(
  world: WorldState, orders: readonly PortfolioExchangePolicy[], projected: LogisticsResult, journal: Journal,
): FxPressure[] {

  if (!world.monetary) throw new Error("资产购汇须使用多币账本");
  const intents = collectIntents(world, orders);
  const eligibleDemand = new Map<Id, number>();
  const pressure = new Map<Id, FxPressure>();
  const soldAtWindow = new Map<Id, number>();
  const rememberSupply = (code: Id, qty: number) => {
    soldAtWindow.set(code, (soldAtWindow.get(code) ?? 0) + qty);
  };
  const record = (reserve: Id, code: Id, qty: number) => {
    const current = pressure.get(reserve);
    pressure.set(reserve, { code, reserve_id: reserve, demand: (current?.demand ?? 0) + qty,
      supply: current?.supply ?? spendableMoney(requireEntry(world.actors, reserve, "购汇清算储备")) });
  };
  for (const settlement of projected.settlements ?? []) for (const payment of settlement.payments) {
    const leg = payment.conversions.at(-1);
    if (!leg) continue;
    const reserve = world.monetary.channels ? world.monetary.channels.find(channel =>
      channel.from === leg.from && channel.to === leg.to)?.pay_account : world.monetary.reserves[leg.to];
    if (!reserve) continue;
    eligibleDemand.set(reserve, (eligibleDemand.get(reserve) ?? 0) + leg.bought);
    record(reserve, leg.to, leg.bought);
  }
  const observedReserve = new Map<Id, number>();
  const sourceBudgets = new Map<Id, number>();
  const fundedIntents = new Map<FundingIntent, number>();
  for (const intent of intents) {
    if (!intent.reserve) continue;
    const source = intent.payer.currency!;
    const budget = sourceBudgets.get(intent.payer.id) ?? spendableMoney(intent.payer);
    const inForeign = exchange(world, budget, source, intent.order.currency) ?? 0;
    const funded = Math.min(inForeign, intent.requested);
    const bill = exchange(world, funded, intent.order.currency, source) ?? 0;
    sourceBudgets.set(intent.payer.id, Math.max(0, budget - bill));
    fundedIntents.set(intent, funded);
    eligibleDemand.set(intent.reserve, (eligibleDemand.get(intent.reserve) ?? 0) + funded);
    observedReserve.set(intent.reserve, spendableMoney(requireEntry(world.actors, intent.reserve, "购汇清算储备")));
  }
  for (const intent of intents) {
    const { order, payer, wallet, mandate, reserve, due, requested } = intent;
    const demand = reserve ? eligibleDemand.get(reserve) ?? 0 : 0;
    const coverage = demand > 0 && reserve ? observedReserve.get(reserve)! / demand : null;
    if (order.reserve_coverage_trigger !== undefined &&
      (coverage === null || coverage >= order.reserve_coverage_trigger)) continue;

    if (reserve) {
      const funded = fundedIntents.get(intent) ?? 0;
      record(reserve, order.currency, funded);
    }
    const payment: Payment = { recipient: wallet, category: "fx", currency: order.currency, perUnit: 1 };
    const fill = payableQuantity(world, payer, [payment], requested, spendableMoney(payer));
    const id = "FXPORT/" + world.tick + "/" + operationIndex(world);
    const result = fill.qty > 0 ? settlePayments(world, payer, [payment], fill.qty, journal, id) : undefined;
    if (result) rememberSupply(payer.currency!, result.cost);
    world.op_log.push({ op_id: id, tick: world.tick, actor_id: payer.id, mandate_id: mandate,
      op_type: "PortfolioExchange", summary: "外币资金准备与实际交割",
      payload: { wallet: wallet.id, currency: order.currency, due_tick: due, claim: order.claim_id, reserve_coverage: coverage,
        requested, paid: result?.cost ?? 0, received: result?.payments[0]?.received ?? 0, unfilled_reason: fill.reason ?? null } });
  }
  if (world.economy_month === undefined) return [...pressure.values()];
  return [...pressure.values(), ...[...soldAtWindow].map(([code, supply]) => ({ code, demand: 0, supply, source_sale: true }))];
}

/** Requote FX rates from funded bilateral order flow with liquidity-depth smoothing (unbounded in floating regime). */
export function updateFxQuotes(world: WorldState, policy: FxMarketPolicy, pressures: readonly FxPressure[], date: string): void {
  if (policy.regime !== "fixed" && policy.regime !== "floating" && policy.regime !== "managed") throw new Error("外汇制度无效");
  const monthly = world.economy_month !== undefined;
  if (!monthly && policy.regime === "fixed") return;
  const money = world.monetary!;
  const adjustment = policy.regime === "managed" ? policy.adjustment ?? 1 : 1;
  if (!(adjustment > 0 && adjustment <= 1)) throw new Error("汇率调整速度必须在 0 至 1 之间");
  const books = new Map<Id, { demand: number; supply: number; private_sales: number; window_depth: number; windows: Map<Id, number> }>();
  for (const pressure of pressures) {
    const entry = books.get(pressure.code) ?? { demand: 0, supply: 0, private_sales: 0, window_depth: 0, windows: new Map<Id, number>() };
    entry.demand += pressure.demand;
    if (pressure.source_sale) entry.private_sales += pressure.supply;
    else if (pressure.reserve_id) {
      entry.windows.set(pressure.reserve_id, Math.max(entry.windows.get(pressure.reserve_id) ?? 0, pressure.supply));
    } else entry.supply += pressure.supply;
    books.set(pressure.code, entry);
  }
  for (const [code, book] of books) {
    let windowSum = book.supply;
    for (const depth of book.windows.values()) windowSum += depth;
    const reserveId = money.reserves[code];
    if (windowSum <= QUANTITY_EPSILON && reserveId && world.actors[reserveId]) {
      windowSum = spendableMoney(world.actors[reserveId]!);
    }
    book.window_depth = windowSum;
    book.supply = windowSum;
  }
  const mark = new Map<Id, number>();
  for (const [code, book] of books) {
    if (monthly) {
      const effectiveSupply = book.private_sales + Math.min(book.window_depth, Math.max(0, book.demand - book.private_sales));
      book.supply = effectiveSupply;
      const activity = book.demand + book.private_sales;
      if (activity <= QUANTITY_EPSILON) continue;
      const imbalance = book.demand - effectiveSupply;
      const effectiveWindow =
        imbalance < 0 && book.demand <= QUANTITY_EPSILON && book.private_sales > 0
          ? Math.min(book.window_depth, book.private_sales * 1.5)
          : book.window_depth;
      const depth = Math.max(effectiveWindow, 0.35 * (book.demand + effectiveSupply), QUANTITY_EPSILON);
      const z = imbalance / (book.demand + effectiveSupply + depth);
      const g = Math.sign(imbalance) * Math.log1p(Math.abs(imbalance) / (Math.min(book.demand, effectiveSupply) + depth));
      const logDelta = adjustment * (0.18 * z + 0.20 * g);
      mark.set(code, Math.exp(logDelta));
    } else {
      if (book.supply <= QUANTITY_EPSILON || book.demand <= book.supply) continue;
      mark.set(code, (book.demand / book.supply) ** adjustment);
    }
  }
  if (monthly) money.order_book = Object.fromEntries([...books].map(([code, book]) => [
    code, { demand: book.demand, supply: book.supply, private_sales: book.private_sales, thin: !mark.has(code) },
  ]));
  const refRegime = policy.regimes_by_currency?.[money.reference_currency] ?? policy.regime;
  const numeraire = refRegime === "fixed" ? 1 : (mark.get(money.reference_currency) ?? 1);
  let anyNonFixed = false;
  for (const [code, quote] of Object.entries(money.rates)) {
    const currRegime = policy.regimes_by_currency?.[code] ?? policy.regime;
    if (currRegime === "fixed") continue;
    anyNonFixed = true;
    if (code === money.reference_currency) continue;
    if (monthly && !mark.has(code) && numeraire === 1) continue;
    const candidate = quote.rate * (mark.get(code) ?? 1) / numeraire;
    const cap = currRegime === "managed" ? policy.upper_rates?.[code] : undefined;
    const floor = currRegime === "managed" ? policy.lower_rates?.[code] : undefined;
    if ((cap !== undefined && (!(cap > 0) || !Number.isFinite(cap))) ||
      (floor !== undefined && (!(floor > 0) || !Number.isFinite(floor))) || (cap ?? Infinity) < (floor ?? 0)) {
      throw new Error("管理浮动目标区间无效 " + code);
    }
    const next = Math.max(floor ?? 0, Math.min(candidate, cap ?? Infinity));
    if (!(next > 0) || !Number.isFinite(next)) throw new Error("清算窗口报价无效 " + code);
    if (next === quote.rate) continue;
    money.rates[code] = { rate: next, source: "有资换汇订单与柜台流动性",
      effective_date: date, version: "market/" + (world.economy_month ?? world.tick) + "/" + code };
  }
  if (anyNonFixed) money.version = "market-v1";
}
