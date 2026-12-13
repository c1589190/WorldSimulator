import type { Actor, Amounts, Id } from "./domain.js";
import { liquidMoney, poolLoans } from "./finance.js";
import type { Journal } from "./ledger.js";
import type { SeasonLogistics } from "./logistics.js";
import type { UnitProduction } from "./production.js";
import { exchange } from "./monetary.js";
import { referencePrice } from "./rounds.js";
import type { JsonObject, WorldState } from "./snapshot.js";
import { addAmount, amount, orderedKeys, orderedValues, sumAmounts } from "./state.js";

function inventoryValue(world: WorldState, actor: Actor, stock = actor.inventory, prices = world): number {
  return orderedKeys(stock).reduce((sum, good) => sum + amount(stock, good) *
    referencePrice(prices, actor.market_zone_id, good), 0);
}

export function recordAccounts(
  world: WorldState, opening: WorldState, production: readonly UnitProduction[], journal: Journal, logistics?: SeasonLogistics,
): { readonly units: JsonObject[]; readonly actors: JsonObject[]; readonly sam: Record<Id, Amounts> } {
  const sam: Record<Id, Amounts> = {};
  const transfersByUnit = new Map<Id, number>();
  const moneyByActor = new Map<Id, Amounts>();
  const tradingByActor: Amounts = {};
  for (const sale of logistics?.filledOrders ?? []) addAmount(tradingByActor, sale.seller_id, sale.sale_basis);
  function account(id: Id | null, category: string, qty: number) {
    if (id === null) return;
    const entries = moneyByActor.get(id) ?? {};
    addAmount(entries, category, qty);
    moneyByActor.set(id, entries);
  }

  for (const event of journal) {
    if (event.type !== "money") continue;
    account(event.payer, `${event.category}_out`, event.qty);
    account(event.payee, `${event.category}_in`, event.qty);
    if (event.category === "wage" && event.reference !== null) {
      const unitId = world.claims[event.reference]?.unit_id ?? event.reference;
      transfersByUnit.set(unitId, (transfersByUnit.get(unitId) ?? 0) + event.qty);
    }
    if (event.payer !== null && event.payee !== null) {
      const categoryId = event.currency ? event.category + "/" + event.currency : event.category;
      const category = sam[categoryId] ?? {};
      addAmount(category, JSON.stringify([event.payer, event.payee]), event.qty);
      sam[categoryId] = category;
    }
  }

  const claims = orderedValues(world.claims);
  const funds = orderedValues(world.funds);
  const units = production.map(meta => {
    const wageClaims = claims.filter(claim => claim.rule_type === "wage_post_sale" && claim.unit_id === meta.id);
    const operatingResidual = meta.market_output_value - meta.intermediate_value - meta.wages_accrued - meta.depreciation;
    const selfEmployed = world.actors[meta.operator]?.actor_type === "pop";
    return {
      ...(world.monetary ? { currency: world.actors[meta.operator]!.currency!, constant_price_currency: world.monetary.reference_currency } : {}),
      tick: world.tick, unit_id: meta.id, operator_id: meta.operator, market_zone_id: meta.zone,
      ...(world.economy_month === undefined ? {} : { month: world.economy_month }),
      actual_scale: meta.scale, installed_scale: meta.installed_scale, bottleneck: meta.bottleneck,
      output_qty: meta.outputs, output_current_price: meta.market_output_value, output_constant_price: meta.constant_price_output,
      intermediate_inputs: meta.intermediate_value, gross_value_added: meta.market_output_value - meta.intermediate_value,
      wages_accrued: meta.wages_accrued, wages_paid: transfersByUnit.get(meta.id) ?? 0,
      wage_arrears_paid: wageClaims.reduce((sum, claim) => sum + claim.last_arrears_paid, 0),
      wage_new_arrears: wageClaims.reduce((sum, claim) => sum + claim.last_new_arrears, 0),
      depreciation: meta.depreciation, mixed_income: selfEmployed ? operatingResidual : 0,
      ...(meta.historical_input_cost === undefined ? {} : { historical_input_cost: meta.historical_input_cost }),
      net_operating_surplus: selfEmployed ? 0 : operatingResidual,
    };
  });

  const priorRates = new Map<Id, number>(Object.entries(opening.period_state?.reporting_rates ?? {}));
  if (world.monetary) for (const row of opening.sna_actor_logs) {
    if (typeof row.actor_id === "string" && row.tick === opening.tick && typeof row.reporting_rate === "number") {
      priorRates.set(row.actor_id, row.reporting_rate);
    }
  }
  const inTransitCostByOwner = new Map<Id, number>();
  for (const link of orderedValues(world.transport_links)) {
    for (const batch of link.in_transit) {
      if (batch.status !== "in_transit" && batch.status !== "stranded") continue;
      const cost = batch.acquisition_cost ?? batch.qty * referencePrice(world, batch.target_zone, batch.good_id);
      inTransitCostByOwner.set(batch.owner_id, (inTransitCostByOwner.get(batch.owner_id) ?? 0) + cost);
    }
  }
  const actors: JsonObject[] = orderedValues(world.actors).map(actor => {
    const original = opening.actors[actor.id];
    const stocks = { ...actor.inventory };
    for (const [good, qty] of Object.entries(actor.trading_inventory ?? {})) addAmount(stocks, good, qty);
    for (const good of orderedKeys(actor.isolated_reserves)) addAmount(stocks, good, amount(actor.isolated_reserves, good));
    const openingStocks = { ...original?.inventory };
    for (const [good, qty] of Object.entries(original?.trading_inventory ?? {})) addAmount(openingStocks, good, qty);
    for (const good of orderedKeys(original?.isolated_reserves ?? {})) {
      addAmount(openingStocks, good, amount(original!.isolated_reserves, good));
    }
    for (const byNode of Object.values(actor.unit_supply_stock ?? {})) for (const stock of Object.values(byNode)) {
      for (const [good, qty] of Object.entries(stock.quantities)) addAmount(stocks, good, qty);
    }
    for (const byNode of Object.values(original?.unit_supply_stock ?? {})) for (const stock of Object.values(byNode)) {
      for (const [good, qty] of Object.entries(stock.quantities)) addAmount(openingStocks, good, qty);
    }
    const openingValue = original ? inventoryValue(world, original, openingStocks, opening) : 0;
    const closingAtOpening = orderedKeys(stocks).reduce((sum, good) => sum +
      amount(stocks, good) * referencePrice(opening, original?.market_zone_id ?? actor.market_zone_id, good), 0);
    const closingValue = inventoryValue(world, actor, stocks);
    const fundValue = funds.filter(fund => fund.owner_id === actor.id)
      .reduce((sum, fund) => sum + fund.capacity * fund.valuation_per_unit, 0);
    const loanAssets = actor.actor_type === "credit_pool" ? poolLoans(actor) : 0;
    const depositLiabilities = actor.actor_type === "credit_pool" ? sumAmounts(actor.deposits_in) : 0;
    const valueOfClaim = (asset: Id, qty: number) => asset === "money" ? qty :
      qty * referencePrice(world, actor.market_zone_id, asset);
    const receivables = claims.filter(claim => claim.payee_id === actor.id)
      .reduce((sum, claim) => sum + valueOfClaim(claim.asset, claim.arrears), 0);
    const payables = claims.filter(claim => claim.payer_id === actor.id)
      .reduce((sum, claim) => sum + valueOfClaim(claim.asset, claim.arrears), 0);
    const publicBonds = sumAmounts(actor.public_bonds ?? {});
    const publicDebt = sumAmounts(actor.public_debt ?? {});
    const issued = actor.issued_currency_liability ?? 0;
    const foreignCashInNative = world.monetary && actor.currency && actor.cash_by_currency
      ? orderedKeys(actor.cash_by_currency).reduce((sum, code) =>
          sum + (exchange(world, amount(actor.cash_by_currency!, code), code, actor.currency!) ?? 0), 0)
      : 0;
    const netWorth = liquidMoney(actor) + foreignCashInNative + closingValue + loanAssets + fundValue + receivables + publicBonds -
      sumAmounts(actor.loans) - depositLiabilities - payables - publicDebt - issued;
    const reference = world.monetary?.reporting_currency ?? world.monetary?.reference_currency;
    const rate = reference && actor.currency ? exchange(world, 1, actor.currency, reference) : undefined;
    const oldRate = reference && actor.currency ? (priorRates.get(actor.id) ?? exchange(opening, 1, actor.currency, reference)) : undefined;
    const openingForeignCash = world.monetary && actor.currency && original?.cash_by_currency
      ? orderedKeys(original.cash_by_currency).reduce((sum, code) =>
          sum + (exchange(opening, amount(original.cash_by_currency!, code), code, actor.currency!) ?? 0), 0)
      : 0;
    const hasForeignCash = Boolean(actor.cash_by_currency && orderedKeys(actor.cash_by_currency).length > 0);
    return {
      ...(reference ? { currency: actor.currency!, reporting_currency: reference, reporting_rate: rate ?? null,
        reporting_cash: rate === undefined ? null : (actor.cash + foreignCashInNative) * rate,
        reporting_net_worth: rate === undefined ? null : netWorth * rate,
        opening_cash_fx_revaluation: rate === undefined || oldRate === undefined ? null : ((original?.cash ?? 0) + openingForeignCash) * (rate - oldRate) } : {}),
      ...(hasForeignCash ? { cash_by_currency: actor.cash_by_currency } : {}),
      tick: world.tick, actor_id: actor.id, country_id: actor.country_id, actor_type: actor.actor_type,
      ...(world.economy_month === undefined ? {} : { month: world.economy_month, public_bonds: publicBonds, public_debt: publicDebt,
        issued_currency_liability: issued, inventory_cost_of_sales: amount(tradingByActor, actor.id) }),
      opening_liquid: original ? liquidMoney(original) : 0, closing_liquid: liquidMoney(actor),
      cash: actor.cash, deposits: sumAmounts(actor.deposits), loans_payable: sumAmounts(actor.loans),
      loans_receivable: loanAssets, deposits_payable: depositLiabilities,
      inventory_qty: stocks, inventory_value: closingValue, inventory_volume_change: closingAtOpening - openingValue,
      ...(world.economy_month === undefined ? {} : (() => {
        let onHandCost = Object.values(actor.inventory_costs ?? {}).reduce((total, book) => total + sumAmounts(book), 0);
        const inTransitCost = inTransitCostByOwner.get(actor.id) ?? 0;
        const byLocation: Amounts = {};
        for (const [node, buckets] of Object.entries(actor.location_inventory_costs ?? {})) {
          const total = Object.values(buckets).reduce((sum, book) => sum + sumAmounts(book ?? {}), 0);
          if (total > 0) byLocation[node] = total;
        }
        for (const stores of Object.values(actor.unit_supply_stock ?? {})) for (const [node, stock] of Object.entries(stores)) {
          const total = sumAmounts(stock.costs);
          onHandCost += total;
          if (total > 0) addAmount(byLocation, node, total);
        }
        return {
          inventory_cost: onHandCost,
          in_transit_inventory_cost: inTransitCost,
          total_inventory_cost: onHandCost + inTransitCost,
          inventory_cost_by_location: byLocation,
        };
      })()),
      inventory_revaluation: closingValue - closingAtOpening, fund_value: fundValue, claim_receivables: receivables,
      claim_payables: payables, net_worth: netWorth, claim_income: actor.tick_claim_income,
      operating_income: actor.tick_operating_income, wage_income: actor.tick_wage_income,
      cash_flows: moneyByActor.get(actor.id) ?? {},
      arrears_settled_in: claims.filter(claim => claim.payee_id === actor.id)
        .reduce((sum, claim) => sum + valueOfClaim(claim.asset, claim.last_arrears_paid), 0),
      arrears_settled_out: claims.filter(claim => claim.payer_id === actor.id)
        .reduce((sum, claim) => sum + valueOfClaim(claim.asset, claim.last_arrears_paid), 0),
    };
  });
  world.sna_unit_logs.push(...units);
  world.sna_actor_logs.push(...actors);
  world.sam_snapshots.push(sam);
  return { units, actors, sam };
}
