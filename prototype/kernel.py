"""Deterministic 6-Stage SFC Kernel, Opening-Inventory Production, Progress-Based Cohorts, SNA Accounts & Micro-Conservation."""

from __future__ import annotations

from typing import Dict, List, Optional, Tuple

from .accounting import TickAccountant, build_sna_tables, verify_micro_conservation
from .clearing import BuyIntent, SellOffer, clear_single_good_pool, route_spatial_network_flows
from .finance import (
    EPS,
    deposit_cash_to_pool,
    originate_loan,
    resolve_overdue_debts,
    service_credit_pools,
    settle_claims_waterfall,
    transfer_money,
)
from .models import (
    SKILL_ORDER,
    Actor,
    Claim,
    CommodityKind,
    CommodityTier,
    ConservationLedger,
    CreditPool,
    ExpansionOrder,
    ExternalMarket,
    FundAsset,
    LaborBinding,
    LineState,
    MilitaryForce,
    Organization,
    Pop,
    ProductionUnit,
    Project,
    ResolutionRule,
    SchoolReservoir,
    SkillTier,
    StateOp,
    TradeAccess,
    WageRegime,
    WorldState,
)


# ---------------------------------------------------------------------------
# Unified Atomic StateOps Helpers (reusable by scripts, policies & Agents)
# ---------------------------------------------------------------------------

def op_transfer_inventory(
    world: WorldState,
    src_id: str,
    dst_id: str,
    good_id: str,
    amount: float,
    *,
    from_reserve: bool = False,
    to_reserve: bool = False,
    mandate_id: Optional[str] = None,
    summary: Optional[str] = None,
) -> float:
    """Unified auditable physical inventory/reserve transfer keeping per-zone conservation exact."""
    if amount <= EPS:
        return 0.0
    if mandate_id is not None:
        m = world.mandates.get(mandate_id)
        if m is None or not m.active:
            return 0.0
    src = world.actors[src_id]
    dst = world.actors[dst_id]
    src_bucket = src.isolated_reserves if from_reserve else src.inventory
    dst_bucket = dst.isolated_reserves if to_reserve else dst.inventory
    qty = min(max(0.0, amount), src_bucket.get(good_id, 0.0))
    if qty <= EPS:
        return 0.0
    src_bucket[good_id] = max(0.0, src_bucket.get(good_id, 0.0) - qty)
    dst_bucket[good_id] = dst_bucket.get(good_id, 0.0) + qty

    acc = world.tick_accountant
    if acc is not None and src.market_zone_id != dst.market_zone_id:
        acc.record_cross_zone_transfer(src.market_zone_id, dst.market_zone_id, good_id, qty)  # type: ignore[attr-defined]

    world.op_log.append(
        StateOp(
            op_id=f"T{world.tick}-XFER-{src_id}-{dst_id}-{good_id}-{len(world.op_log)}",
            tick=world.tick,
            actor_id=world.mandates[mandate_id].agent_id if (mandate_id and mandate_id in world.mandates) else src_id,
            mandate_id=mandate_id,
            op_type="TransferInventory",
            summary=summary or f"{src.name} 调拨 {qty:.1f} 单位 {good_id} 至 {dst.name}",
            payload={
                "from": src_id,
                "to": dst_id,
                "good_id": good_id,
                "qty": qty,
                "from_reserve": from_reserve,
                "to_reserve": to_reserve,
                "effective_tick": world.tick,
            },
        )
    )
    return qty


def op_release_strategic_reserve(
    world: WorldState,
    org_id: str,
    good_id: str,
    amount: float,
    mandate_id: str,
    *,
    target_actor_id: Optional[str] = None,
) -> float:
    """Release standard Flow commodity from an Organization's isolated reserve into tradable inventory."""
    m = world.mandates.get(mandate_id)
    if m is None or not m.active or m.action != "reserve_release":
        return 0.0
    org = world.actors[org_id]
    dst = world.actors[target_actor_id] if target_actor_id else org
    avail = org.isolated_reserves.get(good_id, 0.0)
    qty = min(max(0.0, amount), avail)
    if qty <= EPS:
        return 0.0
    org.isolated_reserves[good_id] = max(0.0, avail - qty)
    dst.inventory[good_id] = dst.inventory.get(good_id, 0.0) + qty

    acc = world.tick_accountant
    if acc is not None and org.market_zone_id != dst.market_zone_id:
        acc.record_cross_zone_transfer(org.market_zone_id, dst.market_zone_id, good_id, qty)  # type: ignore[attr-defined]

    world.op_log.append(
        StateOp(
            op_id=f"T{world.tick}-RESERVE-REL-{org_id}-{dst.id}-{good_id}-{len(world.op_log)}",
            tick=world.tick,
            actor_id=m.agent_id,
            mandate_id=m.id,
            op_type="ReleaseStrategicReserve",
            summary=f"{org.name} 凭授权释放隔离储备 {qty:.1f} 单位 {good_id} 至 {dst.name}({dst.market_zone_id})",
            payload={"org_id": org_id, "target_actor_id": dst.id, "good_id": good_id, "qty": qty, "effective_tick": world.tick},
        )
    )
    return qty


def op_switch_recipe(
    world: WorldState, unit_id: str, target_recipe_id: str, mandate_id: Optional[str] = None
) -> bool:
    """Initiate civilian-to-military (or any) recipe conversion with lag & conversion cost."""
    unit = world.units[unit_id]
    recipe = world.recipes[target_recipe_id]
    if mandate_id:
        m = world.mandates.get(mandate_id)
        if m is None or not m.active or m.action != "switch_recipe":
            return False
    compatible = any(target_recipe_id in world.funds[fid].compatible_recipes for fid in unit.bound_fund_ids)
    if not compatible:
        return False
    op_actor = world.actors[unit.operator_id]
    if recipe.conversion_cost > EPS:
        if op_actor.total_liquid_money() + EPS < recipe.conversion_cost:
            return False
        recipient = _find_cost_recipient(world, op_actor)
        transfer_money(world, op_actor, recipient, recipe.conversion_cost, category="capex")
        recipient.tick_operating_income += recipe.conversion_cost

    unit.line_state = LineState.CONVERTING
    unit.converting_to_recipe_id = target_recipe_id
    unit.conversion_remaining_ticks = max(1, recipe.conversion_ticks)
    world.op_log.append(
        StateOp(
            op_id=f"T{world.tick}-SWITCH-{unit_id}-{target_recipe_id}",
            tick=world.tick,
            actor_id=unit.operator_id,
            mandate_id=mandate_id,
            op_type="SwitchRecipe",
            summary=f"{unit.name} 启动转产 -> {recipe.name}（停产改造 {unit.conversion_remaining_ticks} 期，耗资 {recipe.conversion_cost:.1f}b）",
            payload={"unit_id": unit_id, "target_recipe": target_recipe_id, "effective_tick": world.tick},
        )
    )
    return True


def op_convert_reclaimed_land(
    world: WorldState,
    reclaimed_fund_id: str,
    target_unit_id: str,
    source_pop_id: str,
    *,
    mandate_id: Optional[str] = None,
    max_equipment_area: float,
    prepared_seeds: float,
    seed_per_area: float,
    wage_budget: float,
    consented_hours: float,
    max_open_positions: int,
    hours_per_position: float,
    hours_per_area: float,
    wage_per_hour: float,
    skill_tier: SkillTier = SkillTier.T0,
    is_guaranteed: bool = True,
) -> Dict[str, float]:
    """Auditable Mode-Transition StateOp matching Excel '下季变迁': splits reclaimed Fund into converted + unassigned."""
    if mandate_id is not None:
        m = world.mandates.get(mandate_id)
        if m is None or not m.active:
            return {"converted_area": 0.0, "unassigned_area": 0.0, "hired_workers": 0.0, "contracted_hours": 0.0}

    fund = world.funds[reclaimed_fund_id]
    target_unit = world.units[target_unit_id]
    source_pop = world.actors[source_pop_id]
    assert isinstance(source_pop, Pop)

    area_by_seed = prepared_seeds / max(seed_per_area, EPS)
    max_area_phys = min(fund.capacity, max_equipment_area, area_by_seed)

    # Whole-position hiring constrained simultaneously by source headcount, consented hours, wage budget, open slots & physical area
    avail_workers = source_pop.working_age_by_tier[skill_tier] - source_pop.alloc_military[skill_tier] - source_pop.alloc_in_training[skill_tier]
    pos_by_pop = int(avail_workers + 1e-9)
    pos_by_hours = int(consented_hours / max(hours_per_position, EPS) + 1e-9)
    pos_by_budget = int(wage_budget / max(hours_per_position * wage_per_hour, EPS) + 1e-9)
    pos_by_area = int((max_area_phys * hours_per_area) / max(hours_per_position, EPS) + 1e-9)
    hired_workers = float(max(0, min(max_open_positions, pos_by_pop, pos_by_hours, pos_by_budget, pos_by_area)))

    contracted_hours = hired_workers * hours_per_position
    converted_area = min(max_area_phys, contracted_hours / max(hours_per_area, EPS))
    unassigned_area = max(0.0, fund.capacity - converted_area)

    if converted_area > EPS:
        # Split the reclaimed Fund cleanly without changing total area conservation!
        fund.capacity = unassigned_area
        conv_fid = f"{fund.id}-CONV-T{world.tick}"
        world.funds[conv_fid] = FundAsset(
            id=conv_fid,
            fund_type=fund.fund_type,
            node_id=fund.node_id,
            owner_id=fund.owner_id,
            operator_id=target_unit.operator_id,
            capacity=converted_area,
            spec_rating=fund.spec_rating,
            depreciation_rate=fund.depreciation_rate,
            compatible_recipes=list(fund.compatible_recipes),
            valuation_per_unit=fund.valuation_per_unit,
        )
        target_unit.bound_fund_ids.append(conv_fid)
        target_unit.labor_bindings.append(
            LaborBinding(
                pop_id=source_pop.id,
                skill_tier=skill_tier,
                requested_workers=hired_workers,
                priority=1,
                wage_per_hour=wage_per_hour,
                is_guaranteed=is_guaranteed,
            )
        )

    world.op_log.append(
        StateOp(
            op_id=f"T{world.tick}-CONVERT-{reclaimed_fund_id}-{target_unit_id}",
            tick=world.tick,
            actor_id=fund.owner_id,
            mandate_id=mandate_id,
            op_type="ModeTransitionExpand",
            summary=(
                f"{fund.owner_id} 将收回地 {reclaimed_fund_id} 转为 {target_unit.name} 雇佣经营 {converted_area:.1f} 单位"
                f"（招工 {hired_workers:.0f} 人 / {contracted_hours:.0f} 工时，待安排 {unassigned_area:.1f} 单位）"
            ),
            payload={
                "source_fund_id": reclaimed_fund_id,
                "target_unit_id": target_unit_id,
                "source_pop_id": source_pop_id,
                "converted_area": converted_area,
                "unassigned_area": unassigned_area,
                "hired_workers": hired_workers,
                "contracted_hours": contracted_hours,
                "effective_tick": world.tick,
            },
        )
    )
    return {
        "converted_area": converted_area,
        "unassigned_area": unassigned_area,
        "hired_workers": hired_workers,
        "contracted_hours": contracted_hours,
    }


def op_conscript_manpower(
    world: WorldState,
    country_id: str,
    owner_org_id: str,
    branch: str,
    skill_tier: SkillTier,
    requested_count: float,
    mandate_id: str,
) -> float:
    """Conscript working-age personnel from Pops in `country_id` obeying Reserved Occupations & single-source conservation."""
    m = world.mandates.get(mandate_id)
    if m is None or not m.active or m.action != "conscript":
        return 0.0

    rem = requested_count
    drafted_total = 0.0
    candidate_pops = [p for p in world.pops() if p.country_id == country_id]

    for pass_name in ("idle", "active"):
        for pop in candidate_pops:
            if rem <= EPS:
                break
            reserved_m = world.has_active_mandate(f"pop:{pop.id}", "reserved_occupation")
            if reserved_m is not None and reserved_m.params.get(skill_tier.value, 0.0) >= 1.0:
                continue

            pool_avail = pop.alloc_idle_domestic[skill_tier] if pass_name == "idle" else pop.alloc_active_labor[skill_tier]
            take = min(rem, max(0.0, pool_avail))
            if take <= EPS:
                continue

            if pass_name == "idle":
                pop.alloc_idle_domestic[skill_tier] -= take
            else:
                pop.alloc_active_labor[skill_tier] -= take
            pop.alloc_military[skill_tier] += take

            fid = f"FORCE-{country_id}-{branch}-{pop.id}-{skill_tier.value}"
            if fid in world.military_forces:
                world.military_forces[fid].headcount += take
            else:
                world.military_forces[fid] = MilitaryForce(
                    id=fid,
                    name=f"{country_id}-{branch}({pop.name}/{skill_tier.value})",
                    country_id=country_id,
                    owner_org_id=owner_org_id,
                    branch=branch,
                    pop_id=pop.id,
                    skill_tier=skill_tier,
                    headcount=take,
                )
            rem -= take
            drafted_total += take

    if drafted_total > EPS:
        world.op_log.append(
            StateOp(
                op_id=f"T{world.tick}-CONSCRIPT-{country_id}-{branch}-{skill_tier.value}",
                tick=world.tick,
                actor_id=m.agent_id,
                mandate_id=m.id,
                op_type="ConscriptManpower",
                summary=f"{country_id} 征召 {skill_tier.value} 人员 {drafted_total:.1f} 人入 {branch}（申请 {requested_count:.1f}）",
                payload={"country_id": country_id, "branch": branch, "tier": skill_tier.value, "drafted": drafted_total},
            )
        )
    return drafted_total


def op_apply_combat_casualties(
    world: WorldState,
    ledger: ConservationLedger,
    force_id: str,
    killed: float,
    disabled: float,
    pension_per_disabled: float = 0.25,
) -> Tuple[float, float]:
    """Apply wartime KIA & disabled veterans with exact 3-bucket population conservation & pension Claims."""
    force = world.military_forces.get(force_id)
    if force is None or force.headcount <= EPS:
        return 0.0, 0.0
    pop = world.actors[force.pop_id]
    assert isinstance(pop, Pop)

    total_loss = min(force.headcount, max(0.0, killed) + max(0.0, disabled))
    if total_loss <= EPS:
        return 0.0, 0.0
    scale = total_loss / (killed + disabled) if (killed + disabled) > EPS else 0.0
    actual_k = killed * scale
    actual_d = disabled * scale

    force.headcount -= (actual_k + actual_d)
    pop.alloc_military[force.skill_tier] = max(0.0, pop.alloc_military[force.skill_tier] - (actual_k + actual_d))
    pop.working_age_by_tier[force.skill_tier] = max(0.0, pop.working_age_by_tier[force.skill_tier] - (actual_k + actual_d))
    pop.elderly_disabled += actual_d
    ledger.pop_combat_deaths += actual_k

    if actual_d > EPS and pension_per_disabled > EPS:
        cid = f"CLM-PENSION-{force.country_id}-{pop.id}"
        if cid in world.claims:
            world.claims[cid].rate_or_amount += actual_d * pension_per_disabled
        else:
            world.claims[cid] = Claim(
                id=cid,
                unit_id=None,
                payer_id=force.owner_org_id,
                payee_id=pop.id,
                rule_type="pension",
                asset="money",
                rate_or_amount=actual_d * pension_per_disabled,
                priority=2,
                accrue_arrears=True,
                resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
            )

    world.op_log.append(
        StateOp(
            op_id=f"T{world.tick}-CASUALTY-{force_id}",
            tick=world.tick,
            actor_id=force.owner_org_id,
            mandate_id=None,
            op_type="CombatCasualties",
            summary=f"{force.name} 战损：阵亡 {actual_k:.1f} 人、重伤致残退伍 {actual_d:.1f} 人（转入抚养桶并挂抚恤）",
            payload={"force_id": force_id, "killed": actual_k, "disabled": actual_d},
        )
    )
    return actual_k, actual_d


def op_split_pop_dispossessed(
    world: WorldState,
    source_pop_id: str,
    new_pop_id: str,
    new_pop_name: str,
    fraction: float,
    new_urban_rural: Optional[str] = None,
) -> Optional[Pop]:
    """Split a fraction of a Pop conserving 100% headcount, cash, and inventory (and syncing TickAccountant)."""
    src = world.actors.get(source_pop_id)
    if not isinstance(src, Pop) or fraction <= EPS or fraction >= 1.0 - EPS or new_pop_id in world.actors:
        return None

    new_tiers = {t: 0.0 for t in SKILL_ORDER}
    for t in SKILL_ORDER:
        movable = max(0.0, src.working_age_by_tier[t] - src.alloc_military[t] - src.alloc_in_training[t])
        move = movable * fraction
        src.working_age_by_tier[t] -= move
        rem_idle = min(move, src.alloc_idle_domestic[t])
        src.alloc_idle_domestic[t] -= rem_idle
        rem_act = move - rem_idle
        src.alloc_active_labor[t] = max(0.0, src.alloc_active_labor[t] - rem_act)
        new_tiers[t] = move

    move_youth = src.youth * fraction
    move_elderly = src.elderly_disabled * fraction
    src.youth -= move_youth
    src.elderly_disabled -= move_elderly

    move_cash = src.cash * fraction
    src.cash -= move_cash
    new_inv: Dict[str, float] = {}
    for g, qty in list(src.inventory.items()):
        mq = qty * fraction
        src.inventory[g] -= mq
        if mq > EPS:
            new_inv[g] = mq

    child = Pop(
        id=new_pop_id,
        name=new_pop_name,
        country_id=src.country_id,
        node_id=src.node_id,
        market_zone_id=src.market_zone_id,
        actor_type="pop",
        cash=move_cash,
        inventory=new_inv,
        urban_rural=new_urban_rural or src.urban_rural,
        youth=move_youth,
        working_age_by_tier=new_tiers,
        elderly_disabled=move_elderly,
        participation_rate=src.participation_rate,
        hours_per_worker=src.hours_per_worker,
        l1_per_capita=dict(src.l1_per_capita),
        l2_per_capita=dict(src.l2_per_capita),
        l3_per_capita=dict(src.l3_per_capita),
        savings_propensity=src.savings_propensity,
        preferred_credit_pool_id=src.preferred_credit_pool_id,
        alloc_idle_domestic=dict(new_tiers),
    )
    world.actors[child.id] = child
    acc = world.tick_accountant
    if acc is not None:
        acc.register_new_actor(child)  # type: ignore[attr-defined]
        if move_cash > EPS:
            acc.record_money_transfer(src, child, move_cash, category="transfer")  # type: ignore[attr-defined]

    world.op_log.append(
        StateOp(
            op_id=f"T{world.tick}-SPLIT-{src.id}-{child.id}",
            tick=world.tick,
            actor_id=src.id,
            mandate_id=None,
            op_type="SplitPop",
            summary=f"{src.name} 分化迁出 {child.name}（总人口 {child.total_pop:.1f}，比例 {fraction*100:.0f}%）",
            payload={"source": src.id, "child": child.id, "pop_moved": child.total_pop},
        )
    )
    return child


def _find_cost_recipient(world: WorldState, payer: Actor) -> Actor:
    """Route capital/conversion expenditure to a real actor in the same zone/country (no money black holes)."""
    for a in world.actors.values():
        if a.id != payer.id and a.market_zone_id == payer.market_zone_id and isinstance(a, Pop):
            return a
    for a in world.actors.values():
        if a.id != payer.id and a.country_id == payer.country_id and a.actor_type == "organization":
            return a
    for a in world.actors.values():
        if a.id != payer.id and a.actor_type != "credit_pool":
            return a
    return payer


# ---------------------------------------------------------------------------
# Snapshot & 5 Global + 3 Micro Conservation Invariants
# ---------------------------------------------------------------------------

def _take_snapshot(world: WorldState) -> Dict[str, object]:
    flow_totals: Dict[str, float] = {g: 0.0 for g in world.commodities}
    for a in world.actors.values():
        for g, q in a.inventory.items():
            if g in flow_totals:
                flow_totals[g] += q
        for g, q in a.isolated_reserves.items():
            if g in flow_totals:
                flow_totals[g] += q
    for link in world.transport_links.values():
        for (g, _), q in link.in_transit.items():
            if g in flow_totals:
                flow_totals[g] += q
    for mf in world.military_forces.values():
        for g, q in mf.equipment_stock.items():
            if g in flow_totals:
                flow_totals[g] += q

    base_cash = sum(a.cash for a in world.actors.values())
    fund_caps: Dict[str, float] = {}
    for f in world.funds.values():
        fund_caps[f.fund_type] = fund_caps.get(f.fund_type, 0.0) + f.capacity
    total_pop = sum(p.total_pop for p in world.pops())
    proj_progress = sum(pr.accumulated_progress for pr in world.projects.values() if pr.status == "IN_PROGRESS")
    return {
        "flow": flow_totals,
        "base_cash": base_cash,
        "fund_caps": fund_caps,
        "total_pop": total_pop,
        "proj_progress": proj_progress,
    }


def verify_five_global_invariants(
    world: WorldState,
    open_snap: Dict[str, object],
    ledger: ConservationLedger,
    acc: Optional[TickAccountant] = None,
) -> Dict[str, float]:
    """Assert all 5 OpenSpec global conservation invariants + per-actor/contract/zone micro checks (< 1e-6)."""
    close_snap = _take_snapshot(world)

    # 1. Flow physical conservation across ALL commodities
    max_flow_err = 0.0
    for g in world.commodities:
        open_q = open_snap["flow"][g]  # type: ignore[index]
        close_q = close_snap["flow"][g]  # type: ignore[index]
        prod = ledger.flow_produced.get(g, 0.0)
        cons = (
            ledger.flow_prod_consumed.get(g, 0.0)
            + ledger.flow_house_consumed.get(g, 0.0)
            + ledger.flow_mil_consumed.get(g, 0.0)
            + ledger.flow_spoilage.get(g, 0.0)
            + ledger.flow_service_poured.get(g, 0.0)
            + ledger.flow_service_expired.get(g, 0.0)
        )
        salv = ledger.flow_project_salvage.get(g, 0.0)
        expected = open_q + prod - cons + salv
        err = abs(close_q - expected)
        max_flow_err = max(max_flow_err, err)
        assert err < 1e-6, f"Tick {world.tick} FLOW conservation violated for {g}: open={open_q}, close={close_q}, expected={expected}, err={err}"

    # 2. Money (Base Cash) & Net Financial Assets (SFC) conservation
    base_cash_err = abs(close_snap["base_cash"] - (open_snap["base_cash"] + ledger.central_bank_issuance))  # type: ignore[operator]
    assert base_cash_err < 1e-6, f"Tick {world.tick} BASE CASH conservation violated: err={base_cash_err}"

    max_pool_gap = 0.0
    fin_assets = 0.0
    fin_liabs = 0.0
    for a in world.actors.values():
        fin_assets += sum(a.deposits.values())
        fin_liabs += sum(a.loans.values())
    for pool in world.credit_pools():
        gap = abs(pool.balance_sheet_gap())
        max_pool_gap = max(max_pool_gap, gap)
        assert gap < 1e-6, f"Tick {world.tick} CreditPool {pool.id} balance sheet gap={gap}"
        fin_assets += pool.total_loans
        fin_liabs += pool.total_deposits
    net_fin_err = abs(fin_assets - fin_liabs)
    assert net_fin_err < 1e-6, f"Tick {world.tick} NET FINANCIAL ASSETS != 0: assets={fin_assets}, liabs={fin_liabs}"

    # 3. Fund capacity conservation
    all_ftypes = set(open_snap["fund_caps"].keys()) | set(close_snap["fund_caps"].keys())  # type: ignore[union-attr]
    max_fund_err = 0.0
    for ft in all_ftypes:
        oq = open_snap["fund_caps"].get(ft, 0.0)  # type: ignore[union-attr]
        cq = close_snap["fund_caps"].get(ft, 0.0)  # type: ignore[union-attr]
        exp_f = oq + ledger.fund_built_cap.get(ft, 0.0) - ledger.fund_depreciated_cap.get(ft, 0.0)
        err = abs(cq - exp_f)
        max_fund_err = max(max_fund_err, err)
        assert err < 1e-6, f"Tick {world.tick} FUND conservation violated for {ft}: open={oq}, close={cq}, exp={exp_f}"

    # 4. Population & 3-bucket / 4-skill-tier Single-Source-of-Truth conservation
    expected_pop = (
        open_snap["total_pop"]  # type: ignore[operator]
        + ledger.pop_births
        - ledger.pop_natural_deaths
        - ledger.pop_famine_deaths
        - ledger.pop_combat_deaths
    )
    pop_err = abs(close_snap["total_pop"] - expected_pop)  # type: ignore[operator]
    assert pop_err < 1e-6, f"Tick {world.tick} POPULATION conservation violated: close={close_snap['total_pop']}, exp={expected_pop}"

    max_alloc_err = 0.0
    for p in world.pops():
        for t in SKILL_ORDER:
            alloc_sum = (
                p.alloc_active_labor[t]
                + p.alloc_in_training[t]
                + p.alloc_military[t]
                + p.alloc_idle_domestic[t]
            )
            aerr = abs(alloc_sum - p.working_age_by_tier[t])
            max_alloc_err = max(max_alloc_err, aerr)
            assert aerr < 1e-6, f"Tick {world.tick} Pop {p.id} tier {t} allocation mismatch: {alloc_sum} vs {p.working_age_by_tier[t]}"
            mil_idx = sum(
                mf.headcount for mf in world.military_forces.values() if mf.pop_id == p.id and mf.skill_tier == t
            )
            train_idx = sum(
                sr.headcount
                for sr in world.school_reservoirs
                if sr.pop_id == p.id and not sr.from_youth and sr.source_tier == t
            )
            assert abs(mil_idx - p.alloc_military[t]) < 1e-6, f"Military index drift on {p.id}/{t}"
            assert abs(train_idx - p.alloc_in_training[t]) < 1e-6, f"School index drift on {p.id}/{t}"

    # 5. Discrete Project Progress conservation
    exp_proj = (
        open_snap["proj_progress"]  # type: ignore[operator]
        + ledger.project_progress_poured
        - ledger.project_progress_completed
        - ledger.project_progress_cancelled
    )
    proj_err = abs(close_snap["proj_progress"] - exp_proj)  # type: ignore[operator]
    assert proj_err < 1e-6, f"Tick {world.tick} PROJECT PROGRESS conservation violated: close={close_snap['proj_progress']}, exp={exp_proj}"

    # 6. Per-Actor, Per-Contract & Per-Zone Micro Conservation Verification!
    micro = verify_micro_conservation(world, acc) if acc is not None else {
        "contract_err": 0.0,
        "actor_cf_err": 0.0,
        "zone_flow_err": 0.0,
    }

    report = {
        "tick": float(world.tick),
        "flow_err": max_flow_err,
        "base_cash_err": base_cash_err,
        "net_fin_err": net_fin_err,
        "pool_gap": max_pool_gap,
        "fund_err": max_fund_err,
        "pop_err": pop_err,
        "alloc_err": max_alloc_err,
        "proj_err": proj_err,
        "contract_err": micro["contract_err"],
        "actor_cf_err": micro["actor_cf_err"],
        "zone_flow_err": micro["zone_flow_err"],
    }
    world.conservation_reports.append(report)
    return report


# ---------------------------------------------------------------------------
# 6-Stage Deterministic Period Execution
# ---------------------------------------------------------------------------

def step_world(
    world: WorldState,
    pre_tick_hook=None,
    combat_hook=None,
    *,
    enable_adaptive_policies: bool = True,
    enable_demographics: bool = True,
) -> Dict[str, object]:
    """Advance WorldState by exactly 1 period through all 6 deterministic SFC stages."""
    world.tick += 1
    ledger = ConservationLedger()
    open_snap = _take_snapshot(world)
    acc = TickAccountant.start_tick(world)
    world.tick_accountant = acc

    for a in world.actors.values():
        a.reset_tick_income()

    # Optional scenario hook before Stage 1
    if pre_tick_hook is not None:
        pre_tick_hook(world, ledger)

    # STAGE 1: Manpower/Labor Allocation, Working Capital Loans & Guaranteed Prepaid Wages
    _stage1_manpower_and_prepaid_wages(world)

    # STAGE 2: Opening-Inventory-Isolated Production, Casual Actual-Hour Wages, Cohort Advancement & Batch Crediting
    service_outputs = _stage2_production_and_education(world, ledger)

    # STAGE 3: Non-Market Physical Allocations (Project Pouring, In-Kind Claims, Spoilage)
    _stage3_non_market_allocations(world, ledger, service_outputs)

    # STAGE 4: Adaptive Reserve Release, Multi-Hop Spatial Flow & 3-Round Market Clearing
    if enable_adaptive_policies:
        _run_adaptive_reserve_stabilization(world)
    flow_stats = route_spatial_network_flows(world)
    market_stats = _stage4_three_round_market_clearing(world)

    # STAGE 5: Post-Sale Financial Settlement, Consumption Reproduction & Savings
    _stage5_post_sale_consumption_and_savings(world, ledger, enable_distress_loans=enable_adaptive_policies)

    # STAGE 6: Default Resolution, StateOps/Projects/Cohorts, Physical Capex & Dynamic Class Derivation
    if combat_hook is not None:
        combat_hook(world, ledger)
    default_ops = resolve_overdue_debts(world)
    _stage6_rollover_and_class_derivation(
        world,
        ledger,
        enable_adaptive_capex=enable_adaptive_policies,
        enable_demographics=enable_demographics,
    )

    # Global 5-Invariant + Micro Per-Actor/Contract/Zone Verification
    cons_report = verify_five_global_invariants(world, open_snap, ledger, acc)
    sam = _build_sam_snapshot(world, market_stats, flow_stats)
    world.sam_snapshots.append(sam)
    unit_rows, actor_rows = build_sna_tables(world, acc)
    world.sna_unit_logs.extend(unit_rows)
    world.sna_actor_logs.extend(actor_rows)
    world.tick_accountant = None

    return {
        "tick": world.tick,
        "conservation": cons_report,
        "flow_stats": flow_stats,
        "market_stats": market_stats,
        "default_ops": len(default_ops),
        "sam": sam,
    }


def _stage1_manpower_and_prepaid_wages(world: WorldState) -> None:
    acc = world.tick_accountant

    # 0. CRITICAL FIX: Zero out period accrual on ALL existing CLM-WAGE-* claims before allocating this tick's labor!
    # Guarantees ZERO phantom new wages when requested_workers == 0 or unit is converting/idle, while preserving old arrears.
    for clm in world.claims.values():
        if clm.rule_type in ("wage_post_sale", "wage_prepaid"):
            clm.rate_or_amount = 0.0

    # 1. Reset active_labor & recompute idle_domestic cleanly from single-source-of-truth sub-indices
    for pop in world.pops():
        for t in SKILL_ORDER:
            mil = sum(
                mf.headcount for mf in world.military_forces.values() if mf.pop_id == pop.id and mf.skill_tier == t
            )
            train = sum(
                sr.headcount
                for sr in world.school_reservoirs
                if sr.pop_id == pop.id and not sr.from_youth and sr.source_tier == t
            )
            pop.alloc_military[t] = mil
            pop.alloc_in_training[t] = train
            pop.alloc_active_labor[t] = 0.0
            pop.alloc_idle_domestic[t] = max(0.0, pop.working_age_by_tier[t] - mil - train)

    employable_rem: Dict[Tuple[str, SkillTier], float] = {}
    for pop in world.pops():
        for t in SKILL_ORDER:
            employable_rem[(pop.id, t)] = pop.alloc_idle_domestic[t] * pop.participation_rate

    # 2. Allocate workers deterministically by (priority, unit.id, binding_idx)
    # Skip units that are CONVERTING or have ZERO usable bound Fund capacity (e.g., evicted landless unit!)
    all_requests: List[Tuple[int, str, ProductionUnit, int]] = []
    for unit in world.units.values():
        recipe = world.recipes[unit.active_recipe_id]
        bound_cap = sum(
            world.funds[fid].capacity
            for fid in unit.bound_fund_ids
            if fid in world.funds and world.funds[fid].fund_type == recipe.fund_type
        )
        can_run = (unit.line_state == LineState.ACTIVE) and (bound_cap > EPS)
        for idx, b in enumerate(unit.labor_bindings):
            b.approved_workers = 0.0
            b.contracted_hours = 0.0
            b.actual_hours_worked = 0.0
            b.guaranteed_pay = 0.0
            b.wage_accrued = 0.0
            b.wage_paid_stage1 = 0.0
            if can_run:
                all_requests.append((b.priority, unit.id, unit, idx))
    all_requests.sort(key=lambda x: (x[0], x[1], x[3]))

    for _, _, unit, idx in all_requests:
        b = unit.labor_bindings[idx]
        pop = world.actors[b.pop_id]
        assert isinstance(pop, Pop)
        need = max(0.0, b.requested_workers)
        assigned = 0.0
        req_pos = SKILL_ORDER.index(b.skill_tier)
        for cand_tier in SKILL_ORDER[req_pos:]:
            if need <= EPS:
                break
            avail = employable_rem[(pop.id, cand_tier)]
            take = min(need, avail)
            if take > EPS:
                employable_rem[(pop.id, cand_tier)] -= take
                pop.alloc_idle_domestic[cand_tier] -= take
                pop.alloc_active_labor[cand_tier] += take
                assigned += take
                need -= take
        b.approved_workers = assigned
        b.contracted_hours = assigned * pop.hours_per_worker
        b.guaranteed_pay = b.contracted_hours * b.wage_per_hour if b.is_guaranteed else 0.0

    # 3. Wage Financing & Regime Enforcement
    # Permanent workers (`is_guaranteed=True`) in prepaid regimes receive guaranteed Stage 1 pay;
    # Casual workers (`is_guaranteed=False`) in prepaid regimes have liquidity/credit verified here
    # and are paid strictly by `actual_hours_worked` at the end of Stage 2 (still pre-sale!).
    for unit in sorted(world.units.values(), key=lambda u: u.id):
        unit.last_wc_borrowed = 0.0
        if unit.line_state != LineState.ACTIVE:
            continue
        operator = world.actors[unit.operator_id]
        wage_bindings = [b for b in unit.labor_bindings if b.pop_id != unit.operator_id and b.approved_workers > EPS]
        if not wage_bindings:
            continue

        total_contracted_bill = sum(b.contracted_hours * b.wage_per_hour for b in wage_bindings)
        guaranteed_bill = sum(b.guaranteed_pay for b in wage_bindings)

        if unit.is_public_education and unit.public_sponsor_org_id:
            sponsor = world.actors[unit.public_sponsor_org_id]
            gap = max(0.0, total_contracted_bill - operator.total_liquid_money())
            if gap > EPS:
                transfer_money(world, sponsor, operator, gap, category="transfer")

        if unit.wage_regime == WageRegime.WORKING_CAPITAL:
            shortfall = max(0.0, total_contracted_bill - operator.total_liquid_money())
            if shortfall > EPS and unit.credit_pool_id:
                pool = world.actors[unit.credit_pool_id]
                assert isinstance(pool, CreditPool)
                borrowed = originate_loan(
                    world,
                    pool,
                    operator,
                    shortfall,
                    is_working_capital=True,
                    resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
                )
                unit.last_wc_borrowed = borrowed
            avail_money = operator.total_liquid_money()
            pay_ratio = min(1.0, avail_money / total_contracted_bill) if total_contracted_bill > EPS else 1.0
            for b in wage_bindings:
                pop = world.actors[b.pop_id]
                assert isinstance(pop, Pop)
                if pay_ratio < 1.0 - 1e-6:
                    returned = b.approved_workers * (1.0 - pay_ratio)
                    b.approved_workers -= returned
                    b.contracted_hours = b.approved_workers * pop.hours_per_worker
                    b.guaranteed_pay = b.contracted_hours * b.wage_per_hour if b.is_guaranteed else 0.0
                    _return_workers_to_idle(pop, b.skill_tier, returned)
                if b.is_guaranteed and b.guaranteed_pay > EPS:
                    paid = transfer_money(world, operator, pop, b.guaranteed_pay, category="wage")
                    b.wage_accrued = b.guaranteed_pay
                    b.wage_paid_stage1 = paid
                    pop.tick_wage_income += paid
                    if acc is not None:
                        acc.unit_wages_accrued[unit.id] = acc.unit_wages_accrued.get(unit.id, 0.0) + b.guaranteed_pay  # type: ignore[attr-defined]
                        acc.unit_wages_paid[unit.id] = acc.unit_wages_paid.get(unit.id, 0.0) + paid  # type: ignore[attr-defined]

        elif unit.wage_regime == WageRegime.CASH_PREPAID:
            avail_money = operator.total_liquid_money()
            pay_ratio = min(1.0, avail_money / total_contracted_bill) if total_contracted_bill > EPS else 1.0
            for b in wage_bindings:
                pop = world.actors[b.pop_id]
                assert isinstance(pop, Pop)
                if pay_ratio < 1.0 - 1e-6:
                    returned = b.approved_workers * (1.0 - pay_ratio)
                    b.approved_workers -= returned
                    b.contracted_hours = b.approved_workers * pop.hours_per_worker
                    b.guaranteed_pay = b.contracted_hours * b.wage_per_hour if b.is_guaranteed else 0.0
                    _return_workers_to_idle(pop, b.skill_tier, returned)
                if b.is_guaranteed and b.guaranteed_pay > EPS:
                    paid = transfer_money(world, operator, pop, b.guaranteed_pay, category="wage")
                    b.wage_accrued = b.guaranteed_pay
                    b.wage_paid_stage1 = paid
                    pop.tick_wage_income += paid
                    if acc is not None:
                        acc.unit_wages_accrued[unit.id] = acc.unit_wages_accrued.get(unit.id, 0.0) + b.guaranteed_pay  # type: ignore[attr-defined]
                        acc.unit_wages_paid[unit.id] = acc.unit_wages_paid.get(unit.id, 0.0) + paid  # type: ignore[attr-defined]


def _return_workers_to_idle(pop: Pop, preferred_tier: SkillTier, count: float) -> None:
    rem = count
    req_pos = SKILL_ORDER.index(preferred_tier)
    for t in SKILL_ORDER[req_pos:]:
        if rem <= EPS:
            break
        take = min(rem, pop.alloc_active_labor[t])
        pop.alloc_active_labor[t] -= take
        pop.alloc_idle_domestic[t] += take
        rem -= take


def _stage2_production_and_education(
    world: WorldState, ledger: ConservationLedger
) -> Dict[Tuple[str, str], float]:
    """Execute strict opening-inventory-isolated production across all ACTIVE units.

    - Flow outputs are staged in `staged_flow_outputs` and batch-credited AFTER Stage 2 (zero traversal-order leak!),
      unless a Recipe explicitly opts into `immediate_intra_tick_delivery=True`.
    - Casual (`is_guaranteed=False`) wages and POST_SALE wage Claims are finalized from exact `actual_hours_worked`.
    - Education/Academy units fund ongoing cohorts FIRST before admitting new students with leftover seats!
    """
    service_outputs: Dict[Tuple[str, str], float] = {}
    staged_flow_outputs: Dict[Tuple[str, str], float] = {}
    acc = world.tick_accountant

    for unit in sorted(world.units.values(), key=lambda u: u.id):
        unit.last_scale = 0.0
        unit.last_outputs = {}
        unit.last_shortfall_scale = 0.0
        recipe = world.recipes[unit.active_recipe_id]
        operator = world.actors[unit.operator_id]
        node = world.nodes[unit.node_id]
        zone = world.market_zones[unit.market_zone_id]

        bound_cap = sum(
            world.funds[fid].capacity
            for fid in unit.bound_fund_ids
            if fid in world.funds and world.funds[fid].fund_type == recipe.fund_type
        )
        installed_scale = (bound_cap / recipe.fund_per_scale) * unit.line_efficiency if recipe.fund_per_scale > EPS else 0.0
        unit.last_installed_scale = installed_scale

        if unit.line_state == LineState.CONVERTING:
            unit.last_bottleneck = "converting"
            unit.last_shortfall_scale = installed_scale
            _finalize_unit_wages_after_production(world, unit, acc)
            continue

        if installed_scale <= EPS:
            unit.last_bottleneck = f"fund:{recipe.fund_type}"
            _finalize_unit_wages_after_production(world, unit, acc)
            continue

        constraints: List[Tuple[float, str]] = [(installed_scale, f"fund:{recipe.fund_type}")]

        for g, req in recipe.flow_inputs.items():
            if req > EPS:
                avail_g = operator.inventory.get(g, 0.0)
                constraints.append((avail_g / req, f"flow:{g}"))

        for req_tier, req_hours in recipe.labor_reqs.items():
            if req_hours > EPS:
                avail_hours = 0.0
                for b in unit.labor_bindings:
                    if b.skill_tier == req_tier:
                        pop = world.actors[b.pop_id]
                        assert isinstance(pop, Pop)
                        avail_hours += b.contracted_hours * pop.labor_efficiency_mod
                constraints.append((avail_hours / req_hours, f"labor:{req_tier.value}"))

        depletable_funds = [
            world.funds[fid]
            for fid in unit.bound_fund_ids
            if fid in world.funds and world.funds[fid].depletable_reserve is not None
        ]
        if depletable_funds:
            total_res = sum(f.depletable_reserve or 0.0 for f in depletable_funds)
            primary_out = sum(recipe.flow_outputs.values())
            if primary_out > EPS:
                constraints.append((total_res / primary_out, "fund:reserve_depleted"))

        actual_scale, bottleneck = min(constraints, key=lambda x: x[0])
        actual_scale = max(0.0, actual_scale)
        unit.last_scale = actual_scale
        unit.last_shortfall_scale = max(0.0, installed_scale - actual_scale)
        unit.last_bottleneck = "full_capacity" if unit.last_shortfall_scale <= 1e-6 else bottleneck

        # Compute exact `actual_hours_worked` per binding from recipe labor requirements & actual_scale
        for req_tier, req_h in recipe.labor_reqs.items():
            tier_bindings = [b for b in unit.labor_bindings if b.skill_tier == req_tier and b.contracted_hours > EPS]
            if not tier_bindings:
                continue
            tot_eff_h = sum(
                b.contracted_hours * world.actors[b.pop_id].labor_efficiency_mod  # type: ignore[attr-defined]
                for b in tier_bindings
            )
            needed_h = actual_scale * req_h
            util = min(1.0, needed_h / max(tot_eff_h, EPS)) if needed_h > EPS else 0.0
            for b in tier_bindings:
                b.actual_hours_worked = b.contracted_hours * util

        # Finalize casual prepaid wages & POST_SALE wage claims using exact actual_hours_worked & is_guaranteed!
        _finalize_unit_wages_after_production(world, unit, acc)

        if actual_scale <= EPS:
            continue

        # Deduct ONLY proportional variable flow inputs from opening inventory
        interm_val = 0.0
        for g, req in recipe.flow_inputs.items():
            used = actual_scale * req
            if used > EPS:
                operator.inventory[g] = max(0.0, operator.inventory.get(g, 0.0) - used)
                interm_val += used * zone.prices.get(g, world.commodities[g].base_price)
                if recipe.is_military_training:
                    ledger.add(ledger.flow_mil_consumed, g, used)
                    if acc is not None:
                        acc.record_zone_flow(acc.zone_mil_consumed, operator.market_zone_id, g, used)  # type: ignore[attr-defined]
                else:
                    ledger.add(ledger.flow_prod_consumed, g, used)
                    if acc is not None:
                        acc.record_zone_flow(acc.zone_prod_consumed, operator.market_zone_id, g, used)  # type: ignore[attr-defined]
        if acc is not None:
            acc.unit_intermediate_val[unit.id] = acc.unit_intermediate_val.get(unit.id, 0.0) + interm_val  # type: ignore[attr-defined]

        # Produce outputs (staged until end of Stage 2 unless recipe explicitly enables intra-tick pipeline!)
        climate_mod = node.climate_factor if recipe.climate_sensitive else 1.0
        gross_val = 0.0
        for g, out_per_scale in recipe.flow_outputs.items():
            qty = actual_scale * out_per_scale * climate_mod
            if qty <= EPS:
                continue
            unit.last_outputs[g] = qty
            ledger.add(ledger.flow_produced, g, qty)
            comm = world.commodities[g]
            if comm.kind == CommodityKind.SERVICE:
                service_outputs[(unit.id, g)] = qty
                if acc is not None:
                    acc.record_zone_flow(acc.zone_produced, unit.market_zone_id, g, qty)  # type: ignore[attr-defined]
                # Value contractual service progress
                unit_contract = sum(
                    c.rate_or_amount
                    for c in world.claims.values()
                    if c.active and c.unit_id == unit.id and c.payee_id == unit.operator_id and c.asset == "money"
                )
                gross_val += unit_contract if unit_contract > EPS else qty * comm.base_price
            else:
                gross_val += qty * zone.prices.get(g, comm.base_price)
                dest = world.actors[unit.direct_output_to_org_id] if unit.direct_output_to_org_id else operator
                if acc is not None:
                    acc.record_zone_flow(acc.zone_produced, unit.market_zone_id, g, qty)  # type: ignore[attr-defined]
                    if dest.market_zone_id != unit.market_zone_id:
                        acc.record_cross_zone_transfer(unit.market_zone_id, dest.market_zone_id, g, qty)  # type: ignore[attr-defined]
                if recipe.immediate_intra_tick_delivery:
                    dest.inventory[g] = dest.inventory.get(g, 0.0) + qty
                else:
                    staged_flow_outputs[(dest.id, g)] = staged_flow_outputs.get((dest.id, g), 0.0) + qty

        if acc is not None:
            acc.unit_gross_output_val[unit.id] = acc.unit_gross_output_val.get(unit.id, 0.0) + gross_val  # type: ignore[attr-defined]

        # Deplete mine reserves proportionally
        if depletable_funds:
            tot_extracted = sum(unit.last_outputs.values())
            tot_res = sum(f.depletable_reserve or 0.0 for f in depletable_funds)
            if tot_res > EPS and tot_extracted > EPS:
                for f in depletable_funds:
                    share = (f.depletable_reserve or 0.0) / tot_res
                    f.depletable_reserve = max(0.0, (f.depletable_reserve or 0.0) - tot_extracted * share)

        # Apply minor physical depreciation on bound funds
        dep_val = 0.0
        for fid in unit.bound_fund_ids:
            f = world.funds.get(fid)
            if f and f.depreciation_rate > EPS and f.capacity > EPS:
                dep = f.capacity * f.depreciation_rate
                f.capacity -= dep
                dep_val += dep * f.valuation_per_unit
                ledger.add(ledger.fund_depreciated_cap, f.fund_type, dep)
        if acc is not None and dep_val > EPS:
            acc.unit_depreciation_val[unit.id] = acc.unit_depreciation_val.get(unit.id, 0.0) + dep_val  # type: ignore[attr-defined]

        # Education / Military Academy: advance EXISTING cohorts FIRST, then admit new intake with remaining seats!
        if (recipe.is_education or recipe.is_military_training) and recipe.education_target_tier:
            _advance_and_enroll_academy(world, unit, recipe, actual_scale)

    # Batch-credit ALL staged Stage 2 Flow outputs at end of Stage 2 (strictly order-independent!)
    for (dest_id, good_id), qty in staged_flow_outputs.items():
        if qty > EPS:
            dest = world.actors[dest_id]
            dest.inventory[good_id] = dest.inventory.get(good_id, 0.0) + qty

    return service_outputs


def _finalize_unit_wages_after_production(world: WorldState, unit: ProductionUnit, acc: Optional[TickAccountant]) -> None:
    """Wire `is_guaranteed` and `actual_hours_worked` into actual casual payouts and POST_SALE wage Claims."""
    operator = world.actors[unit.operator_id]
    wage_bindings = [b for b in unit.labor_bindings if b.pop_id != unit.operator_id and b.approved_workers > EPS]
    if not wage_bindings:
        return

    if unit.wage_regime in (WageRegime.WORKING_CAPITAL, WageRegime.CASH_PREPAID):
        # Pay casual workers (`is_guaranteed=False`) strictly for `actual_hours_worked` (pre-sale!)
        for b in wage_bindings:
            if b.is_guaranteed:
                continue  # Already paid full guaranteed pay in Stage 1
            pop = world.actors[b.pop_id]
            assert isinstance(pop, Pop)
            due = b.actual_hours_worked * b.wage_per_hour
            b.wage_accrued = due
            if due <= EPS:
                continue
            if unit.wage_regime == WageRegime.WORKING_CAPITAL and operator.total_liquid_money() + EPS < due and unit.credit_pool_id:
                pool = world.actors[unit.credit_pool_id]
                if isinstance(pool, CreditPool):
                    borrowed = originate_loan(
                        world,
                        pool,
                        operator,
                        due - operator.total_liquid_money(),
                        is_working_capital=True,
                        resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
                    )
                    unit.last_wc_borrowed += borrowed
            paid = transfer_money(world, operator, pop, due, category="wage")
            b.wage_paid_stage1 = paid
            pop.tick_wage_income += paid
            unpaid = max(0.0, due - paid)
            if acc is not None:
                acc.unit_wages_accrued[unit.id] = acc.unit_wages_accrued.get(unit.id, 0.0) + due  # type: ignore[attr-defined]
                acc.unit_wages_paid[unit.id] = acc.unit_wages_paid.get(unit.id, 0.0) + paid  # type: ignore[attr-defined]
            if unpaid > EPS:
                # Record any unpaid shortfall as wage arrears claim
                cid = f"CLM-WAGE-{unit.id}-{pop.id}-{b.skill_tier.value}"
                if cid in world.claims:
                    world.claims[cid].rate_or_amount += unpaid
                else:
                    world.claims[cid] = Claim(
                        id=cid,
                        unit_id=unit.id,
                        payer_id=operator.id,
                        payee_id=pop.id,
                        rule_type="wage_post_sale",
                        asset="money",
                        rate_or_amount=unpaid,
                        priority=1,
                        accrue_arrears=True,
                        overdue_threshold=1,
                        resolution_rule=ResolutionRule.BAILOUT_ROLLOVER,
                        guarantor_id=f"ORG-{unit.country_id}-STATE" if f"ORG-{unit.country_id}-STATE" in world.actors else None,
                    )

    elif unit.wage_regime == WageRegime.POST_SALE:
        # Aggregate per (pop_id, skill_tier) so multiple bindings cleanly sum into their POST_SALE Claim
        agg_due: Dict[Tuple[str, SkillTier], float] = {}
        for b in wage_bindings:
            payable_hours = b.contracted_hours if b.is_guaranteed else b.actual_hours_worked
            due = payable_hours * b.wage_per_hour
            b.wage_accrued = due
            if acc is not None and due > EPS:
                acc.unit_wages_accrued[unit.id] = acc.unit_wages_accrued.get(unit.id, 0.0) + due  # type: ignore[attr-defined]
            key = (b.pop_id, b.skill_tier)
            agg_due[key] = agg_due.get(key, 0.0) + due

        for (pop_id, tier), due in agg_due.items():
            cid = f"CLM-WAGE-{unit.id}-{pop_id}-{tier.value}"
            if cid in world.claims:
                world.claims[cid].rate_or_amount = due
                world.claims[cid].active = True
            elif due > EPS:
                world.claims[cid] = Claim(
                    id=cid,
                    unit_id=unit.id,
                    payer_id=operator.id,
                    payee_id=pop_id,
                    rule_type="wage_post_sale",
                    asset="money",
                    rate_or_amount=due,
                    priority=1,
                    accrue_arrears=True,
                    overdue_threshold=1,
                    resolution_rule=ResolutionRule.BAILOUT_ROLLOVER,
                    guarantor_id=f"ORG-{unit.country_id}-STATE" if f"ORG-{unit.country_id}-STATE" in world.actors else None,
                )


def _advance_and_enroll_academy(world: WorldState, unit: ProductionUnit, recipe, active_seats: float) -> None:
    """Separate ongoing cohort training progress from new intake admission!

    Existing cohorts consume active seats (fuel + aircraft + instructors) FIRST.
    If `active_seats == 0`, existing cohorts advance by 0 and DO NOT graduate for free!
    Leftover seats enroll new students who complete their 1st training tick during admission.
    """
    unit_cohorts = [sr for sr in world.school_reservoirs if sr.inst_unit_id == unit.id and sr.headcount > EPS]
    total_enrolled = sum(sr.headcount for sr in unit_cohorts)

    if total_enrolled > EPS:
        served = min(active_seats, total_enrolled)
        prog_delta = served / total_enrolled
        for sr in unit_cohorts:
            sr.completed_ticks += prog_delta
        free_seats = max(0.0, active_seats - total_enrolled)
    else:
        free_seats = active_seats

    if free_seats > EPS:
        _enroll_students(world, unit, recipe, free_seats)


def _enroll_students(world: WorldState, unit: ProductionUnit, recipe, seats: float) -> None:
    """Enroll students from local country Pops respecting tuition + L1 subsistence class barrier."""
    rem_seats = seats
    operator = world.actors[unit.operator_id]
    candidate_pops = [p for p in world.pops() if p.country_id == unit.country_id]
    if not unit.is_public_education:
        candidate_pops.sort(key=lambda p: p.total_liquid_money() / max(p.total_pop, 1.0), reverse=True)

    for pop in candidate_pops:
        if rem_seats <= EPS:
            break
        if not unit.is_public_education:
            if pop.l1_satisfaction < 0.90:
                continue
            mz = world.market_zones[pop.market_zone_id]
            l1_cost = pop.total_pop * sum(q * mz.prices.get(g, 1.0) for g, q in pop.l1_per_capita.items())
            spare_cash = max(0.0, pop.total_liquid_money() - l1_cost * 1.2)
            max_by_tuition = (
                spare_cash / recipe.education_tuition_per_student
                if recipe.education_tuition_per_student > EPS
                else rem_seats
            )
        else:
            max_by_tuition = rem_seats

        if recipe.education_source_tier is None:
            already_youth = sum(
                sr.headcount for sr in world.school_reservoirs if sr.pop_id == pop.id and sr.from_youth
            )
            avail_src = max(0.0, pop.youth * 0.25 - already_youth)
            take = min(rem_seats, max_by_tuition, avail_src)
            if take <= EPS:
                continue
            if not unit.is_public_education and recipe.education_tuition_per_student > EPS:
                transfer_money(world, pop, operator, take * recipe.education_tuition_per_student, category="tuition")
            world.school_reservoirs.append(
                SchoolReservoir(
                    id=f"SR-{world.tick}-{unit.id}-{pop.id}",
                    inst_unit_id=unit.id,
                    pop_id=pop.id,
                    from_youth=True,
                    source_tier=None,
                    target_tier=recipe.education_target_tier,
                    grad_tick=world.tick + max(0, recipe.education_duration - 1),
                    headcount=take,
                    required_ticks=max(1, recipe.education_duration),
                    completed_ticks=1.0,
                )
            )
            rem_seats -= take
        else:
            st = recipe.education_source_tier
            avail_src = pop.alloc_idle_domestic[st] * 0.5
            take = min(rem_seats, max_by_tuition, avail_src)
            if take <= EPS:
                continue
            if not unit.is_public_education and recipe.education_tuition_per_student > EPS:
                transfer_money(world, pop, operator, take * recipe.education_tuition_per_student, category="tuition")
            pop.alloc_idle_domestic[st] -= take
            pop.alloc_in_training[st] += take
            world.school_reservoirs.append(
                SchoolReservoir(
                    id=f"SR-{world.tick}-{unit.id}-{pop.id}-{st.value}",
                    inst_unit_id=unit.id,
                    pop_id=pop.id,
                    from_youth=False,
                    source_tier=st,
                    target_tier=recipe.education_target_tier,
                    grad_tick=world.tick + max(0, recipe.education_duration - 1),
                    headcount=take,
                    military_branch=recipe.military_branch if recipe.is_military_training else None,
                    required_ticks=max(1, recipe.education_duration),
                    completed_ticks=1.0,
                )
            )
            rem_seats -= take


def _stage3_non_market_allocations(
    world: WorldState,
    ledger: ConservationLedger,
    service_outputs: Dict[Tuple[str, str], float],
) -> None:
    acc = world.tick_accountant

    # 1. Pour non-storable service progress into bound active Projects
    for (unit_id, good_id), qty in service_outputs.items():
        unit = world.units[unit_id]
        poured = 0.0
        if unit.target_project_id and unit.target_project_id in world.projects:
            proj = world.projects[unit.target_project_id]
            if proj.status == "IN_PROGRESS":
                need = max(0.0, proj.required_progress - proj.accumulated_progress)
                poured = min(qty, need)
                proj.accumulated_progress += poured
                proj.invested_steel += poured * 0.002
                ledger.add(ledger.flow_service_poured, good_id, poured)
                ledger.project_progress_poured += poured
                if acc is not None:
                    acc.record_zone_flow(acc.zone_service_poured, unit.market_zone_id, good_id, poured)  # type: ignore[attr-defined]
        unused = qty - poured
        if unused > EPS:
            ledger.add(ledger.flow_service_expired, good_id, unused)
            if acc is not None:
                acc.record_zone_flow(acc.zone_service_expired, unit.market_zone_id, good_id, unused)  # type: ignore[attr-defined]

    # 2. Settle all IN-KIND Claims (e.g., fixed/share grain rent, in-kind tax)
    in_kind_claims = [c for c in world.claims.values() if c.asset != "money"]
    due_overrides: Dict[str, float] = {}
    for c in in_kind_claims:
        if c.rule_type == "share_output" and c.unit_id and c.unit_id in world.units:
            u = world.units[c.unit_id]
            gross = u.last_outputs.get(c.asset, 0.0)
            due_overrides[c.id] = gross * c.rate_or_amount
    settle_claims_waterfall(world, in_kind_claims, due_overrides)

    # 3. Apply explicit storage spoilage on isolated strategic reserves
    for org in world.organizations():
        if org.reserve_spoilage_rate > EPS:
            for g in list(org.isolated_reserves.keys()):
                if g == "grain":
                    spoil = org.isolated_reserves[g] * org.reserve_spoilage_rate
                    if spoil > EPS:
                        org.isolated_reserves[g] -= spoil
                        ledger.add(ledger.flow_spoilage, g, spoil)
                        if acc is not None:
                            acc.record_zone_flow(acc.zone_spoilage, org.market_zone_id, g, spoil)  # type: ignore[attr-defined]


def _stage4_three_round_market_clearing(world: WorldState) -> Dict[str, float]:
    """Execute 3-Round Lexicographic MarketZone Clearing (Round A: L1 -> Round B: Restock/Arms -> Round C: L2/L3)."""
    stats = {"cleared_volume": 0.0, "cleared_money": 0.0}

    l1_goods = [g for g, c in world.commodities.items() if c.kind == CommodityKind.FLOW and c.tier == CommodityTier.L1]
    round_b_goods = [
        g
        for g, c in world.commodities.items()
        if c.kind == CommodityKind.FLOW
        and c.trade_access != TradeAccess.NON_MARKET
        and c.tier in (CommodityTier.INDUSTRIAL, CommodityTier.STRATEGIC)
    ]
    round_c_goods = [
        g
        for g, c in world.commodities.items()
        if c.kind == CommodityKind.FLOW and c.tier in (CommodityTier.L2, CommodityTier.L3)
    ]

    for zone in world.market_zones.values():
        zone_actors = [a for a in world.actors.values() if a.market_zone_id == zone.id and a.actor_type != "credit_pool"]
        zone_pops = [a for a in zone_actors if isinstance(a, Pop)]
        zone_units = [u for u in world.units.values() if u.market_zone_id == zone.id]

        # ----- ROUND A: L1 Subsistence Goods -----
        pop_l1_intents: Dict[str, List[BuyIntent]] = {g: [] for g in l1_goods}
        for pop in zone_pops:
            raw_needs: Dict[str, float] = {}
            for g in l1_goods:
                req = pop.total_pop * pop.l1_per_capita.get(g, 0.0)
                have = pop.inventory.get(g, 0.0)
                shortfall = max(0.0, req - have)
                if shortfall > EPS:
                    raw_needs[g] = shortfall
            if not raw_needs:
                continue
            weights = {g: q * zone.prices.get(g, world.commodities[g].base_price) for g, q in raw_needs.items()}
            w_sum = sum(weights.values())
            avail_money = pop.total_liquid_money()
            if avail_money <= EPS or w_sum <= EPS:
                continue
            for g, q in raw_needs.items():
                sub_budget = avail_money * (weights[g] / w_sum)
                tier = zone.ration_tiers.get(g, {}).get(pop.id, 2)
                pop_l1_intents[g].append(BuyIntent(buyer_id=pop.id, desired_qty=q, budget=sub_budget, ration_tier=tier))

        prod_l1_intents = _build_producer_restock_intents(world, zone, zone_units, set(l1_goods))
        for g in l1_goods:
            buyers = pop_l1_intents[g] + prod_l1_intents.get(g, [])
            buyer_ids = {b.buyer_id for b in buyers}
            sellers = _gather_zone_sellers(world, zone_actors, g, exclude_ids=buyer_ids)
            allow_sig = (world.commodities[g].trade_access != TradeAccess.RESTRICTED) or (len(sellers) > 0)
            _, vol, mon = clear_single_good_pool(
                world, zone, g, sellers, buyers, allow_stockout_price_signal=allow_sig
            )
            stats["cleared_volume"] += vol
            stats["cleared_money"] += mon

        # ----- ROUND B: Industrial Inputs, Components & Restricted Strategic Arms -----
        prod_b_intents = _build_producer_restock_intents(world, zone, zone_units, set(round_b_goods))
        for g in round_b_goods:
            comm = world.commodities[g]
            buyers = list(prod_b_intents.get(g, []))
            if comm.trade_access == TradeAccess.RESTRICTED:
                buyers = [
                    b
                    for b in buyers
                    if world.has_active_mandate(zone.id, "arms_buy", b.buyer_id) is not None
                    or world.has_active_mandate(world.actors[b.buyer_id].country_id, "arms_buy", b.buyer_id) is not None
                ]
                for a in zone_actors:
                    if isinstance(a, Organization) and (
                        world.has_active_mandate(a.country_id, "arms_buy", a.id) is not None
                        or world.has_active_mandate(zone.id, "arms_buy", a.id) is not None
                    ):
                        budget = a.total_liquid_money() * 0.15
                        p_ref = zone.prices.get(g, comm.base_price)
                        if budget > EPS:
                            buyers.append(
                                BuyIntent(
                                    buyer_id=a.id,
                                    desired_qty=budget / max(p_ref, 0.1),
                                    budget=budget,
                                    ration_tier=0,
                                )
                            )
            else:
                for em in [a for a in zone_actors if isinstance(a, ExternalMarket)]:
                    cap = em.buy_caps.get(g, 0.0)
                    if cap > EPS and em.total_liquid_money() > EPS:
                        p_ref = zone.prices.get(g, comm.base_price)
                        buyers.append(
                            BuyIntent(
                                buyer_id=em.id,
                                desired_qty=cap,
                                budget=min(em.total_liquid_money() * 0.25, cap * p_ref * 1.1),
                                max_price=comm.base_price * 1.15,
                                ration_tier=3,
                            )
                        )

            buyer_ids = {b.buyer_id for b in buyers}
            sellers = _gather_zone_sellers(world, zone_actors, g, exclude_ids=buyer_ids)
            allow_sig = (world.commodities[g].trade_access != TradeAccess.RESTRICTED) or (len(sellers) > 0)
            _, vol, mon = clear_single_good_pool(
                world, zone, g, sellers, buyers, allow_stockout_price_signal=allow_sig
            )
            stats["cleared_volume"] += vol
            stats["cleared_money"] += mon

        # ----- ROUND C: L2 Regular & L3 Luxury Consumer Goods -----
        pop_c_intents: Dict[str, List[BuyIntent]] = {g: [] for g in round_c_goods}
        for pop in zone_pops:
            l1_cov = _estimate_pop_l1_coverage(pop)
            if l1_cov < 0.80:
                continue
            spendable = pop.total_liquid_money() * (1.0 - pop.savings_propensity) * 0.75
            if spendable <= EPS:
                continue
            raw_c: Dict[str, float] = {}
            for g in round_c_goods:
                comm = world.commodities[g]
                per_cap = (
                    pop.l2_per_capita.get(g, 0.0)
                    if comm.tier == CommodityTier.L2
                    else pop.l3_per_capita.get(g, 0.0)
                )
                req = pop.total_pop * per_cap
                shortfall = max(0.0, req - pop.inventory.get(g, 0.0))
                if shortfall > EPS:
                    raw_c[g] = shortfall
            if not raw_c:
                continue
            weights = {g: q * zone.prices.get(g, world.commodities[g].base_price) for g, q in raw_c.items()}
            w_sum = sum(weights.values())
            for g, q in raw_c.items():
                sub_b = spendable * (weights[g] / w_sum)
                pop_c_intents[g].append(BuyIntent(buyer_id=pop.id, desired_qty=q, budget=sub_b, ration_tier=2))

        for g in round_c_goods:
            buyers = pop_c_intents[g]
            buyer_ids = {b.buyer_id for b in buyers}
            sellers = _gather_zone_sellers(world, zone_actors, g, exclude_ids=buyer_ids)
            allow_sig = (world.commodities[g].trade_access != TradeAccess.RESTRICTED) or (len(sellers) > 0)
            _, vol, mon = clear_single_good_pool(
                world, zone, g, sellers, buyers, allow_stockout_price_signal=allow_sig
            )
            stats["cleared_volume"] += vol
            stats["cleared_money"] += mon

        zone.price_history.append(dict(zone.prices))

    return stats


def _build_producer_restock_intents(
    world: WorldState,
    zone,
    zone_units: List[ProductionUnit],
    allowed_goods: set[str],
) -> Dict[str, List[BuyIntent]]:
    """Compute coordinated restock budgets AND break-even max_price caps for next period."""
    intents_by_good: Dict[str, List[BuyIntent]] = {g: [] for g in allowed_goods}
    op_needs: Dict[str, Dict[str, float]] = {}
    op_max_p: Dict[Tuple[str, str], float] = {}

    for u in zone_units:
        recipe = world.recipes[u.converting_to_recipe_id or u.active_recipe_id]
        target_scale = max(u.last_installed_scale, 1.0)
        operator = world.actors[u.operator_id]

        rev_per_scale = 0.0
        for g_out, oq in recipe.flow_outputs.items():
            if world.commodities[g_out].kind == CommodityKind.SERVICE:
                unit_contract = sum(
                    c.rate_or_amount
                    for c in world.claims.values()
                    if c.active and c.unit_id == u.id and c.payee_id == u.operator_id and c.asset == "money"
                )
                rev_per_scale += max(26.0, unit_contract / target_scale)
            else:
                rev_per_scale += oq * zone.prices.get(g_out, world.commodities[g_out].base_price)
        if recipe.is_education or recipe.is_military_training:
            rev_per_scale = max(rev_per_scale, 12.0)

        wage_per_scale = 0.0
        for b in u.labor_bindings:
            if b.pop_id != u.operator_id:
                pop = world.actors[b.pop_id]
                wage_per_scale += (b.requested_workers * getattr(pop, "hours_per_worker", 10.0) * b.wage_per_hour) / target_scale

        for g, req in recipe.flow_inputs.items():
            if g not in allowed_goods or req <= EPS:
                continue
            # Self-producing inputs (e.g., farms using grain seed): NEVER bid on market when already holding >= 1 tick seed!
            # Prevents producer from entering `buyer_ids` and blocking itself from selling its own harvest!
            produces_same_good = g in recipe.flow_outputs
            stock_mult = 1.0 if produces_same_good else u.target_stock_periods
            desired_stock = target_scale * req * stock_mult
            have = operator.inventory.get(g, 0.0)
            need = max(0.0, desired_stock - have)
            if need <= EPS:
                continue
            op_needs.setdefault(operator.id, {})[g] = op_needs.get(operator.id, {}).get(g, 0.0) + need

            other_in_cost = sum(
                oq * zone.prices.get(og, world.commodities[og].base_price)
                for og, oq in recipe.flow_inputs.items()
                if og != g
            )
            base_g = world.commodities[g].base_price
            raw_be = (rev_per_scale - other_in_cost - wage_per_scale) / req
            be_cap = max(0.5 * base_g, min(6.0 * base_g, raw_be * 1.25))
            prev_cap = op_max_p.get((operator.id, g), 0.0)
            op_max_p[(operator.id, g)] = max(prev_cap, be_cap)

    for op_id, needs in op_needs.items():
        operator = world.actors[op_id]
        budget_pool = operator.total_liquid_money() * 0.65
        if budget_pool <= EPS:
            continue
        weights = {g: q * zone.prices.get(g, world.commodities[g].base_price) for g, q in needs.items()}
        w_sum = sum(weights.values())
        if w_sum <= EPS:
            continue
        for g, q in needs.items():
            sub_b = budget_pool * (weights[g] / w_sum)
            tier = zone.ration_tiers.get(g, {}).get(op_id, 1)
            mp = op_max_p.get((op_id, g), world.commodities[g].base_price * 6.0)
            intents_by_good[g].append(
                BuyIntent(buyer_id=op_id, desired_qty=q, budget=sub_b, max_price=mp, ration_tier=tier)
            )
    return intents_by_good


def _gather_zone_sellers(
    world: WorldState, zone_actors: List[Actor], good_id: str, exclude_ids: set[str]
) -> List[SellOffer]:
    """Collect sellable supply offers in a MarketZone (excluding buyers of the same good & isolated reserves)."""
    offers: List[SellOffer] = []
    comm = world.commodities[good_id]
    for a in zone_actors:
        if a.id in exclude_ids:
            continue
        inv = a.inventory.get(good_id, 0.0)
        if inv <= EPS:
            continue
        keep = 0.0
        if isinstance(a, Pop):
            if comm.tier == CommodityTier.L1:
                keep = a.total_pop * a.l1_per_capita.get(good_id, 0.0) * 1.15
            elif comm.tier == CommodityTier.L2:
                keep = a.total_pop * a.l2_per_capita.get(good_id, 0.0)
            elif comm.tier == CommodityTier.L3:
                keep = a.total_pop * a.l3_per_capita.get(good_id, 0.0)
        elif isinstance(a, ExternalMarket):
            cap = a.sell_offers.get(good_id, inv)
            inv = min(inv, cap)
        else:
            for u in world.units.values():
                if u.operator_id == a.id:
                    r = world.recipes[u.active_recipe_id]
                    if good_id in r.flow_inputs:
                        keep += u.last_installed_scale * r.flow_inputs[good_id]
        sellable = max(0.0, inv - keep)
        if sellable > EPS:
            offers.append(SellOffer(seller_id=a.id, qty=sellable))
    return offers


def _estimate_pop_l1_coverage(pop: Pop) -> float:
    ratios = []
    for g, pc in pop.l1_per_capita.items():
        need = pop.total_pop * pc
        if need > EPS:
            ratios.append(min(1.0, pop.inventory.get(g, 0.0) / need))
    return min(ratios) if ratios else 1.0


def _stage5_post_sale_consumption_and_savings(
    world: WorldState,
    ledger: ConservationLedger,
    *,
    enable_distress_loans: bool = True,
) -> None:
    acc = world.tick_accountant

    # 1. Settle all money Claims (post-sale deferred wages, money rent, pensions, taxes)
    money_claims = [c for c in world.claims.values() if c.asset == "money"]
    settle_claims_waterfall(world, money_claims)

    # 2. Service CreditPools (repay loans per contract & profit-bounded deposit interest)
    service_credit_pools(world)

    # 2b. Fiscal Corporate Tax Recycling (uses Organization.tax_rate -> country state treasury; closes corporate profit sink!)
    for org in world.organizations():
        if org.tax_rate <= EPS or org.org_kind in ("state", "grain_bureau"):
            continue
        state_id = f"ORG-{org.country_id}-STATE"
        state_org = world.actors.get(state_id)
        if state_org is None or state_org.id == org.id:
            continue
        # Tax operating surplus above healthy working-capital liquidity cushion (never bankrupts firms!)
        cushion = 220.0
        surplus_cash = max(0.0, org.total_liquid_money() - cushion)
        tax_base = min(surplus_cash, max(0.0, org.tick_operating_income * 0.50))
        tax_due = tax_base * org.tax_rate
        if tax_due > EPS:
            paid_tax = transfer_money(world, org, state_org, tax_due, category="claim")
            state_org.tick_claim_income += paid_tax

    # 3. Household L1/L2/L3 Consumption, Disaggregated L1 Breakdown & Reproduction Feedback
    for pop in world.pops():
        mz = world.market_zones[pop.market_zone_id]
        seed_reserve: Dict[str, float] = {}
        own_units = [u for u in world.units.values() if u.operator_id == pop.id and u.line_state == LineState.ACTIVE]
        for u in own_units:
            r = world.recipes[u.active_recipe_id]
            for g_in, req_in in r.flow_inputs.items():
                seed_reserve[g_in] = seed_reserve.get(g_in, 0.0) + max(u.last_installed_scale, 1.0) * req_in

        l1_ratios = []
        for g, pc in pop.l1_per_capita.items():
            need = pop.total_pop * pc
            if need <= EPS:
                continue
            have = pop.inventory.get(g, 0.0)
            protected = min(seed_reserve.get(g, 0.0), have * 0.25)
            edible = max(0.0, have - protected)
            used = min(need, edible)
            pop.inventory[g] = max(0.0, have - used)
            ledger.add(ledger.flow_house_consumed, g, used)
            if acc is not None:
                acc.record_zone_flow(acc.zone_house_consumed, pop.market_zone_id, g, used)  # type: ignore[attr-defined]
            sat = used / need
            l1_ratios.append(sat)

            # Attribute self-produced household consumption as SNA own-use on self-operated farming units
            if acc is not None and own_units:
                m_rec = acc.l1_market_records.get((pop.id, g), {})
                bought_q = m_rec.get("bought_qty", 0.0)
                own_consumed = max(0.0, used - bought_q)
                if own_consumed > EPS:
                    val_own = own_consumed * mz.prices.get(g, world.commodities[g].base_price)
                    acc.unit_own_use_val[own_units[0].id] = acc.unit_own_use_val.get(own_units[0].id, 0.0) + val_own  # type: ignore[attr-defined]

            # Export granular per-(pop, good) L1 diagnostic row!
            if acc is not None:
                m_rec = acc.l1_market_records.get((pop.id, g), {})
                z_sup = acc.zone_sellable_l1.get((pop.market_zone_id, g), 0.0)
                desired = m_rec.get("desired_qty", max(0.0, need - (have - m_rec.get("bought_qty", 0.0))))
                affordable = m_rec.get("affordable_qty", 0.0)
                bought_q = m_rec.get("bought_qty", 0.0)
                paid_m = m_rec.get("paid_money", 0.0)
                r_tier = int(m_rec.get("ration_tier", mz.ration_tiers.get(g, {}).get(pop.id, 2)))
                cap_active = (world.has_active_mandate(mz.id, "price_cap") is not None) and (g in mz.price_caps)

                if sat >= 0.999:
                    cause = "ok"
                elif have + 1e-6 >= need and edible < need:
                    cause = "seed_protected"
                elif desired > EPS and affordable + 1e-4 < desired:
                    cause = "purchasing_power_shortage" if z_sup >= desired * 0.5 else "physical_and_cash_shortage"
                elif cap_active and z_sup > EPS and affordable > bought_q + 1e-4:
                    cause = "rationed_out"
                elif z_sup + 1e-4 < desired:
                    cause = "physical_zone_shortage"
                else:
                    cause = "mixed_shortage"

                world.l1_breakdown_logs.append(
                    {
                        "tick": world.tick,
                        "country_id": pop.country_id,
                        "zone_id": pop.market_zone_id,
                        "pop_id": pop.id,
                        "good_id": g,
                        "pop_count": round(pop.total_pop, 2),
                        "need_qty": round(need, 4),
                        "zone_sellable_supply": round(z_sup, 4),
                        "desired_buy": round(desired, 4),
                        "affordable_demand": round(affordable, 4),
                        "ration_tier": r_tier,
                        "bought_qty": round(bought_q, 4),
                        "paid_money": round(paid_m, 4),
                        "seed_protected": round(protected, 4),
                        "consumed_qty": round(used, 4),
                        "satisfaction_ratio": round(sat, 4),
                        "clearing_price": round(mz.prices.get(g, world.commodities[g].base_price), 4),
                        "shortage_cause": cause,
                    }
                )

        pop.l1_satisfaction = min(l1_ratios) if l1_ratios else 1.0

        # Consume L2 & L3 goods from inventory
        for basket in (pop.l2_per_capita, pop.l3_per_capita):
            for g, pc in basket.items():
                need = pop.total_pop * pc
                have = pop.inventory.get(g, 0.0)
                used = min(need, have)
                if used > EPS:
                    pop.inventory[g] = max(0.0, have - used)
                    ledger.add(ledger.flow_house_consumed, g, used)
                    if acc is not None:
                        acc.record_zone_flow(acc.zone_house_consumed, pop.market_zone_id, g, used)  # type: ignore[attr-defined]

        # Reproduction feedback from L1 deficit
        if pop.l1_satisfaction < 0.95:
            deficit = 1.0 - pop.l1_satisfaction
            pop.labor_efficiency_mod = max(0.45, pop.labor_efficiency_mod - 0.35 * deficit)
            pop.unrest = min(1.0, pop.unrest + 0.40 * deficit)
            if enable_distress_loans and pop.preferred_credit_pool_id and pop.l1_satisfaction < 0.70:
                pool = world.actors.get(pop.preferred_credit_pool_id)
                if isinstance(pool, CreditPool):
                    raw_need = pop.total_pop * pop.l1_per_capita.get("grain", 0.34) * min(mz.prices.get("grain", 1.0), 4.0) * deficit
                    owned_fund = next(
                        (f for f in world.funds.values() if f.owner_id == pop.id and f.capacity > EPS),
                        None,
                    )
                    if owned_fund is not None:
                        credit_limit = owned_fund.capacity * owned_fund.valuation_per_unit * 0.60
                        existing = pop.loans.get(pool.id, 0.0)
                        distress_amt = min(raw_need, max(0.0, credit_limit - existing))
                        if distress_amt > EPS:
                            originate_loan(
                                world,
                                pool,
                                pop,
                                distress_amt,
                                is_working_capital=False,
                                resolution_rule=ResolutionRule.COLLATERAL_SEIZURE,
                                collateral_fund_id=owned_fund.id,
                                overdue_threshold=1,
                            )
                    else:
                        inc_base = pop.tick_wage_income + pop.tick_operating_income
                        credit_limit = min(25.0, max(5.0, inc_base * 0.5))
                        existing = pop.loans.get(pool.id, 0.0)
                        distress_amt = min(raw_need, max(0.0, credit_limit - existing))
                        if distress_amt > EPS:
                            originate_loan(
                                world,
                                pool,
                                pop,
                                distress_amt,
                                is_working_capital=False,
                                resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
                                overdue_threshold=2,
                            )
            if pop.l1_satisfaction < 0.50:
                mort_rate = 0.02 * (0.50 - pop.l1_satisfaction)
                dy = pop.youth * mort_rate
                de = pop.elderly_disabled * mort_rate
                pop.youth -= dy
                pop.elderly_disabled -= de
                ledger.pop_famine_deaths += (dy + de)
        else:
            pop.labor_efficiency_mod = min(1.0, pop.labor_efficiency_mod + 0.10)
            pop.unrest = max(0.0, pop.unrest - 0.05)

    # 4. Surplus physical cash savings sweep into CreditPools
    for a in world.actors.values():
        pool_id = getattr(a, "preferred_credit_pool_id", None)
        if not pool_id or pool_id not in world.actors:
            continue
        pool = world.actors[pool_id]
        if not isinstance(pool, CreditPool):
            continue
        if isinstance(a, Pop):
            mz = world.market_zones[a.market_zone_id]
            l1_cushion = a.total_pop * sum(q * mz.prices.get(g, 1.0) for g, q in a.l1_per_capita.items()) * 2.0
            excess = max(0.0, a.cash - l1_cushion)
            if excess > EPS:
                deposit_cash_to_pool(a, pool, excess * a.savings_propensity)
        elif isinstance(a, Organization) and a.org_kind in ("estate", "enterprise"):
            excess = max(0.0, a.cash - 150.0)
            if excess > EPS:
                deposit_cash_to_pool(a, pool, excess * 0.30)


def _stage6_rollover_and_class_derivation(
    world: WorldState,
    ledger: ConservationLedger,
    *,
    enable_adaptive_capex: bool = True,
    enable_demographics: bool = True,
) -> None:
    # 1. Advance SwitchRecipe conversion countdowns & line efficiency ramp
    for unit in world.units.values():
        if unit.line_state == LineState.CONVERTING:
            unit.conversion_remaining_ticks -= 1
            if unit.conversion_remaining_ticks <= 0 and unit.converting_to_recipe_id:
                new_r = world.recipes[unit.converting_to_recipe_id]
                unit.active_recipe_id = unit.converting_to_recipe_id
                unit.converting_to_recipe_id = None
                unit.line_state = LineState.ACTIVE
                unit.line_efficiency = new_r.base_efficiency
        else:
            cur_r = world.recipes[unit.active_recipe_id]
            unit.line_efficiency = min(1.0, unit.line_efficiency + cur_r.efficiency_ramp)

    # 2. Complete finished discrete Projects -> mint new FundAsset & free slipway
    for proj in world.projects.values():
        if proj.status == "IN_PROGRESS" and proj.accumulated_progress + 1e-6 >= proj.required_progress:
            proj.status = "COMPLETED"
            ledger.project_progress_completed += proj.accumulated_progress
            if proj.slipway_fund_id in world.funds:
                world.funds[proj.slipway_fund_id].bound_project_id = None
            new_fid = f"FUND-BUILT-{proj.id}"
            world.funds[new_fid] = FundAsset(
                id=new_fid,
                fund_type=proj.target_fund_type,
                node_id=proj.node_id,
                owner_id=proj.owner_id,
                operator_id=proj.owner_id,
                capacity=proj.target_capacity,
                spec_rating=proj.target_spec_rating,
                valuation_per_unit=100.0,
            )
            ledger.add(ledger.fund_built_cap, proj.target_fund_type, proj.target_capacity)
            world.op_log.append(
                StateOp(
                    op_id=f"T{world.tick}-COMPLETE-{proj.id}",
                    tick=world.tick,
                    actor_id=proj.owner_id,
                    mandate_id=None,
                    op_type="CompleteProject",
                    summary=f"长周期项目 {proj.name} 完工，铸造新资产 {new_fid}（规格 {proj.target_spec_rating:.0f}）并释放船台",
                    payload={"project_id": proj.id, "new_fund_id": new_fid},
                )
            )

    # 2b. Advance staged physical Capacity Expansion Orders (real build lag!)
    still_building: List[ExpansionOrder] = []
    for order in world.expansion_orders:
        order.remaining_ticks -= 1
        if order.remaining_ticks <= 0:
            fund = world.funds.get(order.fund_id)
            if fund is not None:
                fund.capacity += order.delta_capacity
                ledger.add(ledger.fund_built_cap, fund.fund_type, order.delta_capacity)
                world.op_log.append(
                    StateOp(
                        op_id=f"T{world.tick}-EXPCOMP-{order.id}",
                        tick=world.tick,
                        actor_id=order.operator_id,
                        mandate_id=None,
                        op_type="CompleteExpansion",
                        summary=f"{order.operator_id} 扩建项目 {order.id} 竣工，{order.fund_id}({order.fund_type}) 产能 +{order.delta_capacity:.2f}",
                        payload={"order_id": order.id, "fund_id": order.fund_id, "delta_cap": order.delta_capacity},
                    )
                )
        else:
            still_building.append(order)
    world.expansion_orders = still_building

    # 3. Graduate ONLY SchoolReservoir cohorts whose active `completed_ticks >= required_ticks`!
    remaining_cohorts: List[SchoolReservoir] = []
    for sr in world.school_reservoirs:
        if sr.completed_ticks + 1e-6 < sr.required_ticks:
            remaining_cohorts.append(sr)
            continue
        pop = world.actors[sr.pop_id]
        assert isinstance(pop, Pop)
        if sr.from_youth:
            move = min(sr.headcount, pop.youth)
            pop.youth -= move
            pop.working_age_by_tier[sr.target_tier] += move
            pop.alloc_idle_domestic[sr.target_tier] += move
        else:
            st = sr.source_tier
            assert st is not None
            move = min(sr.headcount, pop.alloc_in_training[st])
            pop.alloc_in_training[st] -= move
            pop.working_age_by_tier[st] -= move
            pop.working_age_by_tier[sr.target_tier] += move
            if sr.military_branch:
                pop.alloc_military[sr.target_tier] += move
                inst_unit = world.units[sr.inst_unit_id]
                fid = f"FORCE-{pop.country_id}-{sr.military_branch}-{pop.id}-{sr.target_tier.value}"
                if fid in world.military_forces:
                    world.military_forces[fid].headcount += move
                else:
                    world.military_forces[fid] = MilitaryForce(
                        id=fid,
                        name=f"{pop.country_id}-{sr.military_branch}({pop.name}/{sr.target_tier.value})",
                        country_id=pop.country_id,
                        owner_org_id=inst_unit.operator_id,
                        branch=sr.military_branch,
                        pop_id=pop.id,
                        skill_tier=sr.target_tier,
                        headcount=move,
                    )
            else:
                pop.alloc_idle_domestic[sr.target_tier] += move
    world.school_reservoirs = remaining_cohorts

    # 4. Gentle natural demographic rollover
    if enable_demographics:
        for pop in world.pops():
            enrolled_y = sum(sr.headcount for sr in world.school_reservoirs if sr.pop_id == pop.id and sr.from_youth)
            free_y = max(0.0, pop.youth - enrolled_y)
            matured = free_y * 0.01
            pop.youth -= matured
            pop.working_age_by_tier[SkillTier.T0] += matured
            pop.alloc_idle_domestic[SkillTier.T0] += matured

            for t in SKILL_ORDER:
                retire = pop.alloc_idle_domestic[t] * 0.005
                pop.alloc_idle_domestic[t] -= retire
                pop.working_age_by_tier[t] -= retire
                pop.elderly_disabled += retire

            births = pop.working_age_total * 0.004 * pop.l1_satisfaction
            nat_deaths = pop.elderly_disabled * 0.012
            pop.youth += births
            pop.elderly_disabled -= nat_deaths
            ledger.pop_births += births
            ledger.pop_natural_deaths += nat_deaths

    # 4b. Physical + Full-Cost Capital Expansion Investment (requires real steel/parts + build lag!)
    if enable_adaptive_capex:
        _run_adaptive_capital_investment(world, ledger)

    # 5. Dynamic Class & Stratum Derivation (Enforceable Relations of Production, NEVER pure-cash flip!)
    derive_all_pop_classes(world)


def _run_adaptive_reserve_stabilization(world: WorldState) -> None:
    """Release isolated grain reserves directly into the highest-price deficit zone of the same country."""
    if "grain" not in world.commodities:
        return
    base_gp = world.commodities["grain"].base_price
    for org in world.organizations():
        res_grain = org.isolated_reserves.get("grain", 0.0)
        if res_grain <= 5.0:
            continue
        m = world.has_active_mandate(org.id, "reserve_release", org.id)
        if m is None:
            continue
        c_zones = [z for z in world.market_zones.values() if z.country_id == org.country_id]
        c_pops = [p for p in world.pops() if p.country_id == org.country_id]
        if not c_zones or not c_pops:
            continue
        max_zone = max(c_zones, key=lambda z: z.prices.get("grain", base_gp))
        avg_gp = sum(z.prices.get("grain", base_gp) for z in c_zones) / len(c_zones)
        avg_l1 = sum(p.l1_satisfaction * p.total_pop for p in c_pops) / max(sum(p.total_pop for p in c_pops), 1.0)
        if avg_gp > 1.8 * base_gp or max_zone.prices.get("grain", base_gp) > 2.2 * base_gp or avg_l1 < 0.78:
            # Target an organization in the deficit zone if available, else own org
            dst_org = next(
                (a for a in world.actors.values() if a.market_zone_id == max_zone.id and a.actor_type == "organization"),
                org,
            )
            release_qty = min(res_grain * 0.30, 35.0)
            op_release_strategic_reserve(world, org.id, "grain", release_qty, m.id, target_actor_id=dst_org.id)


def _run_adaptive_capital_investment(world: WorldState, ledger: ConservationLedger) -> None:
    """Full-cost, physically constrained capacity expansion with real material consumption & construction lag."""
    if world.tick < 2:
        return
    acc = world.tick_accountant
    for unit in sorted(world.units.values(), key=lambda u: u.id):
        if unit.line_state != LineState.ACTIVE or not unit.bound_fund_ids:
            continue
        # Only 1 concurrent expansion order per unit
        if any(o.unit_id == unit.id for o in world.expansion_orders):
            continue
        recipe = world.recipes[unit.active_recipe_id]
        if recipe.is_education or recipe.is_military_training or unit.target_project_id:
            continue
        if unit.last_installed_scale <= EPS or unit.last_scale < 0.92 * unit.last_installed_scale:
            continue
        operator = world.actors[unit.operator_id]
        if not isinstance(operator, Organization):
            continue
        pool_id = unit.credit_pool_id or operator.preferred_credit_pool_id
        if not pool_id or pool_id not in world.actors:
            continue
        pool = world.actors[pool_id]
        if not isinstance(pool, CreditPool):
            continue

        fund = world.funds[unit.bound_fund_ids[0]]
        if fund.fund_type in ("farmland", "shipyard_slipway"):
            continue

        # Realizable demand check: do NOT expand if unsold output inventory is already piling up!
        unsold_overload = False
        for out_g, out_q in unit.last_outputs.items():
            if out_q > EPS and operator.inventory.get(out_g, 0.0) > out_q * 1.5:
                unsold_overload = True
                break
        if unsold_overload:
            continue

        # Full cost accounting: Revenue - Intermediate Inputs - Wages - Depreciation - Financing Interest!
        zone = world.market_zones[unit.market_zone_id]
        rev_per_scale = sum(oq * zone.prices.get(g, world.commodities[g].base_price) for g, oq in recipe.flow_outputs.items())
        input_cost = sum(iq * zone.prices.get(g, world.commodities[g].base_price) for g, iq in recipe.flow_inputs.items())
        wage_cost = sum(b.wage_accrued for b in unit.labor_bindings if b.pop_id != unit.operator_id) / max(unit.last_scale, 1.0)
        dep_cost = (fund.capacity * fund.depreciation_rate * fund.valuation_per_unit) / max(unit.last_installed_scale, 1.0)
        delta_cap = min(2.0, fund.capacity * 0.08)
        if delta_cap <= 0.25:
            continue

        # Physical material requirements for industrial capex (real steel + machinery_parts!)
        req_steel = 1.5 * delta_cap
        req_parts = 0.8 * delta_cap
        if "steel" not in world.commodities or "machinery_parts" not in world.commodities:
            continue
        # Must hold real physical materials in operator inventory ABOVE 1-tick production needs!
        op_steel_need = sum(
            u.last_installed_scale * world.recipes[u.active_recipe_id].flow_inputs.get("steel", 0.0)
            for u in world.units.values()
            if u.operator_id == operator.id
        )
        op_parts_need = sum(
            u.last_installed_scale * world.recipes[u.active_recipe_id].flow_inputs.get("machinery_parts", 0.0)
            for u in world.units.values()
            if u.operator_id == operator.id
        )
        if operator.inventory.get("steel", 0.0) - op_steel_need < req_steel + EPS:
            continue
        if operator.inventory.get("machinery_parts", 0.0) - op_parts_need < req_parts + EPS:
            continue

        mat_val = req_steel * zone.prices.get("steel", 3.5) + req_parts * zone.prices.get("machinery_parts", 5.5)
        construction_labor_fee = delta_cap * 4.0
        total_capex_val = mat_val + construction_labor_fee
        delta_scale = delta_cap / max(recipe.fund_per_scale, EPS)
        interest_per_scale = (total_capex_val * pool.base_interest_rate) / max(delta_scale, EPS)

        net_margin = rev_per_scale - input_cost - wage_cost - dep_cost - interest_per_scale
        if net_margin < 0.25 * max(input_cost + wage_cost, 1.0):
            continue

        # Finance construction labor fee via own cash + term loan (distinct LoanRecord!)
        own_part = min(operator.total_liquid_money() * 0.25, construction_labor_fee * 0.5)
        loan_need = max(0.0, construction_labor_fee - own_part)
        if loan_need > EPS:
            borrowed = originate_loan(
                world,
                pool,
                operator,
                loan_need,
                is_working_capital=False,
                resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
                overdue_threshold=3,
                term_ticks=6,
                amortization_rate=0.20,
            )
            if own_part + borrowed + 1e-6 < construction_labor_fee:
                continue

        recipient = _find_cost_recipient(world, operator)
        paid = transfer_money(world, operator, recipient, construction_labor_fee, category="capex")
        if paid + 1e-6 < construction_labor_fee:
            continue
        recipient.tick_operating_income += paid

        # Consume real physical steel & machinery_parts (100% Flow conserved!)
        operator.inventory["steel"] = max(0.0, operator.inventory.get("steel", 0.0) - req_steel)
        operator.inventory["machinery_parts"] = max(0.0, operator.inventory.get("machinery_parts", 0.0) - req_parts)
        ledger.add(ledger.flow_prod_consumed, "steel", req_steel)
        ledger.add(ledger.flow_prod_consumed, "machinery_parts", req_parts)
        if acc is not None:
            acc.record_zone_flow(acc.zone_prod_consumed, operator.market_zone_id, "steel", req_steel)  # type: ignore[attr-defined]
            acc.record_zone_flow(acc.zone_prod_consumed, operator.market_zone_id, "machinery_parts", req_parts)  # type: ignore[attr-defined]

        order = ExpansionOrder(
            id=f"EXP-T{world.tick}-{unit.id}",
            unit_id=unit.id,
            fund_id=fund.id,
            fund_type=fund.fund_type,
            operator_id=operator.id,
            delta_capacity=delta_cap,
            remaining_ticks=2,
            invested_money=paid,
            invested_materials={"steel": req_steel, "machinery_parts": req_parts},
        )
        world.expansion_orders.append(order)
        world.op_log.append(
            StateOp(
                op_id=f"T{world.tick}-INVEST-{unit.id}",
                tick=world.tick,
                actor_id=operator.id,
                mandate_id=None,
                op_type="InvestCapacity",
                summary=(
                    f"{operator.name} 启动扩建 {fund.id}({fund.fund_type}) +{delta_cap:.2f}："
                    f"投入钢 {req_steel:.1f}/部件 {req_parts:.1f} 及施工费 {paid:.1f}b（工期 {order.remaining_ticks} 季）"
                ),
                payload={
                    "order_id": order.id,
                    "unit_id": unit.id,
                    "fund_id": fund.id,
                    "delta_cap": delta_cap,
                    "steel": req_steel,
                    "machinery_parts": req_parts,
                    "labor_fee": paid,
                    "build_ticks": order.remaining_ticks,
                },
            )
        )


def derive_all_pop_classes(world: WorldState) -> None:
    """Derive Pop class & stratum strictly from enforceable means-of-production control, hiring & sustained surplus claims.

    Pure cash hoards measure `cash_endurance_ticks` (strike/job-search endurance) and NEVER flip a propertyless worker
    into an owning/rentier class!
    """
    for pop in world.pops():
        mz = world.market_zones[pop.market_zone_id]
        l1_cost = max(
            1.0,
            pop.total_pop
            * sum(q * mz.prices.get(g, world.commodities[g].base_price) for g, q in pop.l1_per_capita.items()),
        )
        pop.cash_endurance_ticks = pop.total_liquid_money() / l1_cost

        # Update rolling 4-tick income window so single-tick idle/price blips don't misclassify
        if world.tick > 0:
            pop.income_history.append((pop.tick_claim_income, pop.tick_operating_income, pop.tick_wage_income))
            if len(pop.income_history) > 4:
                pop.income_history.pop(0)

        if pop.income_history:
            r_claim = sum(x[0] for x in pop.income_history)
            r_oper = sum(x[1] for x in pop.income_history)
            r_wage = sum(x[2] for x in pop.income_history)
            avg_claim = r_claim / len(pop.income_history)
        else:
            r_claim, r_oper, r_wage = pop.tick_claim_income, pop.tick_operating_income, pop.tick_wage_income
            avg_claim = r_claim

        total_inc = r_claim + r_oper + r_wage
        wage_share = (r_wage / total_inc) if total_inc > EPS else 0.0
        claim_share = (r_claim / total_inc) if total_inc > EPS else 0.0

        owned_val = sum(f.capacity * f.valuation_per_unit for f in world.funds.values() if f.owner_id == pop.id and f.capacity > EPS)
        operated_val = sum(f.capacity * f.valuation_per_unit for f in world.funds.values() if f.operator_id == pop.id and f.capacity > EPS)

        rents_out = any(
            f.owner_id == pop.id and f.operator_id != pop.id and f.capacity > EPS for f in world.funds.values()
        )
        hires_others = any(
            u.operator_id == pop.id
            and any(b.pop_id != pop.id and (b.approved_workers > EPS or b.requested_workers > EPS) for b in u.labor_bindings)
            for u in world.units.values()
        )
        owns_credit_pool = any(
            m.active and m.action == "own_pool" and m.principal_id == pop.id for m in world.mandates.values()
        )
        # Active non-pension, non-wage institutional claim (rent/stipend/tax appropriation)
        holds_surplus_claim = any(
            c.active and c.payee_id == pop.id and c.rule_type not in ("wage_prepaid", "wage_post_sale", "pension")
            for c in world.claims.values()
        )
        sustained_rentier = (owns_credit_pool or holds_surplus_claim) and (
            (claim_share >= 0.45 and avg_claim >= 0.35 * l1_cost) or (total_inc <= EPS and (owns_credit_pool or holds_surplus_claim))
        )
        is_mandated_agent = any(
            m.active and m.agent_id == pop.id and m.principal_id != pop.id for m in world.mandates.values()
        )

        workers = max(pop.working_age_total, 1.0)
        active_w = sum(pop.alloc_active_labor.values())
        mil_w = sum(pop.alloc_military.values())

        if rents_out or hires_others or sustained_rentier:
            pop.derived_class = "地主/资产所有者阶级"
            pop.derived_stratum = "食利地主/资本控制者" if (rents_out or owns_credit_pool or hires_others) else "官僚/食利资产阶层"
        elif operated_val > EPS and wage_share < 0.40:
            pop.derived_class = "小资产阶级/独立生产者"
            pop.derived_stratum = "自耕/自主经营户" if owned_val >= operated_val * 0.5 else "独立承租佃户"
        elif operated_val > EPS and wage_share >= 0.40:
            pop.derived_class = "半无产阶级"
            pop.derived_stratum = "兼业半自耕/半佃农"
        elif is_mandated_agent:
            pop.derived_class = "中间代理阶层"
            pop.derived_stratum = "管事/受托管理人"
        else:
            pop.derived_class = "无产阶级"
            if active_w + mil_w < workers * 0.25 and total_inc <= EPS:
                pop.derived_stratum = "失地待工/流民阶层"
            elif active_w + mil_w < workers * 0.25 and pop.tick_wage_income <= EPS:
                pop.derived_stratum = "失地待工/流民阶层"
            elif pop.working_age_by_tier[SkillTier.T2] + pop.working_age_by_tier[SkillTier.T3] > workers * 0.35:
                pop.derived_stratum = "专业技术/工程师工薪阶层"
            elif pop.working_age_by_tier[SkillTier.T1] > workers * 0.35:
                pop.derived_stratum = "熟练产业技工阶层"
            else:
                pop.derived_stratum = "普通雇工/农工阶层"


# ---------------------------------------------------------------------------
# 4-Metric Capacity & Bottleneck Telemetry (Zero Double-Counting!)
# ---------------------------------------------------------------------------

def compute_four_metric_capacity(world: WorldState, country_id: str, target_good_id: str) -> Dict[str, object]:
    """Compute the 4 OpenSpec strategic product metrics without stock+prod or cross-tier skill double-counting."""
    actual_output = 0.0
    installed_capacity = 0.0
    bottleneck_weights: Dict[str, float] = {}

    matching_recipes = [r for r in world.recipes.values() if target_good_id in r.flow_outputs]
    if not matching_recipes:
        return {
            "country": country_id,
            "good": target_good_id,
            "actual": 0.0,
            "installed": 0.0,
            "bottlenecks": {},
            "mobilizable": 0.0,
            "immediate_mobilizable": 0.0,
        }

    for u in world.units.values():
        if u.country_id != country_id:
            continue
        r = world.recipes[u.active_recipe_id]
        if target_good_id in r.flow_outputs:
            out_mult = r.flow_outputs[target_good_id]
            actual_output += u.last_outputs.get(target_good_id, 0.0)
            installed_capacity += u.last_installed_scale * out_mult
            if u.last_shortfall_scale > EPS:
                bottleneck_weights[u.last_bottleneck] = (
                    bottleneck_weights.get(u.last_bottleneck, 0.0) + u.last_shortfall_scale * out_mult
                )

    ref_recipe = matching_recipes[0]
    out_per_scale = ref_recipe.flow_outputs[target_good_id]

    # Separate immediately ready Funds vs convertible Funds (accounting for conversion lag!)
    compat_fund_cap = 0.0
    immediate_fund_cap = 0.0
    for f in world.funds.values():
        if world.nodes[f.node_id].country_id != country_id:
            continue
        if ref_recipe.id in f.compatible_recipes or f.fund_type == ref_recipe.fund_type:
            compat_fund_cap += f.capacity
            # Check if currently bound to an active unit already running ref_recipe
            is_immediate = any(
                u.active_recipe_id == ref_recipe.id and u.line_state == LineState.ACTIVE and f.id in u.bound_fund_ids
                for u in world.units.values()
            )
            if is_immediate:
                immediate_fund_cap += f.capacity

    fund_max_scale = compat_fund_cap / max(ref_recipe.fund_per_scale, EPS)
    imm_fund_max_scale = immediate_fund_cap / max(ref_recipe.fund_per_scale, EPS)

    # Single-time-slice NET physical material ceiling (NO `nat_stock + nat_prod` double counting!)
    # Uses current country non-isolated inventories minus ongoing non-target-unit committed inputs (or raw stock if net <= 0)
    flow_scales = [fund_max_scale]
    imm_flow_scales = [imm_fund_max_scale]
    for g_in, req in ref_recipe.flow_inputs.items():
        if req <= EPS:
            continue
        nat_stock = sum(a.inventory.get(g_in, 0.0) for a in world.actors.values() if a.country_id == country_id)
        # Subtract inputs currently committed to OTHER active non-target units in this country
        other_committed = sum(
            u.last_scale * world.recipes[u.active_recipe_id].flow_inputs.get(g_in, 0.0)
            for u in world.units.values()
            if u.country_id == country_id and u.active_recipe_id != ref_recipe.id
        )
        # Mobilizable can reallocate national inventories; immediate respects existing non-target commitments
        flow_scales.append(nat_stock / req)
        imm_flow_scales.append(max(0.0, nat_stock - other_committed) / req)

    # Exact non-overlapping hierarchical skill manpower ceiling (Hall condition on T3 -> T2 -> T1 -> T0!)
    # Excludes both `alloc_military` AND `alloc_in_training`, and respects `participation_rate`!
    avail_hours_by_tier: Dict[SkillTier, float] = {t: 0.0 for t in SKILL_ORDER}
    for p in world.pops():
        if p.country_id != country_id:
            continue
        for t in SKILL_ORDER:
            civ_free = max(0.0, p.working_age_by_tier[t] - p.alloc_military[t] - p.alloc_in_training[t])
            avail_hours_by_tier[t] += civ_free * p.participation_rate * p.hours_per_worker

    # Cumulative top-down check guarantees T2/T3 hours are NEVER double-counted across multiple skill tiers!
    cum_avail_h = 0.0
    cum_req_h = 0.0
    labor_max_scale = 1e18
    for tier in reversed(SKILL_ORDER):  # T3 -> T2 -> T1 -> T0
        cum_avail_h += avail_hours_by_tier[tier]
        cum_req_h += ref_recipe.labor_reqs.get(tier, 0.0)
        if cum_req_h > EPS:
            labor_max_scale = min(labor_max_scale, cum_avail_h / cum_req_h)
    if labor_max_scale < 1e17:
        flow_scales.append(labor_max_scale)
        imm_flow_scales.append(labor_max_scale)

    mobilizable = max(0.0, min(flow_scales)) * out_per_scale
    immediate_mobilizable = max(0.0, min(imm_flow_scales)) * out_per_scale
    return {
        "country": country_id,
        "good": target_good_id,
        "actual": actual_output,
        "installed": installed_capacity,
        "bottlenecks": bottleneck_weights,
        "mobilizable": mobilizable,
        "immediate_mobilizable": immediate_mobilizable,
    }


def _build_sam_snapshot(
    world: WorldState, market_stats: Dict[str, float], flow_stats: Dict[str, float]
) -> Dict[str, Dict[str, float]]:
    """Aggregate compact per-country SAM macroeconomic summary."""
    countries = sorted({n.country_id for n in world.nodes.values() if n.country_id != "WORLD"})
    sam: Dict[str, Dict[str, float]] = {}
    for cid in countries:
        pops = [p for p in world.pops() if p.country_id == cid]
        pools = [cp for cp in world.credit_pools() if cp.country_id == cid]
        sam[cid] = {
            "total_pop": sum(p.total_pop for p in pops),
            "working_age": sum(p.working_age_total for p in pops),
            "mobilized_mil": sum(sum(p.alloc_military.values()) for p in pops),
            "in_training": sum(sum(p.alloc_in_training.values()) for p in pops),
            "avg_l1_sat": sum(p.l1_satisfaction * p.total_pop for p in pops) / max(sum(p.total_pop for p in pops), 1.0),
            "pop_cash_dep": sum(p.total_liquid_money() for p in pops),
            "pool_loans": sum(cp.total_loans for cp in pools),
            "pool_deposits": sum(cp.total_deposits for cp in pools),
            "pool_equity": sum(cp.capital_equity for cp in pools),
            "grain_reserves": sum(
                o.isolated_reserves.get("grain", 0.0) for o in world.organizations() if o.country_id == cid
            ),
            "infantry_stock": sum(
                o.inventory.get("infantry_equipment", 0.0) for o in world.organizations() if o.country_id == cid
            ),
            "aircraft_stock": sum(
                o.inventory.get("aircraft", 0.0) for o in world.organizations() if o.country_id == cid
            ),
        }
    sam["_GLOBAL"] = {
        "market_vol": market_stats["cleared_volume"],
        "market_money": market_stats["cleared_money"],
        "cross_zone_dispatched": flow_stats["dispatched"],
        "cross_zone_arrived": flow_stats["arrived"],
        "blocked_links": float(flow_stats["blocked_links"]),
    }
    return sam
