import { type WorldState } from "../snapshot.js";
import { type CreditPool, type Id } from "../domain.js";
import { type CountryFiscalSnapshot } from "./contracts.js";
import { type Journal } from "../ledger.js";
import { QUANTITY_EPSILON, economicTick, orderedValues, sumAmounts, amount, addAmount, operationIndex } from "../state.js";
import { bankCentralBankPolicy } from "./policy.js";
import { sameCurrency, actorCurrency, currencyScale, quantizeMoney } from "../monetary.js";
import { postPoolAmount, transferMoney } from "../finance.js";
import { resolveMarketDecree } from "../market-decree.js";

/**
 * Central Bank Lender of Last Resort (LOLR) collateralized discount window advance.
 * Issues base cash to a liquidity-stressed commercial bank backed by performing loans and sovereign bonds.
 */
export function provideLolrLiquidity(
  world: WorldState, pool: CreditPool, shortfallCash: number,
  trackers: Map<Id, CountryFiscalSnapshot> | undefined, journal: Journal,
): number {
  if (world.economy_month === undefined || !world.monetary || shortfallCash <= QUANTITY_EPSILON) return 0;
  const cb = bankCentralBankPolicy(world, pool);
  if (!cb || !cb.discount_window_enabled) return 0;
  const issuer = world.actors[cb.issuer_org_id];
  if (!issuer || issuer.actor_type !== "organization" || issuer.org_kind !== "issuer" || !sameCurrency(world, issuer, pool)) {
    return 0;
  }
  const month = economicTick(world);
  const usedThisMonth = world.op_log
    .filter(op => op.op_type === "CentralBankLolrAdvance" && op.actor_id === issuer.id && Number(op.payload.month) === month)
    .reduce((sum, op) => sum + Number(op.payload.amount ?? 0), 0);
  const monthlyRoom = Math.max(0, cb.lolr_monthly_limit - usedThisMonth);
  const performingLoans = orderedValues(pool.loans_out)
    .filter(loan => loan.overdue_ticks === 0 && loan.principal > QUANTITY_EPSILON)
    .reduce((sum, loan) => sum + loan.principal, 0);
  const govBonds = sumAmounts(pool.public_bonds ?? {});
  const existingLolr = amount(pool.public_debt ?? {}, issuer.id);
  const eligible = (performingLoans + govBonds) * Math.max(0, 1 - cb.lolr_collateral_haircut);
  const collateralRoom = Math.max(0, eligible - existingLolr);
  const curr = actorCurrency(world, pool);
  const scale = currencyScale(world, curr);
  const needed = quantizeMoney(world, curr, shortfallCash, "ceil").qty;
  const maxCap = quantizeMoney(world, curr, Math.min(monthlyRoom, collateralRoom), "floor").qty;
  const advance = Math.min(needed, maxCap);
  if (advance <= QUANTITY_EPSILON) return 0;

  postPoolAmount(pool, "cash", advance);
  issuer.issued_currency_liability = (issuer.issued_currency_liability ?? 0) + advance;
  addAmount(issuer.public_bonds ??= {}, pool.id, advance);
  addAmount(pool.public_debt ??= {}, issuer.id, advance);
  const minorUnits = scale ? Math.round(advance * scale) : undefined;
  const ref = `LOLR/${month}/${pool.id}`;
  journal.push({
    type: "money", category: "lolr_advance", payer: null, payee: pool.id, qty: advance,
    ...(minorUnits !== undefined ? { minor_units: minorUnits } : {}),
    reference: ref, currency: pool.currency!,
    payer_liquid_delta: 0, payee_liquid_delta: advance, base_delta: advance,
  });
  world.op_log.push({
    op_id: `LOLR/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: issuer.id, mandate_id: null,
    op_type: "CentralBankLolrAdvance", summary: "央行贴现窗按合格抵押品向银行发放紧急再贷款",
    payload: { country: pool.country_id, month, pool: pool.id, amount: advance, eligible_collateral: eligible },
  });
  const tracker = trackers?.get(pool.country_id);
  if (tracker) tracker.lolr_issued += advance;
  return advance;
}

/** Service and amortize outstanding Central Bank LOLR discount advances when banks hold excess cash. */
export function serviceLolrAdvances(world: WorldState, journal: Journal): void {
  if (world.economy_month === undefined || !world.monetary) return;
  for (const pool of orderedValues(world.actors)) {
    if (pool.actor_type !== "credit_pool") continue;
    const cb = bankCentralBankPolicy(world, pool);
    if (!cb) continue;
    const issuer = world.actors[cb.issuer_org_id];
    if (!issuer || issuer.actor_type !== "organization" || issuer.org_kind !== "issuer" || !sameCurrency(world, issuer, pool)) continue;
    const owed = amount(pool.public_debt ?? {}, issuer.id);
    if (owed <= QUANTITY_EPSILON) continue;
    const curr = actorCurrency(world, pool);
    const scale = currencyScale(world, curr);
    const interest = quantizeMoney(world, curr, owed * (cb.policy_rate + 0.005), "round").qty;
    if (interest > 0 && pool.cash >= interest) {
      transferMoney(world, pool, issuer, interest, "loan_interest", journal, `LOLRINT/${pool.id}`);
    }
    if (pool.liquidity_suspended) continue;
    const deposits = sumAmounts(pool.deposits_in);
    const minReserve = Math.max(pool.reserve_ratio, resolveMarketDecree(world, pool.market_zone_id).min_reserve_ratio, 0.15);
    const excessCash = Math.max(0, pool.cash - deposits * minReserve);
    const repay = quantizeMoney(world, curr, Math.min(owed, owed * 0.25, excessCash), "floor").qty;
    if (repay <= QUANTITY_EPSILON || repay > (issuer.issued_currency_liability ?? 0)) continue;
    postPoolAmount(pool, "cash", -repay);
    issuer.issued_currency_liability = (issuer.issued_currency_liability ?? 0) - repay;
    addAmount(issuer.public_bonds ??= {}, pool.id, -repay);
    addAmount(pool.public_debt ??= {}, issuer.id, -repay);
    const minorUnits = scale ? Math.round(repay * scale) : undefined;
    journal.push({
      type: "money", category: "lolr_repayment", payer: pool.id, payee: null, qty: repay,
      ...(minorUnits !== undefined ? { minor_units: minorUnits } : {}),
      reference: `LOLRREPAY/${pool.id}`, currency: pool.currency!,
      payer_liquid_delta: -repay, payee_liquid_delta: 0, base_delta: -repay,
    });
  }
}
