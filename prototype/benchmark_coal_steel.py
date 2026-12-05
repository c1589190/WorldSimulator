"""M1 Controlled Benchmark 2: Franco-Belgian Coal-Steel Single-Variable Experiments."""

from __future__ import annotations

import copy
import unittest
from typing import Dict, List

from prototype.kernel import op_transfer_inventory, step_world
from prototype.models import (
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
    SkillTier,
    TradeAccess,
    TransportLink,
    WageRegime,
    WorldState,
)


def build_coal_steel_world(
    *,
    steel_wage_regime: WageRegime = WageRegime.WORKING_CAPITAL,
    steel_guaranteed: bool = True,
    steel_opening_cash: float = 120.0,
    steel_opening_ore: float = 20.0,
) -> WorldState:
    """Build a clean 2-Zone Franco-Belgian Coal-Steel world with delayed cross-border ore rail (transit_delay=1).

    - MZ-BE (矿区): Iron Mine + Coal Mine exporting iron_ore & coal to MZ-FR via delayed rail L-BE-FR (delay=1).
    - MZ-FR (钢城): Steel Mill (capacity 10, uses 1.0 coal + 1.0 iron_ore -> 2.0 steel) + Steel Buyer.
    """
    w = WorldState()
    w.commodities["coal"] = Commodity("coal", "煤炭", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 1.0)
    w.commodities["iron_ore"] = Commodity("iron_ore", "铁矿石", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 1.0)
    w.commodities["steel"] = Commodity("steel", "钢材", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 4.0)
    w.commodities["machinery"] = Commodity("machinery", "重型机械", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 8.0)

    w.market_zones["MZ-BE"] = MarketZone("MZ-BE", "比属矿区", "BE", prices={"coal": 0.80, "iron_ore": 0.75, "steel": 4.0, "machinery": 8.0})
    w.market_zones["MZ-FR"] = MarketZone("MZ-FR", "法属钢城", "FR", prices={"coal": 1.60, "iron_ore": 1.70, "steel": 4.0, "machinery": 8.0})
    w.nodes["N-BE"] = Node("N-BE", "矿区节点", "BE", "MZ-BE", "mixed")
    w.nodes["N-FR"] = Node("N-FR", "钢城节点", "FR", "MZ-FR", "urban")

    w.recipes["R-COAL"] = Recipe("R-COAL", "采煤", "coal_mine", 1.0, {}, {SkillTier.T0: 5.0}, {"coal": 4.0})
    w.recipes["R-ORE"] = Recipe("R-ORE", "采铁矿", "iron_mine", 1.0, {}, {SkillTier.T0: 5.0}, {"iron_ore": 4.0})
    w.recipes["R-STEEL"] = Recipe("R-STEEL", "炼钢", "steel_mill", 1.0, {"coal": 1.0, "iron_ore": 1.0}, {SkillTier.T1: 10.0}, {"steel": 2.0})
    w.recipes["R-ABSORB"] = Recipe("R-ABSORB", "钢材机械制造", "factory", 1.0, {"steel": 1.0}, {}, {"machinery": 1.0})

    bank = CreditPool("CP-FR", "钢城商业银行", "FR", "N-FR", "MZ-FR", "credit_pool", cash=1000.0, reserve_ratio=0.2, base_interest_rate=0.04, capital_equity=1000.0)
    mine_org = Organization("ORG-BE-MINE", "比属矿业公司", "BE", "N-BE", "MZ-BE", "organization", cash=500.0, inventory={"coal": 60.0, "iron_ore": 60.0})
    # Steel Mill starts with 2-tick safety buffer of iron_ore (20.0 -> 10/tick) and ample coal (80.0)
    steel_org = Organization(
        "ORG-FR-STEEL", "法属钢铁公司", "FR", "N-FR", "MZ-FR", "organization",
        cash=steel_opening_cash,
        inventory={"coal": 80.0, "iron_ore": steel_opening_ore},
        preferred_credit_pool_id="CP-FR",
    )
    steel_buyer = Organization("ORG-FR-BUYER", "法属机械采购局", "FR", "N-FR", "MZ-FR", "organization", cash=5000.0)
    state_fr = Organization("ORG-FR-STATE", "法属财政储备局", "FR", "N-FR", "MZ-FR", "organization", cash=1000.0, org_kind="state")

    miners = Pop(
        "POP-BE-MINERS", "矿工", "BE", "N-BE", "MZ-BE", "pop", cash=100.0,
        working_age_by_tier={SkillTier.T0: 40.0, SkillTier.T1: 0.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0},
        participation_rate=1.0, hours_per_worker=10.0, l1_per_capita={}, l2_per_capita={}, l3_per_capita={},
        alloc_idle_domestic={SkillTier.T0: 40.0, SkillTier.T1: 0.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0},
    )
    steelworkers = Pop(
        "POP-FR-WORKERS", "炼钢工人", "FR", "N-FR", "MZ-FR", "pop", cash=100.0,
        working_age_by_tier={SkillTier.T0: 0.0, SkillTier.T1: 20.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0},
        participation_rate=1.0, hours_per_worker=10.0, l1_per_capita={}, l2_per_capita={}, l3_per_capita={},
        alloc_idle_domestic={SkillTier.T0: 0.0, SkillTier.T1: 20.0, SkillTier.T2: 0.0, SkillTier.T3: 0.0},
    )
    for a in (bank, mine_org, steel_org, steel_buyer, state_fr, miners, steelworkers):
        w.actors[a.id] = a

    w.funds["F-BE-COAL"] = FundAsset("F-BE-COAL", "coal_mine", "N-BE", "ORG-BE-MINE", "ORG-BE-MINE", 15.0)
    w.funds["F-BE-ORE"] = FundAsset("F-BE-ORE", "iron_mine", "N-BE", "ORG-BE-MINE", "ORG-BE-MINE", 15.0)
    w.funds["F-FR-STEEL"] = FundAsset("F-FR-STEEL", "steel_mill", "N-FR", "ORG-FR-STEEL", "ORG-FR-STEEL", 10.0)
    w.funds["F-FR-ABSORB"] = FundAsset("F-FR-ABSORB", "factory", "N-FR", "ORG-FR-BUYER", "ORG-FR-BUYER", 25.0)

    w.units["U-BE-COAL"] = ProductionUnit("U-BE-COAL", "比属煤矿", "BE", "N-BE", "MZ-BE", "ORG-BE-MINE", "R-COAL", ["F-BE-COAL"], [LaborBinding("POP-BE-MINERS", SkillTier.T0, 8.0, 1, 0.2)], WageRegime.CASH_PREPAID)
    w.units["U-BE-ORE"] = ProductionUnit("U-BE-ORE", "比属铁矿", "BE", "N-BE", "MZ-BE", "ORG-BE-MINE", "R-ORE", ["F-BE-ORE"], [LaborBinding("POP-BE-MINERS", SkillTier.T0, 8.0, 2, 0.2)], WageRegime.CASH_PREPAID)
    w.units["U-FR-STEEL"] = ProductionUnit(
        "U-FR-STEEL", "法属钢厂", "FR", "N-FR", "MZ-FR", "ORG-FR-STEEL", "R-STEEL", ["F-FR-STEEL"],
        [LaborBinding("POP-FR-WORKERS", SkillTier.T1, 10.0, 1, 0.4, is_guaranteed=steel_guaranteed)],
        wage_regime=steel_wage_regime,
        credit_pool_id="CP-FR",
        target_stock_periods=2.0,
    )
    w.units["U-FR-ABSORB"] = ProductionUnit("U-FR-ABSORB", "法属需求厂", "FR", "N-FR", "MZ-FR", "ORG-FR-BUYER", "R-ABSORB", ["F-FR-ABSORB"], [])

    # Cross-border delayed iron/coal rail (transit_delay = 1 tick!)
    w.transport_links["L-BE-FR"] = TransportLink("L-BE-FR", "MZ-BE", "MZ-FR", "ORG-BE-MINE", "ORG-FR-STATE", 100.0, 0.10, 0.05, transit_delay=1)
    w.mandates["M-PASS-BE-FR"] = Mandate("M-PASS-BE-FR", "BE", "ORG-BE-MINE", "L-BE-FR", "transit_pass", priority=20, active=True)
    return w


def run_wage_regime_controls() -> Dict[str, Dict[str, float]]:
    """Control 1: Identical 50% opening ore bottleneck (ore=5 vs cap=10); vary ONLY wage regime / guarantee."""
    out: Dict[str, Dict[str, float]] = {}

    # A. WORKING_CAPITAL + guaranteed=True -> borrows WC if short, workers get 100% contracted pay (40.0b)
    w_a = build_coal_steel_world(steel_wage_regime=WageRegime.WORKING_CAPITAL, steel_guaranteed=True, steel_opening_cash=10.0, steel_opening_ore=5.0)
    step_world(w_a, enable_adaptive_policies=False, enable_demographics=False)
    out["WC_guaranteed"] = {
        "scale": w_a.units["U-FR-STEEL"].last_scale,
        "wc_borrowed": w_a.units["U-FR-STEEL"].last_wc_borrowed,
        "wage_income": w_a.actors["POP-FR-WORKERS"].tick_wage_income,
    }

    # B. WORKING_CAPITAL + guaranteed=False (casual) -> workers paid strictly for 50% actual hours (20.0b)!
    w_b = build_coal_steel_world(steel_wage_regime=WageRegime.WORKING_CAPITAL, steel_guaranteed=False, steel_opening_cash=10.0, steel_opening_ore=5.0)
    step_world(w_b, enable_adaptive_policies=False, enable_demographics=False)
    out["WC_casual_actual_hours"] = {
        "scale": w_b.units["U-FR-STEEL"].last_scale,
        "wage_income": w_b.actors["POP-FR-WORKERS"].tick_wage_income,
    }

    # C. CASH_PREPAID (low cash=20 vs 40 contracted bill) -> downscales workers 50% BEFORE production!
    w_c = build_coal_steel_world(steel_wage_regime=WageRegime.CASH_PREPAID, steel_guaranteed=True, steel_opening_cash=20.0, steel_opening_ore=20.0)
    step_world(w_c, enable_adaptive_policies=False, enable_demographics=False)
    out["CASH_PREPAID_constrained"] = {
        "approved_workers": w_c.units["U-FR-STEEL"].labor_bindings[0].approved_workers,
        "scale": w_c.units["U-FR-STEEL"].last_scale,
        "wage_income": w_c.actors["POP-FR-WORKERS"].tick_wage_income,
    }

    # D. POST_SALE (casual, zero opening cash) -> pays 20b actual-hours wages out of Stage 4 steel sales in Stage 5!
    w_d = build_coal_steel_world(steel_wage_regime=WageRegime.POST_SALE, steel_guaranteed=False, steel_opening_cash=0.0, steel_opening_ore=5.0)
    step_world(w_d, enable_adaptive_policies=False, enable_demographics=False)
    out["POST_SALE_casual"] = {
        "scale": w_d.units["U-FR-STEEL"].last_scale,
        "wage_due": w_d.claims["CLM-WAGE-U-FR-STEEL-POP-FR-WORKERS-T1"].last_due,
        "wage_paid": w_d.claims["CLM-WAGE-U-FR-STEEL-POP-FR-WORKERS-T1"].last_paid,
    }
    return out


def run_transit_lifecycle_control() -> List[Dict[str, float]]:
    """Control 2: Single-variable transit_pass revocation covering buffer -> stockout -> pass restoration timing."""
    # Size cross-border rail capacity to realistic 12.0/tick (vs 10/tick mill need) and 20.0 opening buffer
    w = build_coal_steel_world(steel_opening_ore=20.0)
    w.transport_links["L-BE-FR"].phys_capacity = 12.0
    timeline: List[Dict[str, float]] = []

    for _ in range(1, 8):
        def hook(world: WorldState, _ledger) -> None:
            if world.tick == 3:
                # Revoke ONLY transit pass (ZERO manual stock diversion!)
                world.mandates["M-PASS-BE-FR"].active = False
            elif world.tick == 6:
                # Restore transit pass! Trapped ore arrives in Stage 4a of T6 -> mill resumes in T7!
                world.mandates["M-PASS-BE-FR"].active = True

        res = step_world(w, pre_tick_hook=hook, enable_adaptive_policies=False, enable_demographics=False)
        steel_org = w.actors["ORG-FR-STEEL"]
        in_tr_ore = sum(q for (g, _), q in w.transport_links["L-BE-FR"].in_transit.items() if g == "iron_ore")
        timeline.append(
            {
                "tick": float(w.tick),
                "pass_active": 1.0 if w.mandates["M-PASS-BE-FR"].active else 0.0,
                "mill_scale": w.units["U-FR-STEEL"].last_scale,
                "steel_out": w.units["U-FR-STEEL"].last_outputs.get("steel", 0.0),
                "arrived_flow": res["flow_stats"]["arrived"],  # type: ignore[index]
                "end_ore_stock": steel_org.inventory.get("iron_ore", 0.0),
                "in_transit_ore": in_tr_ore,
            }
        )
    return timeline


def run_blockade_vs_diversion_factorial() -> Dict[str, Dict[str, float]]:
    """Control 3: 2x2 factorial isolating transit revocation vs opening stock diversion from identical T1 snapshot."""
    base = build_coal_steel_world(steel_opening_ore=20.0)
    step_world(base, enable_adaptive_policies=False, enable_demographics=False)

    out: Dict[str, Dict[str, float]] = {}
    for label, revoke_pass, divert_stock in [
        ("no_shock", False, False),
        ("blockade_only", True, False),
        ("diversion_only", False, True),
        ("blockade_plus_diversion", True, True),
    ]:
        w = copy.deepcopy(base)
        # Note: ORG-FR-STEEL has ~10 opening ore left at T2, plus ore in_transit arriving at T2!
        def hook(world: WorldState, _ledger, rp=revoke_pass, ds=divert_stock) -> None:
            if world.tick == 2:
                if rp:
                    world.mandates["M-PASS-BE-FR"].active = False
                if ds:
                    ore = world.actors["ORG-FR-STEEL"].inventory.get("iron_ore", 0.0)
                    op_transfer_inventory(world, "ORG-FR-STEEL", "ORG-FR-STATE", "iron_ore", ore, to_reserve=True)

        step_world(w, pre_tick_hook=hook, enable_adaptive_policies=False, enable_demographics=False)
        t2_steel = w.units["U-FR-STEEL"].last_outputs.get("steel", 0.0)
        step_world(w, enable_adaptive_policies=False, enable_demographics=False)
        t3_steel = w.units["U-FR-STEEL"].last_outputs.get("steel", 0.0)
        in_tr = sum(q for (g, _), q in w.transport_links["L-BE-FR"].in_transit.items() if g == "iron_ore")
        out[label] = {"t2_steel": t2_steel, "t3_steel": t3_steel, "t3_in_transit_ore": in_tr}
    return out


class CoalSteelBenchmarkTest(unittest.TestCase):
    def test_wage_regime_controls(self) -> None:
        res = run_wage_regime_controls()
        # Permanent guaranteed gets full 40b at 50% scale; casual gets 20b actual-hours pay!
        self.assertAlmostEqual(res["WC_guaranteed"]["scale"], 5.0, places=6)
        self.assertAlmostEqual(res["WC_guaranteed"]["wage_income"], 40.0, places=6)
        self.assertGreater(res["WC_guaranteed"]["wc_borrowed"], 29.0)

        self.assertAlmostEqual(res["WC_casual_actual_hours"]["scale"], 5.0, places=6)
        self.assertAlmostEqual(res["WC_casual_actual_hours"]["wage_income"], 20.0, places=6)

        # Cash-prepaid with 20b cash downscales workers to 5.0 -> 5.0 scale -> 20b wages
        self.assertAlmostEqual(res["CASH_PREPAID_constrained"]["approved_workers"], 5.0, places=6)
        self.assertAlmostEqual(res["CASH_PREPAID_constrained"]["scale"], 5.0, places=6)
        self.assertAlmostEqual(res["CASH_PREPAID_constrained"]["wage_income"], 20.0, places=6)

        # Post-sale casual pays 20b out of sales proceeds in Stage 5
        self.assertAlmostEqual(res["POST_SALE_casual"]["wage_due"], 20.0, places=6)
        self.assertAlmostEqual(res["POST_SALE_casual"]["wage_paid"], 20.0, places=6)

    def test_transit_revocation_and_restoration_timing(self) -> None:
        tl = run_transit_lifecycle_control()
        by_t = {int(r["tick"]): r for r in tl}
        # Phase 1 (T1-T3): T1-T2 normal, T3 safety buffer still cushions mill while in_transit ore gets trapped!
        self.assertAlmostEqual(by_t[1]["mill_scale"], 10.0, places=6)
        self.assertAlmostEqual(by_t[2]["mill_scale"], 10.0, places=6)
        self.assertGreater(by_t[3]["mill_scale"], 5.0, "Existing buffer must cushion T3 immediately after blockade!")
        self.assertGreater(by_t[3]["in_transit_ore"], 0.0, "Trapped ore must sit in in_transit bucket!")
        # Phase 2 (T5): Buffer completely exhausted during blockade -> mill drops to 0!
        self.assertAlmostEqual(by_t[5]["mill_scale"], 0.0, places=6, msg="Mill must stall once buffer exhausts!")
        # Phase 3 (T6->T7): Pass restored at T6 -> Stage 2 of T6 STILL runs at 0 (no intra-tick leak!),
        # Stage 4a delivers trapped ore into MZ-FR, so T7 rebounds sharply!
        self.assertAlmostEqual(by_t[6]["mill_scale"], 0.0, places=6)
        self.assertGreater(by_t[6]["arrived_flow"], 0.0)
        self.assertGreater(by_t[6]["end_ore_stock"], 0.0)
        self.assertGreater(by_t[7]["mill_scale"], 5.0, "Mill must rebound at T7 after T6 delivery!")

    def test_blockade_vs_diversion_factorial_isolation(self) -> None:
        fac = run_blockade_vs_diversion_factorial()
        # Blockade-only cushions T2 with existing buffer (t2_steel == 20) and hits T3 (t3_steel == 0, ore trapped!)
        self.assertAlmostEqual(fac["no_shock"]["t2_steel"], 20.0, places=6)
        self.assertGreater(fac["no_shock"]["t3_steel"], 10.0)

        self.assertAlmostEqual(fac["blockade_only"]["t2_steel"], 20.0, places=6)
        self.assertAlmostEqual(fac["blockade_only"]["t3_steel"], 0.0, places=6)
        self.assertGreater(fac["blockade_only"]["t3_in_transit_ore"], 0.0)

        # Diversion-only hits T2 immediately (t2_steel == 0), then arriving transit ore lets T3 recover!
        self.assertAlmostEqual(fac["diversion_only"]["t2_steel"], 0.0, places=6)
        self.assertGreater(fac["diversion_only"]["t3_steel"], 10.0)

        # Combined blockade + diversion kills BOTH T2 and T3!
        self.assertAlmostEqual(fac["blockade_plus_diversion"]["t2_steel"], 0.0, places=6)
        self.assertAlmostEqual(fac["blockade_plus_diversion"]["t3_steel"], 0.0, places=6)


if __name__ == "__main__":
    print("=" * 88)
    print("M1 法比煤钢单变量可控基准（工资体制 / 断路滞留与恢复时点 / 断路与调拨 2x2 剥离）")
    print("=" * 88)
    print("\n[实验A] 工资体制对照（同一 50% 缺矿开局）:")
    for k, v in run_wage_regime_controls().items():
        print(f"  {k:<26} | " + ", ".join(f"{mk}={mv:.2f}" for mk, mv in v.items()))
    print("\n[实验B] 跨境铁路断路(T3-T4)与复通(T5)交付时点:")
    for r in run_transit_lifecycle_control():
        print(f"  T{int(r['tick'])} | pass={int(r['pass_active'])} | scale={r['mill_scale']:4.1f} | steel={r['steel_out']:4.1f} | end_ore={r['end_ore_stock']:5.1f} | in_transit={r['in_transit_ore']:5.1f}")
    print("\n[实验C] 断路 vs 库存调拨 2x2 独立归因:")
    for k, v in run_blockade_vs_diversion_factorial().items():
        print(f"  {k:<26} | " + ", ".join(f"{mk}={mv:.2f}" for mk, mv in v.items()))
    unittest.main(argv=["benchmark_coal_steel"], verbosity=2)
