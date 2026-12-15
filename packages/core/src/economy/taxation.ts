import { type WorldState } from "../snapshot.js";
import { type Id, type Actor } from "../domain.js";
import { type MarketMonthlyReport, resolveMarketDecree, hasMarketDecrees } from "../market-decree.js";
import { economicTick, orderedValues, QUANTITY_EPSILON, orderedKeys, addAmount, amount, lookup, sumAmounts } from "../state.js";
import { type Journal } from "../ledger.js";
import { type CountryFiscalSnapshot } from "./contracts.js";
import { transferMoney, spendableMoneyInCurrency, transferCashInCurrency, spendableMoney } from "../finance.js";
import { exchange, sameCurrency } from "../monetary.js";
import { type SeasonLogistics } from "../logistics.js";
import { type BudgetCoverage } from "./budget.js";
import { withdrawInventoryCost, receiveInventory } from "../inventory-accounts.js";
import { type UnitProduction } from "../production.js";
import { householdRiskSurplus } from "../dynamic-capital.js";
import { referencePrice } from "../rounds.js";

export function initMarketTrackers(world: WorldState): Map<Id, MarketMonthlyReport> {
  const trackers = new Map<Id, MarketMonthlyReport>();
  if (world.economy_month === undefined) return trackers;
  const month = economicTick(world);
  for (const zone of orderedValues(world.market_zones)) {
    const decree = resolveMarketDecree(world, zone.id);
    trackers.set(zone.id, {
      zone_id: zone.id,
      month,
      unit_of_account: decree.unit_of_account,
      governance_status: decree.governance_status,
      assessed_tax: 0,
      collected_tax: 0,
      turnover_by_currency: {},
    });
  }
  return trackers;
}

function collectMarketTax(
  world: WorldState, taxpayer: Actor, zoneId: Id, assessedInUnit: number, ref: Id, journal: Journal,
  marketTrackers: Map<Id, MarketMonthlyReport> | undefined, fiscalTrackers: Map<Id, CountryFiscalSnapshot>,
  taxKind: "sales" | "corporate" | "wealth" | "inventory",
): number {
  if (assessedInUnit <= QUANTITY_EPSILON) return 0;
  const decree = resolveMarketDecree(world, zoneId);
  const fiscal = decree.fiscal_account_id ? world.actors[decree.fiscal_account_id] : undefined;
  if (!fiscal || taxpayer.id === fiscal.id) return 0;

  const mTracker = marketTrackers?.get(zoneId);
  if (mTracker) mTracker.assessed_tax += assessedInUnit;

  const unitCurr = decree.unit_of_account;
  let remainingInUnit = assessedInUnit;
  let paidInUnit = 0;

  if (!world.monetary) {
    paidInUnit = transferMoney(world, taxpayer, fiscal, assessedInUnit, "tax", journal, ref);
  } else {
    for (const taxCurr of decree.tax_currencies) {
      if (remainingInUnit <= QUANTITY_EPSILON) break;
      const dueInTaxCurr = exchange(world, remainingInUnit, unitCurr, taxCurr);
      if (dueInTaxCurr === undefined || dueInTaxCurr <= QUANTITY_EPSILON) continue;
      const avail = spendableMoneyInCurrency(taxpayer, taxCurr, world);
      if (avail <= QUANTITY_EPSILON) continue;
      const paid = transferCashInCurrency(world, taxpayer, fiscal, taxCurr, Math.min(dueInTaxCurr, avail), "tax", journal, ref);
      if (paid <= QUANTITY_EPSILON) continue;
      const equiv = exchange(world, paid, taxCurr, unitCurr) ?? 0;
      paidInUnit += equiv;
      remainingInUnit = Math.max(0, remainingInUnit - equiv);
    }
  }

  if (paidInUnit > QUANTITY_EPSILON) {
    const fiscalCurr = fiscal.currency;
    const fiscalCredit = world.monetary && fiscalCurr && fiscalCurr !== unitCurr
      ? (exchange(world, paidInUnit, unitCurr, fiscalCurr) ?? paidInUnit)
      : paidInUnit;
    fiscal.tick_claim_income += fiscalCredit;
    if (mTracker) mTracker.collected_tax += paidInUnit;
    const fTracker = fiscalTrackers.get(fiscal.country_id);
    if (fTracker) {
      if (taxKind === "sales") fTracker.tax_sales += fiscalCredit;
      else if (taxKind === "corporate") fTracker.tax_corporate += fiscalCredit;
      else if (taxKind === "wealth") fTracker.tax_wealth += fiscalCredit;
      else fTracker.tax_inventory += fiscalCredit;
    }
  }
  return paidInUnit;
}

/** Collect market-stage sales/excise taxes and record actual market spending on standing budget procurements. */
export function settleMarketFiscalEffects(
  world: WorldState, logistics: SeasonLogistics, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal,
  marketTrackers?: Map<Id, MarketMonthlyReport>, termsVersion:1|2 = 2, coverage?:BudgetCoverage[],
): void {
  if (world.economy_month === undefined) return;
  const regimes = world.state_economy ?? {};
  const hasDecrees = hasMarketDecrees(world);
  if (!orderedKeys(regimes).length && !hasDecrees) return;

  for (const [zoneId, amounts] of logistics.turnoverByZoneCurrency) {
    const mTracker = marketTrackers?.get(zoneId);
    if (!mTracker) continue;
    for (const curr of orderedKeys(amounts)) addAmount(mTracker.turnover_by_currency, curr, amount(amounts, curr));
  }

  for (const fill of logistics.filledOrders) {
    const buyer = world.actors[fill.bid.buyer_id];
    if (buyer) {
      if (termsVersion === 2 && fill.bid.purpose.startsWith("budget_")) {
        const budget = regimes[buyer.country_id]?.budget, index = fill.bid.intent_seq;
        const line = budget?.lines[index];
        if (line && budget?.treasury_id === buyer.id) {
          const suffix = budget.budget_id + "/" + index;
          const matches = line.kind === "public_works" ? fill.bid.purpose === "budget_works/"+suffix && line.good_id === fill.bid.good_id :
            line.kind === "procurement" ? fill.bid.purpose.startsWith("budget_procurement/"+suffix+"/") && line.good_id === fill.bid.good_id :
            line.kind === "military_upkeep" && fill.bid.purpose === "budget_military/"+suffix+"/"+fill.bid.good_id;
          if (matches) {
            const account = coverage?.find(row => row.treasury_id === buyer.id && row.month === world.economy_month)?.lines?.[index];
            if (account) account.procurement_paid += fill.paid;
            if (line.kind === "public_works" && line.target_link_id && (line.capacity_gain_per_unit ?? 0) > 0) {
              const link = lookup(world.transport_links,line.target_link_id);
              if (link) link.phys_capacity += fill.paid * line.capacity_gain_per_unit!;
            }
          }
        }
      }
      const bTracker = trackers.get(buyer.country_id);
      if (bTracker) {
        if (fill.bid.purpose.startsWith("budget_procurement/")) bTracker.spend_procurement += fill.paid;
        else if (fill.bid.purpose.startsWith("budget_works/")) bTracker.spend_public_works += fill.paid;
        else if (fill.bid.purpose.startsWith("budget_military/")) bTracker.spend_military += fill.paid;
      }
      // Move delivered reserve-tagged budget procurement into isolated_reserves if arrived locally
      if (!fill.physical && fill.bid.purpose.startsWith("budget_procurement/") && fill.bid.purpose.endsWith("/reserve")) {
        const moveQty = Math.min(fill.qty, amount(buyer.inventory, fill.bid.good_id));
        if (moveQty > QUANTITY_EPSILON) {
          const basis = withdrawInventoryCost(world, buyer, fill.bid.good_id, moveQty, "inventory");
          addAmount(buyer.inventory, fill.bid.good_id, -moveQty);
          receiveInventory(world, buyer, fill.bid.good_id, moveQty, "isolated_reserves", basis);
        }
      }
    }
  }
  for (const sale of logistics.saleReceipts) {
    const seller = world.actors[sale.seller_id];
    if (!seller) continue;
    const good = world.commodities[sale.good_id];
    if (!good) continue;
    const sellerZone = world.market_zones[seller.market_zone_id];
    if (sellerZone?.decree) {
      const rate = sellerZone.decree.tax_code.sales_tax_by_good?.[good.id] ?? sellerZone.decree.tax_code.sales_tax_by_tier?.[good.tier] ?? 0;
      if (rate > 0) {
        collectMarketTax(world, seller, sellerZone.id, sale.seller_received * rate, `SALES/${good.id}`,
          journal, marketTrackers, trackers, "sales");
      }
      continue;
    }
    const regime = regimes[seller.country_id];
    if (!regime) continue;
    const treasury = world.actors[regime.tax_code.treasury_id];
    if (!treasury || seller.id === treasury.id || !sameCurrency(world, seller, treasury)) continue;
    const rate = regime.tax_code.sales_tax_by_good?.[good.id] ?? regime.tax_code.sales_tax_by_tier?.[good.tier] ?? 0;
    if (!(rate > 0)) continue;
    const paid = transferMoney(world, seller, treasury, sale.seller_received * rate, "tax", journal, `SALES/${good.id}`);
    treasury.tick_claim_income += paid;
    const tracker = trackers.get(seller.country_id);
    if (tracker) tracker.tax_sales += paid;
  }
}

/** Collect corporate net-profit tax, excess household wealth tax, and commercial inventory hoarding tax. */
export function collectDirectStateTaxes(
  world: WorldState, production: readonly UnitProduction[], logistics: SeasonLogistics,
  trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal, marketTrackers?: Map<Id, MarketMonthlyReport>,
): void {
  if (world.economy_month === undefined) return;
  const regimes = world.state_economy ?? {};
  const hasDecrees = hasMarketDecrees(world);
  if (!orderedKeys(regimes).length && !hasDecrees) return;

  const revenueByOperator = new Map<Id, number>();
  for (const sale of logistics.saleReceipts) {
    revenueByOperator.set(sale.seller_id, (revenueByOperator.get(sale.seller_id) ?? 0) + sale.seller_received);
  }
  const costByOperator = new Map<Id, number>();
  for (const row of production) {
    costByOperator.set(row.operator, (costByOperator.get(row.operator) ?? 0) +
      (row.historical_input_cost ?? row.intermediate_value) + row.wages_accrued);
  }

  for (const zone of orderedValues(world.market_zones)) {
    const decree = zone.decree;
    if (!decree) continue;
    const corpRate = decree.tax_code.corporate_profit_tax;
    const wealthRate = decree.tax_code.wealth_tax_rate ?? 0;
    const invTaxRate = decree.tax_code.inventory_tax_rate ?? 0;
    const unitCurr = decree.unit_of_account;
    for (const actor of orderedValues(world.actors)) {
      if (actor.market_zone_id !== zone.id) continue;
      if (actor.actor_type === "organization" && corpRate > 0) {
        if (["state", "issuer", "fx_reserve", "foreign_wallet"].includes(actor.org_kind)) continue;
        const grossRev = revenueByOperator.get(actor.id) ??
          (world.monetary && actor.currency && actor.currency !== unitCurr
            ? (exchange(world, actor.tick_operating_income, actor.currency, unitCurr) ?? actor.tick_operating_income)
            : actor.tick_operating_income);
        const netProfit = Math.max(0, grossRev - (costByOperator.get(actor.id) ?? 0));
        if (netProfit > QUANTITY_EPSILON) {
          collectMarketTax(world, actor, zone.id, netProfit * corpRate, `CORP/${actor.id}`,
            journal, marketTrackers, trackers, "corporate");
        }
      } else if (actor.actor_type === "pop") {
        if (wealthRate > 0) {
          const { surplus } = householdRiskSurplus(world, actor);
          if (surplus > QUANTITY_EPSILON) {
            const ownedCapital = orderedValues(world.funds)
              .filter(f => f.owner_id === actor.id && f.capacity > 0)
              .reduce((s, f) => s + f.capacity * f.valuation_per_unit, 0);
            const bondWealth = sumAmounts(actor.public_bonds ?? {});
            const rawNative = Math.min(surplus, (surplus + ownedCapital + bondWealth) * wealthRate);
            const dueInUnit = world.monetary && actor.currency && actor.currency !== unitCurr
              ? (exchange(world, rawNative, actor.currency, unitCurr) ?? rawNative)
              : rawNative;
            collectMarketTax(world, actor, zone.id, dueInUnit, `WEALTH/${actor.id}`,
              journal, marketTrackers, trackers, "wealth");
          }
        }
        if (invTaxRate > 0) {
          for (const goodId of orderedKeys(actor.trading_inventory ?? {})) {
            const val = amount(actor.trading_inventory ?? {}, goodId) * referencePrice(world, zone.id, goodId);
            if (val <= QUANTITY_EPSILON) continue;
            collectMarketTax(world, actor, zone.id, val * invTaxRate, `HOARD/${goodId}`,
              journal, marketTrackers, trackers, "inventory");
          }
        }
      }
    }
  }

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const treasury = world.actors[regime.tax_code.treasury_id];
    const tracker = trackers.get(countryId);
    if (!treasury) continue;

    // 1. Corporate net profit tax
    const corpRate = regime.tax_code.corporate_profit_tax;
    if (corpRate > 0) {
      for (const actor of orderedValues(world.actors)) {
        if (world.market_zones[actor.market_zone_id]?.decree) continue;
        if (actor.country_id !== countryId || actor.actor_type !== "organization" || actor.id === treasury.id) continue;
        if (["state", "issuer", "fx_reserve", "foreign_wallet"].includes(actor.org_kind)) continue;
        if (!sameCurrency(world, actor, treasury)) continue;
        const grossRev = Math.max(revenueByOperator.get(actor.id) ?? 0, actor.tick_operating_income);
        const netProfit = Math.max(0, grossRev - (costByOperator.get(actor.id) ?? 0));
        if (netProfit <= QUANTITY_EPSILON) continue;
        const available = Math.max(0, spendableMoney(actor, world) - (actor.tax_cash_buffer ?? 0));
        const due = Math.min(available, netProfit * corpRate);
        const paid = transferMoney(world, actor, treasury, due, "tax", journal, `CORP/${actor.id}`);
        treasury.tick_claim_income += paid;
        if (tracker) tracker.tax_corporate += paid;
      }
    }

    // 2. Progressive wealth tax on surplus-holding households only
    const wealthRate = regime.tax_code.wealth_tax_rate ?? 0;
    const invTaxRate = regime.tax_code.inventory_tax_rate ?? 0;
    for (const actor of orderedValues(world.actors)) {
      if (world.market_zones[actor.market_zone_id]?.decree) continue;
      if (actor.country_id !== countryId || actor.actor_type !== "pop" || !sameCurrency(world, actor, treasury)) continue;
      if (wealthRate > 0) {
        const { surplus } = householdRiskSurplus(world, actor);
        if (surplus > QUANTITY_EPSILON) {
          const ownedCapital = orderedValues(world.funds)
            .filter(f => f.owner_id === actor.id && f.capacity > 0)
            .reduce((s, f) => s + f.capacity * f.valuation_per_unit, 0);
          const bondWealth = sumAmounts(actor.public_bonds ?? {});
          const taxDue = Math.min(surplus, (surplus + ownedCapital + bondWealth) * wealthRate);
          const paid = transferMoney(world, actor, treasury, taxDue, "tax", journal, `WEALTH/${actor.id}`);
          treasury.tick_claim_income += paid;
          if (tracker) tracker.tax_wealth += paid;
        }
      }
      if (invTaxRate > 0) {
        for (const goodId of orderedKeys(actor.trading_inventory ?? {})) {
          const val = amount(actor.trading_inventory ?? {}, goodId) * referencePrice(world, actor.market_zone_id, goodId);
          if (val <= QUANTITY_EPSILON) continue;
          const paid = transferMoney(world, actor, treasury, val * invTaxRate, "tax", journal, `HOARD/${goodId}`);
          treasury.tick_claim_income += paid;
          if (tracker) tracker.tax_inventory += paid;
        }
      }
    }
  }
}
