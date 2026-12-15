import { type WorldState } from "../snapshot.js";
import { economicTick, orderedValues, orderedKeys, QUANTITY_EPSILON, lookup, amount, population, operationIndex } from "../state.js";
import { type Id, type Pop } from "../domain.js";
import { type CountryFiscalSnapshot, type StandingBudget, type CountryEconomicRegime, type BudgetLine } from "./contracts.js";
import { localAllocation } from "../local-allocation.js";
import { type Journal } from "../ledger.js";
import { type FreightBid } from "../logistics.js";
import { spendableMoney, transferMoney } from "../finance.js";
import { sameCurrency, quantizeMoney, actorCurrency } from "../monetary.js";
import { referencePrice } from "../rounds.js";
import { releaseWorks } from "../administration.js";

export function closeBudgetMonth(world:WorldState) {
  const month = economicTick(world);
  for (const regime of orderedValues(world.state_economy ?? {})) {
    for (const line of regime.budget?.lines ?? []) {
      if (line.cap_term && line.cap_term.last_month <= month) {
        line.monthly_cap = line.cap_term.restore_cap;
        delete line.cap_term;
      }
    }
  }
}

export function initFiscalTrackers(world: WorldState): Map<Id, CountryFiscalSnapshot> {
  const trackers = new Map<Id, CountryFiscalSnapshot>();
  const regimes = world.state_economy;
  if (!regimes || world.economy_month === undefined) return trackers;
  const month = economicTick(world);
  for (const countryId of orderedKeys(regimes)) {
    const zone = orderedValues(world.market_zones).find(z => z.country_id === countryId);
    trackers.set(countryId, {
      country_id: countryId, month, currency: zone?.currency ?? null,
      tax_sales: 0, tax_corporate: 0, tax_wealth: 0, tax_inventory: 0, tax_tariff: 0, tax_total: 0,
      spend_military: 0, spend_public_service: 0, spend_social_transfer: 0, spend_procurement: 0,
      spend_public_works: 0, spend_local_grant: 0, spend_debt_interest: 0, spend_total: 0,
      fiscal_balance: 0, fiscal_shortfall: 0,
      bonds_requested: 0, bonds_sold_market: 0, bonds_sold_cb: 0, bonds_unsubscribed: 0,
      sovereign_debt_outstanding: 0, sovereign_defaulted: 0,
      lolr_issued: 0, suspended_banks: 0,
      avg_l1_satisfaction: 1, unemployment_rate: 0, avg_price_index: 1,
    });
  }
  return trackers;
}

export function isBudgetActive(world: WorldState, budget: StandingBudget | null): budget is StandingBudget {
  if (!budget || world.economy_month === undefined) return false;
  const month = economicTick(world);
  return month >= budget.effective_from_month && (budget.expires_after_month === null || month <= budget.expires_after_month);
}

/** Estimate total monthly treasury cash outlay required by active budget lines plus maturing sovereign bond service. */
export function plannedMonthlyBudgetOutlay(world: WorldState, regime: CountryEconomicRegime): number {
  return plannedBudgetFunding(world, regime, 2, 1);
}

function plannedBudgetFunding(world: WorldState, regime: CountryEconomicRegime, allocationVersion: 1 | 2, bufferMonths: number): number {
  const month = economicTick(world);
  let total = 0;
  for (const bond of orderedValues(regime.sovereign_bonds)) {
    if (bond.principal <= QUANTITY_EPSILON) continue;
    total += bond.principal * bond.coupon_rate;
    if (month >= bond.maturity_month) total += bond.principal;
  }
  if (!isBudgetActive(world, regime.budget)) return total * bufferMonths;
  const planned = new Map<Id, number>();
  let temporary = 0;
  for (const line of regime.budget.lines) {
    const remainingMonths = line.cap_term ? Math.min(bufferMonths,Math.max(0,line.cap_term.last_month-month+1)) : bufferMonths;
    const needed = Math.max(0,line.monthly_cap) * remainingMonths +
      (bufferMonths-remainingMonths) * (line.cap_term?.restore_cap ?? 0);
    if (line.kind === "public_works" && line.application) {
      const balance = lookup(world.administration ?? {}, line.application.id);
      const remaining = balance ? balance.pending + balance.payable : line.application.amount;
      const key = "works/" + line.application.id;
      planned.set(key, Math.min(remaining, (planned.get(key) ?? 0) + needed));
      continue;
    }
    if (line.kind !== "local_grant" || allocationVersion === 1) {
      if (line.cap_term) temporary += needed;
      else total += Math.max(0, line.monthly_cap);
      continue;
    }
    const allocation = localAllocation(world, regime.budget.treasury_id,
      { commitment: line.commitment_id, matter: regime.budget.legislative_matter_id });
    if (!allocation) continue;
    const prior = planned.get(allocation.mandate) ?? 0;
    planned.set(allocation.mandate, Math.min(allocation.remaining, prior + Math.max(0, line.monthly_cap) * bufferMonths));
  }
  // 目标周转金可以覆盖多个月，但不能把一次性拨款余额再乘以月数。
  return total * bufferMonths + [...planned.values()].reduce((sum, amount) => sum + amount, 0) + temporary;
}

export interface BudgetCoverage {
  country_id: Id;
  treasury_id: Id;
  month: number;
  military_personnel_represented: number;
  relief_groups_paid: number;
  relief_population_represented: number;
  budget_id?:Id;
  lines?: { index:number; kind:BudgetLine["kind"]; cap:number; direct_paid:number; procurement_paid:number;
    last_month?:number; restore_cap?:number }[];
}

/** Execute pre-market standing budget cash outlays and return market procurement bids. */
export function executeStandingBudgets(
  world: WorldState, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal, coverage?: BudgetCoverage[],
  allocationVersion: 1 | 2 = 2, settlementDate?: string, termsVersion: 1 | 2 = 2,
): FreightBid[] {
  const regimes = world.state_economy;
  if (!regimes || world.economy_month === undefined) return [];
  const month = economicTick(world);
  const procurementBids: FreightBid[] = [];
  const usedHours = new Map<string, number>();

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const tracker = trackers.get(countryId);
    const budget = regime.budget;
    if (!isBudgetActive(world, budget)) continue;
    const treasury = world.actors[budget.treasury_id];
    if (!treasury || treasury.actor_type !== "organization") continue;
    const paidForces = new Map<Id, number>();
    const paidReliefGroups = new Map<Id, number>();

    // Reserve cash for maturing bond interest/principal before discretionary spending
    let bondServiceReserve = 0;
    for (const bond of orderedValues(regime.sovereign_bonds)) {
      if (bond.principal <= QUANTITY_EPSILON) continue;
      bondServiceReserve += bond.principal * bond.coupon_rate + (month >= bond.maturity_month ? bond.principal : 0);
    }
    let reservedForBids = 0;
    const availableForBudget = () => Math.max(0, spendableMoney(treasury, world) - bondServiceReserve - reservedForBids);

    const indexedLines = budget.lines.map((line, index) => ({ line, index }))
      .sort((a, b) => a.line.priority - b.line.priority || a.index - b.index);
    const lines:BudgetCoverage["lines"] = coverage && termsVersion === 2
      ? budget.lines.map((line,index) => ({index,kind:line.kind,cap:line.monthly_cap,direct_paid:0,procurement_paid:0,...line.cap_term}))
      : undefined;

    for (const { line, index } of indexedLines) {
      const execution = lines?.[index];
      let capLeft = Math.max(0, line.monthly_cap);
      if (capLeft <= QUANTITY_EPSILON) continue;

      if (line.kind === "military_upkeep") {
        let requested = 0;
        let paidTotal = 0;
        const priorReservation = reservedForBids;
        const forces = orderedValues(world.military_forces).filter(f => f.headcount > 0 && world.actors[f.owner_org_id]?.country_id === countryId);
        for (const force of forces) {
          const pop = world.actors[force.pop_id];
          if (!pop || !sameCurrency(world, treasury, pop)) continue;
          const due = Math.min(capLeft, force.headcount * line.pay_per_personnel);
          if (due <= QUANTITY_EPSILON) continue;
          requested += due;
          const pay = transferMoney(world, treasury, pop, Math.min(due, availableForBudget()), "public_payroll", journal, `MILPAY/${force.id}`);
          pop.tick_wage_income += pay;
          paidTotal += pay;
          if (pay > 0 && coverage) paidForces.set(force.id, force.headcount);
          capLeft -= pay;
        }
        for (const goodId of orderedKeys(line.supply_goods ?? {})) {
          const qty = amount(line.supply_goods ?? {}, goodId);
          const good = world.commodities[goodId];
          if (!good || qty <= QUANTITY_EPSILON || capLeft <= QUANTITY_EPSILON) continue;
          const ref = referencePrice(world, treasury.market_zone_id, goodId);
          const maxPrice = ref * 1.5;
          const bidBudget = Math.min(capLeft, qty * maxPrice, availableForBudget());
          requested += Math.min(capLeft, qty * ref);
          if (bidBudget > QUANTITY_EPSILON) {
            procurementBids.push({
              good_id: goodId, buyer_id: treasury.id, purpose: `budget_military/${budget.budget_id}/${index}/${goodId}`,
              priority_tier: 1, intent_seq: index, desired_qty: qty, budget: bidBudget, max_price: maxPrice, restock_within_ticks: 1,
            });
            reservedForBids += bidBudget;
            capLeft -= bidBudget;
          }
        }
        if (execution) execution.direct_paid = paidTotal;
        if (tracker) {
          tracker.spend_military += paidTotal;
          tracker.fiscal_shortfall += Math.max(0, requested - paidTotal - (reservedForBids - (coverage ? priorReservation : 0)));
        }
      } else if (line.kind === "public_service") {
        let requested = 0;
        let paidTotal = 0;
        for (const unitId of line.recipient_unit_ids) {
          const unit = world.units[unitId];
          if (!unit || unit.country_id !== countryId) continue;
          const operator = world.actors[unit.operator_id];
          if (!operator || operator.id === treasury.id || !sameCurrency(world, treasury, operator)) continue;
          const wageNeed = unit.labor_bindings.reduce((sum, b) => {
            const p = world.actors[b.pop_id];
            const hours = p?.actor_type === "pop" ? p.hours_per_worker : 1;
            return sum + b.requested_workers * hours * b.wage_per_hour;
          }, 0);
          const due = Math.min(capLeft, Math.max(0, wageNeed - spendableMoney(operator, world)));
          if (due <= QUANTITY_EPSILON) continue;
          requested += due;
          const pay = transferMoney(world, treasury, operator, Math.min(due, availableForBudget()), "public_payroll", journal, `PUBSVC/${unitId}`);
          paidTotal += pay;
          capLeft -= pay;
        }
        if (execution) execution.direct_paid = paidTotal;
        if (tracker) {
          tracker.spend_public_service += paidTotal;
          tracker.fiscal_shortfall += Math.max(0, requested - paidTotal);
        }
      } else if (line.kind === "social_transfer") {
        let requested = 0;
        let paidTotal = 0;
        const pops = orderedValues(world.actors).filter((a): a is Pop => a.actor_type === "pop" && a.country_id === countryId);
        for (const pop of pops) {
          if (!orderedKeys(pop.l1_per_capita).length) continue;
          if (pop.l1_satisfaction > line.max_l1_satisfaction + QUANTITY_EPSILON) continue;
          if (!sameCurrency(world, treasury, pop)) continue;
          const due = Math.min(capLeft, population(pop) * line.per_capita_amount);
          if (due <= QUANTITY_EPSILON) continue;
          requested += due;
          const pay = transferMoney(world, treasury, pop, Math.min(due, availableForBudget()), "social_transfer", journal, `WELFARE/${pop.id}`);
          pop.tick_claim_income += pay;
          paidTotal += pay;
          if (pay > 0 && coverage) paidReliefGroups.set(pop.id, population(pop));
          capLeft -= pay;
        }
        if (execution) execution.direct_paid = paidTotal;
        if (tracker) {
          tracker.spend_social_transfer += paidTotal;
          tracker.fiscal_shortfall += Math.max(0, requested - paidTotal);
        }
      } else if (line.kind === "local_grant") {
        const allocation = allocationVersion === 2 ? localAllocation(world, treasury.id,
          { commitment: line.commitment_id, matter: budget.legislative_matter_id }) : undefined;
        const commitment = allocationVersion === 1 ? orderedValues(world.politics?.matters ?? {})
          .flatMap(m => m.offers).find(o => o.id === line.commitment_id && o.status === "accepted") : allocation?.offer;
        if (!commitment || commitment.payer !== treasury.id) continue;
        const recipient = world.actors[commitment.recipient];
        if (!recipient || !sameCurrency(world, treasury, recipient)) continue;
        const due = Math.min(capLeft, allocation?.remaining ?? commitment.amount);
        const request = Math.min(due, availableForBudget());
        const ref = allocation ? `GRANT/${allocation.mandate}/${month}/${index}` : `GRANT/${commitment.id}`;
        const pay = transferMoney(world, treasury, recipient, allocation
          ? quantizeMoney(world, actorCurrency(world, treasury), request, "floor").qty : request, "transfer", journal, ref);
        if (allocation && pay > 0) world.op_log.push({
          op_id: ref, tick: world.tick, actor_id: treasury.id, mandate_id: allocation.mandate,
          op_type: "TransferMoney", summary: "地方常设拨款",
          payload: { matter_id: allocation.matter, revision: allocation.revision, commitment_id: commitment.id,
            month, recipient: recipient.id, target_id: treasury.id, requested_qty: due, applied_qty: pay },
        });
        if (execution) execution.direct_paid = pay;
        if (tracker) {
          tracker.spend_local_grant += pay;
          tracker.fiscal_shortfall += Math.max(0, due - pay);
        }
      } else if (line.kind === "public_works") {
        if (line.application && !settlementDate) throw new Error("工程复核缺少结算日");
        const review = line.application ? releaseWorks(world, countryId, treasury.id, line, settlementDate!, usedHours) : undefined;
        if (review) capLeft = review.cap;
        const contractor = world.actors[line.contractor_id];
        const wagePop = line.wage_transfer_pop_id ? world.actors[line.wage_transfer_pop_id] : undefined;
        const totalAvail = Math.min(capLeft, availableForBudget());
        const shortfall = Math.max(0, capLeft - totalAvail);
        const wageShare = wagePop && sameCurrency(world, treasury, wagePop) ? Math.max(0, Math.min(1, line.wage_share ?? 0.4)) : 0;
        let materialBudget = 0;
        if (line.good_id && (line.qty ?? 0) > QUANTITY_EPSILON && world.commodities[line.good_id]) {
          const maxP = line.max_price ?? referencePrice(world, treasury.market_zone_id, line.good_id) * 1.5;
          materialBudget = Math.min(totalAvail * (1 - wageShare), (line.qty ?? 0) * maxP);
          if (materialBudget > QUANTITY_EPSILON) {
            procurementBids.push({
              good_id: line.good_id, buyer_id: treasury.id, purpose: `budget_works/${budget.budget_id}/${index}`,
              priority_tier: 1, intent_seq: index, desired_qty: line.qty!, budget: materialBudget, max_price: maxP, restock_within_ticks: 1,
            });
            reservedForBids += materialBudget;
          }
        }
        const cashPool = Math.max(0, totalAvail - materialBudget);
        let paidWorks = 0;
        if (wagePop && wageShare > 0) {
          const wagePay = transferMoney(world, treasury, wagePop, Math.min(cashPool, totalAvail * wageShare),
            "public_payroll", journal, `WORKS/${budget.budget_id}/${index}/wage`);
          wagePop.tick_wage_income += wagePay;
          paidWorks += wagePay;
        }
        const contractorDue = Math.max(0, cashPool - paidWorks);
        if (contractor && contractor.id !== treasury.id && sameCurrency(world, treasury, contractor) && contractorDue > QUANTITY_EPSILON) {
          const contractorPay = transferMoney(world, treasury, contractor, contractorDue, "capital_spending", journal, `WORKS/${budget.budget_id}/${index}`);
          contractor.tick_operating_income += contractorPay;
          paidWorks += contractorPay;
        }
        review?.settle(paidWorks);
        if (execution) execution.direct_paid = paidWorks;
        // 旧版把采购预留视为实付。新规则只在实际成交后确认材料对应的增量。
        const totalExecuted = paidWorks + (termsVersion === 1 ? materialBudget : 0);
        if (line.target_link_id && (line.capacity_gain_per_unit ?? 0) > 0 && totalExecuted > QUANTITY_EPSILON) {
          const link = world.transport_links[line.target_link_id];
          if (link) link.phys_capacity += totalExecuted * line.capacity_gain_per_unit!;
        }
        if (tracker) {
          tracker.spend_public_works += paidWorks;
          tracker.fiscal_shortfall += shortfall;
        }
      } else if (line.kind === "procurement") {
        const good = world.commodities[line.good_id];
        if (!good || line.qty <= QUANTITY_EPSILON) continue;
        const desiredBudget = Math.min(capLeft, line.qty * line.max_price);
        const bidBudget = Math.min(desiredBudget, availableForBudget());
        if (bidBudget > QUANTITY_EPSILON) {
          procurementBids.push({
            good_id: line.good_id, buyer_id: treasury.id,
            purpose: `budget_procurement/${budget.budget_id}/${index}/${line.to_reserve ? "reserve" : "stock"}`,
            priority_tier: 1, intent_seq: index, desired_qty: line.qty, budget: bidBudget, max_price: line.max_price,
            restock_within_ticks: line.delivery_months,
          });
          reservedForBids += bidBudget;
        }
        if (tracker) tracker.fiscal_shortfall += Math.max(0, desiredBudget - bidBudget);
      }
    }

    coverage?.push({ country_id: countryId, treasury_id: treasury.id, month,...(lines && {budget_id:budget.budget_id,lines}),
      military_personnel_represented: [...paidForces.values()].reduce((total, headcount) => total + headcount, 0),
      relief_groups_paid: paidReliefGroups.size,
      relief_population_represented: [...paidReliefGroups.values()].reduce((total, headcount) => total + headcount, 0) });
    if (tracker && tracker.fiscal_shortfall > QUANTITY_EPSILON) {
      world.op_log.push({
        op_id: `FISCAL/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: treasury.id, mandate_id: null,
        op_type: "FiscalShortfall", summary: "国库资金不足，部分常态预算按顺位削减",
        payload: { country: countryId, month, budget: budget.budget_id, shortfall: tracker.fiscal_shortfall },
      });
    }
  }
  return procurementBids;
}

export { plannedBudgetFunding };
