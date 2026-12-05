"""Automated regression test suite covering all 13 Codex audit probes & micro-conservation invariants."""

from __future__ import annotations

import unittest

from prototype.clearing import BuyIntent, SellOffer, clear_single_good_pool
from prototype.finance import (
    deposit_cash_to_pool,
    originate_loan,
    resolve_overdue_debts,
    service_credit_pools,
    settle_claims_waterfall,
)
from prototype.kernel import (
    compute_four_metric_capacity,
    derive_all_pop_classes,
    op_transfer_inventory,
    step_world,
)
from prototype.models import (
    Claim,
    Commodity,
    CommodityKind,
    CommodityTier,
    CreditPool,
    FundAsset,
    LaborBinding,
    Mandate,
    MarketZone,
    Node,
    Organization,
    Pop,
    ProductionUnit,
    Recipe,
    ResolutionRule,
    SkillTier,
    TradeAccess,
    WageRegime,
    WorldState,
)
from prototype.scenario_three_nations import build_three_nations_world


def _minimal_world() -> WorldState:
    w = WorldState()
    w.commodities["grain"] = Commodity("grain", "粮食", CommodityKind.FLOW, CommodityTier.L1, TradeAccess.PUBLIC, 1.0, 1.0)
    w.commodities["coal"] = Commodity("coal", "煤炭", CommodityKind.FLOW, CommodityTier.L1, TradeAccess.PUBLIC, 1.0, 1.2)
    w.commodities["iron_ore"] = Commodity("iron_ore", "铁矿", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 1.0)
    w.commodities["steel"] = Commodity("steel", "钢材", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 3.5)
    w.commodities["machinery_parts"] = Commodity("machinery_parts", "部件", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 5.5)
    w.commodities["fuel"] = Commodity("fuel", "航油", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 3.0)
    w.commodities["aircraft"] = Commodity("aircraft", "战机", CommodityKind.FLOW, CommodityTier.STRATEGIC, TradeAccess.RESTRICTED, 1.5, 28.0)

    w.market_zones["MZ-1"] = MarketZone(
        "MZ-1", "TestZone", "X", prices={g: c.base_price for g, c in w.commodities.items()}
    )
    w.nodes["N-1"] = Node("N-1", "TestNode", "X", "MZ-1")
    return w


class AuditProbesTest(unittest.TestCase):
    def test_01_eviction_stops_new_rent_and_retains_old_arrears(self) -> None:
        w = _minimal_world()
        w.recipes["R-G"] = Recipe("R-G", "种粮", "farmland", 1.0, {}, {SkillTier.T0: 1.0}, {"grain": 1.0})
        landlord = Pop("LL", "地主", "X", "N-1", "MZ-1", "pop", cash=100.0, working_age_by_tier={t: 0.0 for t in SkillTier})
        tenant = Pop(
            "TEN", "佃户", "X", "N-1", "MZ-1", "pop", cash=0.0, inventory={"grain": 20.0},
            working_age_by_tier={SkillTier.T0: 10.0, SkillTier.T1: 0.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0},
            hours_per_worker=10.0,
            l1_per_capita={"grain": 0.0},
            l2_per_capita={},
            l3_per_capita={},
        )
        w.actors["LL"] = landlord
        w.actors["TEN"] = tenant
        w.funds["F-1"] = FundAsset("F-1", "farmland", "N-1", "LL", "TEN", 10.0)
        w.units["U-1"] = ProductionUnit("U-1", "租田", "X", "N-1", "MZ-1", "TEN", "R-G", ["F-1"], [LaborBinding("TEN", SkillTier.T0, 10.0, 1, 0.0)])
        w.mandates["M-EVICT"] = Mandate("M-EVICT", "LL", "LL", "U-1", "evict", priority=10, active=True)
        w.claims["CLM-RENT"] = Claim(
            "CLM-RENT", "U-1", "TEN", "LL", "fixed", "grain", 40.0,
            priority=1, overdue_threshold=1, resolution_rule=ResolutionRule.COLLATERAL_SEIZURE, collateral_fund_id="F-1",
        )

        # Tick 1: Harvest 10 + opening 20 = 30 -> pays 30 of 40 due -> arrears = 10 -> eviction triggers!
        step_world(w, enable_adaptive_policies=False, enable_demographics=False)
        clm = w.claims["CLM-RENT"]
        self.assertFalse(clm.active, "Lease claim must terminate upon eviction!")
        self.assertAlmostEqual(clm.arrears, 10.0, places=6)
        self.assertEqual(w.funds["F-1"].operator_id, "LL")
        self.assertNotIn("F-1", w.units["U-1"].bound_fund_ids)

        # Tick 2 & 3: Zero new rent accrues; arrears stay strictly at 10.0!
        step_world(w, enable_adaptive_policies=False, enable_demographics=False)
        step_world(w, enable_adaptive_policies=False, enable_demographics=False)
        self.assertAlmostEqual(clm.last_due, 0.0, places=6)
        self.assertAlmostEqual(clm.arrears, 10.0, places=6)

    def test_02_l1_floor_veto_shared_pool_same_priority(self) -> None:
        w = _minimal_world()
        payer = Pop("PAYER", "农户", "X", "N-1", "MZ-1", "pop", inventory={"grain": 10.0})
        p1 = Pop("P1", "地主1", "X", "N-1", "MZ-1", "pop")
        p2 = Pop("P2", "地主2", "X", "N-1", "MZ-1", "pop")
        w.actors.update({"PAYER": payer, "P1": p1, "P2": p2})
        w.mandates["M-VETO"] = Mandate("M-VETO", "STATE", "STATE", "pop:PAYER", "l1_floor_veto", priority=20, active=True, params={"min_grain": 4.0})
        c1 = Claim("C1", None, "PAYER", "P1", "fixed", "grain", 6.0, priority=1)
        c2 = Claim("C2", None, "PAYER", "P2", "fixed", "grain", 6.0, priority=1)
        w.claims.update({"C1": c1, "C2": c2})

        settle_claims_waterfall(w, [c1, c2])
        self.assertAlmostEqual(payer.inventory["grain"], 4.0, places=6, msg="4-grain L1 floor must remain protected!")
        self.assertAlmostEqual(c1.last_paid + c2.last_paid, 6.0, places=6)
        self.assertAlmostEqual(c1.last_paid, 3.0, places=6)
        self.assertAlmostEqual(c2.last_paid, 3.0, places=6)

    def test_02b_rent_reduction_vs_suspended_mandate(self) -> None:
        w = _minimal_world()
        tenant = Pop("T", "佃户", "X", "N-1", "MZ-1", "pop", inventory={"grain": 30.0})
        ll = Pop("LL", "地主", "X", "N-1", "MZ-1", "pop")
        w.actors.update({"T": tenant, "LL": ll})
        w.mandates["M-COL"] = Mandate("M-COL", "LL", "LL", "U-1", "collect_rent", priority=10, active=True)
        clm = Claim("C-RENT", "U-1", "T", "LL", "fixed", "grain", 40.0, priority=1, mandate_id="M-COL")
        w.claims["C-RENT"] = clm

        # Case A: Higher-priority rent_reduction halves legal accrual from 40 -> 20
        w.mandates["M-RED"] = Mandate("M-RED", "STATE", "STATE", "U-1", "rent_reduction", priority=25, active=True, params={"rate_multiplier": 0.5})
        settle_claims_waterfall(w, [clm])
        self.assertAlmostEqual(clm.last_due, 20.0, places=6)
        self.assertAlmostEqual(clm.last_paid, 20.0, places=6)
        self.assertAlmostEqual(clm.arrears, 0.0, places=6)

        # Case B: Disable rent_reduction, suspend collection Mandate -> legal due=40 STILL accrues to arrears, paid=0!
        w.mandates["M-RED"].active = False
        w.mandates["M-COL"].active = False
        settle_claims_waterfall(w, [clm])
        self.assertAlmostEqual(clm.last_due, 40.0, places=6)
        self.assertAlmostEqual(clm.last_paid, 0.0, places=6)
        self.assertAlmostEqual(clm.arrears, 40.0, places=6)

    def test_03_cash_only_never_flips_proletarian_to_owning_class(self) -> None:
        w = build_three_nations_world()
        worker = w.actors["POP-A1-WORKERS"]
        assert isinstance(worker, Pop)

        # Probe A: At T0 (zero tick income, wage_share == 0) add +50,000b cash only
        worker.cash += 50000.0
        derive_all_pop_classes(w)
        self.assertEqual(worker.derived_class, "无产阶级", "Pure cash must NEVER flip propertyless worker into landlord!")
        self.assertGreater(worker.cash_endurance_ticks, 100.0)

        # Probe B: After running 2 ticks, also check an unemployed/idle worker with massive cash stays proletariat
        step_world(w)
        worker.tick_wage_income = 0.0
        worker.tick_claim_income = 0.0
        worker.tick_operating_income = 0.0
        derive_all_pop_classes(w)
        self.assertEqual(worker.derived_class, "无产阶级")

    def test_04_post_sale_zero_workers_accrues_zero_new_wage(self) -> None:
        w = build_three_nations_world()
        step_world(w)
        est = w.units["U-B2-EST"]
        wage_claims = [c for c in w.claims.values() if c.unit_id == est.id and c.rule_type == "wage_post_sale"]
        self.assertGreater(sum(c.last_due for c in wage_claims), 0.0)

        # Tick 2: Set all requested_workers on U-B2-EST to 0.0
        for b in est.labor_bindings:
            b.requested_workers = 0.0
        step_world(w)
        wage_claims_after = [c for c in w.claims.values() if c.unit_id == est.id and c.rule_type == "wage_post_sale"]
        self.assertAlmostEqual(sum(c.last_due for c in wage_claims_after), 0.0, places=6, msg="Zero workers must accrue 0.0 new POST_SALE wages!")

    def test_05_permanent_guaranteed_vs_casual_actual_hours_wages(self) -> None:
        w = _minimal_world()
        w.recipes["R-MINE"] = Recipe("R-MINE", "采煤", "coal_mine", 1.0, {"machinery_parts": 1.0}, {SkillTier.T0: 10.0}, {"coal": 5.0})
        org = Organization("ORG", "矿务局", "X", "N-1", "MZ-1", "organization", cash=500.0, inventory={"machinery_parts": 5.0})
        perm = Pop(
            "PERM", "常年工", "X", "N-1", "MZ-1", "pop",
            working_age_by_tier={SkillTier.T0: 5.0, SkillTier.T1: 0.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0},
            participation_rate=1.0, hours_per_worker=10.0, l1_per_capita={}, l2_per_capita={}, l3_per_capita={},
        )
        cas = Pop(
            "CAS", "临时工", "X", "N-1", "MZ-1", "pop",
            working_age_by_tier={SkillTier.T0: 5.0, SkillTier.T1: 0.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0},
            participation_rate=1.0, hours_per_worker=10.0, l1_per_capita={}, l2_per_capita={}, l3_per_capita={},
        )
        w.actors.update({"ORG": org, "PERM": perm, "CAS": cas})
        w.funds["F-M"] = FundAsset("F-M", "coal_mine", "N-1", "ORG", "ORG", 10.0)
        # Capacity = 10, total contracted hours = 100 (50 perm + 50 cas), but opening parts = 5 -> runs at 50% scale!
        w.units["U-M"] = ProductionUnit(
            "U-M", "煤矿", "X", "N-1", "MZ-1", "ORG", "R-MINE", ["F-M"],
            [
                LaborBinding("PERM", SkillTier.T0, 5.0, priority=1, wage_per_hour=1.0, is_guaranteed=True),
                LaborBinding("CAS", SkillTier.T0, 5.0, priority=2, wage_per_hour=1.0, is_guaranteed=False),
            ],
            wage_regime=WageRegime.CASH_PREPAID,
        )

        step_world(w, enable_adaptive_policies=False, enable_demographics=False)
        # Perm gets full guaranteed pay = 50h * 1.0 = 50.0b; Casual gets actual worked hours = 25h * 1.0 = 25.0b!
        self.assertAlmostEqual(perm.tick_wage_income, 50.0, places=6)
        self.assertAlmostEqual(cas.tick_wage_income, 25.0, places=6)

    def test_06_price_cap_enforced_under_abundant_supply_and_stockout(self) -> None:
        w = _minimal_world()
        mz = w.market_zones["MZ-1"]
        mz.prices["coal"] = 1.50
        mz.price_caps["coal"] = 1.25
        w.mandates["M-CAP"] = Mandate("M-CAP", "STATE", "STATE", "MZ-1", "price_cap", priority=25, active=True)
        s = Organization("S", "卖方", "X", "N-1", "MZ-1", "organization", inventory={"coal": 100.0})
        b = Pop("B", "买方", "X", "N-1", "MZ-1", "pop", cash=50.0)
        w.actors.update({"S": s, "B": b})

        # Probe A: Abundant supply (supply=100, demand=1, prev_p=1.50, cap=1.25) -> MUST NOT exceed 1.25!
        price, vol, _ = clear_single_good_pool(w, mz, "coal", [SellOffer("S", 100.0)], [BuyIntent("B", 1.0, 50.0)])
        self.assertLessEqual(price, 1.25 + 1e-9, f"Abundant supply breached price cap: {price}")
        self.assertAlmostEqual(vol, 1.0, places=6)

        # Probe B: Stockout with prev_p=1.50 -> quote MUST be clamped <= 1.25!
        mz.prices["coal"] = 1.50
        price_so, vol_so, _ = clear_single_good_pool(w, mz, "coal", [], [BuyIntent("B", 5.0, 50.0)])
        self.assertLessEqual(price_so, 1.25 + 1e-9)
        self.assertAlmostEqual(vol_so, 0.0, places=6)

    def test_07_stage2_opening_inventory_isolation_no_traversal_leak(self) -> None:
        w = build_three_nations_world()
        foundry = w.actors["ORG-C3-FOUNDRY"]
        foundry.inventory["steel"] = 0.0
        step_world(w)
        # U-C3-STEEL produces steel during T1, but U-C3-PARTS MUST NOT consume T1 steel in T1!
        self.assertAlmostEqual(w.units["U-C3-PARTS"].last_outputs.get("machinery_parts", 0.0), 0.0, places=6)
        self.assertGreater(w.units["U-C3-STEEL"].last_outputs.get("steel", 0.0), 0.0)
        # Next tick (T2): now T1 steel IS in opening inventory, so U-C3-PARTS produces!
        step_world(w)
        self.assertGreater(w.units["U-C3-PARTS"].last_outputs.get("machinery_parts", 0.0), 0.0)

    def test_08_flight_school_no_free_graduation_when_fuel_cut(self) -> None:
        w = _minimal_world()
        w.recipes["R-AIR"] = Recipe(
            "R-AIR", "航校", "air_academy", 1.0, {"fuel": 1.0}, {SkillTier.T2: 1.0}, {},
            is_military_training=True, education_source_tier=SkillTier.T2, education_target_tier=SkillTier.T2,
            education_duration=2, military_branch="airforce",
        )
        org = Organization("ORG", "航校局", "X", "N-1", "MZ-1", "organization", cash=500.0, inventory={"fuel": 6.0})
        pop = Pop(
            "PILOTS", "学员库", "X", "N-1", "MZ-1", "pop",
            working_age_by_tier={SkillTier.T0: 0.0, SkillTier.T1: 0.0, SkillTier.T2: 30.0, SkillTier.T3: 0.0},
            participation_rate=1.0, hours_per_worker=10.0, l1_per_capita={}, l2_per_capita={}, l3_per_capita={},
            alloc_idle_domestic={SkillTier.T0: 0.0, SkillTier.T1: 0.0, SkillTier.T2: 30.0, SkillTier.T3: 0.0},
        )
        w.actors.update({"ORG": org, "PILOTS": pop})
        w.funds["F-A"] = FundAsset("F-A", "air_academy", "N-1", "ORG", "ORG", 6.0)
        w.units["U-AIR"] = ProductionUnit(
            "U-AIR", "航校", "X", "N-1", "MZ-1", "ORG", "R-AIR", ["F-A"],
            [LaborBinding("PILOTS", SkillTier.T2, 1.0, 1, 0.5)],
            wage_regime=WageRegime.CASH_PREPAID, is_public_education=True,
        )

        # T1: Consumes 6 fuel -> enrolls 6 trainees (completed_ticks = 1/2), 0 graduated
        step_world(w, enable_adaptive_policies=False, enable_demographics=False)
        self.assertEqual(len(w.school_reservoirs), 1)
        self.assertAlmostEqual(w.school_reservoirs[0].headcount, 6.0, places=6)
        self.assertAlmostEqual(w.school_reservoirs[0].completed_ticks, 1.0, places=6)
        self.assertEqual(len(w.military_forces), 0)

        # T2: Fuel is 0.0 (blockaded!) -> NO graduation, NO new intake!
        self.assertAlmostEqual(org.inventory.get("fuel", 0.0), 0.0, places=6)
        step_world(w, enable_adaptive_policies=False, enable_demographics=False)
        self.assertEqual(len(w.military_forces), 0, "Trainees MUST NOT graduate with zero training fuel!")
        self.assertAlmostEqual(w.school_reservoirs[0].completed_ticks, 1.0, places=6)

        # T3: Restore 6 fuel -> existing cohort completes tick 2/2 and graduates into MilitaryForce!
        org.inventory["fuel"] = 6.0
        step_world(w, enable_adaptive_policies=False, enable_demographics=False)
        self.assertEqual(len(w.school_reservoirs), 0)
        tot_air = sum(mf.headcount for mf in w.military_forces.values() if mf.branch == "airforce")
        self.assertAlmostEqual(tot_air, 6.0, places=6)

    def test_09_loans_stored_per_contract_no_term_wc_merge(self) -> None:
        w = _minimal_world()
        bank = CreditPool("BANK", "商业银行", "X", "N-1", "MZ-1", "credit_pool", cash=500.0, reserve_ratio=0.2, capital_equity=500.0)
        firm = Organization("FIRM", "企业", "X", "N-1", "MZ-1", "organization", cash=0.0)
        w.actors.update({"BANK": bank, "FIRM": firm})

        a1 = originate_loan(w, bank, firm, 100.0, is_working_capital=False, term_ticks=4, amortization_rate=0.25)
        a2 = originate_loan(w, bank, firm, 25.0, is_working_capital=True)
        self.assertAlmostEqual(a1, 100.0, places=6)
        self.assertAlmostEqual(a2, 25.0, places=6)
        self.assertEqual(len(bank.loans_out), 2, "Term loan and WC loan MUST remain distinct contracts!")
        wc_recs = [r for r in bank.loans_out.values() if r.is_working_capital]
        term_recs = [r for r in bank.loans_out.values() if not r.is_working_capital]
        self.assertEqual(len(wc_recs), 1)
        self.assertEqual(len(term_recs), 1)
        self.assertAlmostEqual(wc_recs[0].principal, 25.0, places=6)
        self.assertAlmostEqual(term_recs[0].principal, 100.0, places=6)
        self.assertAlmostEqual(firm.loans["BANK"], 125.0, places=6)

    def test_10_full_reserve_pool_never_lends_demand_deposits(self) -> None:
        w = _minimal_world()
        usurer = CreditPool("USURER", "钱庄", "X", "N-1", "MZ-1", "credit_pool", cash=0.0, reserve_ratio=1.0, capital_equity=0.0)
        depositor = Pop("DEP", "储户", "X", "N-1", "MZ-1", "pop", cash=150.0)
        borrower = Pop("BOR", "借户", "X", "N-1", "MZ-1", "pop", cash=0.0)
        w.actors.update({"USURER": usurer, "DEP": depositor, "BOR": borrower})

        deposit_cash_to_pool(depositor, usurer, 150.0)
        self.assertAlmostEqual(usurer.cash, 150.0, places=6)
        self.assertAlmostEqual(usurer.total_deposits, 150.0, places=6)
        self.assertAlmostEqual(usurer.available_lending_capacity(), 0.0, places=6)

        lent = originate_loan(w, usurer, borrower, 100.0)
        self.assertAlmostEqual(lent, 0.0, places=6, msg="100%-reserve pool MUST NOT lend demand deposits!")
        self.assertGreaterEqual(usurer.cash, usurer.total_deposits - 1e-9)

        # Now add 100b own equity cash -> can lend ONLY its own 100b, keeping 150b cash >= 150b deposits!
        usurer.cash += 100.0
        usurer.capital_equity += 100.0
        lent2 = originate_loan(w, usurer, borrower, 125.0)
        self.assertAlmostEqual(lent2, 100.0, places=6)
        self.assertAlmostEqual(usurer.cash, 150.0, places=6)
        self.assertAlmostEqual(usurer.total_deposits, 150.0, places=6)

    def test_11_physical_capex_requires_materials_and_build_lag(self) -> None:
        w = _minimal_world()
        w.recipes["R-STEEL"] = Recipe("R-STEEL", "炼钢", "steel_mill", 1.0, {"coal": 1.0, "iron_ore": 1.0}, {SkillTier.T1: 1.0}, {"steel": 3.0})
        bank = CreditPool("BANK", "银行", "X", "N-1", "MZ-1", "credit_pool", cash=1000.0, reserve_ratio=0.2, capital_equity=1000.0)
        firm = Organization(
            "FIRM", "钢企", "X", "N-1", "MZ-1", "organization",
            cash=1000.0, inventory={"coal": 50.0, "iron_ore": 50.0, "steel": 0.0, "machinery_parts": 0.0},
            preferred_credit_pool_id="BANK",
        )
        workers = Pop(
            "W", "工人", "X", "N-1", "MZ-1", "pop", cash=200.0,
            working_age_by_tier={SkillTier.T0: 0.0, SkillTier.T1: 20.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0},
            participation_rate=1.0, hours_per_worker=10.0, l1_per_capita={}, l2_per_capita={}, l3_per_capita={},
        )
        w.actors.update({"BANK": bank, "FIRM": firm, "W": workers})
        w.funds["F-S"] = FundAsset("F-S", "steel_mill", "N-1", "FIRM", "FIRM", 10.0)
        w.units["U-S"] = ProductionUnit("U-S", "钢厂", "X", "N-1", "MZ-1", "FIRM", "R-STEEL", ["F-S"], [LaborBinding("W", SkillTier.T1, 2.0, 1, 0.2)], WageRegime.CASH_PREPAID)

        # Without machinery_parts in inventory, NO magic capacity expansion can fire!
        step_world(w, enable_demographics=False)
        step_world(w, enable_demographics=False)
        self.assertAlmostEqual(w.funds["F-S"].capacity, 10.0, places=6)
        self.assertEqual(len(w.expansion_orders), 0)

        # Provide real machinery_parts & surplus steel, AND a buyer so steel doesn't pile up unsold!
        buyer = Organization("BUYER", "买家", "X", "N-1", "MZ-1", "organization", cash=5000.0)
        w.actors["BUYER"] = buyer
        w.recipes["R-USE"] = Recipe("R-USE", "消费钢", "factory", 1.0, {"steel": 1.0}, {}, {})
        w.funds["F-B"] = FundAsset("F-B", "factory", "N-1", "BUYER", "BUYER", 35.0)
        w.units["U-B"] = ProductionUnit("U-B", "买钢厂", "X", "N-1", "MZ-1", "BUYER", "R-USE", ["F-B"], [])

        # Run 1 tick to clear excess steel; then give exact expansion materials (steel + machinery_parts)
        step_world(w, enable_demographics=False)
        firm.inventory["machinery_parts"] = 10.0
        firm.inventory["steel"] = 15.0
        steel_before = firm.inventory["steel"]
        parts_before = firm.inventory["machinery_parts"]
        step_world(w, enable_demographics=False)
        self.assertEqual(len(w.expansion_orders), 1, "ExpansionOrder must be enqueued when profitable + materials present!")
        # Capacity MUST NOT jump instantly on order creation tick!
        self.assertAlmostEqual(w.funds["F-S"].capacity, 10.0, places=6)
        self.assertLess(firm.inventory["machinery_parts"], parts_before)
        # Advance remaining 2 build ticks -> capacity increases cleanly after lag!
        step_world(w, enable_demographics=False)
        self.assertAlmostEqual(w.funds["F-S"].capacity, 10.0, places=6)
        step_world(w, enable_demographics=False)
        self.assertGreater(w.funds["F-S"].capacity, 10.5)
        self.assertEqual(len(w.expansion_orders), 0)

    def test_12_four_metric_capacity_no_double_counting(self) -> None:
        w = _minimal_world()
        w.recipes["R-AIR"] = Recipe("R-AIR", "战机", "aircraft_plant", 1.0, {"steel": 1.0}, {SkillTier.T1: 2.0, SkillTier.T2: 1.0}, {"aircraft": 1.0})
        org = Organization("ORG", "厂", "X", "N-1", "MZ-1", "organization", inventory={"steel": 100.0})
        # Only 10 T2 workers (100 hours total at 10h/worker) and 0 T1 workers!
        # Old buggy formula gave min(100/2, 100/1) = 50; exact non-overlapping ceiling is 100 / (2+1) = 33.3333!
        pop = Pop(
            "P", "技师", "X", "N-1", "MZ-1", "pop",
            working_age_by_tier={SkillTier.T0: 0.0, SkillTier.T1: 0.0, SkillTier.T2: 10.0, SkillTier.T3: 0.0},
            participation_rate=1.0, hours_per_worker=10.0,
        )
        w.actors.update({"ORG": org, "P": pop})
        w.funds["F-AIR"] = FundAsset("F-AIR", "aircraft_plant", "N-1", "ORG", "ORG", 100.0)
        u = ProductionUnit("U-AIR", "战机厂", "X", "N-1", "MZ-1", "ORG", "R-AIR", ["F-AIR"], [])
        u.last_outputs = {"steel": 50.0}  # Must NOT be added on top of nat_stock=100!
        w.units["U-AIR"] = u

        m4 = compute_four_metric_capacity(w, "X", "aircraft")
        self.assertAlmostEqual(m4["mobilizable"], 100.0 / 3.0, places=4)

        # Also test material single-time-slice (no nat_stock + nat_prod double counting!)
        org.inventory["steel"] = 10.0
        m4_mat = compute_four_metric_capacity(w, "X", "aircraft")
        self.assertAlmostEqual(m4_mat["mobilizable"], 10.0, places=4)

    def test_13_micro_conservation_passes_across_full_three_nations(self) -> None:
        w = build_three_nations_world()
        for _ in range(4):
            res = step_world(w)
            c = res["conservation"]
            self.assertLess(c["contract_err"], 1e-6)
            self.assertLess(c["actor_cf_err"], 1e-6)
            self.assertLess(c["zone_flow_err"], 1e-6)


if __name__ == "__main__":
    unittest.main()
