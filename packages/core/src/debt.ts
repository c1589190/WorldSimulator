import { effectiveMandates } from "./authority.js";
import type { Actor, CreditPool, FundAsset, Id } from "./domain.js";
import { changeDeposit, syncBorrower, transferMoney } from "./finance.js";
import { moneyEntry, type Journal } from "./ledger.js";
import type { JsonObject, WorldState } from "./snapshot.js";
import { amount, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry, sumAmounts } from "./state.js";

function record(world: WorldState, actor: Id, auth: Id | null, action: string, summary: string, payload: JsonObject): void {
  world.op_log.push({ op_id: `AUTO/${world.tick}/${world.op_log.length}`, tick: world.tick,
    actor_id: actor, mandate_id: auth, op_type: action, summary, payload });
}

function detachFund(world: WorldState, fund: FundAsset) {
  for (const unit of orderedValues(world.units)) {
    if (unit.operator_id !== fund.operator_id) continue;
    unit.bound_fund_ids = unit.bound_fund_ids.filter(id => id !== fund.id);
  }
}

function absorbLoss(world: WorldState, pool: CreditPool, journal: Journal) {
  const deposits = sumAmounts(pool.deposits_in);
  const uncovered = Math.min(Math.max(0, -pool.capital_equity), deposits);
  if (uncovered <= 0) return;
  for (const id of orderedKeys(pool.deposits_in)) {
    const holder = requireEntry(world.actors, id, "存款人");
    const debit = amount(pool.deposits_in, id) * uncovered / deposits;
    changeDeposit(pool, holder, -debit);
    if (holder.actor_type === "credit_pool") holder.capital_equity -= debit;
    pool.capital_equity += debit;
    moneyEntry(journal, "deposit_haircut", id, null, debit, pool.id, -debit, debit, world.monetary ? holder.currency : undefined);
  }
  record(world, pool.id, null, "DepositHaircut", "信用池坏账损失按存款占比分摊", { amount: uncovered });
}

function reduceLiability(borrower: Actor, qty: number): void {
  if (borrower.actor_type === "credit_pool") borrower.capital_equity += qty;
}

export function resolveDebts(world: WorldState, journal: Journal): void {
  for (const pool of orderedValues(world.actors)) {
    if (pool.actor_type !== "credit_pool") continue;
    for (const loan of orderedValues(pool.loans_out)) {
      if (loan.principal <= QUANTITY_EPSILON || loan.overdue_ticks < loan.overdue_threshold) continue;
      const borrower = requireEntry(world.actors, loan.borrower_id, "借款人");
      const collateral = loan.collateral_fund_id ? lookup(world.funds, loan.collateral_fund_id) : undefined;
      const guarantor = loan.guarantor_id ? lookup(world.actors, loan.guarantor_id) : undefined;
      if (loan.resolution_rule === "collateral_seizure" && collateral?.owner_id === borrower.id && collateral.capacity > 0) {
        const mandate = effectiveMandates(world, "own_pool", pool.id)[0];
        const acquirer = mandate?.principal_id ?? pool.id;
        requireEntry(world.actors, acquirer, "抵押品接收方");
        const offset = Math.min(loan.principal, collateral.capacity * collateral.valuation_per_unit);
        detachFund(world, collateral);
        collateral.owner_id = acquirer;
        collateral.operator_id = acquirer;
        loan.principal -= offset;
        loan.overdue_ticks = 0;
        pool.capital_equity -= offset;
        reduceLiability(borrower, offset);
        record(world, pool.id, mandate?.id ?? null, "CollateralSeizure", "抵押品依合同转移", {
          loan_id: loan.loan_id, fund_id: collateral.id, from: borrower.id, to: acquirer, debt_offset: offset,
        });
      } else if (loan.resolution_rule === "bailout_rollover" && guarantor && guarantor.id !== borrower.id && guarantor.id !== pool.id) {
        const id = `LN-${pool.id}-${String(pool.next_loan_seq).padStart(4, "0")}`;
        if (lookup(pool.loans_out, id)) throw new Error(`重组合同编号冲突 ${id}`);
        pool.next_loan_seq++;
        pool.loans_out[id] = { ...loan, loan_id: id, borrower_id: guarantor.id, originated_tick: world.tick,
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
        pool.capital_equity -= writtenOff;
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
