import { type WorldState } from "../snapshot.js";
import { type Id, type Actor } from "../domain.js";
import { orderedValues, orderedKeys, amount, QUANTITY_EPSILON, addAmount, economicTick, sumAmounts, operationIndex } from "../state.js";
import { exchange, actorCurrency, currencyScale, quantizeMoney, sameCurrency } from "../monetary.js";
import { type CountryEconomicRegime, type SovereignBond, type CountryFiscalSnapshot } from "./contracts.js";
import { type Journal } from "../ledger.js";
import { plannedBudgetFunding } from "./budget.js";
import { spendableMoney, transferMoney, postPoolAmount } from "../finance.js";
import { householdRiskSurplus } from "../dynamic-capital.js";

function estimateMonthlyInflation(world: WorldState, countryId: Id): number {
  const zones = orderedValues(world.market_zones).filter(z => z.country_id === countryId);
  let sum = 0;
  let count = 0;
  for (const zone of zones) {
    const prev = zone.price_history.at(-2);
    if (!prev) continue;
    for (const goodId of orderedKeys(zone.prices)) {
      const p0 = amount(prev, goodId);
      const p1 = amount(zone.prices, goodId);
      if (p0 > QUANTITY_EPSILON && p1 > QUANTITY_EPSILON) {
        sum += Math.max(-0.5, Math.min(2, p1 / p0 - 1));
        count++;
      }
    }
  }
  return count > 0 ? Math.max(0, sum / count) : 0;
}

function bestHardCurrencyReturn(world: WorldState, baseCurrency: Id | undefined): number {
  const money = world.monetary;
  if (!money || !baseCurrency) return 0;
  const history = money.rate_history?.at(-2);
  let best = 0;
  for (const code of orderedKeys(money.currencies)) {
    if (code === baseCurrency) continue;
    const price = exchange(world, 1, code, baseCurrency);
    const old = history?.[code] && history[baseCurrency] ? history[code]! / history[baseCurrency]! : price;
    if (!price || !old) continue;
    const ret = 0.5 * (price / old - 1);
    if (ret > best) best = ret;
  }
  return best;
}

function registerBond(
  regime: CountryEconomicRegime, treasury: Actor, holder: Actor, amountPaid: number,
  couponRate: number, month: number, termMonths: number, curr: Id,
): SovereignBond {
  const seq = regime.next_bond_seq ?? 1;
  regime.next_bond_seq = seq + 1;
  const bondId = `BOND-${regime.country_id}-${String(seq).padStart(4, "0")}`;
  const bond: SovereignBond = {
    bond_id: bondId, issuer_treasury_id: treasury.id, holder_id: holder.id, currency: curr,
    principal: amountPaid, coupon_rate: couponRate, issued_month: month,
    maturity_month: month + termMonths, overdue_months: 0,
  };
  regime.sovereign_bonds[bondId] = bond;
  addAmount(holder.public_bonds ??= {}, treasury.id, amountPaid);
  addAmount(treasury.public_debt ??= {}, holder.id, amountPaid);
  return bond;
}

/**
 * Fund projected monthly treasury budget deficits via market sovereign bond auctions
 * (commercial banks & surplus capitalist households) followed by authorized central bank monetization.
 * Unsubscribed bonds leave real fiscal shortfalls ("bond strike" / austerity).
 */
export function fundTreasuryDeficits(
  world: WorldState, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal,
  allocationVersion: 1 | 2 = 2,
  quarterStart: number | null = economicTick(world) - (economicTick(world) - 1) % 3,
  sovereignVersion: 1 | 2 | 3 = 3,
): void {
  const regimes = world.state_economy;
  if (!regimes || world.economy_month === undefined) return;
  const month = economicTick(world);

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const tracker = trackers.get(countryId);
    const budget = regime.budget;
    const treasury = world.actors[budget?.treasury_id ?? regime.tax_code.treasury_id];
    if (!treasury || treasury.actor_type !== "organization") continue;

    const bufferMonths = Math.max(1, budget?.target_cash_buffer_months ?? 1);
    const planned = plannedBudgetFunding(world, regime, allocationVersion, bufferMonths);
    const deficit = Math.max(0, planned - spendableMoney(treasury, world));
    if (deficit <= QUANTITY_EPSILON) continue;

    const curr = actorCurrency(world, treasury);
    const scale = currencyScale(world, curr);
    const debtCeiling = budget?.debt_ceiling ?? 0;
    const currentDebt = orderedValues(regime.sovereign_bonds).reduce((s, b) => s + b.principal, 0);
    const room = Math.max(0, debtCeiling - currentDebt);
    const toIssue = quantizeMoney(world, curr, Math.min(deficit, room), "floor").qty;
    if (tracker && sovereignVersion === 3 && deficit > room) {
      // 不足最小记账单位的余额原本就无法发行，不能归入债限或流拍。
      const demand = quantizeMoney(world, curr, deficit, "floor").qty;
      const blocked = quantizeMoney(world, curr, demand - toIssue, "round").qty;
      if (blocked > QUANTITY_EPSILON) tracker.bonds_ceiling_blocked = blocked;
    }
    if (toIssue <= QUANTITY_EPSILON) {
      if (tracker && sovereignVersion !== 3) tracker.bonds_unsubscribed += deficit;
      continue;
    }

    const cb = regime.central_bank;
    const inflation = estimateMonthlyInflation(world, countryId);
    const recentDefault = regime.sovereign_default_month !== undefined && month - regime.sovereign_default_month <= 6;
    const debtRatio = debtCeiling > QUANTITY_EPSILON ? currentDebt / debtCeiling : 1;
    const couponRate = Math.min(0.08, Math.max(0.002, cb.policy_rate + 0.002 + 0.004 * debtRatio));
    const wealthTaxDrag = regime.tax_code.wealth_tax_rate ?? 0;
    const defaultPenalty = recentDefault ? 0.10 : 0;
    const realReturn = couponRate - inflation - wealthTaxDrag - defaultPenalty;
    const banFx = Boolean(regime.regulation.ban_portfolio_exchange);
    const fxAlt = banFx ? 0 : bestHardCurrencyReturn(world, treasury.currency);

    let remaining = toIssue;
    let marketSold = 0;

    // 1. Commercial bank subscriptions from excess vault cash (banks strike if sovereign recently defaulted or real return collapses)
    if (!recentDefault && realReturn > -0.005) {
      for (const actor of orderedValues(world.actors)) {
        if (remaining <= QUANTITY_EPSILON) break;
        if (actor.actor_type !== "credit_pool" || actor.country_id !== countryId || actor.liquidity_suspended) continue;
        if (!sameCurrency(world, actor, treasury)) continue;
        const deposits = sumAmounts(actor.deposits_in);
        const requiredCash = deposits * Math.max(actor.reserve_ratio, cb.min_reserve_ratio, 0.10) * 1.15;
        const excessCash = Math.max(0, actor.cash - requiredCash);
        const existingGov = amount(actor.public_bonds ?? {}, treasury.id);
        const exposureCap = Math.max(0, actor.capital_equity * 2 - existingGov);
        const maxSub = Math.min(remaining, excessCash * 0.6, exposureCap);
        const sub = quantizeMoney(world, curr, maxSub, "floor").qty;
        if (sub <= QUANTITY_EPSILON) continue;
        const seqPreview = regime.next_bond_seq ?? 1;
        const ref = `BOND-${countryId}-${String(seqPreview).padStart(4, "0")}`;
        const paid = transferMoney(world, actor, treasury, sub, "bond_purchase", journal, ref);
        if (paid > QUANTITY_EPSILON) {
          registerBond(regime, treasury, actor, paid, couponRate, month, 12, curr ?? "");
          remaining = Math.max(0, remaining - paid);
          marketSold += paid;
        }
      }
    }

    // 2. Wealthy capitalist household subscriptions (bond strike when real return <= 0 or hard FX dominates)
    const minPopReturn = Math.max(0.0005, fxAlt * 0.8);
    if (remaining > QUANTITY_EPSILON && realReturn >= minPopReturn) {
      for (const actor of orderedValues(world.actors)) {
        if (remaining <= QUANTITY_EPSILON) break;
        if (actor.actor_type !== "pop" || actor.country_id !== countryId || !sameCurrency(world, actor, treasury)) continue;
        const { surplus } = householdRiskSurplus(world, actor);
        if (surplus <= QUANTITY_EPSILON) continue;
        const maxSub = Math.min(remaining, surplus * 0.35);
        const sub = quantizeMoney(world, curr, maxSub, "floor").qty;
        if (sub <= QUANTITY_EPSILON) continue;
        const seqPreview = regime.next_bond_seq ?? 1;
        const ref = `BOND-${countryId}-${String(seqPreview).padStart(4, "0")}`;
        const paid = transferMoney(world, actor, treasury, sub, "bond_purchase", journal, ref);
        if (paid > QUANTITY_EPSILON) {
          registerBond(regime, treasury, actor, paid, couponRate, month, 12, curr ?? "");
          remaining = Math.max(0, remaining - paid);
          marketSold += paid;
        }
      }
    }

    // 3. Central bank monetization backstop (strictly capped by `monetization_limit_per_quarter`)
    let cbSold = 0;
    if (remaining > QUANTITY_EPSILON && cb.monetization_limit_per_quarter > QUANTITY_EPSILON && world.monetary) {
      const issuer = world.actors[cb.issuer_org_id];
      if (issuer?.actor_type === "organization" && issuer.org_kind === "issuer" && sameCurrency(world, issuer, treasury)) {
        const carried = quarterStart === null ? 0 : (world.period_state?.bond_usage ?? [])
          .reduce((sum, row) => row.issuer === issuer.id && row.month >= quarterStart && row.month <= month ? sum + row.amount : sum, 0);
        const usedThisQuarter = world.op_log
          .filter(op => op.actor_id === issuer.id && op.op_type === "CentralBankBondPurchase" &&
            (quarterStart === null ? op.tick === world.tick :
              Number(op.payload.month) >= quarterStart && Number(op.payload.month) <= month))
          .reduce((sum, op) => sum + Number(op.payload.amount ?? 0), carried);
        const cbRoom = Math.max(0, cb.monetization_limit_per_quarter - usedThisQuarter);
        const buy = quantizeMoney(world, curr, Math.min(remaining, cbRoom), "floor").qty;
        if (buy > QUANTITY_EPSILON) {
          const bond = registerBond(regime, treasury, issuer, buy, couponRate, month, 24, curr ?? "");
          treasury.cash += buy;
          issuer.issued_currency_liability = (issuer.issued_currency_liability ?? 0) + buy;
          const minorUnits = scale ? Math.round(buy * scale) : undefined;
          journal.push({
            type: "money", category: "bond_purchase", payer: null, payee: treasury.id, qty: buy,
            ...(minorUnits !== undefined ? { minor_units: minorUnits } : {}),
            reference: bond.bond_id, currency: treasury.currency!,
            payer_liquid_delta: 0, payee_liquid_delta: buy, base_delta: buy,
          });
          world.op_log.push({
            op_id: `CBBOND/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: issuer.id, mandate_id: null,
            op_type: "CentralBankBondPurchase", summary: "央行在法定额度内购入国债并投放基础货币",
            payload: { country: countryId, month, treasury: treasury.id, bond_id: bond.bond_id, amount: buy },
          });
          remaining = Math.max(0, remaining - buy);
          cbSold += buy;
        }
      }
    }

    if (tracker) {
      tracker.bonds_requested += toIssue;
      tracker.bonds_sold_market += marketSold;
      tracker.bonds_sold_cb += cbSold;
      tracker.bonds_unsubscribed += remaining;
    }
    world.op_log.push({
      op_id: `AUCTION/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: treasury.id, mandate_id: null,
      op_type: "SovereignBondAuction", summary: remaining > QUANTITY_EPSILON ? "国债发行未获足额认购" : "国债发行完成",
      payload: {
        country: countryId, month, requested: toIssue, market_sold: marketSold, cb_sold: cbSold,
        unsubscribed: remaining, coupon_rate: couponRate, real_return: realReturn, inflation,
      },
    });
  }
}

/** Pay interest and maturing principal on sovereign bonds; trigger haircut & sovereign-bank doom loop on persistent arrears. */
export function serviceSovereignBonds(
  world: WorldState, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal,
): void {
  const regimes = world.state_economy;
  if (!regimes || world.economy_month === undefined) return;
  const month = economicTick(world);

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const tracker = trackers.get(countryId);
    for (const bond of orderedValues(regime.sovereign_bonds)) {
      if (bond.principal <= QUANTITY_EPSILON || bond.issued_month === month) continue;
      const treasury = world.actors[bond.issuer_treasury_id];
      const holder = world.actors[bond.holder_id];
      if (!treasury || !holder) continue;
      const curr = actorCurrency(world, treasury);
      const interestDue = quantizeMoney(world, curr, bond.principal * bond.coupon_rate, "round").qty;
      const paidInterest = interestDue > 0
        ? transferMoney(world, treasury, holder, interestDue, "bond_interest", journal, bond.bond_id)
        : 0;
      holder.tick_claim_income += paidInterest;
      if (tracker) tracker.spend_debt_interest += paidInterest;

      let principalShort = false;
      if (month >= bond.maturity_month) {
        const due = bond.principal;
        const paidPrincipal = transferMoney(world, treasury, holder, due, "bond_redemption", journal, bond.bond_id);
        if (paidPrincipal > QUANTITY_EPSILON) {
          bond.principal = Math.max(0, bond.principal - paidPrincipal);
          addAmount(holder.public_bonds ??= {}, treasury.id, -paidPrincipal);
          addAmount(treasury.public_debt ??= {}, holder.id, -paidPrincipal);
        }
        principalShort = bond.principal > QUANTITY_EPSILON;
      }

      if (paidInterest + QUANTITY_EPSILON < interestDue || principalShort) {
        bond.overdue_months += 1;
        if (bond.overdue_months >= 2 && bond.principal > QUANTITY_EPSILON) {
          const writeOff = quantizeMoney(world, curr, bond.principal * 0.5, "round").qty || bond.principal;
          const actualCut = Math.min(bond.principal, writeOff);
          bond.principal = Math.max(0, bond.principal - actualCut);
          addAmount(holder.public_bonds ??= {}, treasury.id, -actualCut);
          addAmount(treasury.public_debt ??= {}, holder.id, -actualCut);
          if (holder.actor_type === "credit_pool") postPoolAmount(holder, "capital_equity", -actualCut);
          regime.sovereign_default_month = month;
          bond.overdue_months = 0;
          if (tracker) tracker.sovereign_defaulted += actualCut;
          world.op_log.push({
            op_id: `SOVDEF/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: treasury.id, mandate_id: null,
            op_type: "SovereignDefault", summary: "主权债务违约并减记持债本金",
            payload: { country: countryId, month, bond_id: bond.bond_id, holder: holder.id, written_off: actualCut },
          });
        }
      } else {
        bond.overdue_months = 0;
      }

      if (bond.principal <= QUANTITY_EPSILON) delete regime.sovereign_bonds[bond.bond_id];
    }
  }
}
