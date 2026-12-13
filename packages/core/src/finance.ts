import { operationIndex } from "./state.js";
import type { Actor, Amounts, CreditPool, Id, LoanRecord, ResolutionRule } from "./domain.js";
import { moneyEntry, type Journal, type MoneyCategory } from "./ledger.js";
import { acceptedMarketCurrencies, marketUnitCurrency, resolveMarketDecree } from "./market-decree.js";
import { actorCurrency, allocateMinorUnits, currencyScale, exchange, quantizeMoney, sameCurrency } from "./monetary.js";
import type { EconomyPolicies } from "./policies.js";
import { compareIds, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { provideLolrLiquidity, type CountryFiscalSnapshot } from "./state-economy.js";
import {
  addAmount, amount, economicTick, finiteQuantity, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry, setAmount, sumAmounts,
} from "./state.js";

// Neumaier 补偿求和。每次把可表示的高位写回账户，低位随快照传递。
// 只使用该科目自身的流水，绝不以资产负债表的差额回填权益。
export function postPoolAmount(pool: CreditPool, field: "cash" | "capital_equity", delta: number): void {
  const before = pool[field];
  const sum = before + delta;
  const carry = pool.posting_residual;
  if (!carry) {
    pool[field] = sum;
    return;
  }
  const error = Math.abs(before) >= Math.abs(delta) ? (before - sum) + delta : (delta - sum) + before;
  const low = carry[field] + error;
  // 取清库现时，前序入账的负尾差不能变成可见透支。
  const next = field === "cash" && sum === 0 && low < 0 ? 0 : sum + low;
  carry[field] = next === 0 ? 0 : (sum - next) + low;
  pool[field] = next;
}

function postCash(actor: Actor, delta: number): void {
  if (actor.actor_type === "credit_pool") postPoolAmount(actor, "cash", delta);
  else actor.cash += delta;
}

export function liquidMoney(actor: Readonly<Actor>): number {
  return actor.cash + sumAmounts(actor.deposits);
}

export function poolLoans(pool: Readonly<CreditPool>): number {
  return orderedValues(pool.loans_out).reduce((sum, loan) => sum + loan.principal, 0);
}

export function poolGap(pool: Readonly<CreditPool>): number {
  return liquidMoney(pool) + poolLoans(pool) + sumAmounts(pool.public_bonds ?? {}) -
    sumAmounts(pool.deposits_in) - sumAmounts(pool.loans) - sumAmounts(pool.public_debt ?? {}) - pool.capital_equity;
}

export function freeCash(actor: CanonicalWorldSnapshot["actors"][Id]): number {
  return actor.earmarked ? Math.max(0, actor.cash - actor.earmarked.cash) : actor.cash;
}

export function freeDeposit(actor: CanonicalWorldSnapshot["actors"][Id], pool: Id): number {
  const qty = amount(actor.deposits, pool);
  return actor.earmarked ? Math.max(0, qty - amount(actor.earmarked.deposits, pool)) : qty;
}

export function spendableMoney(actor: CanonicalWorldSnapshot["actors"][Id], world?: Pick<CanonicalWorldSnapshot, "actors">): number {
  if (actor.earmarked) {
    return freeCash(actor) + orderedKeys(actor.deposits).reduce((sum, id) => {
      const pool = world?.actors[id];
      return pool?.actor_type === "credit_pool" && pool.liquidity_suspended ? sum : sum + freeDeposit(actor, id);
    }, 0);
  }
  const usableDeposits = world
    ? orderedKeys(actor.deposits).reduce((sum, poolId) => {
        const pool = world.actors[poolId];
        return pool?.actor_type === "credit_pool" && pool.liquidity_suspended ? sum : sum + amount(actor.deposits, poolId);
      }, 0)
    : sumAmounts(actor.deposits);
  if (actor.actor_type !== "credit_pool" || actor.reserve_ratio < 1) return actor.cash + usableDeposits;
  return Math.max(0, actor.cash - sumAmounts(actor.deposits_in)) + usableDeposits;
}

export function cashInCurrency(actor: Readonly<Actor>, currency: Id | undefined): number {
  if (!currency || actor.currency === currency) return actor.cash;
  return amount(actor.cash_by_currency ?? {}, currency);
}

export function addCashInCurrency(actor: Actor, currency: Id | undefined, delta: number): void {
  if (!currency || actor.currency === currency) {
    postCash(actor, delta);
    return;
  }
  const bag = actor.cash_by_currency ??= {};
  const next = amount(bag, currency) + delta;
  if (next <= QUANTITY_EPSILON) {
    delete bag[currency];
    if (!orderedKeys(bag).length) delete actor.cash_by_currency;
  } else {
    setAmount(bag, currency, next);
  }
}

export function spendableMoneyInCurrency(actor: Readonly<Actor>, currency: Id | undefined, world?: Readonly<WorldState>): number {
  if (!currency || actor.currency === currency) return spendableMoney(actor, world);
  return cashInCurrency(actor, currency);
}

export function transferCashInCurrency(
  world: WorldState, payer: Actor, payee: Actor, currency: Id, requested: number,
  category: MoneyCategory, journal?: Journal, reference: Id | null = null,
): number {
  if (!world.monetary || (payer.currency === currency && payee.currency === currency)) {
    return transferMoney(world, payer, payee, requested, category, journal, reference);
  }
  finiteQuantity(requested, "支付量");
  if (payer.id === payee.id || requested === 0) return 0;
  const scale = currencyScale(world, currency);
  const quantizedRequest = quantizeMoney(world, currency, requested, "round");
  const remaining = quantizedRequest.qty;
  if (remaining <= 0) return 0;

  const currentVault = () => payer.actor_type === "credit_pool" && payer.currency === currency && payer.reserve_ratio >= 1
    ? Math.max(0, payer.cash - sumAmounts(payer.deposits_in))
    : payer.currency === currency ? freeCash(payer) : cashInCurrency(payer, currency);
  let vault = currentVault();
  if (vault + QUANTITY_EPSILON < remaining && payer.currency === currency) {
    for (const poolId of orderedKeys(payer.deposits)) {
      if (vault + QUANTITY_EPSILON >= remaining) break;
      const pool = requirePool(world, poolId);
      if (pool.liquidity_suspended || pool.currency !== currency) continue;
      const drawn = withdrawCash(world, payer, pool, remaining - vault, journal, reference ?? pool.id);
      if (drawn > 0) vault = currentVault();
    }
  }
  const rawPaid = Math.min(remaining, vault);
  const actualPaid = scale ? quantizeMoney(world, currency, rawPaid, "floor").qty : rawPaid;
  if (actualPaid <= 0) return 0;

  addCashInCurrency(payer, currency, -actualPaid);
  addCashInCurrency(payee, currency, actualPaid);

  const creditAsEquity = category !== "loan_repayment" && category !== "bond_purchase" &&
    category !== "bond_redemption" && category !== "lolr_advance" && category !== "lolr_repayment";
  if (creditAsEquity) {
    if (payer.actor_type === "credit_pool" && payer.currency === currency) equitize(payer, -actualPaid);
    if (payee.actor_type === "credit_pool" && payee.currency === currency) equitize(payee, actualPaid);
  }
  const minorUnits = scale ? Math.round(actualPaid * scale) : undefined;
  moneyEntry(journal, category, payer.id, payee.id, actualPaid, reference, -actualPaid, actualPaid, currency, minorUnits);
  return actualPaid;
}

export function marketSpendableBudget(world: Readonly<WorldState>, actor: Readonly<Actor>, zoneId: Id): number {
  const zone = requireEntry(world.market_zones, zoneId, "市场区");
  if (!zone.decree) {
    if (!world.monetary) return spendableMoney(actor, world);
    let budget = spendableMoney(actor, world);
    for (const code of Object.keys(actor.foreign_wallets ?? {})) {
      if (world.economy_month !== undefined && actor.invoice_wallets && !actor.invoice_wallets.includes(code)) continue;
      const walletId = actor.foreign_wallets?.[code];
      const wallet = walletId ? world.actors[walletId] : undefined;
      if (wallet) budget += exchange(world, spendableMoney(wallet, world), code, actor.currency!) ?? 0;
    }
    return budget;
  }
  const unitCurr = marketUnitCurrency(zone);
  let total = 0;
  for (const code of acceptedMarketCurrencies(world, zoneId)) {
    const avail = spendableMoneyInCurrency(actor, code, world);
    if (avail <= QUANTITY_EPSILON) continue;
    total += exchange(world, avail, code, unitCurr) ?? 0;
  }
  return total;
}

export function payMarketObligation(
  world: WorldState, payer: Actor, payee: Actor, zoneId: Id, amountInUnitCurrency: number,
  category: MoneyCategory, journal?: Journal, reference: Id | null = null,
): { paidInUnit: number; byCurrency: Amounts } {
  const zone = requireEntry(world.market_zones, zoneId, "市场区");
  const unitCurr = marketUnitCurrency(zone);
  if (!world.monetary) {
    const paid = transferMoney(world, payer, payee, amountInUnitCurrency, category, journal, reference);
    return { paidInUnit: paid, byCurrency: paid > 0 ? { [unitCurr]: paid } : {} };
  }
  let remainingInUnit = Math.max(0, amountInUnitCurrency);
  let paidInUnit = 0;
  const byCurrency: Amounts = {};
  for (const curr of acceptedMarketCurrencies(world, zoneId)) {
    if (remainingInUnit <= QUANTITY_EPSILON) break;
    const dueInCurr = exchange(world, remainingInUnit, unitCurr, curr);
    if (dueInCurr === undefined || dueInCurr <= QUANTITY_EPSILON) continue;
    const availInCurr = spendableMoneyInCurrency(payer, curr, world);
    if (availInCurr <= QUANTITY_EPSILON) continue;
    const paidInCurr = transferCashInCurrency(world, payer, payee, curr, Math.min(dueInCurr, availInCurr), category, journal, reference);
    if (paidInCurr <= QUANTITY_EPSILON) continue;
    addAmount(byCurrency, curr, paidInCurr);
    const equiv = exchange(world, paidInCurr, curr, unitCurr) ?? 0;
    paidInUnit += equiv;
    remainingInUnit = Math.max(0, remainingInUnit - equiv);
  }
  return { paidInUnit, byCurrency };
}

export function requirePool(world: WorldState, id: Id): CreditPool {
  const pool = requireEntry(world.actors, id, "信用池");
  if (pool.actor_type !== "credit_pool") throw new Error(`${id} 不是信用池`);
  return pool;
}

export function changeDeposit(pool: CreditPool, actor: Actor, delta: number): void {
  addAmount(actor.deposits, pool.id, delta);
  addAmount(pool.deposits_in, actor.id, delta);
}

function equitize(actor: Actor, delta: number): void {
  if (actor.actor_type === "credit_pool") postPoolAmount(actor, "capital_equity", delta);
}

export function transferMoney(
  world: WorldState, payer: Actor, payee: Actor, requested: number,
  category: MoneyCategory, journal?: Journal, reference: Id | null = null,
): number {
  finiteQuantity(requested, "支付量");
  if (payer.id === payee.id || requested === 0) return 0;
  if (!sameCurrency(world, payer, payee)) throw new Error("该支付需要同币账户或显式换汇");
  const curr = actorCurrency(world, payer);
  const scale = currencyScale(world, curr);
  const creditAsEquity = category !== "loan_repayment" && category !== "bond_purchase" &&
    category !== "bond_redemption" && category !== "lolr_advance" && category !== "lolr_repayment";
  const quantizedRequest = quantizeMoney(world, curr, requested, "round");
  let remaining = quantizedRequest.qty;
  if (remaining <= 0) return 0;
  const vaultCash = Math.max(0, payer.actor_type === "credit_pool" && payer.reserve_ratio >= 1
    ? payer.cash - sumAmounts(payer.deposits_in)
    : freeCash(payer));
  const internalAvail = payee.actor_type === "credit_pool" ? Math.max(0, freeDeposit(payer, payee.id)) : 0;
  let externalDeposits = 0;
  for (const poolId of orderedKeys(payer.deposits)) {
    const pool = requirePool(world, poolId);
    if (pool.liquidity_suspended && payee.id !== pool.id) continue;
    if (payee.actor_type === "credit_pool" && poolId === payee.id) continue;
    externalDeposits += Math.max(0, freeDeposit(payer, poolId));
  }
  const totalAvail = internalAvail + vaultCash + externalDeposits;
  if (scale && totalAvail + QUANTITY_EPSILON < remaining) {
    remaining = quantizeMoney(world, curr, totalAvail, "floor").qty;
    if (remaining <= 0) return 0;
  }
  let paid = 0;
  let internal = 0;
  if (payee.actor_type === "credit_pool") {
    internal = Math.min(remaining, internalAvail);
    if (internal > 0) {
      changeDeposit(payee, payer, -internal);
      remaining -= internal;
      paid += internal;
    }
  }
  const cash = Math.min(remaining, vaultCash);
  if (cash > 0) {
    postCash(payer, -cash);
    postCash(payee, cash);
    remaining -= cash;
    paid += cash;
  }
  let externalPaid = 0;
  for (const poolId of orderedKeys(payer.deposits)) {
    if (remaining <= QUANTITY_EPSILON) break;
    const pool = requirePool(world, poolId);
    if (pool.liquidity_suspended && payee.id !== pool.id) continue;
    const deposit = Math.min(remaining, Math.max(0, freeDeposit(payer, poolId)));
    if (deposit <= 0) continue;
    changeDeposit(pool, payer, -deposit);
    if (payee.id !== pool.id) changeDeposit(pool, payee, deposit);
    remaining -= deposit;
    externalPaid += deposit;
  }
  const actualPaid = internal + cash + externalPaid;
  const minorUnits = scale ? Math.round(actualPaid * scale) : undefined;
  const payeeDelta = actualPaid - internal;

  if (creditAsEquity) equitize(payer, -actualPaid);
  if (creditAsEquity) equitize(payee, actualPaid);
  moneyEntry(journal, category, payer.id, payee.id, actualPaid, reference, -actualPaid, payeeDelta, curr, minorUnits);
  return actualPaid;
}

export function depositCash(actor: Actor, pool: CreditPool, requested: number, journal?: Journal, world?: WorldState): number {
  finiteQuantity(requested, "存款量");
  if (actor.id === pool.id || pool.liquidity_suspended) return 0;
  if ((actor.currency || pool.currency) && actor.currency !== pool.currency) throw new Error("仅支持本币存款");
  const cash = actor.actor_type === "credit_pool" && actor.reserve_ratio >= 1
    ? Math.max(0, actor.cash - sumAmounts(actor.deposits_in))
    : freeCash(actor);
  const raw = Math.min(requested, Math.max(0, cash));
  const quantized = world ? quantizeMoney(world, actorCurrency(world, actor), raw, "floor") : { qty: raw };
  const qty = Math.min(quantized.qty, Math.max(0, cash));
  if (qty <= 0) return 0;
  postCash(actor, -qty);
  postCash(pool, qty);
  changeDeposit(pool, actor, qty);
  moneyEntry(journal, "deposit_placement", actor.id, pool.id, qty, pool.id, 0, qty, actor.currency, quantized.minor_units);
  return qty;
}

export function withdrawCash(
  world: WorldState, actor: Actor, pool: CreditPool, requested: number, journal?: Journal, reference: Id = pool.id,
): number {
  finiteQuantity(requested, "提现量");
  if (actor.id === pool.id || requested <= 0) return 0;
  if (!sameCurrency(world, actor, pool)) throw new Error("仅支持本币提现");
  const held = freeDeposit(actor, pool.id);
  const raw = Math.min(requested, held, Math.max(0, pool.cash));
  const curr = actorCurrency(world, actor);
  const quantized = quantizeMoney(world, curr, raw, "floor");
  const qty = Math.min(quantized.qty, held, Math.max(0, pool.cash));
  if (qty <= 0) return 0;
  postCash(pool, -qty);
  postCash(actor, qty);
  changeDeposit(pool, actor, -qty);
  moneyEntry(journal, "deposit_withdrawal", pool.id, actor.id, qty, reference, -qty, 0, curr, quantized.minor_units);
  return qty;
}

export function syncBorrower(pool: CreditPool, borrower: Actor): void {
  const principal = orderedValues(pool.loans_out)
    .filter(loan => loan.borrower_id === borrower.id)
    .reduce((sum, loan) => sum + loan.principal, 0);
  if (principal === 0) delete borrower.loans[pool.id];
  else setAmount(borrower.loans, pool.id, principal);
}

export interface LoanTerms {
  readonly workingCapital?: boolean;
  readonly interestRate?: number;
  readonly term?: number;
  readonly amortization?: number;
  readonly priority?: number;
  readonly overdueThreshold?: number;
  readonly resolution?: ResolutionRule;
  readonly collateral?: Id;
  readonly liquidateCollateral?: boolean;
  readonly limitedRecourse?: boolean;
  readonly inventoryCollateral?: Id;
  readonly guarantor?: Id;
}

export function lendingCapacity(pool: CreditPool, request: number): number {
  if (pool.liquidity_suspended) return 0;
  const deposits = sumAmounts(pool.deposits_in);
  const vaultHeadroom = Math.max(0, pool.cash - deposits);
  const reserveHeadroom = pool.reserve_ratio === 0 ? request : pool.cash / pool.reserve_ratio - deposits;
  const capitalHeadroom = pool.min_capital_ratio === 0 ? request : pool.capital_equity / pool.min_capital_ratio - poolLoans(pool);
  const capacity = pool.reserve_ratio >= 1 ? vaultHeadroom : Math.min(reserveHeadroom, capitalHeadroom);
  return Math.min(request, Math.max(0, capacity));
}

export function originateLoan(
  world: WorldState, pool: CreditPool, borrower: Actor, request: number, terms: LoanTerms = {}, journal?: Journal,
): LoanRecord | null {
  finiteQuantity(request, "申请贷款额");
  if (borrower.id === pool.id) return null;
  if (!sameCurrency(world, pool, borrower)) throw new Error("仅支持本币贷款");
  const workingCapital = terms.workingCapital ?? false;
  const loan = {
    loan_id: `LN-${pool.id}-${String(pool.next_loan_seq).padStart(4, "0")}`,
    borrower_id: borrower.id,
    principal: 0,
    interest_rate: terms.interestRate ?? pool.base_interest_rate,
    is_working_capital: workingCapital,
    originated_tick: economicTick(world),
    term_ticks: terms.term ?? (workingCapital ? 1 : 4),
    amortization_rate: terms.amortization ?? (workingCapital ? 1 : 0.25),
    priority: terms.priority ?? 1,
    overdue_ticks: 0,
    overdue_threshold: terms.overdueThreshold ?? 2,
    resolution_rule: terms.resolution ?? "bankruptcy_writeoff",
    collateral_fund_id: terms.collateral ?? null,
    ...(terms.liquidateCollateral && { liquidate_collateral: true }),
    ...(terms.limitedRecourse && { limited_recourse: true }),
    ...(terms.inventoryCollateral && { inventory_collateral: terms.inventoryCollateral }),
    guarantor_id: terms.guarantor ?? null,
  } satisfies LoanRecord;
  finiteQuantity(loan.interest_rate, "贷款利率");
  if (!Number.isSafeInteger(pool.next_loan_seq) || pool.next_loan_seq <= 0 || loan.loan_id in pool.loans_out ||
    !Number.isInteger(loan.term_ticks) || loan.term_ticks < 1 ||
    !Number.isInteger(loan.overdue_threshold) || loan.overdue_threshold < 1 ||
    !(loan.amortization_rate > 0 && loan.amortization_rate <= 1)) throw new Error(`贷款条件无效 ${loan.loan_id}`);

  const rawQty = lendingCapacity(pool, request);
  const curr = actorCurrency(world, borrower);
  const quantized = quantizeMoney(world, curr, rawQty, "floor");
  const qty = quantized.qty;
  if (qty <= QUANTITY_EPSILON) return null;
  if (pool.reserve_ratio >= 1) {
    postCash(pool, -qty);
    postCash(borrower, qty);
  } else changeDeposit(pool, borrower, qty);
  loan.principal = qty;
  pool.next_loan_seq++;
  pool.loans_out[loan.loan_id] = loan;
  syncBorrower(pool, borrower);
  moneyEntry(journal, "loan_origination", pool.reserve_ratio >= 1 ? pool.id : null, borrower.id, qty, loan.loan_id, -qty, qty, curr, quantized.minor_units);
  return loan;
}

export function serviceLoans(world: WorldState, journal: Journal): void {
  const pools = orderedValues(world.actors).filter(actor => actor.actor_type === "credit_pool");
  for (const pool of pools) {
    const curr = actorCurrency(world, pool);
    const scale = currencyScale(world, curr);
    let realizedInterest = 0;
    const loans = orderedValues(pool.loans_out).sort((a, b) =>
      a.priority - b.priority || Number(b.is_working_capital) - Number(a.is_working_capital) ||
      a.originated_tick - b.originated_tick || compareIds(a.loan_id, b.loan_id));
    for (const loan of loans) {
      if (loan.inventory_collateral && loan.originated_tick === economicTick(world)) continue;
      const borrower = requireEntry(world.actors, loan.borrower_id, "借款人");
      const fund = loan.limited_recourse && loan.collateral_fund_id ? world.funds[loan.collateral_fund_id] : undefined;
      if (fund?.maturity_month !== undefined && (economicTick(world) <= fund.maturity_month || world.expansion_orders[fund.id])) continue;
      const available = loan.limited_recourse ? fund?.batch_cash ?? 0 : Infinity;
      const interest = quantizeMoney(world, curr, loan.principal * loan.interest_rate, "round").qty;
      const paidInterest = transferMoney(world, borrower, pool, Math.min(interest, available), "loan_interest", journal, loan.loan_id);
      const capitalized = scale ? Math.max(0, Math.round((interest - paidInterest) * scale) / scale) : Math.max(0, interest - paidInterest);
      loan.principal = scale ? Math.round((loan.principal + capitalized) * scale) / scale : loan.principal + capitalized;
      equitize(pool, capitalized);
      equitize(borrower, -capitalized);
      pool.tick_claim_income += paidInterest;
      realizedInterest += paidInterest;
      const rawDue = loan.is_working_capital || economicTick(world) - loan.originated_tick >= loan.term_ticks
        ? loan.principal : loan.principal * loan.amortization_rate;
      const due = quantizeMoney(world, curr, rawDue, "round").qty;
      const paid = transferMoney(world, borrower, pool, Math.min(due, Math.max(0, available - paidInterest)), "loan_repayment", journal, loan.loan_id);
      if (fund?.batch_cash !== undefined) fund.batch_cash = Math.max(0, fund.batch_cash - paidInterest - paid);
      loan.principal = Math.max(0, scale ? Math.round((loan.principal - paid) * scale) / scale : loan.principal - paid);
      loan.overdue_ticks = due - paid > QUANTITY_EPSILON || capitalized > QUANTITY_EPSILON ? loan.overdue_ticks + 1 : 0;
      if (loan.principal <= QUANTITY_EPSILON) delete pool.loans_out[loan.loan_id];
      syncBorrower(pool, borrower);
    }

    const deposits = sumAmounts(pool.deposits_in);
    const rawDistributable = Math.min(deposits * pool.deposit_interest_rate, realizedInterest * 0.65,
      Math.max(0, pool.capital_equity / 2),
      pool.reserve_ratio >= 1 ? Math.max(0, pool.cash - deposits) : Infinity);
    const distributable = quantizeMoney(world, curr, rawDistributable, "floor").qty;
    if (distributable <= 0 || deposits <= 0 || pool.liquidity_suspended) continue;
    const depositorIds = orderedKeys(pool.deposits_in);
    const shares = allocateMinorUnits(world, curr, distributable, depositorIds.map(id => amount(pool.deposits_in, id)));
    for (const [index, id] of depositorIds.entries()) {
      const qty = shares[index]!;
      if (qty <= 0) continue;
      const depositor = requireEntry(world.actors, id, "存款人");
      const minorUnits = scale ? Math.round(qty * scale) : undefined;
      changeDeposit(pool, depositor, qty);
      equitize(pool, -qty);
      depositor.tick_claim_income += qty;
      equitize(depositor, qty);
      moneyEntry(journal, "deposit_interest", null, id, qty, pool.id, -qty, qty, actorCurrency(world, depositor), minorUnits);
    }
  }
}

export function processBankRuns(
  world: WorldState, policies: EconomyPolicies, journal: Journal, trackers?: Map<Id, CountryFiscalSnapshot>, allowNewRun = true,
): void {
  if (world.economy_month === undefined) return;
  const month = economicTick(world);
  for (const pool of orderedValues(world.actors)) {
    if (pool.actor_type !== "credit_pool") continue;
    const deposits = sumAmounts(pool.deposits_in);
    const loans = poolLoans(pool);
    const minCapital = loans * Math.max(pool.min_capital_ratio, 0.04);
    const recentHaircut = pool.last_haircut_month !== undefined && month - pool.last_haircut_month <= 3;

    if (pool.liquidity_suspended) {
      const recoveredCash = deposits * Math.max(pool.reserve_ratio, 0.15);
      const cooledOff = pool.last_haircut_month === undefined || month - pool.last_haircut_month > 1;
      if (cooledOff && pool.capital_equity >= minCapital && pool.cash >= recoveredCash) {
        pool.liquidity_suspended = false;
        world.op_log.push({
          op_id: `BANK/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: pool.id, mandate_id: null,
          op_type: "BankReopened", summary: "银行流动性与资本充足率恢复，解除停兑",
          payload: { pool: pool.id, month, capital_equity: pool.capital_equity, cash: pool.cash, deposits },
        });
      }
      continue;
    }

    if (!allowNewRun || resolveMarketDecree(world, pool.market_zone_id).deposit_insurance || Boolean(policies.deposit_insurance) || deposits <= QUANTITY_EPSILON) continue;
    const insolvent = pool.capital_equity <= QUANTITY_EPSILON;
    const undercapitalized = loans > QUANTITY_EPSILON && pool.capital_equity < minCapital;
    const thinLiquidity = pool.capital_equity < deposits * 0.05 && pool.cash < deposits * Math.max(pool.reserve_ratio, 0.10);
    if (!recentHaircut && !insolvent && !undercapitalized && !thinLiquidity) continue;

    const benchmark = Math.max(minCapital, deposits * 0.05, QUANTITY_EPSILON);
    const shortfall = Math.max(0, 1 - Math.max(0, pool.capital_equity) / benchmark);
    const panicFraction = recentHaircut || insolvent ? 1 : Math.min(1, 0.4 + 0.6 * shortfall);
    const curr = actorCurrency(world, pool);
    const claimants: { actor: Actor; requested: number }[] = [];
    for (const id of orderedKeys(pool.deposits_in)) {
      const actor = world.actors[id];
      if (!actor || actor.id === pool.id) continue;
      if (actor.actor_type === "organization" && (actor.org_kind === "state" || actor.org_kind === "issuer" || actor.org_kind === "fx_reserve")) {
        continue;
      }
      const requested = quantizeMoney(world, curr, amount(pool.deposits_in, id) * panicFraction, "floor").qty;
      if (requested > QUANTITY_EPSILON) claimants.push({ actor, requested });
    }
    const totalRequested = claimants.reduce((sum, item) => sum + item.requested, 0);
    if (totalRequested <= QUANTITY_EPSILON) continue;

    let availableCash = Math.max(0, pool.cash);
    if (availableCash + QUANTITY_EPSILON < totalRequested) {
      const lolr = provideLolrLiquidity(world, pool, totalRequested - availableCash, trackers, journal);
      if (lolr > QUANTITY_EPSILON) availableCash = Math.max(0, pool.cash);
    }
    const exhausted = availableCash + QUANTITY_EPSILON < totalRequested;
    const ref = `RUN/${month}/${pool.id}`;
    const payouts = exhausted
      ? allocateMinorUnits(world, curr, availableCash, claimants.map(item => item.requested))
      : claimants.map(item => item.requested);
    let totalPaid = 0;
    for (const [index, item] of claimants.entries()) {
      totalPaid += withdrawCash(world, item.actor, pool, payouts[index]!, journal, ref);
    }
    if (exhausted) pool.liquidity_suspended = true;
    world.op_log.push({
      op_id: `BANK/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: pool.id, mandate_id: null,
      op_type: "BankRun", summary: exhausted ? "储户挤兑耗尽库现，银行停兑" : "储户集中提现冲击银行库现",
      payload: {
        pool: pool.id, month, panic_fraction: panicFraction, requested: totalRequested, paid: totalPaid,
        suspended: exhausted, capital_equity: pool.capital_equity, remaining_cash: pool.cash,
      },
    });
    if (exhausted) {
      world.op_log.push({
        op_id: `BANK/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: pool.id, mandate_id: null,
        op_type: "BankSuspension", summary: "银行停兑冻结剩余存款并暂停新增信贷",
        payload: { pool: pool.id, month, frozen_deposits: sumAmounts(pool.deposits_in), remaining_cash: pool.cash },
      });
    }
  }
}
