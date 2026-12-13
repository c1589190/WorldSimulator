import { operationIndex } from "./state.js";
import { effectiveMandates } from "./authority.js";
import { householdRiskSurplus } from "./dynamic-capital.js";
import { actorCurrency, allocateMinorUnits, currencyScale, quantizeMoney, sameCurrency } from "./monetary.js";
import type { Actor, CreditPool, FundAsset, Id } from "./domain.js";
import { changeDeposit, postPoolAmount, spendableMoney, syncBorrower, transferMoney } from "./finance.js";
import { moneyEntry, type Journal } from "./ledger.js";
import { receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import { compareIds, type JsonObject, type WorldState } from "./snapshot.js";
import { addAmount, amount, economicTick, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry, sumAmounts } from "./state.js";

function record(world: WorldState, actor: Id, auth: Id | null, action: string, summary: string, payload: JsonObject): void {
  world.op_log.push({ op_id: `AUTO/${world.tick}/${operationIndex(world)}`, tick: world.tick,
    actor_id: actor, mandate_id: auth, op_type: action, summary,
    payload: world.economy_month === undefined ? payload : { ...payload, month: world.economy_month } });
}

function detachFund(world: WorldState, fund: FundAsset) {
  for (const unit of orderedValues(world.units)) {
    if (unit.operator_id !== fund.operator_id) continue;
    unit.bound_fund_ids = unit.bound_fund_ids.filter(id => id !== fund.id);
  }
}

function absorbLoss(world: WorldState, pool: CreditPool, journal: Journal) {
  const deposits = sumAmounts(pool.deposits_in);
  const curr = actorCurrency(world, pool);
  const scale = currencyScale(world, curr);
  const rawUncovered = Math.min(Math.max(0, -pool.capital_equity), deposits);
  const uncovered = quantizeMoney(world, curr, rawUncovered, "ceil").qty;
  if (uncovered <= 0 || deposits <= 0) return;
  const depositorIds = orderedKeys(pool.deposits_in);
  const debits = allocateMinorUnits(world, curr, Math.min(uncovered, deposits), depositorIds.map(id => amount(pool.deposits_in, id)));
  let totalCut = 0;
  for (const [index, id] of depositorIds.entries()) {
    const debit = Math.min(debits[index]!, amount(pool.deposits_in, id));
    if (debit <= 0) continue;
    const holder = requireEntry(world.actors, id, "存款人");
    changeDeposit(pool, holder, -debit);
    if (holder.actor_type === "credit_pool") postPoolAmount(holder, "capital_equity", -debit);
    postPoolAmount(pool, "capital_equity", debit);
    totalCut += debit;
    const minorUnits = scale ? Math.round(debit * scale) : undefined;
    moneyEntry(journal, "deposit_haircut", id, null, debit, pool.id, -debit, debit, curr, minorUnits);
  }
  if (totalCut > 0) {
    if (world.economy_month !== undefined) pool.last_haircut_month = economicTick(world);
    record(world, pool.id, null, "DepositHaircut", "信用池坏账损失按存款占比分摊", { amount: totalCut });
  }
}

function reduceLiability(borrower: Actor, qty: number): void {
  if (borrower.actor_type === "credit_pool") postPoolAmount(borrower, "capital_equity", qty);
}

export function resolveDebts(world: WorldState, journal: Journal): void {
  for (const pool of orderedValues(world.actors)) {
    if (pool.actor_type !== "credit_pool") continue;
    for (const loan of orderedValues(pool.loans_out)) {
      if (loan.principal <= QUANTITY_EPSILON || loan.overdue_ticks < loan.overdue_threshold) continue;
      const borrower = requireEntry(world.actors, loan.borrower_id, "借款人");
      const collateral = loan.collateral_fund_id ? lookup(world.funds, loan.collateral_fund_id) : undefined;
      const guarantor = loan.guarantor_id ? lookup(world.actors, loan.guarantor_id) : undefined;
      if (loan.limited_recourse && collateral) {
        const owners = new Set(orderedValues(world.funds).filter(fund => fund.operator_id === borrower.id &&
          fund.capacity > 0 && fund.owner_id !== collateral.owner_id).map(fund => fund.owner_id));
        const appraisal = collateral.capacity * collateral.valuation_per_unit;
        const reservePrice = Math.min(loan.principal, appraisal * 0.45);
        const stateHoldingId = world.state_economy?.[pool.country_id]?.state_holding_org_id;
        const bidders = orderedValues(world.actors).flatMap(buyer => {
          if (buyer.id === borrower.id || buyer.id === pool.id || buyer.id === collateral.owner_id ||
            !sameCurrency(world, buyer, pool)) return [];
          const isInsider = owners.has(buyer.id);
          const isStateHolding = stateHoldingId !== undefined && buyer.id === stateHoldingId;
          const isSameIndustryPool = buyer.actor_type === "organization" && buyer.org_kind === "enterprises" &&
            borrower.actor_type === "organization" && borrower.industry_id !== undefined &&
            buyer.industry_id === borrower.industry_id;
          const isExternalCapitalist = buyer.actor_type === "pop";
          if (!isInsider && !isStateHolding && !isSameIndustryPool && !isExternalCapitalist) return [];
          const available = isInsider || isStateHolding
            ? spendableMoney(buyer, world)
            : buyer.actor_type === "pop"
              ? householdRiskSurplus(world, buyer).surplus
              : spendableMoney(buyer, world);
          const capFactor = isInsider
            ? Math.min(0.95, 0.65 + 0.3 * collateral.spec_rating + 0.15)
            : isStateHolding
              ? Math.min(0.85, 0.60 + 0.25 * collateral.spec_rating)
              : isSameIndustryPool
                ? Math.min(0.80, 0.60 + 0.20 * collateral.spec_rating)
                : Math.min(0.75, 0.55 + 0.20 * collateral.spec_rating);
          const offered = Math.min(available, appraisal * capFactor);
          return reservePrice > 0 && offered >= reservePrice ? [{ buyer, offered }] : [];
        }).sort((a, b) => b.offered - a.offered || compareIds(a.buyer.id, b.buyer.id));
        const buyer = bidders[0]?.buyer;
        const formerOwner = requireEntry(world.actors, collateral.owner_id, "被清算产权人");
        const offerPrice = Math.max(reservePrice, bidders[1]?.offered ?? 0);
        const price = buyer ? Math.min(offerPrice, sameCurrency(world, buyer, formerOwner) ? Infinity : loan.principal) : 0;
        const recovered = buyer ? transferMoney(world, buyer, pool, Math.min(price, loan.principal), "loan_repayment", journal, loan.loan_id) : 0;
        if (buyer && price > recovered) {
          formerOwner.tick_claim_income += transferMoney(world, buyer, formerOwner, price - recovered, "property_income", journal, loan.loan_id);
        }
        if (buyer) collateral.owner_id = buyer.id;
        else {
          detachFund(world, collateral);
          collateral.owner_id = pool.id;
          collateral.operator_id = pool.id;
        }
        const writtenOff = loan.principal - recovered;
        postPoolAmount(pool, "capital_equity", -writtenOff);
        loan.principal = 0;
        collateral.batch_cash = 0;
        record(world, pool.id, null, "BatchLiquidation", "批次资产清算与坏账",
          { loan_id: loan.loan_id, fund_id: collateral.id, buyer: buyer?.id ?? null, reserve_price: reservePrice,
            price, offers: bidders.length, recovered, written_off: writtenOff });
      } else if (loan.resolution_rule === "collateral_seizure" && collateral?.owner_id === borrower.id && collateral.capacity > 0) {
        const mandate = effectiveMandates(world, "own_pool", pool.id)[0];
        const acquirer = mandate?.principal_id ?? pool.id;
        requireEntry(world.actors, acquirer, "抵押品接收方");
        const offset = Math.min(loan.principal, collateral.capacity * collateral.valuation_per_unit);
        detachFund(world, collateral);
        collateral.owner_id = acquirer;
        collateral.operator_id = acquirer;
        loan.principal -= offset;
        loan.overdue_ticks = 0;
        postPoolAmount(pool, "capital_equity", -offset);
        reduceLiability(borrower, offset);
        record(world, pool.id, mandate?.id ?? null, "CollateralSeizure", "抵押品依合同转移", {
          loan_id: loan.loan_id, fund_id: collateral.id, from: borrower.id, to: acquirer, debt_offset: offset,
        });
        if (loan.liquidate_collateral && loan.principal > 0) {
          const recovered = transferMoney(world, borrower, pool, loan.principal, "loan_repayment", journal, loan.loan_id);
          const writtenOff = loan.principal - recovered;
          postPoolAmount(pool, "capital_equity", -writtenOff);
          reduceLiability(borrower, writtenOff);
          loan.principal = 0;
          record(world, pool.id, null, "BankruptcyWriteoff", "抵押品移交后核销剩余坏账", {
            loan_id: loan.loan_id, borrower: borrower.id, recovered, written_off: writtenOff,
          });
        }
      } else if (loan.resolution_rule === "bailout_rollover" && guarantor && guarantor.id !== borrower.id && guarantor.id !== pool.id) {
        const id = `LN-${pool.id}-${String(pool.next_loan_seq).padStart(4, "0")}`;
        if (lookup(pool.loans_out, id)) throw new Error(`重组合同编号冲突 ${id}`);
        pool.next_loan_seq++;
        pool.loans_out[id] = { ...loan, loan_id: id, borrower_id: guarantor.id, originated_tick: economicTick(world),
          is_working_capital: false, interest_rate: loan.interest_rate / 2, term_ticks: 8, amortization_rate: 0.125,
          overdue_ticks: 0, overdue_threshold: 4, resolution_rule: "bankruptcy_writeoff",
          collateral_fund_id: null, guarantor_id: null };
        reduceLiability(borrower, loan.principal);
        reduceLiability(guarantor, -loan.principal);
        loan.principal = 0;
        syncBorrower(pool, guarantor);
        record(world, guarantor.id, null, "DebtBailout", "担保方承接逾期贷款并重订还款期", {
          old_loan_id: loan.loan_id, new_loan_id: id, borrower: borrower.id, amount: pool.loans_out[id].principal,
        });
      } else {
        const recovered = transferMoney(world, borrower, pool, loan.principal, "loan_repayment", journal, loan.loan_id);
        const writtenOff = loan.principal - recovered;
        const heldGood = loan.inventory_collateral;
        if (heldGood && writtenOff > QUANTITY_EPSILON) {
          const storage = world.economy_month === undefined ? borrower.inventory : borrower.trading_inventory ?? {};
          const pledged = amount(storage, heldGood);
          if (pledged > 0) {
            const basis = withdrawInventoryCost(world, borrower, heldGood, pledged, "trading_inventory");
            addAmount(storage, heldGood, -pledged);
            receiveInventory(world, pool, heldGood, pledged, "inventory", basis);
            journal.push({ type: "flow", category: "transfer", good: heldGood, from_zone: borrower.market_zone_id,
              to_zone: pool.market_zone_id, qty: pledged, reference: loan.loan_id });
          }
        }
        postPoolAmount(pool, "capital_equity", -writtenOff);
        reduceLiability(borrower, writtenOff);
        loan.principal = 0;
        record(world, pool.id, null, "BankruptcyWriteoff", "清偿可用资金后核销未收回贷款", {
          loan_id: loan.loan_id, borrower: borrower.id, recovered, written_off: writtenOff,
        });
      }
      if (loan.principal === 0) delete pool.loans_out[loan.loan_id];
      syncBorrower(pool, borrower);
      absorbLoss(world, pool, journal);
    }
  }

  for (const claim of orderedValues(world.claims)) {
    if (claim.arrears <= QUANTITY_EPSILON || claim.overdue_ticks < claim.overdue_threshold) continue;
    if (claim.resolution_rule === "collateral_seizure" && claim.collateral_fund_id && claim.active) {
      const asset = lookup(world.funds, claim.collateral_fund_id);
      if (!asset || asset.operator_id !== claim.payer_id) continue;
      const mandate = effectiveMandates(world, "evict", claim.unit_id ?? asset.id)
        .find(item => item.principal_id === asset.owner_id);
      if (!mandate) continue;
      detachFund(world, asset);
      asset.operator_id = asset.owner_id;
      claim.active = false;
      claim.terminated_tick = world.tick;
      claim.termination_reason = "eviction";
      record(world, mandate.agent_id, mandate.id, "TransferAssetRight", "收回经营权并保留已发生欠租", {
        claim_id: claim.id, fund_id: asset.id, retained_arrears: claim.arrears,
      });
    } else if (claim.resolution_rule === "bailout_rollover" && claim.guarantor_id && claim.asset === "money") {
      const guarantor = requireEntry(world.actors, claim.guarantor_id, "担保人");
      const payee = requireEntry(world.actors, claim.payee_id, "索取权人");
      const qty = transferMoney(world, guarantor, payee, claim.arrears, "claim", journal, claim.id);
      if (qty <= 0) continue;
      claim.arrears -= qty;
      if (claim.arrears <= QUANTITY_EPSILON) claim.overdue_ticks = 0;
      record(world, guarantor.id, null, "ClaimGuaranteeBailout", "担保人垫付已到期欠款", { claim_id: claim.id, paid: qty });
    }
  }
}
