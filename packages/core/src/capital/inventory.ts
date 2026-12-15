import { type WorldState } from "../snapshot.js";
import { type Journal } from "../ledger.js";
import { orderedValues, QUANTITY_EPSILON, addAmount, population, amount } from "../state.js";
import { spendableMoney, transferMoney } from "../finance.js";
import { sameCurrency, exchange } from "../monetary.js";
import { payableQuantity, settlePayments } from "../settlement.js";
import { withdrawInventoryCost, receiveInventory } from "../inventory-accounts.js";
import { inputRetention } from "../rounds.js";

export function distributeBatchIncome(world: WorldState, journal: Journal): void {
  for (const fund of orderedValues(world.funds)) {
    if (!fund.batch_unit_id || !fund.batch_cash || !fund.dividend_fraction || fund.capacity <= 0) continue;
    const operator = world.actors[fund.operator_id]!;
    const owner = world.actors[fund.owner_id]!;
    if (operator.id === owner.id || operator.actor_type === "credit_pool") continue;
    if (orderedValues(world.claims).some(claim => claim.payer_id === operator.id && claim.asset === "money" && claim.arrears > QUANTITY_EPSILON)) continue;
    const budget = Math.min(spendableMoney(operator, world), fund.batch_cash * fund.dividend_fraction);
    if (sameCurrency(world, operator, owner)) owner.tick_claim_income += transferMoney(world, operator, owner, budget,
      "dividend", journal, fund.id);
    else {
      const qty = exchange(world, budget, operator.currency!, owner.currency!);
      if (!qty) continue;
      const line = { category: "dividend" as const, currency: owner.currency!, recipient: owner, perUnit: 1 };
      const fill = payableQuantity(world, operator, [line], qty, budget);
      if (fill.qty > QUANTITY_EPSILON) owner.tick_claim_income += settlePayments(world, operator, [line], fill.qty,
        journal, fund.id).payments[0]?.received ?? 0;
    }
  }
}

export function consumeTradingStock(world: WorldState, journal: Journal): void {
  for (const pop of orderedValues(world.actors)) for (const [good, qty] of Object.entries(pop.trading_inventory ?? {})) {
    const lost = qty * (world.commodities[good]?.storage_loss ?? 0.01);
    if (lost <= QUANTITY_EPSILON) continue;
    withdrawInventoryCost(world, pop, good, lost, "trading_inventory");
    addAmount(pop.trading_inventory!, good, -lost);
    journal.push({ type: "flow", category: "spoilage", good, from_zone: pop.market_zone_id, to_zone: null, qty: lost,
      reference: pop.id + "/commercial" });
  }
}

export function drawHouseholdStock(world: WorldState, journal: Journal): void {
  const pledged = new Set(orderedValues(world.actors).flatMap(actor => actor.actor_type !== "credit_pool" ? [] :
    Object.values(actor.loans_out).flatMap(loan => loan.inventory_collateral ? [JSON.stringify([loan.borrower_id, loan.inventory_collateral])] : [])));
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "pop") continue;
    for (const [good, perPerson] of Object.entries(actor.l1_per_capita)) {
      if (pledged.has(JSON.stringify([actor.id, good]))) continue;
      const deficit = population(actor) * perPerson + inputRetention(world, actor, good) - amount(actor.inventory, good);
      const qty = Math.min(amount(actor.trading_inventory ?? {}, good), deficit);
      if (qty <= QUANTITY_EPSILON) continue;
      const basis = withdrawInventoryCost(world, actor, good, qty, "trading_inventory");
      addAmount(actor.trading_inventory!, good, -qty);
      receiveInventory(world, actor, good, qty, "inventory", basis);
      journal.push({ type: "flow", category: "transfer", good, from_zone: actor.market_zone_id, to_zone: actor.market_zone_id,
        qty, reference: actor.id + "/own-use" });
    }
  }
}
