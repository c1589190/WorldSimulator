"""Double-entry SFC money transfers, per-contract CreditPool banking/usury, shared-floor Claims waterfall, and 3-valve debt resolution."""

from __future__ import annotations

from typing import Dict, List, Optional, Tuple

from .models import (
    Actor,
    Claim,
    CreditPool,
    LoanRecord,
    ResolutionRule,
    StateOp,
    WorldState,
)

EPS = 1e-9


def _clean_zero(mapping: Dict[str, float], key: str) -> None:
    if key in mapping and abs(mapping[key]) <= 1e-12:
        del mapping[key]


def _sync_borrower_loan_mirror(pool: CreditPool, borrower: Actor) -> None:
    tot = pool.borrower_total_loan(borrower.id)
    if tot <= 1e-12:
        borrower.loans.pop(pool.id, None)
    else:
        borrower.loans[pool.id] = tot


def transfer_money(
    world: WorldState,
    payer: Actor,
    payee: Actor,
    amount: float,
    *,
    is_equity_income_for_pool: bool = True,
    category: str = "other",
) -> float:
    """Transfer up to `amount` of liquid money (base cash + bank deposits) with strict SFC double-entry.

    Returns actual amount transferred.
    If `payee` is a CreditPool and `is_equity_income_for_pool` is True (e.g., interest/fee income),
    `payee.capital_equity` increases by the paid amount.
    If `payee` is a CreditPool and `is_equity_income_for_pool` is False (e.g., principal repayment),
    the caller MUST reduce the corresponding loan principal by the returned amount.
    If `payer` is a CreditPool, payments reduce its `capital_equity` (e.g., paying deposit interest/expenses).
    """
    if amount <= EPS or payer.id == payee.id:
        return 0.0

    remaining = min(amount, payer.total_liquid_money())
    if remaining <= EPS:
        return 0.0

    paid_total = 0.0

    # 1. If payee is a CreditPool and payer holds a deposit AT payee, settle internally first
    if isinstance(payee, CreditPool) and payee.id in payer.deposits and payer.deposits[payee.id] > EPS:
        d = min(payer.deposits[payee.id], remaining)
        payer.deposits[payee.id] -= d
        payee.deposits_in[payer.id] = payee.deposits_in.get(payer.id, 0.0) - d
        _clean_zero(payer.deposits, payee.id)
        _clean_zero(payee.deposits_in, payer.id)
        if is_equity_income_for_pool:
            payee.capital_equity += d
        paid_total += d
        remaining -= d

    # 2. Pay with physical base cash
    if remaining > EPS and payer.cash > EPS:
        c = min(payer.cash, remaining)
        payer.cash -= c
        payee.cash += c
        if isinstance(payer, CreditPool):
            payer.capital_equity -= c
        if isinstance(payee, CreditPool) and is_equity_income_for_pool:
            payee.capital_equity += c
        paid_total += c
        remaining -= c

    # 3. Pay by transferring bank deposits at other CreditPools
    if remaining > EPS:
        for pool_id in sorted(list(payer.deposits.keys())):
            if remaining <= EPS:
                break
            bal = payer.deposits.get(pool_id, 0.0)
            if bal <= EPS:
                continue
            pool = world.actors[pool_id]
            assert isinstance(pool, CreditPool)
            d = min(bal, remaining)
            payer.deposits[pool_id] -= d
            pool.deposits_in[payer.id] -= d
            _clean_zero(payer.deposits, pool_id)
            _clean_zero(pool.deposits_in, payer.id)

            if payee.id == pool.id:
                if is_equity_income_for_pool:
                    pool.capital_equity += d
            else:
                payee.deposits[pool_id] = payee.deposits.get(pool_id, 0.0) + d
                pool.deposits_in[payee.id] = pool.deposits_in.get(payee.id, 0.0) + d
                if isinstance(payee, CreditPool) and is_equity_income_for_pool:
                    payee.capital_equity += d
            if isinstance(payer, CreditPool):
                payer.capital_equity -= d
            paid_total += d
            remaining -= d

    acc = world.tick_accountant
    if acc is not None and paid_total > EPS:
        acc.record_money_transfer(payer, payee, paid_total, category=category)  # type: ignore[attr-defined]

    return paid_total


def deposit_cash_to_pool(actor: Actor, pool: CreditPool, amount: float) -> float:
    """Deposit actor's physical cash into CreditPool (100% SFC conserved; leaves actor liquid money unchanged)."""
    d = min(amount, actor.cash)
    if d <= EPS or actor.id == pool.id:
        return 0.0
    actor.cash -= d
    pool.cash += d
    actor.deposits[pool.id] = actor.deposits.get(pool.id, 0.0) + d
    pool.deposits_in[actor.id] = pool.deposits_in.get(actor.id, 0.0) + d
    return d


def originate_loan(
    world: WorldState,
    pool: CreditPool,
    borrower: Actor,
    requested_amount: float,
    *,
    is_working_capital: bool = False,
    resolution_rule: ResolutionRule = ResolutionRule.BANKRUPTCY_WRITEOFF,
    collateral_fund_id: Optional[str] = None,
    guarantor_id: Optional[str] = None,
    overdue_threshold: int = 2,
    term_ticks: Optional[int] = None,
    amortization_rate: Optional[float] = None,
    priority: int = 1,
    interest_rate: Optional[float] = None,
) -> float:
    """Originate an individual LoanRecord contract from CreditPool to borrower (never merges distinct contracts!).

    - reserve_ratio >= 1.0 (traditional hard-cash usurer): transfers free vault cash above demand-deposit reserves.
    - reserve_ratio < 1.0 (fractional-reserve modern bank): creates deposit money in borrower account.
    """
    if requested_amount <= EPS or borrower.id == pool.id:
        return 0.0
    cap = pool.available_lending_capacity()
    amt = min(requested_amount, cap)
    if amt <= EPS:
        return 0.0

    if pool.reserve_ratio >= 1.0:
        pool.cash -= amt
        borrower.cash += amt
    else:
        borrower.deposits[pool.id] = borrower.deposits.get(pool.id, 0.0) + amt
        pool.deposits_in[borrower.id] = pool.deposits_in.get(borrower.id, 0.0) + amt

    loan_id = f"LN-{pool.id}-{pool.next_loan_seq:04d}"
    pool.next_loan_seq += 1

    eff_term = term_ticks if term_ticks is not None else (1 if is_working_capital else 4)
    eff_amort = amortization_rate if amortization_rate is not None else (1.0 if is_working_capital else 0.25)
    eff_rate = interest_rate if interest_rate is not None else pool.base_interest_rate

    pool.loans_out[loan_id] = LoanRecord(
        loan_id=loan_id,
        borrower_id=borrower.id,
        principal=amt,
        interest_rate=eff_rate,
        is_working_capital=is_working_capital,
        originated_tick=world.tick,
        term_ticks=eff_term,
        amortization_rate=eff_amort,
        priority=priority,
        overdue_ticks=0,
        overdue_threshold=overdue_threshold,
        resolution_rule=resolution_rule,
        collateral_fund_id=collateral_fund_id,
        guarantor_id=guarantor_id,
    )
    _sync_borrower_loan_mirror(pool, borrower)

    acc = world.tick_accountant
    if acc is not None:
        acc.record_loan_origination(borrower, amt)  # type: ignore[attr-defined]

    assert abs(pool.balance_sheet_gap()) < 1e-7, f"Pool {pool.id} gap={pool.balance_sheet_gap()}"
    if pool.reserve_ratio >= 1.0:
        assert pool.cash + 1e-7 >= pool.total_deposits, f"Full-reserve pool {pool.id} breached vault coverage!"
    return amt


def service_credit_pools(world: WorldState) -> Dict[str, float]:
    """Stage 5: Service every individual loan contract by priority/seniority and pay profit-bounded deposit interest."""
    stats = {"wc_repaid": 0.0, "term_repaid": 0.0, "interest_paid": 0.0, "deposit_interest_paid": 0.0}
    acc = world.tick_accountant

    for pool in world.credit_pools():
        pool_realized_interest = 0.0
        # Deterministic contract servicing order: (priority, working_capital first, originated_tick, loan_id)
        contract_ids = sorted(
            list(pool.loans_out.keys()),
            key=lambda lid: (
                pool.loans_out[lid].priority,
                0 if pool.loans_out[lid].is_working_capital else 1,
                pool.loans_out[lid].originated_tick,
                lid,
            ),
        )
        for loan_id in contract_ids:
            rec = pool.loans_out[loan_id]
            borrower = world.actors[rec.borrower_id]
            if rec.principal <= EPS:
                del pool.loans_out[loan_id]
                _sync_borrower_loan_mirror(pool, borrower)
                continue

            interest_due = rec.principal * rec.interest_rate
            interest_paid = transfer_money(
                world, borrower, pool, interest_due, is_equity_income_for_pool=True, category="loan_interest"
            )
            stats["interest_paid"] += interest_paid
            pool_realized_interest += interest_paid
            pool.tick_claim_income += interest_paid

            unpaid_interest = max(0.0, interest_due - interest_paid)
            if unpaid_interest > EPS:
                rec.principal += unpaid_interest
                pool.capital_equity += unpaid_interest

            principal_due = rec.principal if rec.is_working_capital else rec.principal * rec.amortization_rate
            principal_paid = transfer_money(
                world, borrower, pool, principal_due, is_equity_income_for_pool=False, category="loan_repayment"
            )
            rec.principal = max(0.0, rec.principal - principal_paid)
            if rec.is_working_capital:
                stats["wc_repaid"] += principal_paid
            else:
                stats["term_repaid"] += principal_paid

            if principal_paid + 1e-6 < principal_due or unpaid_interest > 1e-6:
                rec.overdue_ticks += 1
            else:
                rec.overdue_ticks = 0

            if rec.principal <= EPS:
                del pool.loans_out[loan_id]
            _sync_borrower_loan_mirror(pool, borrower)

        # Profit-bounded deposit interest: distribute at most 65% of realized loan interest income
        # For full-reserve pools, only credit deposit interest if free vault cash exceeds required deposit reserves!
        if pool.deposit_interest_rate > 0 and pool_realized_interest > EPS and pool.total_deposits > EPS:
            nominal_dep_int = pool.total_deposits * pool.deposit_interest_rate
            cash_headroom = (
                max(0.0, pool.cash - pool.total_deposits)
                if pool.reserve_ratio >= 1.0
                else max(0.0, pool.capital_equity * 0.5)
            )
            payable_pool = min(
                nominal_dep_int,
                pool_realized_interest * 0.65,
                max(0.0, pool.capital_equity * 0.5),
                cash_headroom,
            )
            if payable_pool > EPS:
                ratio = payable_pool / pool.total_deposits
                for dep_id, dep_bal in list(pool.deposits_in.items()):
                    if dep_bal <= EPS:
                        continue
                    credit_amt = dep_bal * ratio
                    depositor = world.actors[dep_id]
                    depositor.deposits[pool.id] = depositor.deposits.get(pool.id, 0.0) + credit_amt
                    if isinstance(depositor, CreditPool):
                        depositor.capital_equity += credit_amt
                    pool.deposits_in[dep_id] = pool.deposits_in.get(dep_id, 0.0) + credit_amt
                    pool.capital_equity -= credit_amt
                    depositor.tick_claim_income += credit_amt
                    stats["deposit_interest_paid"] += credit_amt
                    if acc is not None:
                        acc.record_deposit_interest(depositor, credit_amt)  # type: ignore[attr-defined]

        assert abs(pool.balance_sheet_gap()) < 1e-6, f"Pool {pool.id} gap={pool.balance_sheet_gap()}"
    return stats


def _resolve_claim_authority_and_floor(
    world: WorldState, claim: Claim
) -> Tuple[bool, float, Optional[Actor], float]:
    """Return (authorized, protected_floor, agent, fee_rate) for a Claim without assuming single-claim pool."""
    agent: Optional[Actor] = None
    fee_rate = 0.0
    claim_prio = 0

    if claim.mandate_id:
        m = world.mandates.get(claim.mandate_id)
        if m is None or not m.active:
            return False, 0.0, None, 0.0
        agent = world.actors.get(m.agent_id)
        fee_rate = m.fee_rate
        claim_prio = m.priority

    protected_floor = 0.0
    if claim.asset != "money":
        veto_targets = [f"pop:{claim.payer_id}"]
        if claim.unit_id:
            veto_targets.append(claim.unit_id)
        for vt in veto_targets:
            # Check ALL active l1_floor_veto mandates on target that outrank claim_prio
            for m in world.mandates.values():
                if not m.active or m.action != "l1_floor_veto" or m.target_ref != vt:
                    continue
                if m.priority > claim_prio:
                    floor_val = m.params.get(f"min_{claim.asset}", 0.0)
                    if claim.asset == "grain":
                        floor_val = max(floor_val, m.params.get("min_grain", 0.0))
                    if floor_val > protected_floor:
                        protected_floor = floor_val

    return True, protected_floor, agent, fee_rate


def _effective_period_due(world: WorldState, claim: Claim, raw_due: float) -> float:
    """Compute legally accrued period due: 0 if contract terminated; adjusted by higher-priority rent_reduction Mandate."""
    if not claim.active:
        return 0.0
    due = max(0.0, raw_due)
    if due <= EPS:
        return 0.0
    claim_prio = world.mandates[claim.mandate_id].priority if (claim.mandate_id and claim.mandate_id in world.mandates) else 0
    targets = [f"pop:{claim.payer_id}"]
    if claim.unit_id:
        targets.append(claim.unit_id)
    for m in world.mandates.values():
        if not m.active or m.action != "rent_reduction" or m.target_ref not in targets:
            continue
        if m.priority > claim_prio and claim.rule_type in ("fixed", "share_output"):
            if "rate_multiplier" in m.params:
                due *= max(0.0, min(1.0, m.params["rate_multiplier"]))
            if "max_due" in m.params:
                due = min(due, max(0.0, m.params["max_due"]))
    return due


def settle_claims_waterfall(
    world: WorldState,
    claims_to_settle: List[Claim],
    due_overrides: Optional[Dict[str, float]] = None,
) -> Dict[str, float]:
    """Execute priority waterfall settlement with shared-floor protection & pro-rata same-priority sharing."""
    due_overrides = due_overrides or {}
    acc = world.tick_accountant

    grouped: Dict[Tuple[str, str], List[Claim]] = {}
    for c in claims_to_settle:
        grouped.setdefault((c.payer_id, c.asset), []).append(c)

    totals = {"in_kind_paid": 0.0, "money_paid": 0.0, "new_arrears": 0.0}

    for (payer_id, asset), group in grouped.items():
        payer = world.actors[payer_id]
        priorities = sorted({c.priority for c in group})
        for prio in priorities:
            tier_claims = [c for c in group if c.priority == prio]
            avail = payer.total_liquid_money() if asset == "money" else payer.inventory.get(asset, 0.0)

            meta: Dict[str, Tuple[float, float, Optional[Actor], float]] = {}
            allocs: Dict[str, float] = {}
            floors: Dict[str, float] = {}

            for c in tier_claims:
                raw_due = due_overrides.get(c.id, c.rate_or_amount)
                period_due = _effective_period_due(world, c, raw_due)
                c.last_due = period_due
                total_due = c.arrears + period_due

                authorized, floor_val, agent, fee_rate = _resolve_claim_authority_and_floor(world, c)
                ind_cap = max(0.0, avail - floor_val) if authorized else 0.0
                executable = min(total_due, ind_cap)

                meta[c.id] = (period_due, floor_val, agent, fee_rate)
                allocs[c.id] = executable
                floors[c.id] = floor_val

            # Enforce SHARED-POOL protection across all floor thresholds from largest floor down to 0.0!
            # Guarantees sum_{c: floor_c >= F} alloc[c] <= max(0, avail - F) for EVERY active floor F AND sum_all <= avail.
            distinct_floors = sorted(set(floors.values()) | {0.0}, reverse=True)
            for fl in distinct_floors:
                subset_ids = [c.id for c in tier_claims if floors[c.id] >= fl - 1e-12]
                allowed = max(0.0, avail - fl)
                cur_sum = sum(allocs[cid] for cid in subset_ids)
                if cur_sum > allowed + EPS:
                    scale = allowed / cur_sum
                    for cid in subset_ids:
                        allocs[cid] *= scale

            for c in tier_claims:
                period_due, _, agent, fee_rate = meta[c.id]
                pay_amt = allocs[c.id]
                payee = world.actors[c.payee_id]
                is_wage = c.rule_type in ("wage_prepaid", "wage_post_sale")
                cat = "wage" if is_wage else "claim"

                if pay_amt > EPS:
                    commission = pay_amt * fee_rate if (agent and agent.id != payee.id) else 0.0
                    net_to_payee = pay_amt - commission
                    if asset == "money":
                        actual_net = transfer_money(world, payer, payee, net_to_payee, category=cat)
                        actual_fee = (
                            transfer_money(world, payer, agent, commission, category="wage")
                            if (agent and commission > EPS)
                            else 0.0
                        )
                        actual_paid = actual_net + actual_fee
                        totals["money_paid"] += actual_paid
                        if is_wage:
                            payee.tick_wage_income += actual_net
                        else:
                            payee.tick_claim_income += actual_net
                        if agent and actual_fee > EPS:
                            agent.tick_wage_income += actual_fee
                    else:
                        actual_paid = min(pay_amt, payer.inventory.get(asset, 0.0))
                        actual_fee = actual_paid * fee_rate if (agent and agent.id != payee.id) else 0.0
                        actual_net = actual_paid - actual_fee
                        payer.inventory[asset] = max(0.0, payer.inventory.get(asset, 0.0) - actual_paid)
                        payee.inventory[asset] = payee.inventory.get(asset, 0.0) + actual_net
                        if acc is not None and payer.market_zone_id != payee.market_zone_id:
                            acc.record_cross_zone_transfer(payer.market_zone_id, payee.market_zone_id, asset, actual_net)  # type: ignore[attr-defined]
                        if agent and actual_fee > EPS:
                            agent.inventory[asset] = agent.inventory.get(asset, 0.0) + actual_fee
                            if acc is not None and payer.market_zone_id != agent.market_zone_id:
                                acc.record_cross_zone_transfer(payer.market_zone_id, agent.market_zone_id, asset, actual_fee)  # type: ignore[attr-defined]
                        totals["in_kind_paid"] += actual_paid
                        mz = world.market_zones[payer.market_zone_id]
                        ref_p = mz.prices.get(asset, 1.0)
                        payee.tick_claim_income += actual_net * ref_p
                        if agent and actual_fee > EPS:
                            agent.tick_wage_income += actual_fee * ref_p
                else:
                    actual_paid = 0.0

                c.last_paid = actual_paid
                old_cleared = min(c.arrears, actual_paid)
                rem_paid = max(0.0, actual_paid - old_cleared)
                current_paid = min(period_due, rem_paid)
                unpaid_current = max(0.0, period_due - current_paid)
                c.last_arrears_paid = old_cleared
                c.last_current_paid = current_paid
                c.last_new_arrears = unpaid_current if c.accrue_arrears else 0.0

                c.arrears = max(0.0, c.arrears - old_cleared)
                if c.accrue_arrears and unpaid_current > EPS:
                    c.arrears += unpaid_current
                    totals["new_arrears"] += unpaid_current
                if c.arrears > EPS:
                    c.overdue_ticks += 1
                else:
                    c.overdue_ticks = 0

                # Track wage-specific SNA Production Account flows
                if acc is not None and is_wage and c.unit_id:
                    acc.unit_wages_paid[c.unit_id] = acc.unit_wages_paid.get(c.unit_id, 0.0) + actual_paid  # type: ignore[attr-defined]
                    acc.unit_wages_arrears_paid[c.unit_id] = acc.unit_wages_arrears_paid.get(c.unit_id, 0.0) + old_cleared  # type: ignore[attr-defined]
                    acc.unit_wages_new_arrears[c.unit_id] = acc.unit_wages_new_arrears.get(c.unit_id, 0.0) + c.last_new_arrears  # type: ignore[attr-defined]

    return totals


def resolve_overdue_debts(world: WorldState) -> List[StateOp]:
    """Stage 6: Mandatory 3-valve debt resolution (Seizure / Bailout / Bankruptcy Write-off) per individual contract."""
    ops: List[StateOp] = []

    # 1. Resolve overdue CreditPool loan contracts
    for pool in world.credit_pools():
        for loan_id in sorted(list(pool.loans_out.keys())):
            rec = pool.loans_out.get(loan_id)
            if rec is None or rec.principal <= EPS or rec.overdue_ticks < rec.overdue_threshold:
                continue
            borrower = world.actors[rec.borrower_id]

            # Valve 1: Collateral Seizure
            if rec.resolution_rule == ResolutionRule.COLLATERAL_SEIZURE and rec.collateral_fund_id:
                fund = world.funds.get(rec.collateral_fund_id)
                if fund and fund.owner_id == borrower.id and fund.capacity > EPS:
                    seize_value = fund.capacity * fund.valuation_per_unit
                    debt_offset = min(rec.principal, seize_value)
                    owner_mandate = world.has_active_mandate(pool.id, "own_pool")
                    new_owner_id = owner_mandate.principal_id if owner_mandate else pool.id
                    fund.owner_id = new_owner_id
                    fund.operator_id = new_owner_id
                    for u in world.units.values():
                        if u.operator_id == borrower.id and fund.id in u.bound_fund_ids:
                            u.bound_fund_ids.remove(fund.id)

                    rec.principal -= debt_offset
                    pool.capital_equity -= debt_offset
                    rec.overdue_ticks = 0
                    op = StateOp(
                        op_id=f"T{world.tick}-SEIZE-{pool.id}-{loan_id}-{fund.id}",
                        tick=world.tick,
                        actor_id=pool.id,
                        mandate_id=owner_mandate.id if owner_mandate else None,
                        op_type="CollateralSeizure",
                        summary=f"{pool.name} 因合同 {loan_id} 扣押 {borrower.name} 抵押资产 {fund.id}({fund.capacity:.1f}单位) 抵债 {debt_offset:.2f}b",
                        payload={
                            "loan_id": loan_id,
                            "fund_id": fund.id,
                            "from": borrower.id,
                            "to": new_owner_id,
                            "debt_offset": debt_offset,
                        },
                    )
                    ops.append(op)
                    world.op_log.append(op)

                    if rec.principal <= EPS:
                        del pool.loans_out[loan_id]
                    _sync_borrower_loan_mirror(pool, borrower)
                    _absorb_negative_pool_equity(world, pool, ops)
                    assert abs(pool.balance_sheet_gap()) < 1e-6
                    continue

            # Valve 2: Bailout / Guarantor Rollover (creates new distinct contract on guarantor!)
            if rec.resolution_rule == ResolutionRule.BAILOUT_ROLLOVER and rec.guarantor_id:
                guarantor = world.actors.get(rec.guarantor_id)
                if guarantor is not None and guarantor.id != borrower.id:
                    assumed = rec.principal
                    del pool.loans_out[loan_id]
                    _sync_borrower_loan_mirror(pool, borrower)
                    new_lid = f"LN-{pool.id}-{pool.next_loan_seq:04d}"
                    pool.next_loan_seq += 1
                    pool.loans_out[new_lid] = LoanRecord(
                        loan_id=new_lid,
                        borrower_id=guarantor.id,
                        principal=assumed,
                        interest_rate=rec.interest_rate * 0.5,
                        is_working_capital=False,
                        originated_tick=world.tick,
                        term_ticks=8,
                        amortization_rate=0.125,
                        overdue_threshold=4,
                        resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
                    )
                    _sync_borrower_loan_mirror(pool, guarantor)
                    op = StateOp(
                        op_id=f"T{world.tick}-BAILOUT-{pool.id}-{loan_id}",
                        tick=world.tick,
                        actor_id=guarantor.id,
                        mandate_id=None,
                        op_type="DebtBailout",
                        summary=f"{guarantor.name} 担保接盘 {borrower.name} 合同 {loan_id} 逾期债务 {assumed:.2f}b（新合同 {new_lid}）",
                        payload={"old_loan_id": loan_id, "new_loan_id": new_lid, "from": borrower.id, "guarantor": guarantor.id, "amount": assumed},
                    )
                    ops.append(op)
                    world.op_log.append(op)
                    assert abs(pool.balance_sheet_gap()) < 1e-6
                    continue

            # Valve 3: Bankruptcy & Mandatory Write-off
            liquidated = transfer_money(
                world, borrower, pool, rec.principal, is_equity_income_for_pool=False, category="loan_repayment"
            )
            rec.principal = max(0.0, rec.principal - liquidated)
            writeoff = rec.principal
            if writeoff > EPS:
                rec.principal = 0.0
                pool.capital_equity -= writeoff
                del pool.loans_out[loan_id]
                _sync_borrower_loan_mirror(pool, borrower)
                op = StateOp(
                    op_id=f"T{world.tick}-WRITEOFF-{pool.id}-{loan_id}",
                    tick=world.tick,
                    actor_id=pool.id,
                    mandate_id=None,
                    op_type="BankruptcyWriteoff",
                    summary=f"{borrower.name} 合同 {loan_id} 破产清算实还 {liquidated:.2f}b，坏账核销 {writeoff:.2f}b（冲减 {pool.name} 权益）",
                    payload={"loan_id": loan_id, "borrower": borrower.id, "liquidated": liquidated, "writeoff": writeoff},
                )
                ops.append(op)
                world.op_log.append(op)
                _absorb_negative_pool_equity(world, pool, ops)
            elif rec.principal <= EPS:
                del pool.loans_out[loan_id]
                _sync_borrower_loan_mirror(pool, borrower)

            assert abs(pool.balance_sheet_gap()) < 1e-6

    # 2. Resolve overdue Claims (eviction terminates future rent accrual while strictly retaining old arrears!)
    for claim in list(world.claims.values()):
        if claim.arrears <= EPS or claim.overdue_ticks < claim.overdue_threshold:
            continue
        payer = world.actors[claim.payer_id]
        payee = world.actors[claim.payee_id]

        if claim.resolution_rule == ResolutionRule.COLLATERAL_SEIZURE and claim.collateral_fund_id:
            fund = world.funds.get(claim.collateral_fund_id)
            evict_m = world.has_active_mandate(claim.unit_id or fund.id, "evict") if fund else None
            if fund and fund.operator_id == payer.id and evict_m is not None:
                fund.operator_id = fund.owner_id
                if claim.unit_id and claim.unit_id in world.units:
                    u = world.units[claim.unit_id]
                    if fund.id in u.bound_fund_ids:
                        u.bound_fund_ids.remove(fund.id)
                # CRITICAL FIX: Terminate future rent accrual upon eviction while preserving historical arrears!
                claim.active = False
                claim.terminated_tick = world.tick
                claim.termination_reason = "eviction"
                claim.overdue_ticks = 0
                op = StateOp(
                    op_id=f"T{world.tick}-EVICT-{claim.id}",
                    tick=world.tick,
                    actor_id=evict_m.agent_id,
                    mandate_id=evict_m.id,
                    op_type="TransferAssetRight",
                    summary=f"{payee.name} 凭授权({evict_m.id})因欠租 {claim.arrears:.2f}{claim.asset} 终止租约 {claim.id} 并收回 {fund.id}({fund.capacity:.1f}单位) 经营权（停计新租，旧欠独立留存）",
                    payload={
                        "claim_id": claim.id,
                        "fund_id": fund.id,
                        "from": payer.id,
                        "to": fund.owner_id,
                        "reclaimed_capacity": fund.capacity,
                        "retained_arrears": claim.arrears,
                        "effective_tick": world.tick,
                        "lease_terminated": True,
                    },
                )
                ops.append(op)
                world.op_log.append(op)
        elif claim.resolution_rule == ResolutionRule.BAILOUT_ROLLOVER and claim.guarantor_id:
            guarantor = world.actors.get(claim.guarantor_id)
            if guarantor and claim.asset == "money":
                assumed = claim.arrears
                paid = transfer_money(world, guarantor, payee, assumed, category="claim")
                claim.arrears = max(0.0, claim.arrears - paid)
                claim.overdue_ticks = 0
                op = StateOp(
                    op_id=f"T{world.tick}-CLAIM-BAILOUT-{claim.id}",
                    tick=world.tick,
                    actor_id=guarantor.id,
                    mandate_id=None,
                    op_type="ClaimGuaranteeBailout",
                    summary=f"{guarantor.name} 财政担保垫付 {payer.name} 欠 {payee.name} 的 {paid:.2f}b",
                    payload={"claim_id": claim.id, "guarantor": guarantor.id, "paid": paid},
                )
                ops.append(op)
                world.op_log.append(op)

    return ops


def _absorb_negative_pool_equity(world: WorldState, pool: CreditPool, ops: List[StateOp]) -> None:
    """If bad debt wipes out CreditPool equity, transmit excess loss pro-rata to depositors (SFC exact)."""
    if pool.capital_equity >= -EPS:
        return
    excess_loss = -pool.capital_equity
    total_dep = pool.total_deposits
    if total_dep <= EPS:
        return
    acc = world.tick_accountant
    haircut = min(1.0, excess_loss / total_dep)
    actual_cut = 0.0
    for dep_id in list(pool.deposits_in.keys()):
        bal = pool.deposits_in[dep_id]
        cut = bal * haircut
        depositor = world.actors[dep_id]
        pool.deposits_in[dep_id] -= cut
        depositor.deposits[pool.id] -= cut
        if isinstance(depositor, CreditPool):
            depositor.capital_equity -= cut
        if acc is not None:
            acc.record_haircut(depositor, cut)  # type: ignore[attr-defined]
        _clean_zero(pool.deposits_in, dep_id)
        _clean_zero(depositor.deposits, pool.id)
        actual_cut += cut
    pool.capital_equity += actual_cut
    for other_pool in world.credit_pools():
        if other_pool.id != pool.id and other_pool.capital_equity < -EPS:
            _absorb_negative_pool_equity(world, other_pool, ops)
    op = StateOp(
        op_id=f"T{world.tick}-BANK-HAIRCUT-{pool.id}",
        tick=world.tick,
        actor_id=pool.id,
        mandate_id=None,
        op_type="DepositorHaircut",
        summary=f"{pool.name} 坏账击穿资本金，按 {haircut*100:.1f}% 向存款人传导损失 {actual_cut:.2f}b",
        payload={"pool_id": pool.id, "haircut": haircut, "loss": actual_cut},
    )
    ops.append(op)
    world.op_log.append(op)
