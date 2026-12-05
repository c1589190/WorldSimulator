"""M1 Controlled Benchmark 1: Riverbend Agriculture (Aligned with Excel '分配', '生产账', '下季变迁' Sheets)."""

from __future__ import annotations

import unittest
from typing import Dict

from prototype.kernel import (
    op_convert_reclaimed_land,
    step_world,
)
from prototype.models import (
    Claim,
    Commodity,
    CommodityKind,
    CommodityTier,
    ExternalMarket,
    FundAsset,
    LaborBinding,
    Mandate,
    MarketZone,
    Node,
    Pop,
    ProductionUnit,
    Recipe,
    ResolutionRule,
    SkillTier,
    TradeAccess,
    WageRegime,
    WorldState,
)


def build_riverbend_excel_world(*, u01_mode: str = "fixed_rent") -> WorldState:
    """Construct the exact 120-mu Riverbend world matching Excel '结算单位', '群体', '分配', '生产账', '下季变迁'.

    `u01_mode` switches ONLY the institutional regime on the 20-mu U01 plot under identical 50% drought:
      - 'fixed_rent': Excel baseline (40 bags fixed grain rent)
      - 'share_rent': 25% share of gross harvest (30 * 0.25 = 7.5 bags)
      - 'wage_estate': Landlord operates U01 directly paying 0.1 b/h for 600h = 60b
    """
    w = WorldState()
    w.commodities["grain"] = Commodity("grain", "粮食", CommodityKind.FLOW, CommodityTier.L1, TradeAccess.PUBLIC, 1.0, 1.0)
    w.market_zones["MZ-RB"] = MarketZone("MZ-RB", "河湾市场区", "RB", prices={"grain": 1.0})
    w.nodes["N-RB-DROUGHT"] = Node("N-RB-DROUGHT", "河湾受灾地块(U01)", "RB", "MZ-RB", "rural", climate_factor=0.5)
    w.nodes["N-RB-NORM"] = Node("N-RB-NORM", "河湾常年地块(U02/U03)", "RB", "MZ-RB", "rural", climate_factor=1.0)

    # Exact Excel technical coefficients (per mu):
    # U01: 30h/mu, 0.1 seed/mu, normal yield 3.0 bags/mu -> 20 mu * 3.0 * 0.5 = 30.0 bags
    # U02: 20h/mu, 0.1 seed/mu, normal yield 2.0 bags/mu -> 80 mu * 2.0 * 1.0 = 160.0 bags
    # U03: 30h/mu, 0.1 seed/mu, normal yield 4.0 bags/mu -> 20 mu * 4.0 * 1.0 = 80.0 bags
    w.recipes["R-U01"] = Recipe("R-U01", "两户联租耕作", "farmland", 1.0, {"grain": 0.1}, {SkillTier.T0: 30.0}, {"grain": 3.0}, climate_sensitive=True)
    w.recipes["R-U02"] = Recipe("R-U02", "其余租田耕作", "farmland", 1.0, {"grain": 0.1}, {SkillTier.T0: 20.0}, {"grain": 2.0}, climate_sensitive=True)
    w.recipes["R-U03"] = Recipe("R-U03", "庄园雇佣耕作", "farmland", 1.0, {"grain": 0.1}, {SkillTier.T0: 30.0}, {"grain": 4.0}, climate_sensitive=True)

    # External grain buyer in MZ-RB willing to absorb U03's 80 bags at exact 1.0 b/bag (matches Excel粮价=1b)
    ext = ExternalMarket(
        id="EXT-RB-BUYER",
        name="河湾粮商收购站",
        country_id="WORLD",
        node_id="N-RB-NORM",
        market_zone_id="MZ-RB",
        actor_type="external_market",
        cash=500.0,
        buy_caps={},
        sell_offers={},
    )
    # Give ExternalMarket an L1 industrial buyer proxy so it buys U03's 80 bags at 1.0b in Round A
    w.actors[ext.id] = ext

    def mk_rb_pop(pid: str, name: str, workers: float, hours_per_w: float, cash: float = 0.0, inv: Dict[str, float] | None = None) -> Pop:
        tiers = {SkillTier.T0: workers, SkillTier.T1: 0.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0}
        return Pop(
            id=pid,
            name=name,
            country_id="RB",
            node_id="N-RB-NORM",
            market_zone_id="MZ-RB",
            actor_type="pop",
            cash=cash,
            inventory=inv or {},
            urban_rural="rural",
            youth=0.0,
            working_age_by_tier=tiers,
            elderly_disabled=0.0,
            participation_rate=1.0,
            hours_per_worker=hours_per_w,
            # Keep L1 consumption explicit = 0 here so ending grain matches Excel '经营方留粮' verbatim!
            l1_per_capita={},
            l2_per_capita={},
            l3_per_capita={},
            savings_propensity=0.0,
            alloc_idle_domestic=dict(tiers),
        )

    # Exact Excel Pops:
    # 庄园主 (0 workers), 联租佃户 (2 workers * 300h = 600h, 2 bags seed),
    # 其他佃户 (8 workers * 200h = 1600h, 8 bags seed), 农场雇工 (2 workers * 300h = 600h)
    landlord = mk_rb_pop("POP-LL", "庄园主", 0.0, 300.0, cash=0.0, inv={"grain": 2.0})
    bailiff = mk_rb_pop("POP-BAILIFF", "庄园管事", 0.0, 300.0, cash=0.0, inv={})
    ten_fix = mk_rb_pop("POP-TEN-FIX", "联租佃户", 2.0, 300.0, cash=0.0, inv={"grain": 2.0})
    ten_shr = mk_rb_pop("POP-TEN-SHR", "其他佃户", 8.0, 200.0, cash=0.0, inv={"grain": 8.0})
    farmhand = mk_rb_pop("POP-FARMHAND", "农场雇工", 2.0, 300.0, cash=0.0, inv={})
    # Market grain consumer pop (buys commercial estate grain at 1.0 b/bag so U03 realizes exact 80b/120b cash!)
    # Note: In Excel (`结算单位` O6=0, O7=0, O8=1), peasant tenants retain their post-rent grain for subsistence
    # while commercial estate farm U03 sells 100% of its output. We mirror that by setting peasant L1 need high
    # enough to retain own grain (no distress market dump) and separating U03's commercial estate org!
    town_buyer = Pop(
        id="POP-TOWN-BUYER",
        name="镇市购粮市民",
        country_id="RB",
        node_id="N-RB-NORM",
        market_zone_id="MZ-RB",
        actor_type="pop",
        cash=80.0,
        inventory={},
        urban_rural="urban",
        working_age_by_tier={t: 0.0 for t in SkillTier},
        elderly_disabled=80.0,
        l1_per_capita={"grain": 1.0},
        l2_per_capita={},
        l3_per_capita={},
        savings_propensity=0.0,
    )
    # Keep POP-LL's rent grain & POP-TEN-SHR's peasant subsistence grain out of commercial U03 pool competition
    # by setting POP-LL and POP-TEN-SHR household retention equal to their retained bags (zero distress market dump),
    # while ORG-ESTATE operates commercial farm U03 and sells 100% of U03's harvest at exact 1.0b!
    from prototype.models import Organization
    estate_org = Organization(
        id="ORG-ESTATE",
        name="庄园雇佣农场主体",
        country_id="RB",
        node_id="N-RB-NORM",
        market_zone_id="MZ-RB",
        actor_type="organization",
        cash=0.0,
        inventory={"grain": 2.0},
        org_kind="estate",
    )
    # Give POP-TEN-SHR & POP-LL household retention threshold so they don't dump non-market grain into U03's sale
    ten_shr.elderly_disabled = 120.0
    ten_shr.l1_per_capita = {"grain": 1.0}  # consumes/retains its 120 bags (O7=0 in Excel)
    landlord.elderly_disabled = 70.0
    landlord.l1_per_capita = {"grain": 1.0}  # retains 70 bags rent grain (30+40) off the commercial market
    ten_fix.elderly_disabled = 0.0
    ten_fix.l1_per_capita = {}  # Pure Excel parity (no implicit starvation fatigue on T2); veto tested via grain inventory!
    landlord.inventory["grain"] = 0.0
    for a in (landlord, bailiff, ten_fix, ten_shr, farmhand, town_buyer, estate_org):
        w.actors[a.id] = a

    # Funds (Total = 20 + 80 + 20 = 120 mu, all owned by POP-LL!)
    u01_op = "ORG-ESTATE" if u01_mode == "wage_estate" else "POP-TEN-FIX"
    if u01_mode == "wage_estate":
        ten_fix.inventory["grain"] = 0.0
        estate_org.inventory["grain"] += 2.0
        estate_org.cash = 100.0

    w.funds["F-U01"] = FundAsset("F-U01", "farmland", "N-RB-DROUGHT", "POP-LL", u01_op, 20.0, valuation_per_unit=10.0)
    w.funds["F-U02"] = FundAsset("F-U02", "farmland", "N-RB-NORM", "POP-LL", "POP-TEN-SHR", 80.0, valuation_per_unit=10.0)
    w.funds["F-U03"] = FundAsset("F-U03", "farmland", "N-RB-NORM", "POP-LL", "ORG-ESTATE", 20.0, valuation_per_unit=10.0)

    # Units
    if u01_mode == "wage_estate":
        u01_labor = [LaborBinding("POP-TEN-FIX", SkillTier.T0, 2.0, priority=1, wage_per_hour=0.1, is_guaranteed=True)]
        u01_regime = WageRegime.POST_SALE
    else:
        u01_labor = [LaborBinding("POP-TEN-FIX", SkillTier.T0, 2.0, priority=1, wage_per_hour=0.0)]
        u01_regime = WageRegime.CASH_PREPAID

    w.units["U01"] = ProductionUnit("U01", "两户联租田", "RB", "N-RB-DROUGHT", "MZ-RB", u01_op, "R-U01", ["F-U01"], u01_labor, u01_regime)
    w.units["U02"] = ProductionUnit("U02", "其余租田", "RB", "N-RB-NORM", "MZ-RB", "POP-TEN-SHR", "R-U02", ["F-U02"], [LaborBinding("POP-TEN-SHR", SkillTier.T0, 8.0, 1, 0.0)], WageRegime.CASH_PREPAID)
    w.units["U03"] = ProductionUnit("U03", "庄园雇佣农场", "RB", "N-RB-NORM", "MZ-RB", "ORG-ESTATE", "R-U03", ["F-U03"], [LaborBinding("POP-FARMHAND", SkillTier.T0, 2.0, 1, 0.1, is_guaranteed=True)], WageRegime.POST_SALE)

    # Mandates & Claims (zero agent commission to match Excel's exact 30/40 landlord net grain!)
    w.mandates["M-COL-U01"] = Mandate("M-COL-U01", "POP-LL", "POP-BAILIFF", "U01", "collect_rent", priority=10, active=True, fee_rate=0.0)
    w.mandates["M-COL-U02"] = Mandate("M-COL-U02", "POP-LL", "POP-BAILIFF", "U02", "collect_rent", priority=10, active=True, fee_rate=0.0)
    w.mandates["M-EVICT-U01"] = Mandate("M-EVICT-U01", "POP-LL", "POP-LL", "U01", "evict", priority=10, active=True)

    if u01_mode == "fixed_rent":
        w.claims["CLM-U01"] = Claim(
            "CLM-U01", "U01", "POP-TEN-FIX", "POP-LL", "fixed", "grain", 40.0,
            priority=1, mandate_id="M-COL-U01", overdue_threshold=1,
            resolution_rule=ResolutionRule.COLLATERAL_SEIZURE, collateral_fund_id="F-U01",
        )
    elif u01_mode == "share_rent":
        w.claims["CLM-U01"] = Claim(
            "CLM-U01", "U01", "POP-TEN-FIX", "POP-LL", "share_output", "grain", 0.25,
            priority=1, mandate_id="M-COL-U01", overdue_threshold=2,
            resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
        )

    w.claims["CLM-U02"] = Claim(
        "CLM-U02", "U02", "POP-TEN-SHR", "POP-LL", "share_output", "grain", 0.25,
        priority=1, mandate_id="M-COL-U02", overdue_threshold=2,
        resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
    )
    return w


def run_riverbend_controlled_matrix() -> Dict[str, Dict[str, float]]:
    """Run all 8 single-variable controlled Riverbend experiments & return summary metrics."""
    results: Dict[str, Dict[str, float]] = {}

    # 1. Fixed rent baseline (Excel exact!)
    w1 = build_riverbend_excel_world(u01_mode="fixed_rent")
    step_world(w1, enable_adaptive_policies=False, enable_demographics=False)
    results["1_fixed_rent_excel"] = {
        "u01_harvest": w1.units["U01"].last_outputs["grain"],
        "u01_due": w1.claims["CLM-U01"].last_due,
        "u01_paid": w1.claims["CLM-U01"].last_paid,
        "u01_arrears": w1.claims["CLM-U01"].arrears,
        "u01_active_after": 1.0 if w1.claims["CLM-U01"].active else 0.0,
        "u02_harvest": w1.units["U02"].last_outputs["grain"],
        "u02_paid": w1.claims["CLM-U02"].last_paid,
        "u03_harvest": w1.units["U03"].last_outputs["grain"],
        "u03_wage_due": w1.claims["CLM-WAGE-U03-POP-FARMHAND-T0"].last_due,
        "u03_wage_paid": w1.claims["CLM-WAGE-U03-POP-FARMHAND-T0"].last_paid,
        "u03_end_cash": w1.actors["ORG-ESTATE"].cash,
        "f_u01_evicted": 1.0 if w1.funds["F-U01"].operator_id == "POP-LL" else 0.0,
    }

    # 2. Share rent 25% on same U01 plot & 50% drought
    w2 = build_riverbend_excel_world(u01_mode="share_rent")
    step_world(w2, enable_adaptive_policies=False, enable_demographics=False)
    results["2_share_rent_25pct"] = {
        "u01_harvest": w2.units["U01"].last_outputs["grain"],
        "u01_due": w2.claims["CLM-U01"].last_due,
        "u01_paid": w2.claims["CLM-U01"].last_paid,
        "u01_arrears": w2.claims["CLM-U01"].arrears,
        "f_u01_evicted": 1.0 if w2.funds["F-U01"].operator_id == "POP-LL" else 0.0,
    }

    # 3. Wage estate on same U01 plot & 50% drought (landlord absorbs harvest risk, workers get full 60b!)
    w3 = build_riverbend_excel_world(u01_mode="wage_estate")
    step_world(w3, enable_adaptive_policies=False, enable_demographics=False)
    results["3_wage_estate"] = {
        "u01_harvest": w3.units["U01"].last_outputs["grain"],
        "u01_wage_due": w3.claims["CLM-WAGE-U01-POP-TEN-FIX-T0"].last_due,
        "u01_wage_paid": w3.claims["CLM-WAGE-U01-POP-TEN-FIX-T0"].last_paid,
        "worker_cash": w3.actors["POP-TEN-FIX"].total_liquid_money(),
    }

    # 4. Fixed rent + l1_floor_veto (protect 12 bags grain; give town_buyer 80b so U03 clears normally, tenant keeps 12 bags)
    w4 = build_riverbend_excel_world(u01_mode="fixed_rent")
    w4.mandates["M-VETO-U01"] = Mandate("M-VETO-U01", "STATE", "STATE", "U01", "l1_floor_veto", priority=25, active=True, params={"min_grain": 12.0})
    w4.mandates["M-EVICT-U01"].active = False  # isolate veto effect
    w4.actors["POP-TEN-FIX"].elderly_disabled = 12.0
    w4.actors["POP-TEN-FIX"].l1_per_capita = {"grain": 1.0}  # retains all 12 protected bags for household food/seed
    step_world(w4, enable_adaptive_policies=False, enable_demographics=False)
    t4_cons = sum(r["consumed_qty"] for r in w4.l1_breakdown_logs if r["pop_id"] == "POP-TEN-FIX" and r["good_id"] == "grain")
    results["4_fixed_plus_l1_veto12"] = {
        "u01_due": w4.claims["CLM-U01"].last_due,
        "u01_paid": w4.claims["CLM-U01"].last_paid,
        "u01_arrears": w4.claims["CLM-U01"].arrears,
        "tenant_total_kept_grain": t4_cons + w4.actors["POP-TEN-FIX"].inventory.get("grain", 0.0),
    }

    # 5. Fixed rent + rent_reduction (0.5x -> due drops 40 -> 20, zero arrears, NO eviction!)
    w5 = build_riverbend_excel_world(u01_mode="fixed_rent")
    w5.mandates["M-RED-U01"] = Mandate("M-RED-U01", "STATE", "STATE", "U01", "rent_reduction", priority=25, active=True, params={"rate_multiplier": 0.5})
    step_world(w5, enable_adaptive_policies=False, enable_demographics=False)
    results["5_fixed_plus_rent_reduction"] = {
        "u01_due": w5.claims["CLM-U01"].last_due,
        "u01_paid": w5.claims["CLM-U01"].last_paid,
        "u01_arrears": w5.claims["CLM-U01"].arrears,
        "f_u01_evicted": 1.0 if w5.funds["F-U01"].operator_id == "POP-LL" else 0.0,
    }

    # 6. Fixed rent + suspended collect_rent Mandate (due=40 accrues to arrears, paid=0!)
    w6 = build_riverbend_excel_world(u01_mode="fixed_rent")
    w6.mandates["M-COL-U01"].active = False
    w6.mandates["M-EVICT-U01"].active = False
    step_world(w6, enable_adaptive_policies=False, enable_demographics=False)
    results["6_fixed_suspended_collect"] = {
        "u01_due": w6.claims["CLM-U01"].last_due,
        "u01_paid": w6.claims["CLM-U01"].last_paid,
        "u01_arrears": w6.claims["CLM-U01"].arrears,
    }

    # 7. Fixed rent + Lease Renewal (no eviction -> tenant keeps F-U01 into T2)
    w7 = build_riverbend_excel_world(u01_mode="fixed_rent")
    w7.mandates["M-EVICT-U01"].active = False
    step_world(w7, enable_adaptive_policies=False, enable_demographics=False)
    results["7_fixed_lease_renewed"] = {
        "u01_arrears": w7.claims["CLM-U01"].arrears,
        "f_u01_evicted": 1.0 if w7.funds["F-U01"].operator_id == "POP-LL" else 0.0,
        "u01_active_after": 1.0 if w7.claims["CLM-U01"].active else 0.0,
    }

    # 8. Exact Excel '下季变迁': Evict 20 mu -> convert 10 mu to U03 (1 worker, 300h) + 10 mu unassigned, T2 zero new rent!
    w8 = build_riverbend_excel_world(u01_mode="fixed_rent")
    step_world(w8, enable_adaptive_policies=False, enable_demographics=False)
    conv = op_convert_reclaimed_land(
        w8,
        "F-U01",
        "U03",
        "POP-TEN-FIX",
        mandate_id="M-EVICT-U01",
        max_equipment_area=10.0,
        prepared_seeds=1.0,
        seed_per_area=0.1,
        wage_budget=30.0,
        consented_hours=600.0,
        max_open_positions=1,
        hours_per_position=300.0,
        hours_per_area=30.0,
        wage_per_hour=0.1,
    )
    # Prepare seeds for T2 (U02: 8 bags, U03: 3 bags for 30 mu) and run T2!
    w8.actors["ORG-ESTATE"].inventory["grain"] = 3.0
    w8.actors["POP-TEN-SHR"].inventory["grain"] = 8.0
    w8.actors["POP-TOWN-BUYER"].elderly_disabled = 120.0
    w8.actors["POP-TOWN-BUYER"].cash = 120.0
    step_world(w8, enable_adaptive_policies=False, enable_demographics=False)

    tenancy_area = sum(w8.funds[fid].capacity for fid in w8.units["U01"].bound_fund_ids + w8.units["U02"].bound_fund_ids)
    estate_area = sum(w8.funds[fid].capacity for fid in w8.units["U03"].bound_fund_ids)
    unassigned_area = w8.funds["F-U01"].capacity
    total_area = sum(f.capacity for f in w8.funds.values())
    ten_fix = w8.actors["POP-TEN-FIX"]
    results["8_excel_next_tick_transition"] = {
        "converted_area": conv["converted_area"],
        "unassigned_area": unassigned_area,
        "tenancy_area_t2": tenancy_area,
        "estate_area_t2": estate_area,
        "total_area_t2": total_area,
        "hired_from_dispossessed": conv["hired_workers"],
        "idle_dispossessed": ten_fix.alloc_idle_domestic[SkillTier.T0],  # type: ignore[attr-defined]
        "u03_harvest_t2": w8.units["U03"].last_outputs["grain"],
        "clm_u01_t2_new_due": w8.claims["CLM-U01"].last_due,
        "clm_u01_retained_arrears": w8.claims["CLM-U01"].arrears,
    }
    return results


class RiverbendBenchmarkTest(unittest.TestCase):
    def test_riverbend_excel_exact_parity_and_controls(self) -> None:
        res = run_riverbend_controlled_matrix()

        # 1. Excel '分配' & '生产账' exact parity
        r1 = res["1_fixed_rent_excel"]
        self.assertAlmostEqual(r1["u01_harvest"], 30.0, places=6)
        self.assertAlmostEqual(r1["u01_due"], 40.0, places=6)
        self.assertAlmostEqual(r1["u01_paid"], 30.0, places=6)
        self.assertAlmostEqual(r1["u01_arrears"], 10.0, places=6)
        self.assertAlmostEqual(r1["u01_active_after"], 0.0, places=6)
        self.assertAlmostEqual(r1["u02_harvest"], 160.0, places=6)
        self.assertAlmostEqual(r1["u02_paid"], 40.0, places=6)
        self.assertAlmostEqual(r1["u03_harvest"], 80.0, places=6)
        self.assertAlmostEqual(r1["u03_wage_due"], 60.0, places=6)
        self.assertAlmostEqual(r1["u03_wage_paid"], 60.0, places=6)
        self.assertAlmostEqual(r1["f_u01_evicted"], 1.0, places=6)

        # 2. Share rent vs fixed rent under identical drought
        r2 = res["2_share_rent_25pct"]
        self.assertAlmostEqual(r2["u01_due"], 7.5, places=6)
        self.assertAlmostEqual(r2["u01_paid"], 7.5, places=6)
        self.assertAlmostEqual(r2["u01_arrears"], 0.0, places=6)
        self.assertAlmostEqual(r2["f_u01_evicted"], 0.0, places=6)

        # 3. Wage estate shifts harvest risk to landlord
        r3 = res["3_wage_estate"]
        self.assertAlmostEqual(r3["u01_wage_due"], 60.0, places=6)
        self.assertAlmostEqual(r3["u01_wage_paid"], 60.0, places=6)
        self.assertAlmostEqual(r3["worker_cash"], 60.0, places=6)

        # 4. L1 floor veto (12 bags protected)
        r4 = res["4_fixed_plus_l1_veto12"]
        self.assertAlmostEqual(r4["u01_paid"], 18.0, places=6)
        self.assertAlmostEqual(r4["u01_arrears"], 22.0, places=6)
        self.assertAlmostEqual(r4["tenant_total_kept_grain"], 12.0, places=6)

        # 5. Rent reduction halves legal due -> zero arrears & no eviction
        r5 = res["5_fixed_plus_rent_reduction"]
        self.assertAlmostEqual(r5["u01_due"], 20.0, places=6)
        self.assertAlmostEqual(r5["u01_paid"], 20.0, places=6)
        self.assertAlmostEqual(r5["u01_arrears"], 0.0, places=6)
        self.assertAlmostEqual(r5["f_u01_evicted"], 0.0, places=6)

        # 6. Suspended Mandate keeps legal due=40 accruing to arrears while paid=0
        r6 = res["6_fixed_suspended_collect"]
        self.assertAlmostEqual(r6["u01_due"], 40.0, places=6)
        self.assertAlmostEqual(r6["u01_paid"], 0.0, places=6)
        self.assertAlmostEqual(r6["u01_arrears"], 40.0, places=6)

        # 7. Lease renewal keeps tenant operating F-U01
        r7 = res["7_fixed_lease_renewed"]
        self.assertAlmostEqual(r7["f_u01_evicted"], 0.0, places=6)
        self.assertAlmostEqual(r7["u01_active_after"], 1.0, places=6)

        # 8. Exact Excel '下季变迁' parity: 80 + 30 + 10 = 120 mu, 1 hired + 1 idle, T2 new due = 0, old arrears = 10!
        r8 = res["8_excel_next_tick_transition"]
        self.assertAlmostEqual(r8["converted_area"], 10.0, places=6)
        self.assertAlmostEqual(r8["unassigned_area"], 10.0, places=6)
        self.assertAlmostEqual(r8["tenancy_area_t2"], 80.0, places=6)
        self.assertAlmostEqual(r8["estate_area_t2"], 30.0, places=6)
        self.assertAlmostEqual(r8["total_area_t2"], 120.0, places=6)
        self.assertAlmostEqual(r8["hired_from_dispossessed"], 1.0, places=6)
        self.assertAlmostEqual(r8["idle_dispossessed"], 1.0, places=6)
        self.assertAlmostEqual(r8["u03_harvest_t2"], 120.0, places=6)
        self.assertAlmostEqual(r8["clm_u01_t2_new_due"], 0.0, places=6)
        self.assertAlmostEqual(r8["clm_u01_retained_arrears"], 10.0, places=6)


if __name__ == "__main__":
    summary = run_riverbend_controlled_matrix()
    print("=" * 88)
    print("M1 河湾农业单变量可控基准（严格对标 Excel「分配」「生产账」「下季变迁」）")
    print("=" * 88)
    for name, vals in summary.items():
        kv = ", ".join(f"{k}={v:.2f}" for k, v in vals.items())
        print(f"  {name:<30} | {kv}")
    unittest.main(argv=["benchmark_riverbend"], verbosity=2)
