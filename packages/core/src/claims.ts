import { effectiveMandates, isEffective } from "./authority.js";
import type { Actor, Claim, Id } from "./domain.js";
import { spendableMoney, transferCashInCurrency, transferMoney } from "./finance.js";
import { receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import type { Journal } from "./ledger.js";
import { exchange, quantizeMoney } from "./monetary.js";
import type { WorldState } from "./snapshot.js";
import { addAmount, amount, comparePriority, lookup, QUANTITY_EPSILON, requireEntry } from "./state.js";

export function newClaim(
  id: Id, payer: Id, payee: Id, rule: string, unit: Id | null = null,
): Claim {
  return {
    id, payer_id: payer, payee_id: payee, unit_id: unit, rule_type: rule, asset: "money", rate_or_amount: 0,
    priority: 1, mandate_id: null, arrears: 0, overdue_ticks: 0, overdue_threshold: 1, accrue_arrears: true,
    resolution_rule: "bankruptcy_writeoff", collateral_fund_id: null, guarantor_id: null, allow_cross_asset: false,
    active: true, terminated_tick: null, termination_reason: null, last_due: 0, last_paid: 0,
    last_arrears_paid: 0, last_current_paid: 0, last_new_arrears: 0,
  };
}

interface ClaimDue {
  readonly claim: Claim;
  readonly accrued: number;
  readonly floor: number;
  readonly agent: Actor | undefined;
  readonly fee: number;
  readonly executable: boolean;
  allocation: number;
}

function assess(world: WorldState, claim: Claim, rawDue: number, available: number): ClaimDue {
  const authority = claim.mandate_id === null ? undefined : lookup(world.mandates, claim.mandate_id);
  const executable = claim.mandate_id === null || (authority !== undefined && isEffective(authority, world.tick));
  const targets = [`pop:${claim.payer_id}`, ...(claim.unit_id ? [claim.unit_id] : [])];
  const authorityPriority = authority?.priority ?? 0;
  const changes = (action: string) => targets.flatMap(target => effectiveMandates(world, action, target))
    .filter(mandate => mandate.priority > authorityPriority);
  let accrued = claim.active ? rawDue : 0;
  if (claim.rule_type === "fixed" || claim.rule_type === "share_output") {
    for (const mandate of changes("rent_reduction")) {
      accrued *= Math.max(0, Math.min(1, mandate.params.rate_multiplier ?? 1));
      accrued = Math.min(accrued, Math.max(0, mandate.params.max_due ?? accrued));
    }
  }
  const floor = claim.asset === "money" ? 0 : changes("l1_floor_veto")
    .reduce((max, mandate) => Math.max(max, mandate.params[`min_${claim.asset}`] ?? 0), 0);
  const agent = authority ? lookup(world.actors, authority.agent_id) : undefined;
  const allocation = executable ? Math.min(accrued + claim.arrears, Math.max(0, available - floor)) : 0;
  return { claim, accrued, floor, agent, fee: authority?.fee_rate ?? 0, executable, allocation };
}

function sendInKind(world: WorldState, payer: Actor, payee: Actor, asset: Id, qty: number, journal: Journal, ref: Id): number {
  if (payer.id === payee.id) return 0;
  const real = Math.min(qty, amount(payer.inventory, asset));
  if (real <= 0) return 0;
  const basis = withdrawInventoryCost(world, payer, asset, real);
  addAmount(payer.inventory, asset, -real);
  receiveInventory(world, payee, asset, real, "inventory", exchange(world, basis, payer.currency!, payee.currency!));
  journal.push({
    type: "flow", category: "transfer", good: asset, from_zone: payer.market_zone_id,
    to_zone: payee.market_zone_id, qty: real, reference: ref,
  });
  return real;
}

function payClaim(world: WorldState, payer: Actor, due: ClaimDue, journal: Journal): void {
  const { claim, accrued, agent, fee } = due;
  if (claim.rule_type === "foreign_payable" && !due.executable) return;
  const payee = requireEntry(world.actors, claim.payee_id, "索取权人");
  const asset = claim.asset;
  const curr = asset === "money" ? (claim.currency ?? payer.currency) : undefined;
  const qAccrued = asset === "money" ? quantizeMoney(world, curr, accrued, "round").qty : accrued;
  const qAlloc = asset === "money" ? quantizeMoney(world, curr, due.allocation, "round").qty : due.allocation;
  const commission = agent && agent.id !== payee.id
    ? (asset === "money" ? quantizeMoney(world, curr, qAlloc * fee, "round").qty : qAlloc * fee) : 0;
  const wage = claim.rule_type === "wage_post_sale" || claim.rule_type === "wage_prepaid";
  const category = wage ? "wage" : claim.rule_type === "tax" ? "tax" :
    claim.rule_type === "fixed" || claim.rule_type === "share_output" ? "property_income" :
    claim.rule_type === "readiness_subsidy" ? "readiness_subsidy" :
    claim.rule_type === "acceptance_payment" ? "procurement" : "claim";
  const nominal = Math.max(0, qAlloc - commission);
  const multiCurr = asset === "money" && world.monetary && curr && (payer.currency !== curr || payee.currency !== curr);
  const net = asset === "money"
    ? (multiCurr
        ? transferCashInCurrency(world, payer, payee, curr, nominal, category, journal, claim.id)
        : transferMoney(world, payer, payee, nominal, category, journal, claim.id))
    : sendInKind(world, payer, payee, asset, nominal, journal, claim.id);
  const paidFee = agent && commission > 0
    ? asset === "money"
      ? (curr && (payer.currency !== curr || agent.currency !== curr)
          ? transferCashInCurrency(world, payer, agent, curr, commission, "wage", journal, claim.id)
          : transferMoney(world, payer, agent, commission, "wage", journal, claim.id))
      : sendInKind(world, payer, agent, asset, commission, journal, claim.id)
    : 0;
  const price = asset === "money" ? 1 :
    world.market_zones[payer.market_zone_id]?.prices[asset] ?? world.commodities[asset]?.base_price ?? 0;
  const payeeCredit = asset === "money" && world.monetary && curr && payee.currency && curr !== payee.currency
    ? (exchange(world, net, curr, payee.currency) ?? net)
    : net * price;
  if (wage) payee.tick_wage_income += payeeCredit;
  else if (claim.rule_type !== "foreign_payable") payee.tick_claim_income += payeeCredit;
  if (agent) {
    const agentCredit = asset === "money" && world.monetary && curr && agent.currency && curr !== agent.currency
      ? (exchange(world, paidFee, curr, agent.currency) ?? paidFee)
      : paidFee * price;
    agent.tick_wage_income += agentCredit;
  }

  let paid = net + paidFee;
  if (due.executable && asset === "money" && claim.allow_cross_asset && paid < accrued + claim.arrears) {
    // 合同允许时按期初报价用库存清偿，仍受高权源口粮保护。
    for (const good of Object.keys(payer.inventory).sort()) {
      if (paid >= accrued + claim.arrears) break;
      const unitPrice = world.market_zones[payer.market_zone_id]?.prices[good] ?? world.commodities[good]?.base_price ?? 0;
      if (unitPrice <= 0) continue;
      const inKind = { ...claim, asset: good };
      const { floor } = assess(world, inKind, 0, amount(payer.inventory, good));
      const qty = Math.min(Math.max(0, amount(payer.inventory, good) - floor), (accrued + claim.arrears - paid) / unitPrice);
      const value = sendInKind(world, payer, payee, good, qty, journal, claim.id) * unitPrice;
      paid += value;
      if (wage) payee.tick_wage_income += value;
      else payee.tick_claim_income += value;
    }
  }

  claim.last_due = qAccrued;
  claim.last_paid = paid;
  claim.last_arrears_paid = Math.min(claim.arrears, paid);
  claim.last_current_paid = Math.min(qAccrued, paid - claim.last_arrears_paid);
  claim.last_new_arrears = claim.accrue_arrears ? Math.max(0, qAccrued - claim.last_current_paid) : 0;
  claim.arrears = Math.max(0, asset === "money" ? quantizeMoney(world, curr, claim.arrears + claim.last_new_arrears - claim.last_arrears_paid, "round").qty
    : claim.arrears + claim.last_new_arrears - claim.last_arrears_paid);
  claim.overdue_ticks = claim.arrears > QUANTITY_EPSILON ? claim.overdue_ticks + 1 : 0;
}

export function settleClaims(world: WorldState, claims: readonly Claim[], journal: Journal): void {
  const groups = new Map<string, Claim[]>();
  for (const claim of [...claims].sort(comparePriority)) {
    const key = JSON.stringify([claim.payer_id, claim.asset, claim.priority]);
    const group = groups.get(key) ?? [];
    group.push(claim);
    groups.set(key, group);
  }
  for (const claimsInGroup of groups.values()) {
    const first = claimsInGroup[0]!;
    const payer = requireEntry(world.actors, first.payer_id, "索取支付方");
    const available = first.asset === "money" ? spendableMoney(payer, world) : amount(payer.inventory, first.asset);
    const evaluated = claimsInGroup.map(claim => {
      let value = claim.rate_or_amount;
      const unit = claim.unit_id === null ? undefined : lookup(world.units, claim.unit_id);
      if (claim.rule_type === "share_output") value *= amount(unit?.last_outputs ?? {}, claim.asset);
      if (claim.rule_type === "acceptance_payment") {
        const delivered = unit && unit.direct_output_to_org_id === claim.payer_id && unit.operator_id === claim.payee_id &&
          claim.delivery_good_id ? amount(unit.last_outputs, claim.delivery_good_id) : 0;
        value *= delivered;
      }
      return assess(world, claim, Math.max(0, value), available);
    });
    const floors = [...new Set([0, ...evaluated.map(item => item.floor)])].sort((a, b) => b - a);
    for (const floor of floors) {
      const scoped = evaluated.filter(item => item.floor >= floor);
      const total = scoped.reduce((sum, item) => sum + item.allocation, 0);
      const budget = Math.max(0, available - floor);
      if (total <= budget) continue;
      for (const item of scoped) item.allocation *= budget / total;
    }
    for (const item of evaluated) payClaim(world, payer, item, journal);
  }
}
