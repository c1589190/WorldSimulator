import type { Actor, CreditPool, Id, LoanRecord, ResolutionRule } from "./domain.js";
import { moneyEntry, type Journal, type MoneyCategory } from "./ledger.js";
import { actorCurrency, sameCurrency } from "./monetary.js";
import { compareIds, type WorldState } from "./snapshot.js";
import {
  addAmount, amount, finiteQuantity, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry, setAmount, sumAmounts,
} from "./state.js";

export function liquidMoney(actor: Readonly<Actor>): number {
  return actor.cash + sumAmounts(actor.deposits);
}

export function poolLoans(pool: Readonly<CreditPool>): number {
  return orderedValues(pool.loans_out).reduce((sum, loan) => sum + loan.principal, 0);
}

export function poolGap(pool: Readonly<CreditPool>): number {
  return liquidMoney(pool) + poolLoans(pool) - sumAmounts(pool.deposits_in) - sumAmounts(pool.loans) - pool.capital_equity;
}

export function spendableMoney(actor: Readonly<Actor>): number {
  if (actor.actor_type !== "credit_pool" || actor.reserve_ratio < 1) return liquidMoney(actor);
  return Math.max(0, actor.cash - sumAmounts(actor.deposits_in)) + sumAmounts(actor.deposits);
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
  if (actor.actor_type === "credit_pool") actor.capital_equity += delta;
}

export function transferMoney(
  world: WorldState, payer: Actor, payee: Actor, requested: number,
  category: MoneyCategory, journal?: Journal, reference: Id | null = null,
): number {
  finiteQuantity(requested, "支付量");
  if (payer.id === payee.id || requested === 0) return 0;
  if (!sameCurrency(world, payer, payee)) throw new Error("该支付需要同币账户或显式换汇");
  const creditAsEquity = category !== "loan_repayment";
  let remaining = requested;
  let paid = 0;
  let internal = 0;
  if (payee.actor_type === "credit_pool") {
    internal = Math.min(remaining, amount(payer.deposits, payee.id));
    changeDeposit(payee, payer, -internal);
    remaining -= internal;
    paid += internal;
  }
  const vaultCash = payer.actor_type === "credit_pool" && payer.reserve_ratio >= 1
    ? Math.max(0, payer.cash - sumAmounts(payer.deposits_in))
    : payer.cash;
  const cash = Math.min(remaining, Math.max(0, vaultCash));
  payer.cash -= cash;
  payee.cash += cash;
  remaining -= cash;
  paid += cash;
  for (const poolId of orderedKeys(payer.deposits)) {
    if (remaining <= 0) break;
    const deposit = Math.min(remaining, amount(payer.deposits, poolId));
    if (deposit <= 0) continue;
    const pool = requirePool(world, poolId);
    changeDeposit(pool, payer, -deposit);
    if (payee.id !== pool.id) changeDeposit(pool, payee, deposit);
    remaining -= deposit;
    paid += deposit;
  }

  if (creditAsEquity) equitize(payer, -paid);
  if (creditAsEquity) equitize(payee, paid);
  moneyEntry(journal, category, payer.id, payee.id, paid, reference, -paid, paid - internal, actorCurrency(world, payer));
  return paid;
}

export function depositCash(actor: Actor, pool: CreditPool, requested: number, journal?: Journal): number {
  finiteQuantity(requested, "存款量");
  if (actor.id === pool.id) return 0;
  if ((actor.currency || pool.currency) && actor.currency !== pool.currency) throw new Error("仅支持本币存款");
  const cash = actor.actor_type === "credit_pool" && actor.reserve_ratio >= 1
    ? Math.max(0, actor.cash - sumAmounts(actor.deposits_in))
    : actor.cash;
  const qty = Math.min(requested, Math.max(0, cash));
  actor.cash -= qty;
  pool.cash += qty;
  changeDeposit(pool, actor, qty);
  moneyEntry(journal, "deposit_placement", actor.id, pool.id, qty, pool.id, 0, qty, actor.currency);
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
  readonly guarantor?: Id;
}

export function lendingCapacity(pool: CreditPool, request: number): number {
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
    originated_tick: world.tick,
    term_ticks: terms.term ?? (workingCapital ? 1 : 4),
    amortization_rate: terms.amortization ?? (workingCapital ? 1 : 0.25),
    priority: terms.priority ?? 1,
    overdue_ticks: 0,
    overdue_threshold: terms.overdueThreshold ?? 2,
    resolution_rule: terms.resolution ?? "bankruptcy_writeoff",
    collateral_fund_id: terms.collateral ?? null,
    guarantor_id: terms.guarantor ?? null,
  } satisfies LoanRecord;
  finiteQuantity(loan.interest_rate, "贷款利率");
  if (!Number.isSafeInteger(pool.next_loan_seq) || pool.next_loan_seq <= 0 || loan.loan_id in pool.loans_out ||
    !Number.isInteger(loan.term_ticks) || loan.term_ticks < 1 ||
    !Number.isInteger(loan.overdue_threshold) || loan.overdue_threshold < 1 ||
    !(loan.amortization_rate > 0 && loan.amortization_rate <= 1)) throw new Error(`贷款条件无效 ${loan.loan_id}`);

  const qty = lendingCapacity(pool, request);
  if (qty <= QUANTITY_EPSILON) return null;
  if (pool.reserve_ratio >= 1) {
    pool.cash -= qty;
    borrower.cash += qty;
  } else changeDeposit(pool, borrower, qty);
  loan.principal = qty;
  pool.next_loan_seq++;
  pool.loans_out[loan.loan_id] = loan;
  syncBorrower(pool, borrower);
  moneyEntry(journal, "loan_origination", pool.reserve_ratio >= 1 ? pool.id : null, borrower.id, qty, loan.loan_id, -qty, qty, actorCurrency(world, borrower));
  return loan;
}

export function serviceLoans(world: WorldState, journal: Journal): void {
  const pools = orderedValues(world.actors).filter(actor => actor.actor_type === "credit_pool");
  for (const pool of pools) {
    let realizedInterest = 0;
    const loans = orderedValues(pool.loans_out).sort((a, b) =>
      a.priority - b.priority || Number(b.is_working_capital) - Number(a.is_working_capital) ||
      a.originated_tick - b.originated_tick || compareIds(a.loan_id, b.loan_id));
    for (const loan of loans) {
      const borrower = requireEntry(world.actors, loan.borrower_id, "借款人");
      const interest = loan.principal * loan.interest_rate;
      const paidInterest = transferMoney(world, borrower, pool, interest, "loan_interest", journal, loan.loan_id);
      const capitalized = Math.max(0, interest - paidInterest);
      loan.principal += capitalized;
      pool.capital_equity += capitalized;
      equitize(borrower, -capitalized);
      pool.tick_claim_income += paidInterest;
      realizedInterest += paidInterest;
      const due = loan.is_working_capital || world.tick - loan.originated_tick >= loan.term_ticks
        ? loan.principal : loan.principal * loan.amortization_rate;
      const paid = transferMoney(world, borrower, pool, due, "loan_repayment", journal, loan.loan_id);
      loan.principal -= paid;
      loan.overdue_ticks = due - paid > QUANTITY_EPSILON || capitalized > QUANTITY_EPSILON ? loan.overdue_ticks + 1 : 0;
      if (loan.principal <= 0) delete pool.loans_out[loan.loan_id];
      syncBorrower(pool, borrower);
    }

    const deposits = sumAmounts(pool.deposits_in);
    const distributable = Math.min(deposits * pool.deposit_interest_rate, realizedInterest * 0.65,
      Math.max(0, pool.capital_equity / 2),
      pool.reserve_ratio >= 1 ? Math.max(0, pool.cash - deposits) : Infinity);
    if (distributable <= 0 || deposits <= 0) continue;
    for (const id of orderedKeys(pool.deposits_in)) {
      const depositor = requireEntry(world.actors, id, "存款人");
      const qty = amount(pool.deposits_in, id) / deposits * distributable;
      changeDeposit(pool, depositor, qty);
      pool.capital_equity -= qty;
      depositor.tick_claim_income += qty;
      equitize(depositor, qty);
      moneyEntry(journal, "deposit_interest", null, id, qty, pool.id, -qty, qty, actorCurrency(world, depositor));
    }
  }
}
