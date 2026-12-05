"""Three-Country × 12-Market-Zone multi-industry, multi-period verification scenario.

Calibrated physical & monetary opening balance across 12 MarketZones (3 Countries × 4 Zones):
  - A (亚尔兰工业共和国): A1 钢铁首府区, A2 蓝港海军船坞区, A3 北境矿煤谷, A4 绿谷机械农区
  - B (瓦伦传统帝国):     B1 帝都与官营兵工区, B2 河湾租佃农业区, B3 铁岭矿冶区, B4 边疆旱作谷仓
  - C (索尔资源与航运联邦): C1 自由港金融中心, C2 油田与化工走廊, C3 索尔冶炼部件区, C4 岛屿农渔区

Design calibration goals:
  1. Peacetime no-shock baseline is genuinely sustainable across A, B, C (L1 ~90-100%, except intentional
     structural tenancy squeeze on POP-B2-TENANT-FIX which is transparently traceable in the SNA/L1 accounts).
  2. T3 grain reserve release has a measurable counterfactual effect vs drought-only.
  3. T5 transit-pass blockade ALONE (zero manual stock diversion!) stalls A3 flight school & delays A2 Battleship.
"""

from __future__ import annotations

from typing import Dict, List, Tuple

from .finance import deposit_cash_to_pool, originate_loan
from .kernel import (
    op_apply_combat_casualties,
    op_conscript_manpower,
    op_release_strategic_reserve,
    op_split_pop_dispossessed,
    op_switch_recipe,
)
from .models import (
    Claim,
    Commodity,
    CommodityKind,
    CommodityTier,
    ConservationLedger,
    CreditPool,
    ExternalMarket,
    FundAsset,
    LaborBinding,
    Mandate,
    MarketZone,
    Node,
    Organization,
    Pop,
    ProductionUnit,
    Project,
    Recipe,
    ResolutionRule,
    SkillTier,
    TradeAccess,
    TransportLink,
    WageRegime,
    WorldState,
)


def build_three_nations_world() -> WorldState:
    w = WorldState()

    # =========================================================================
    # 1. Stratified Commodity Taxonomy (Base Macro Goods + Mounted Strategic Goods)
    # =========================================================================
    commodities = [
        Commodity("grain", "粮食", CommodityKind.FLOW, CommodityTier.L1, TradeAccess.PUBLIC, 1.0, 1.0),
        Commodity("coal", "煤炭", CommodityKind.FLOW, CommodityTier.L1, TradeAccess.PUBLIC, 1.0, 1.2),
        Commodity("iron_ore", "铁矿石", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.2, 1.0),
        Commodity("steel", "钢材", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 1.0, 3.8),
        Commodity("fuel", "航油/化工原料", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 0.8, 3.2),
        Commodity("machinery_parts", "通用机械/发动机部件", CommodityKind.FLOW, CommodityTier.INDUSTRIAL, TradeAccess.PUBLIC, 0.7, 6.0),
        Commodity("consumer_goods", "基础日用品", CommodityKind.FLOW, CommodityTier.L2, TradeAccess.PUBLIC, 0.6, 2.5),
        Commodity("luxury_goods", "奢侈品", CommodityKind.FLOW, CommodityTier.L3, TradeAccess.PUBLIC, 0.4, 7.0),
        Commodity("infantry_equipment", "步兵装备", CommodityKind.FLOW, CommodityTier.STRATEGIC, TradeAccess.RESTRICTED, 0.5, 9.5),
        Commodity("aircraft", "空军战机", CommodityKind.FLOW, CommodityTier.STRATEGIC, TradeAccess.RESTRICTED, 1.5, 30.0),
        Commodity("shipbuilding_work", "标准造船吨位进度", CommodityKind.SERVICE, CommodityTier.STRATEGIC, TradeAccess.NON_MARKET, 1.0, 1.0),
    ]
    for c in commodities:
        w.commodities[c.id] = c

    base_prices = {c.id: c.base_price for c in commodities}

    # =========================================================================
    # 2. 12 Market Zones & 12 Nodes (Spatial Equilibrium Opening Prices!)
    # =========================================================================
    zone_specs = [
        ("A1", "亚尔兰-钢铁首府区", "A", "urban"),
        ("A2", "亚尔兰-蓝港船坞区", "A", "urban"),
        ("A3", "亚尔兰-北境矿煤谷", "A", "mixed"),
        ("A4", "亚尔兰-绿谷机械农区", "A", "rural"),
        ("B1", "瓦伦-帝都兵工区", "B", "urban"),
        ("B2", "瓦伦-河湾租佃区", "B", "rural"),
        ("B3", "瓦伦-铁岭矿冶区", "B", "mixed"),
        ("B4", "瓦伦-边疆旱作谷仓", "B", "rural"),
        ("C1", "索尔-自由港金融区", "C", "urban"),
        ("C2", "索尔-油田化工走廊", "C", "mixed"),
        ("C3", "索尔-冶炼部件区", "C", "urban"),
        ("C4", "索尔-岛屿农渔区", "C", "rural"),
    ]
    for zid, zname, cid, ur in zone_specs:
        mz_id = f"MZ-{zid}"
        node_id = f"NODE-{zid}"
        p = dict(base_prices)
        # Rural grain-surplus zones start low; urban/mining grain-deficit zones start above surplus + freight!
        if zid in ("B2", "B4", "A4", "C4"):
            p["grain"] = 0.88
        elif zid in ("A1", "A2", "A3", "B1", "B3", "C1", "C2", "C3"):
            p["grain"] = 1.25
        # Coal & iron ore surplus vs deficit
        if zid in ("A3", "B3"):
            p["coal"] = 0.85
            p["iron_ore"] = 0.72 if zid == "B3" else 1.15
        else:
            p["coal"] = 1.38
        if zid in ("A1", "A2", "C3"):
            p["iron_ore"] = 1.50
        if zid == "C2":
            p["fuel"] = 2.20
        elif zid in ("A1", "A3", "A4", "B1", "C1", "C3"):
            p["fuel"] = 3.90
        if zid in ("A1", "C3"):
            p["steel"] = 3.40
            p["machinery_parts"] = 5.40
        elif zid in ("A2", "B1"):
            p["steel"] = 4.60
            p["machinery_parts"] = 7.20

        w.market_zones[mz_id] = MarketZone(id=mz_id, name=zname, country_id=cid, prices=p)
        w.nodes[node_id] = Node(id=node_id, name=zname, country_id=cid, market_zone_id=mz_id, urban_rural=ur)

    # =========================================================================
    # 3. Universal Multi-Industry Recipes (Labor reqs matched to realistic worker counts!)
    # =========================================================================
    recipes = [
        Recipe("R-GRAIN-PEASANT", "小农种粮", "farmland", 1.0, {"grain": 0.12}, {SkillTier.T0: 6.0}, {"grain": 2.25}, climate_sensitive=True),
        Recipe("R-GRAIN-MECH", "机械化农场种粮", "farmland", 1.0, {"grain": 0.10, "fuel": 0.04}, {SkillTier.T0: 3.0, SkillTier.T1: 1.0}, {"grain": 3.6}, climate_sensitive=True),
        Recipe("R-COAL-MINE", "煤矿开采", "coal_mine", 1.0, {"machinery_parts": 0.02}, {SkillTier.T0: 5.5, SkillTier.T1: 2.0}, {"coal": 5.2}),
        Recipe("R-IRON-MINE", "铁矿开采", "iron_mine", 1.0, {"coal": 0.20}, {SkillTier.T0: 5.0, SkillTier.T1: 1.5}, {"iron_ore": 5.0}),
        Recipe("R-OIL-CHEM", "油田炼化(航油/化工)", "oil_refinery", 1.0, {"coal": 0.30}, {SkillTier.T1: 4.5, SkillTier.T2: 1.8}, {"fuel": 4.5}),
        Recipe("R-STEEL", "高炉炼钢", "steel_mill", 1.0, {"coal": 1.3, "iron_ore": 1.5}, {SkillTier.T0: 2.5, SkillTier.T1: 4.5, SkillTier.T2: 1.2}, {"steel": 2.4}),
        Recipe("R-PARTS", "通用机械与发动机部件", "machinery_plant", 1.0, {"steel": 0.85, "coal": 0.25}, {SkillTier.T1: 5.0, SkillTier.T2: 2.5}, {"machinery_parts": 1.8}, conversion_ticks=1, conversion_cost=35.0, base_efficiency=0.70, efficiency_ramp=0.15),
        Recipe("R-CONSUMER", "日用轻工品", "light_factory", 1.0, {"grain": 0.18, "coal": 0.18}, {SkillTier.T0: 3.5, SkillTier.T1: 2.5}, {"consumer_goods": 3.0}),
        Recipe("R-LUXURY", "高端奢侈品", "luxury_workshop", 1.0, {"machinery_parts": 0.20, "fuel": 0.20}, {SkillTier.T1: 4.0, SkillTier.T2: 3.5}, {"luxury_goods": 2.0}),
        Recipe("R-INFANTRY-ARMS", "步兵装备产线", "machinery_plant", 1.0, {"steel": 0.70, "fuel": 0.18}, {SkillTier.T1: 6.5, SkillTier.T2: 2.0}, {"infantry_equipment": 2.2}, conversion_ticks=1, conversion_cost=40.0, base_efficiency=0.60, efficiency_ramp=0.20),
        Recipe("R-AIRCRAFT-ASSY", "空军战机总装", "aircraft_plant", 1.0, {"steel": 1.1, "machinery_parts": 1.3, "fuel": 0.35}, {SkillTier.T1: 9.0, SkillTier.T2: 5.0}, {"aircraft": 1.0}),
        # 400 tons/scale × 10 scale = 4,000 tons/tick -> 24,000 remaining tons = 6 active ticks (T6 without blockade!)
        Recipe("R-SHIPYARD", "海军船坞造舰进度", "shipyard_slipway", 1.0, {"steel": 2.2, "machinery_parts": 0.8}, {SkillTier.T1: 15.0, SkillTier.T2: 7.5}, {"shipbuilding_work": 400.0}),
        Recipe("R-UNIV-T2", "工学院/大学(T1->T2)", "university", 1.0, {"consumer_goods": 0.30}, {SkillTier.T2: 4.0}, {}, is_education=True, education_source_tier=SkillTier.T1, education_target_tier=SkillTier.T2, education_duration=2, education_tuition_per_student=10.0),
        Recipe("R-AIR-ACADEMY", "空军航校(T2->空军飞行员)", "air_academy", 1.0, {"fuel": 2.0, "aircraft": 0.05}, {SkillTier.T2: 4.0}, {}, is_military_training=True, education_source_tier=SkillTier.T2, education_target_tier=SkillTier.T2, education_duration=2, military_branch="airforce"),
    ]
    for r in recipes:
        w.recipes[r.id] = r

    # =========================================================================
    # 4. CreditPools (Fractional-Reserve Modern Banks vs 100%-Reserve Usurer)
    # =========================================================================
    pools = [
        CreditPool("CP-A-BANK", "亚尔兰国家商业银行", "A", "NODE-A1", "MZ-A1", "credit_pool", cash=1500.0, reserve_ratio=0.25, base_interest_rate=0.04, deposit_interest_rate=0.015, capital_equity=1500.0),
        CreditPool("CP-B-USURER", "河湾庄园高利贷钱庄", "B", "NODE-B2", "MZ-B2", "credit_pool", cash=350.0, reserve_ratio=1.00, base_interest_rate=0.20, deposit_interest_rate=0.02, capital_equity=350.0),
        CreditPool("CP-C-BANK", "索尔自由港国际银行", "C", "NODE-C1", "MZ-C1", "credit_pool", cash=1200.0, reserve_ratio=0.20, base_interest_rate=0.03, deposit_interest_rate=0.015, capital_equity=1200.0),
    ]
    for cp in pools:
        w.actors[cp.id] = cp

    # =========================================================================
    # 5. Organizations & Explicit External World Market (Realistic Working Buffers!)
    # =========================================================================
    orgs = [
        # Country A
        Organization("ORG-A-STATE", "亚尔兰共和国财政与国防部", "A", "NODE-A1", "MZ-A1", "organization", cash=4800.0, inventory={"grain": 60.0, "steel": 35.0, "fuel": 25.0, "consumer_goods": 35.0}, isolated_reserves={"grain": 150.0}, org_kind="state", preferred_credit_pool_id="CP-A-BANK"),
        # A1 steel mill depends heavily on B3 iron ore rail (L-B3-A1-XRAIL) after ~2 ticks!
        Organization("ORG-A1-STEEL", "亚尔兰首府钢铁与军工集团", "A", "NODE-A1", "MZ-A1", "organization", cash=1200.0, inventory={"coal": 170.0, "iron_ore": 110.0, "steel": 70.0, "machinery_parts": 55.0, "fuel": 35.0, "consumer_goods": 40.0, "grain": 60.0}, org_kind="enterprise", preferred_credit_pool_id="CP-A-BANK", tax_rate=0.25),
        # A2 shipyard holds 1.5-tick steel buffer (34t vs 22t/tick) -> depends on A1 steel flow (fed by B3 ore!)
        Organization("ORG-A2-DOCK", "蓝港造船与海运公司", "A", "NODE-A2", "MZ-A2", "organization", cash=1100.0, inventory={"steel": 34.0, "machinery_parts": 45.0, "grain": 55.0, "coal": 35.0}, org_kind="enterprise", preferred_credit_pool_id="CP-A-BANK", tax_rate=0.20),
        # A3 air academy holds ~1.5-tick fuel buffer (18t vs 12t/tick) -> depends on C2->A3 sea fuel link!
        Organization("ORG-A3-MINE", "北境煤炭与航校管理局", "A", "NODE-A3", "MZ-A3", "organization", cash=900.0, inventory={"machinery_parts": 25.0, "coal": 180.0, "fuel": 18.0, "aircraft": 5.0, "grain": 65.0}, org_kind="enterprise", preferred_credit_pool_id="CP-A-BANK", tax_rate=0.20),
        Organization("ORG-A4-FARMER", "绿谷租地农场主联合体", "A", "NODE-A4", "MZ-A4", "organization", cash=900.0, inventory={"grain": 110.0, "fuel": 45.0, "steel": 45.0, "coal": 40.0}, org_kind="enterprise", preferred_credit_pool_id="CP-A-BANK", tax_rate=0.20),
        # Country B (Tight peacetime grain inventories so T3 drought creates real scarcity & reserve release visibly stabilizes!)
        Organization("ORG-B-STATE", "瓦伦帝国财政与军务署", "B", "NODE-B1", "MZ-B1", "organization", cash=3600.0, inventory={"steel": 65.0, "fuel": 35.0, "consumer_goods": 35.0, "grain": 20.0, "coal": 30.0}, isolated_reserves={"grain": 240.0}, org_kind="grain_bureau", preferred_credit_pool_id="CP-B-USURER"),
        Organization("ORG-B2-ESTATE", "河湾庄园雇佣农场", "B", "NODE-B2", "MZ-B2", "organization", cash=550.0, inventory={"grain": 25.0, "fuel": 20.0}, org_kind="estate", preferred_credit_pool_id="CP-B-USURER", tax_rate=0.15),
        Organization("ORG-B3-MINE", "铁岭官督矿冶局", "B", "NODE-B3", "MZ-B3", "organization", cash=700.0, inventory={"coal": 140.0, "iron_ore": 200.0, "machinery_parts": 20.0, "grain": 45.0}, org_kind="enterprise", preferred_credit_pool_id=None, tax_rate=0.20),
        Organization("ORG-B4-GRANARY", "边疆谷仓商行", "B", "NODE-B4", "MZ-B4", "organization", cash=550.0, inventory={"grain": 35.0}, org_kind="enterprise", tax_rate=0.15),
        # Country C
        Organization("ORG-C-STATE", "索尔联邦自由港务局", "C", "NODE-C1", "MZ-C1", "organization", cash=2400.0, inventory={"grain": 95.0, "coal": 65.0, "machinery_parts": 35.0, "fuel": 40.0, "luxury_goods": 35.0, "consumer_goods": 40.0}, org_kind="state", preferred_credit_pool_id="CP-C-BANK"),
        Organization("ORG-C2-OIL", "索尔石油化工财团", "C", "NODE-C2", "MZ-C2", "organization", cash=950.0, inventory={"coal": 110.0, "fuel": 160.0, "grain": 60.0}, org_kind="enterprise", preferred_credit_pool_id="CP-C-BANK", tax_rate=0.20),
        Organization("ORG-C3-FOUNDRY", "索尔冶炼部件厂", "C", "NODE-C3", "MZ-C3", "organization", cash=950.0, inventory={"coal": 115.0, "iron_ore": 135.0, "steel": 80.0, "machinery_parts": 45.0, "grain": 65.0}, org_kind="enterprise", preferred_credit_pool_id="CP-C-BANK", tax_rate=0.20),
        Organization("ORG-C3-WEAKFIRM", "索尔高杠杆投机商(破产核销测试体)", "C", "NODE-C3", "MZ-C3", "organization", cash=15.0, inventory={}, org_kind="enterprise", preferred_credit_pool_id="CP-C-BANK"),
        Organization("ORG-C4-PORT", "岛屿海运贸易商行", "C", "NODE-C4", "MZ-C4", "organization", cash=600.0, inventory={"grain": 85.0, "coal": 35.0}, org_kind="enterprise", preferred_credit_pool_id="CP-C-BANK", tax_rate=0.15),
    ]
    for o in orgs:
        w.actors[o.id] = o

    # External world market supplies C1 free-port food/coal/ore imports & buys industrial/luxury exports!
    ext = ExternalMarket(
        id="EXT-WORLD",
        name="域外世界市场边界",
        country_id="WORLD",
        node_id="NODE-C1",
        market_zone_id="MZ-C1",
        actor_type="external_market",
        cash=12000.0,
        inventory={"grain": 1800.0, "iron_ore": 600.0, "coal": 900.0, "consumer_goods": 400.0, "luxury_goods": 150.0},
        buy_caps={"steel": 45.0, "machinery_parts": 35.0, "fuel": 45.0, "luxury_goods": 35.0},
        sell_offers={"grain": 160.0, "iron_ore": 55.0, "coal": 90.0, "consumer_goods": 50.0},
    )
    w.actors[ext.id] = ext

    # =========================================================================
    # 6. Pops across all 12 Market Zones
    # =========================================================================
    def mk_pop(
        pid: str,
        name: str,
        cid: str,
        zid: str,
        ur: str,
        cash: float,
        youth: float,
        tiers: Dict[SkillTier, float],
        elderly: float,
        inv: Dict[str, float] | None = None,
        pool_id: str | None = None,
        part_rate: float = 0.85,
        sav: float = 0.22,
    ) -> Pop:
        full_tiers = {t: tiers.get(t, 0.0) for t in SkillTier}
        l1 = {"grain": 0.34, "coal": 0.10} if ur in ("urban", "mixed") else {"grain": 0.34}
        return Pop(
            id=pid,
            name=name,
            country_id=cid,
            node_id=f"NODE-{zid}",
            market_zone_id=f"MZ-{zid}",
            actor_type="pop",
            cash=cash,
            inventory=inv or {},
            urban_rural=ur,
            youth=youth,
            working_age_by_tier=full_tiers,
            elderly_disabled=elderly,
            participation_rate=part_rate,
            hours_per_worker=10.0,
            l1_per_capita=l1,
            l2_per_capita={"consumer_goods": 0.08},
            l3_per_capita={"luxury_goods": 0.03} if cash >= 500.0 else {"luxury_goods": 0.005},
            savings_propensity=sav,
            preferred_credit_pool_id=pool_id,
            alloc_idle_domestic=dict(full_tiers),
        )

    pops = [
        # Country A
        mk_pop("POP-A1-WORKERS", "亚尔兰首府产业工人与工程师", "A", "A1", "urban", 520.0, 55.0, {SkillTier.T0: 40.0, SkillTier.T1: 110.0, SkillTier.T2: 55.0, SkillTier.T3: 10.0}, 22.0, {"grain": 100.0, "coal": 32.0}, "CP-A-BANK"),
        mk_pop("POP-A2-SHIPWORK", "蓝港造船技工群体", "A", "A2", "urban", 360.0, 32.0, {SkillTier.T0: 25.0, SkillTier.T1: 75.0, SkillTier.T2: 30.0}, 14.0, {"grain": 65.0, "coal": 20.0}, "CP-A-BANK"),
        mk_pop("POP-A3-MINERS-PERM", "北境常年保底矿工与教官", "A", "A3", "urban", 320.0, 28.0, {SkillTier.T0: 40.0, SkillTier.T1: 45.0, SkillTier.T2: 28.0}, 12.0, {"grain": 55.0, "coal": 20.0}, "CP-A-BANK"),
        mk_pop("POP-A3-MINERS-CAS", "北境乡村通勤临时矿工", "A", "A3", "rural", 130.0, 22.0, {SkillTier.T0: 60.0, SkillTier.T1: 15.0}, 9.0, {"grain": 40.0}, "CP-A-BANK", sav=0.10),
        mk_pop("POP-A4-LANDLORD", "绿谷土地贵族", "A", "A4", "rural", 650.0, 5.0, {SkillTier.T2: 10.0}, 5.0, {"grain": 25.0}, "CP-A-BANK", sav=0.45),
        mk_pop("POP-A4-AGROWORK", "绿谷农工与农机技工", "A", "A4", "rural", 240.0, 32.0, {SkillTier.T0: 70.0, SkillTier.T1: 50.0, SkillTier.T2: 12.0}, 14.0, {"grain": 65.0}, "CP-A-BANK"),
        # Country B
        mk_pop("POP-B1-ELITE", "帝都官僚与贵族阶层", "B", "B1", "urban", 950.0, 12.0, {SkillTier.T1: 20.0, SkillTier.T2: 35.0, SkillTier.T3: 8.0}, 10.0, {"grain": 35.0, "coal": 12.0}, "CP-B-USURER", sav=0.45),
        mk_pop("POP-B1-ARMSWORK", "帝都兵工与市民劳工", "B", "B1", "urban", 280.0, 36.0, {SkillTier.T0: 55.0, SkillTier.T1: 55.0, SkillTier.T2: 12.0}, 16.0, {"grain": 65.0, "coal": 20.0}, "CP-B-USURER"),
        mk_pop("POP-B2-LANDLORD", "河湾庄园主", "B", "B2", "rural", 800.0, 6.0, {SkillTier.T2: 8.0}, 4.0, {"grain": 45.0}, "CP-B-USURER", sav=0.50),
        mk_pop("POP-B2-BAILIFF", "河湾庄园管事群体", "B", "B2", "rural", 95.0, 2.0, {SkillTier.T1: 6.0}, 2.0, {"grain": 12.0}, "CP-B-USURER"),
        mk_pop("POP-B2-TENANT-FIX", "河湾联租定额佃户", "B", "B2", "rural", 12.0, 14.0, {SkillTier.T0: 36.0}, 8.0, {"grain": 14.0}, "CP-B-USURER", sav=0.05),
        mk_pop("POP-B2-TENANT-SHR", "河湾分成佃户", "B", "B2", "rural", 55.0, 22.0, {SkillTier.T0: 60.0}, 11.0, {"grain": 35.0}, "CP-B-USURER", sav=0.10),
        mk_pop("POP-B2-YEOMAN", "河湾自耕小农", "B", "B2", "rural", 18.0, 14.0, {SkillTier.T0: 38.0}, 7.0, {"grain": 16.0}, "CP-B-USURER", sav=0.10),
        mk_pop("POP-B2-FARMHAND", "河湾雇佣农工", "B", "B2", "rural", 85.0, 14.0, {SkillTier.T0: 35.0, SkillTier.T1: 10.0}, 7.0, {"grain": 26.0}, "CP-B-USURER", sav=0.10),
        mk_pop("POP-B3-MINERS", "铁岭矿工群体", "B", "B3", "mixed", 230.0, 32.0, {SkillTier.T0: 80.0, SkillTier.T1: 35.0}, 14.0, {"grain": 60.0, "coal": 20.0}),
        mk_pop("POP-B4-PEASANTS", "边疆谷仓农户", "B", "B4", "rural", 140.0, 36.0, {SkillTier.T0: 85.0}, 16.0, {"grain": 52.0}),
        # Country C
        mk_pop("POP-C1-MERCHANT", "自由港金融与工艺市民", "C", "C1", "urban", 820.0, 24.0, {SkillTier.T0: 25.0, SkillTier.T1: 55.0, SkillTier.T2: 35.0}, 12.0, {"grain": 60.0, "coal": 20.0}, "CP-C-BANK", sav=0.35),
        mk_pop("POP-C2-OILWORK", "油田化工技工群体", "C", "C2", "mixed", 360.0, 24.0, {SkillTier.T0: 20.0, SkillTier.T1: 60.0, SkillTier.T2: 24.0}, 10.0, {"grain": 52.0, "coal": 18.0}, "CP-C-BANK"),
        mk_pop("POP-C3-WORKERS", "索尔冶炼部件工人", "C", "C3", "urban", 340.0, 28.0, {SkillTier.T0: 35.0, SkillTier.T1: 65.0, SkillTier.T2: 24.0}, 12.0, {"grain": 60.0, "coal": 20.0}, "CP-C-BANK"),
        mk_pop("POP-C4-ISLANDERS", "岛屿农渔民", "C", "C4", "rural", 210.0, 20.0, {SkillTier.T0: 50.0, SkillTier.T1: 15.0}, 10.0, {"grain": 42.0}, "CP-C-BANK"),
    ]
    for p in pops:
        w.actors[p.id] = p

    # =========================================================================
    # 7. FundAssets
    # =========================================================================
    funds = [
        # Country A
        FundAsset("F-A1-STEEL", "steel_mill", "NODE-A1", "ORG-A1-STEEL", "ORG-A1-STEEL", 40.0),
        FundAsset("F-A1-PARTS", "machinery_plant", "NODE-A1", "ORG-A1-STEEL", "ORG-A1-STEEL", 22.0, compatible_recipes=["R-PARTS", "R-INFANTRY-ARMS"]),
        FundAsset("F-A1-AIR", "aircraft_plant", "NODE-A1", "ORG-A1-STEEL", "ORG-A1-STEEL", 8.0, compatible_recipes=["R-AIRCRAFT-ASSY"]),
        FundAsset("F-A1-LIGHT", "light_factory", "NODE-A1", "ORG-A1-STEEL", "ORG-A1-STEEL", 25.0),
        FundAsset("F-A1-UNIV", "university", "NODE-A1", "ORG-A-STATE", "ORG-A-STATE", 10.0),
        FundAsset("F-A2-SLIPWAY", "shipyard_slipway", "NODE-A2", "ORG-A2-DOCK", "ORG-A2-DOCK", 10.0, spec_rating=35000.0, bound_project_id="PROJ-A2-BB"),
        FundAsset("F-A3-COAL", "coal_mine", "NODE-A3", "ORG-A3-MINE", "ORG-A3-MINE", 45.0, depletable_reserve=25000.0),
        FundAsset("F-A3-AIRACAD", "air_academy", "NODE-A3", "ORG-A-STATE", "ORG-A3-MINE", 6.0),
        FundAsset("F-A4-LAND", "farmland", "NODE-A4", "POP-A4-LANDLORD", "ORG-A4-FARMER", 75.0, compatible_recipes=["R-GRAIN-MECH"]),
        FundAsset("F-A4-MECHPLANT", "machinery_plant", "NODE-A4", "ORG-A4-FARMER", "ORG-A4-FARMER", 16.0, compatible_recipes=["R-PARTS", "R-INFANTRY-ARMS"]),
        # Country B (Normal grain = ~385 bags vs ~310 need; T3 drought 0.30/0.32 -> sharp national famine!)
        FundAsset("F-B1-ARMS", "machinery_plant", "NODE-B1", "ORG-B-STATE", "ORG-B-STATE", 14.0, compatible_recipes=["R-INFANTRY-ARMS", "R-PARTS"]),
        FundAsset("F-B1-UNIV", "university", "NODE-B1", "POP-B1-ELITE", "POP-B1-ELITE", 6.0),
        FundAsset("F-B2-FIXLAND", "farmland", "NODE-B2", "POP-B2-LANDLORD", "POP-B2-TENANT-FIX", 22.0, valuation_per_unit=12.0),
        FundAsset("F-B2-SHRLAND", "farmland", "NODE-B2", "POP-B2-LANDLORD", "POP-B2-TENANT-SHR", 36.0, valuation_per_unit=12.0),
        FundAsset("F-B2-YEOLAND", "farmland", "NODE-B2", "POP-B2-YEOMAN", "POP-B2-YEOMAN", 20.0, valuation_per_unit=12.0),
        FundAsset("F-B2-ESTLAND", "farmland", "NODE-B2", "POP-B2-LANDLORD", "ORG-B2-ESTATE", 20.0, valuation_per_unit=14.0),
        FundAsset("F-B3-IRON", "iron_mine", "NODE-B3", "ORG-B3-MINE", "ORG-B3-MINE", 48.0, depletable_reserve=30000.0),
        FundAsset("F-B3-COAL", "coal_mine", "NODE-B3", "ORG-B3-MINE", "ORG-B3-MINE", 34.0, depletable_reserve=20000.0),
        FundAsset("F-B4-LAND", "farmland", "NODE-B4", "POP-B4-PEASANTS", "POP-B4-PEASANTS", 36.0),
        # Country C
        FundAsset("F-C1-LUX", "luxury_workshop", "NODE-C1", "ORG-C-STATE", "ORG-C-STATE", 18.0),
        FundAsset("F-C1-LIGHT", "light_factory", "NODE-C1", "ORG-C-STATE", "ORG-C-STATE", 20.0),
        FundAsset("F-C2-OIL", "oil_refinery", "NODE-C2", "ORG-C2-OIL", "ORG-C2-OIL", 36.0, depletable_reserve=25000.0),
        FundAsset("F-C3-STEEL", "steel_mill", "NODE-C3", "ORG-C3-FOUNDRY", "ORG-C3-FOUNDRY", 24.0),
        FundAsset("F-C3-PARTS", "machinery_plant", "NODE-C3", "ORG-C3-FOUNDRY", "ORG-C3-FOUNDRY", 16.0, compatible_recipes=["R-PARTS", "R-INFANTRY-ARMS"]),
        FundAsset("F-C4-LAND", "farmland", "NODE-C4", "POP-C4-ISLANDERS", "POP-C4-ISLANDERS", 48.0),
    ]
    for f in funds:
        w.funds[f.id] = f

    # =========================================================================
    # 8. ProductionUnits (Living peacetime wages calibrated to actual worked hours!)
    #    Regular urban/industrial staff marked `is_guaranteed=True`;
    #    commuter/rural day-laborers (`POP-A3-MINERS-CAS`, `POP-B2-FARMHAND`) marked `is_guaranteed=False`!
    # =========================================================================
    units = [
        # Country A
        ProductionUnit("U-A1-STEEL", "亚尔兰首府钢厂", "A", "NODE-A1", "MZ-A1", "ORG-A1-STEEL", "R-STEEL", ["F-A1-STEEL"], [LaborBinding("POP-A1-WORKERS", SkillTier.T0, 11.0, 1, 0.24, is_guaranteed=True), LaborBinding("POP-A1-WORKERS", SkillTier.T1, 20.0, 1, 0.36, is_guaranteed=True), LaborBinding("POP-A1-WORKERS", SkillTier.T2, 6.0, 1, 0.56, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-A-BANK"),
        ProductionUnit("U-A1-PARTS", "亚尔兰航空发动机与部件厂", "A", "NODE-A1", "MZ-A1", "ORG-A1-STEEL", "R-PARTS", ["F-A1-PARTS"], [LaborBinding("POP-A1-WORKERS", SkillTier.T1, 13.0, 1, 0.36, is_guaranteed=True), LaborBinding("POP-A1-WORKERS", SkillTier.T2, 6.0, 1, 0.58, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-A-BANK"),
        ProductionUnit("U-A1-AIR", "亚尔兰战机总装厂", "A", "NODE-A1", "MZ-A1", "ORG-A1-STEEL", "R-AIRCRAFT-ASSY", ["F-A1-AIR"], [LaborBinding("POP-A1-WORKERS", SkillTier.T1, 8.0, 2, 0.38, is_guaranteed=True), LaborBinding("POP-A1-WORKERS", SkillTier.T2, 5.0, 2, 0.62, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-A-BANK", direct_output_to_org_id="ORG-A-STATE"),
        ProductionUnit("U-A1-LIGHT", "亚尔兰首府轻工厂", "A", "NODE-A1", "MZ-A1", "ORG-A1-STEEL", "R-CONSUMER", ["F-A1-LIGHT"], [LaborBinding("POP-A1-WORKERS", SkillTier.T0, 10.0, 2, 0.22, is_guaranteed=True), LaborBinding("POP-A1-WORKERS", SkillTier.T1, 8.0, 2, 0.32, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-A-BANK"),
        ProductionUnit("U-A1-UNIV", "亚尔兰国立工学院", "A", "NODE-A1", "MZ-A1", "ORG-A-STATE", "R-UNIV-T2", ["F-A1-UNIV"], [LaborBinding("POP-A1-WORKERS", SkillTier.T2, 5.0, 1, 0.55, is_guaranteed=True)], WageRegime.CASH_PREPAID, None, is_public_education=True, public_sponsor_org_id="ORG-A-STATE"),
        ProductionUnit("U-A2-SHIPYARD", "蓝港海军主力船坞", "A", "NODE-A2", "MZ-A2", "ORG-A2-DOCK", "R-SHIPYARD", ["F-A2-SLIPWAY"], [LaborBinding("POP-A2-SHIPWORK", SkillTier.T1, 16.0, 1, 0.48, is_guaranteed=True), LaborBinding("POP-A2-SHIPWORK", SkillTier.T2, 8.0, 1, 0.72, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-A-BANK", target_project_id="PROJ-A2-BB", target_stock_periods=1.25),
        ProductionUnit("U-A3-COAL", "北境煤矿(常年工+临时工)", "A", "NODE-A3", "MZ-A3", "ORG-A3-MINE", "R-COAL-MINE", ["F-A3-COAL"], [LaborBinding("POP-A3-MINERS-PERM", SkillTier.T0, 14.0, 1, 0.28, is_guaranteed=True), LaborBinding("POP-A3-MINERS-PERM", SkillTier.T1, 10.0, 1, 0.40, is_guaranteed=True), LaborBinding("POP-A3-MINERS-CAS", SkillTier.T0, 14.0, 2, 0.34, is_guaranteed=False)], WageRegime.WORKING_CAPITAL, "CP-A-BANK"),
        ProductionUnit("U-A3-AIRACAD", "北境皇家空军航校", "A", "NODE-A3", "MZ-A3", "ORG-A3-MINE", "R-AIR-ACADEMY", ["F-A3-AIRACAD"], [LaborBinding("POP-A3-MINERS-PERM", SkillTier.T2, 3.0, 1, 0.60, is_guaranteed=True)], WageRegime.CASH_PREPAID, None, is_public_education=True, public_sponsor_org_id="ORG-A-STATE", target_stock_periods=1.1),
        ProductionUnit("U-A4-FARM", "绿谷租地资本主义农场", "A", "NODE-A4", "MZ-A4", "ORG-A4-FARMER", "R-GRAIN-MECH", ["F-A4-LAND"], [LaborBinding("POP-A4-AGROWORK", SkillTier.T0, 24.0, 1, 0.24, is_guaranteed=True), LaborBinding("POP-A4-AGROWORK", SkillTier.T1, 9.0, 1, 0.36, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-A-BANK"),
        ProductionUnit("U-A4-MECH", "绿谷农机厂(可民转军)", "A", "NODE-A4", "MZ-A4", "ORG-A4-FARMER", "R-PARTS", ["F-A4-MECHPLANT"], [LaborBinding("POP-A4-AGROWORK", SkillTier.T1, 9.0, 2, 0.36, is_guaranteed=True), LaborBinding("POP-A4-AGROWORK", SkillTier.T2, 4.5, 2, 0.56, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-A-BANK"),
        # Country B
        ProductionUnit("U-B1-ARMS", "帝都官营兵工厂", "B", "NODE-B1", "MZ-B1", "ORG-B-STATE", "R-INFANTRY-ARMS", ["F-B1-ARMS"], [LaborBinding("POP-B1-ARMSWORK", SkillTier.T1, 12.0, 1, 0.65, is_guaranteed=True), LaborBinding("POP-B1-ARMSWORK", SkillTier.T2, 4.0, 1, 0.90, is_guaranteed=True)], WageRegime.CASH_PREPAID, None, direct_output_to_org_id="ORG-B-STATE"),
        ProductionUnit("U-B1-UNIV", "帝都私立贵族大学", "B", "NODE-B1", "MZ-B1", "POP-B1-ELITE", "R-UNIV-T2", ["F-B1-UNIV"], [LaborBinding("POP-B1-ELITE", SkillTier.T2, 3.0, 1, 0.50)], WageRegime.CASH_PREPAID, None, is_public_education=False),
        ProductionUnit("U-B2-FIX", "河湾两户联租定额田", "B", "NODE-B2", "MZ-B2", "POP-B2-TENANT-FIX", "R-GRAIN-PEASANT", ["F-B2-FIXLAND"], [LaborBinding("POP-B2-TENANT-FIX", SkillTier.T0, 18.0, 1, 0.0)], WageRegime.CASH_PREPAID),
        ProductionUnit("U-B2-SHR", "河湾分成租田", "B", "NODE-B2", "MZ-B2", "POP-B2-TENANT-SHR", "R-GRAIN-PEASANT", ["F-B2-SHRLAND"], [LaborBinding("POP-B2-TENANT-SHR", SkillTier.T0, 35.0, 1, 0.0)], WageRegime.CASH_PREPAID),
        ProductionUnit("U-B2-YEO", "河湾自耕小农田", "B", "NODE-B2", "MZ-B2", "POP-B2-YEOMAN", "R-GRAIN-PEASANT", ["F-B2-YEOLAND"], [LaborBinding("POP-B2-YEOMAN", SkillTier.T0, 18.0, 1, 0.0)], WageRegime.CASH_PREPAID),
        ProductionUnit("U-B2-EST", "河湾庄园雇佣农场", "B", "NODE-B2", "MZ-B2", "ORG-B2-ESTATE", "R-GRAIN-MECH", ["F-B2-ESTLAND"], [LaborBinding("POP-B2-FARMHAND", SkillTier.T0, 10.0, 1, 0.24, is_guaranteed=False), LaborBinding("POP-B2-FARMHAND", SkillTier.T1, 3.0, 1, 0.34, is_guaranteed=True)], WageRegime.POST_SALE, "CP-B-USURER"),
        ProductionUnit("U-B3-IRON", "铁岭铁矿(无信贷预付)", "B", "NODE-B3", "MZ-B3", "ORG-B3-MINE", "R-IRON-MINE", ["F-B3-IRON"], [LaborBinding("POP-B3-MINERS", SkillTier.T0, 26.0, 1, 0.20, is_guaranteed=True), LaborBinding("POP-B3-MINERS", SkillTier.T1, 8.0, 1, 0.32, is_guaranteed=True)], WageRegime.CASH_PREPAID),
        ProductionUnit("U-B3-COAL", "铁岭煤矿", "B", "NODE-B3", "MZ-B3", "ORG-B3-MINE", "R-COAL-MINE", ["F-B3-COAL"], [LaborBinding("POP-B3-MINERS", SkillTier.T0, 20.0, 2, 0.20, is_guaranteed=True), LaborBinding("POP-B3-MINERS", SkillTier.T1, 7.0, 2, 0.32, is_guaranteed=True)], WageRegime.CASH_PREPAID),
        ProductionUnit("U-B4-GRAIN", "边疆谷仓农区", "B", "NODE-B4", "MZ-B4", "POP-B4-PEASANTS", "R-GRAIN-PEASANT", ["F-B4-LAND"], [LaborBinding("POP-B4-PEASANTS", SkillTier.T0, 40.0, 1, 0.0)], WageRegime.CASH_PREPAID),
        # Country C
        ProductionUnit("U-C1-LUX", "自由港奢侈品工坊", "C", "NODE-C1", "MZ-C1", "ORG-C-STATE", "R-LUXURY", ["F-C1-LUX"], [LaborBinding("POP-C1-MERCHANT", SkillTier.T1, 8.0, 1, 0.45, is_guaranteed=True), LaborBinding("POP-C1-MERCHANT", SkillTier.T2, 7.0, 1, 0.72, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-C-BANK"),
        ProductionUnit("U-C1-LIGHT", "自由港日用轻工厂", "C", "NODE-C1", "MZ-C1", "ORG-C-STATE", "R-CONSUMER", ["F-C1-LIGHT"], [LaborBinding("POP-C1-MERCHANT", SkillTier.T0, 8.0, 2, 0.28, is_guaranteed=True), LaborBinding("POP-C1-MERCHANT", SkillTier.T1, 6.0, 2, 0.42, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-C-BANK"),
        ProductionUnit("U-C2-OIL", "索尔炼油化工走廊", "C", "NODE-C2", "MZ-C2", "ORG-C2-OIL", "R-OIL-CHEM", ["F-C2-OIL"], [LaborBinding("POP-C2-OILWORK", SkillTier.T1, 18.0, 1, 0.34, is_guaranteed=True), LaborBinding("POP-C2-OILWORK", SkillTier.T2, 7.5, 1, 0.56, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-C-BANK"),
        ProductionUnit("U-C3-STEEL", "索尔钢厂", "C", "NODE-C3", "MZ-C3", "ORG-C3-FOUNDRY", "R-STEEL", ["F-C3-STEEL"], [LaborBinding("POP-C3-WORKERS", SkillTier.T0, 7.0, 1, 0.24, is_guaranteed=True), LaborBinding("POP-C3-WORKERS", SkillTier.T1, 12.0, 1, 0.36, is_guaranteed=True), LaborBinding("POP-C3-WORKERS", SkillTier.T2, 3.5, 1, 0.56, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-C-BANK"),
        ProductionUnit("U-C3-PARTS", "索尔通用部件厂", "C", "NODE-C3", "MZ-C3", "ORG-C3-FOUNDRY", "R-PARTS", ["F-C3-PARTS"], [LaborBinding("POP-C3-WORKERS", SkillTier.T1, 9.0, 2, 0.36, is_guaranteed=True), LaborBinding("POP-C3-WORKERS", SkillTier.T2, 4.5, 2, 0.56, is_guaranteed=True)], WageRegime.WORKING_CAPITAL, "CP-C-BANK"),
        ProductionUnit("U-C4-GRAIN", "岛屿农渔田", "C", "NODE-C4", "MZ-C4", "POP-C4-ISLANDERS", "R-GRAIN-PEASANT", ["F-C4-LAND"], [LaborBinding("POP-C4-ISLANDERS", SkillTier.T0, 35.0, 1, 0.0)], WageRegime.CASH_PREPAID),
    ]
    for u in units:
        w.units[u.id] = u

    # =========================================================================
    # 9. Active Discrete Project: 35,000-Ton Battleship on Blueport Slipway!
    # =========================================================================
    w.projects["PROJ-A2-BB"] = Project(
        id="PROJ-A2-BB",
        name="亚尔兰海军“无畏级”35,000吨主力战列舰",
        country_id="A",
        owner_id="ORG-A-STATE",
        node_id="NODE-A2",
        slipway_fund_id="F-A2-SLIPWAY",
        target_fund_type="battleship",
        target_capacity=1.0,
        target_spec_rating=35000.0,
        required_progress=35000.0,
        accumulated_progress=11000.0,
    )

    # =========================================================================
    # 10. 32 Domestic & Cross-Border TransportLinks
    # =========================================================================
    link_defs: List[Tuple[str, str, str, str, str | None, float, float, float, int]] = [
        # Country A Domestic Network
        ("L-A3-A1", "MZ-A3", "MZ-A1", "ORG-A3-MINE", None, 180.0, 0.08, 0.0, 0),
        ("L-A1-A3", "MZ-A1", "MZ-A3", "ORG-A3-MINE", None, 140.0, 0.08, 0.0, 0),
        ("L-A3-A2", "MZ-A3", "MZ-A2", "ORG-A3-MINE", None, 120.0, 0.10, 0.0, 0),
        ("L-A1-A2", "MZ-A1", "MZ-A2", "ORG-A2-DOCK", None, 160.0, 0.08, 0.0, 0),
        ("L-A2-A1", "MZ-A2", "MZ-A1", "ORG-A2-DOCK", None, 160.0, 0.08, 0.0, 0),
        ("L-A2-A4", "MZ-A2", "MZ-A4", "ORG-A2-DOCK", None, 120.0, 0.10, 0.0, 0),
        ("L-A4-A1", "MZ-A4", "MZ-A1", "ORG-A4-FARMER", None, 180.0, 0.08, 0.0, 0),
        ("L-A4-A2", "MZ-A4", "MZ-A2", "ORG-A4-FARMER", None, 140.0, 0.10, 0.0, 0),
        ("L-A4-A3", "MZ-A4", "MZ-A3", "ORG-A4-FARMER", None, 140.0, 0.10, 0.0, 0),
        ("L-A1-A4", "MZ-A1", "MZ-A4", "ORG-A1-STEEL", None, 120.0, 0.10, 0.0, 0),
        # Country B Domestic Network
        ("L-B2-B1", "MZ-B2", "MZ-B1", "ORG-B2-ESTATE", None, 160.0, 0.10, 0.0, 0),
        ("L-B1-B2", "MZ-B1", "MZ-B2", "ORG-B2-ESTATE", None, 140.0, 0.10, 0.0, 0),
        ("L-B4-B1", "MZ-B4", "MZ-B1", "ORG-B4-GRANARY", None, 160.0, 0.10, 0.0, 0),
        ("L-B4-B2", "MZ-B4", "MZ-B2", "ORG-B4-GRANARY", None, 140.0, 0.10, 0.0, 0),
        ("L-B4-B3", "MZ-B4", "MZ-B3", "ORG-B4-GRANARY", None, 140.0, 0.10, 0.0, 0),
        ("L-B3-B1", "MZ-B3", "MZ-B1", "ORG-B3-MINE", None, 140.0, 0.10, 0.0, 0),
        ("L-B1-B3", "MZ-B1", "MZ-B3", "ORG-B3-MINE", None, 140.0, 0.10, 0.0, 0),
        # Country C Domestic Network
        ("L-C1-C2", "MZ-C1", "MZ-C2", "ORG-C-STATE", None, 160.0, 0.08, 0.0, 0),
        ("L-C1-C3", "MZ-C1", "MZ-C3", "ORG-C-STATE", None, 160.0, 0.08, 0.0, 0),
        ("L-C2-C1", "MZ-C2", "MZ-C1", "ORG-C2-OIL", None, 140.0, 0.08, 0.0, 0),
        ("L-C2-C3", "MZ-C2", "MZ-C3", "ORG-C2-OIL", None, 140.0, 0.08, 0.0, 0),
        ("L-C3-C2", "MZ-C3", "MZ-C2", "ORG-C3-FOUNDRY", None, 140.0, 0.08, 0.0, 0),
        ("L-C3-C1", "MZ-C3", "MZ-C1", "ORG-C3-FOUNDRY", None, 140.0, 0.08, 0.0, 0),
        ("L-C1-C4", "MZ-C1", "MZ-C4", "ORG-C4-PORT", None, 140.0, 0.08, 0.0, 0),
        ("L-C4-C1", "MZ-C4", "MZ-C1", "ORG-C4-PORT", None, 160.0, 0.08, 0.0, 0),
        # Cross-Border Strategic Arteries (Delayed choke corridors for B3->A1 ore & C2->A3 aviation fuel!)
        ("L-B3-A1-XRAIL", "MZ-B3", "MZ-A1", "ORG-B3-MINE", "ORG-B-STATE", 120.0, 0.14, 0.05, 1),
        ("L-C2-A3-XSEA", "MZ-C2", "MZ-A3", "ORG-C2-OIL", "ORG-C-STATE", 18.0, 0.16, 0.05, 1),
        ("L-C2-B1-XSEA", "MZ-C2", "MZ-B1", "ORG-C2-OIL", "ORG-C-STATE", 90.0, 0.16, 0.05, 0),
        ("L-C1-A2-XSEA", "MZ-C1", "MZ-A2", "ORG-A2-DOCK", "ORG-A-STATE", 140.0, 0.12, 0.04, 0),
        ("L-A2-C1-XSEA", "MZ-A2", "MZ-C1", "ORG-A2-DOCK", "ORG-C-STATE", 140.0, 0.12, 0.04, 0),
        ("L-B1-A1-XRAIL", "MZ-B1", "MZ-A1", "ORG-B4-GRANARY", "ORG-A-STATE", 140.0, 0.14, 0.04, 0),
        ("L-A1-B1-XRAIL", "MZ-A1", "MZ-B1", "ORG-A1-STEEL", "ORG-B-STATE", 140.0, 0.14, 0.04, 0),
    ]
    for lid, fz, tz, carr, cust, cap, fc, tar, dly in link_defs:
        w.transport_links[lid] = TransportLink(lid, fz, tz, carr, cust, cap, fc, tar, dly)
        owner_state = f"ORG-{w.market_zones[tz].country_id}-STATE" if lid != "L-B3-A1-XRAIL" else "ORG-B-STATE"
        if lid == "L-C2-A3-XSEA":
            owner_state = "ORG-C-STATE"
        w.mandates[f"M-PASS-{lid}"] = Mandate(f"M-PASS-{lid}", owner_state, owner_state, lid, "transit_pass", priority=20, active=True)

    # =========================================================================
    # 11. Governance Mandates & Distribution Claims
    # =========================================================================
    mandates = [
        Mandate("M-B2-COLLECT-FIX", "POP-B2-LANDLORD", "POP-B2-BAILIFF", "U-B2-FIX", "collect_rent", priority=10, active=True, fee_rate=0.05),
        Mandate("M-B2-COLLECT-SHR", "POP-B2-LANDLORD", "POP-B2-BAILIFF", "U-B2-SHR", "collect_rent", priority=10, active=True, fee_rate=0.05),
        Mandate("M-B2-EVICT-FIX", "POP-B2-LANDLORD", "POP-B2-LANDLORD", "U-B2-FIX", "evict", priority=10, active=True),
        Mandate("M-B2-OWN-USURER", "POP-B2-LANDLORD", "CP-B-USURER", "CP-B-USURER", "own_pool", priority=10, active=True),
        Mandate("M-B1-RESERVE-REL", "ORG-B-STATE", "ORG-B-STATE", "ORG-B-STATE", "reserve_release", priority=20, active=True),
        Mandate("M-A1-RESERVE-REL", "ORG-A-STATE", "ORG-A-STATE", "ORG-A-STATE", "reserve_release", priority=20, active=True),
        Mandate("M-A-ARMS-BUY", "ORG-A-STATE", "ORG-A-STATE", "A", "arms_buy", priority=20, active=True),
        Mandate("M-B-ARMS-BUY", "ORG-B-STATE", "ORG-B-STATE", "B", "arms_buy", priority=20, active=True),
        Mandate("M-A-SWITCH", "ORG-A-STATE", "ORG-A4-FARMER", "U-A4-MECH", "switch_recipe", priority=20, active=True),
        Mandate("M-A-CONSCRIPT", "ORG-A-STATE", "ORG-A-STATE", "A", "conscript", priority=25, active=True),
        Mandate("M-B-CONSCRIPT", "ORG-B-STATE", "ORG-B-STATE", "B", "conscript", priority=25, active=True),
    ]
    for m in mandates:
        w.mandates[m.id] = m

    claims = [
        # B2 Fixed grain rent (34 bags vs normal 49.5 harvest -> tight in peace, severe arrears/eviction under T3 drought!)
        Claim("CLM-B2-FIX-RENT", "U-B2-FIX", "POP-B2-TENANT-FIX", "POP-B2-LANDLORD", "fixed", "grain", 34.0, priority=1, mandate_id="M-B2-COLLECT-FIX", overdue_threshold=1, resolution_rule=ResolutionRule.COLLATERAL_SEIZURE, collateral_fund_id="F-B2-FIXLAND"),
        Claim("CLM-B2-SHR-RENT", "U-B2-SHR", "POP-B2-TENANT-SHR", "POP-B2-LANDLORD", "share_output", "grain", 0.25, priority=1, mandate_id="M-B2-COLLECT-SHR", overdue_threshold=2, resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF),
        Claim("CLM-A4-MONEY-RENT", "U-A4-FARM", "ORG-A4-FARMER", "POP-A4-LANDLORD", "fixed", "money", 42.0, priority=2, overdue_threshold=2, resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF),
        Claim("CLM-A2-NAVAL-CONTRACT", "U-A2-SHIPYARD", "ORG-A-STATE", "ORG-A2-DOCK", "fixed", "money", 260.0, priority=1, overdue_threshold=3, resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF),
        Claim("CLM-A1-AIR-CONTRACT", "U-A1-AIR", "ORG-A-STATE", "ORG-A1-STEEL", "fixed", "money", 220.0, priority=1, overdue_threshold=3, resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF),
        Claim("CLM-B1-ELITE-STIPEND", None, "ORG-B-STATE", "POP-B1-ELITE", "fixed", "money", 75.0, priority=2, overdue_threshold=3, resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF),
    ]
    for clm in claims:
        w.claims[clm.id] = clm

    # Initial Savings & Pre-existing CreditPool Loan
    deposit_cash_to_pool(w.actors["POP-B2-LANDLORD"], w.actors["CP-B-USURER"], 150.0)  # type: ignore[arg-type]
    deposit_cash_to_pool(w.actors["POP-A4-LANDLORD"], w.actors["CP-A-BANK"], 250.0)  # type: ignore[arg-type]
    deposit_cash_to_pool(w.actors["POP-C1-MERCHANT"], w.actors["CP-C-BANK"], 300.0)  # type: ignore[arg-type]

    originate_loan(
        w,
        w.actors["CP-C-BANK"],  # type: ignore[arg-type]
        w.actors["ORG-C3-WEAKFIRM"],
        180.0,
        is_working_capital=False,
        resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
        overdue_threshold=3,
    )

    return w


def make_12_quarter_hooks(*, release_t3_reserve: bool = True, enable_t5_blockade: bool = True):
    """Return (pre_tick_hook, combat_hook, event_log) with clean, non-conflated shock controls!

    - T3 drought + optional reserve release directly into deficit grain belt (ORG-B2-ESTATE / ORG-B4-GRANARY).
    - T5 blockade revokes ONLY `transit_pass` Mandates (ZERO manual inventory diversion!).
    """
    event_log: List[str] = []

    def pre_tick_hook(w: WorldState, ledger: ConservationLedger) -> None:
        t = w.tick
        w.nodes["NODE-B2"].climate_factor = 1.0
        w.nodes["NODE-B4"].climate_factor = 1.0

        if t == 3:
            # Severe regional drought in Country B grain belt (B2 & B4)
            w.nodes["NODE-B2"].climate_factor = 0.22
            w.nodes["NODE-B4"].climate_factor = 0.22
            if release_t3_reserve:
                # Release 110 bags directly into famine-hit frontier granary B4 & imperial capital B1!
                rel_b1 = op_release_strategic_reserve(
                    w, "ORG-B-STATE", "grain", 65.0, "M-B1-RESERVE-REL", target_actor_id="ORG-B-STATE"
                )
                rel_b4 = op_release_strategic_reserve(
                    w, "ORG-B-STATE", "grain", 45.0, "M-B1-RESERVE-REL", target_actor_id="ORG-B4-GRANARY"
                )
                event_log.append(
                    f"T{t}: B2/B4 特大旱灾(气候0.22/0.22)；国家粮食局定向开仓放储 {rel_b1+rel_b4:.0f} 袋（B1={rel_b1:.0f}, B4={rel_b4:.0f}）"
                )
            else:
                event_log.append(f"T{t}: B2/B4 特大旱灾(气候0.22/0.22)；[对照组] 零开仓放储")

        elif t == 4:
            # A1 imposes temporary coal price cap + Tier 0 Steel/Defense rationing
            w.mandates["M-A1-COALCAP"] = Mandate("M-A1-COALCAP", "ORG-A-STATE", "ORG-A-STATE", "MZ-A1", "price_cap", priority=25, active=True)
            w.market_zones["MZ-A1"].price_caps["coal"] = 1.25
            w.market_zones["MZ-A1"].ration_tiers["coal"] = {"ORG-A1-STEEL": 0, "POP-A1-WORKERS": 2}
            # Split 50% of B2 dispossessed fixed-rent tenants into landless laborers if evicted
            if not w.claims["CLM-B2-FIX-RENT"].active:
                child = op_split_pop_dispossessed(w, "POP-B2-TENANT-FIX", "POP-B2-DISPOSSESSED", "河湾失地流民/雇工", 0.50, "rural")
                if child:
                    w.units["U-B2-EST"].labor_bindings.append(LaborBinding(child.id, SkillTier.T0, 8.0, 2, 0.20, is_guaranteed=False))
            event_log.append(f"T{t}: A1 实施煤炭限价(1.25b)与钢厂Tier0保供；B2 失地佃户分化(SplitPop)部分转入庄园临时雇工")

        elif t == 5 and enable_t5_blockade:
            # PURE Geopolitical Blockade: revoke ONLY cross-border transit_pass Mandates into Country A (ZERO manual stock cheating!)
            w.mandates["M-PASS-L-B3-A1-XRAIL"].active = False
            w.mandates["M-PASS-L-B1-A1-XRAIL"].active = False
            w.mandates["M-PASS-L-C2-A3-XSEA"].active = False
            w.mandates["M-PASS-L-C1-A2-XSEA"].active = False
            event_log.append(f"T{t}: 纯粹通行权封锁！撤销所有通向A国的跨境铁矿/航油/贸易通道通行权（零手动挪库存）")

        elif t == 7:
            # Wartime mobilization in Country A!
            ok = op_switch_recipe(w, "U-A4-MECH", "R-INFANTRY-ARMS", "M-A-SWITCH")
            w.mandates["M-A-RES-A1"] = Mandate("M-A-RES-A1", "ORG-A-STATE", "ORG-A-STATE", "pop:POP-A1-WORKERS", "reserved_occupation", priority=30, active=True, params={"T2": 1.0})
            w.mandates["M-A-RES-A2"] = Mandate("M-A-RES-A2", "ORG-A-STATE", "ORG-A-STATE", "pop:POP-A2-SHIPWORK", "reserved_occupation", priority=30, active=True, params={"T2": 1.0})
            for p in w.pops():
                if p.country_id == "A":
                    p.participation_rate = 0.94
            da0 = op_conscript_manpower(w, "A", "ORG-A-STATE", "infantry", SkillTier.T0, 40.0, "M-A-CONSCRIPT")
            da1 = op_conscript_manpower(w, "A", "ORG-A-STATE", "infantry", SkillTier.T1, 20.0, "M-A-CONSCRIPT")
            da2 = op_conscript_manpower(w, "A", "ORG-A-STATE", "airforce", SkillTier.T2, 8.0, "M-A-CONSCRIPT")
            db0 = op_conscript_manpower(w, "B", "ORG-B-STATE", "infantry", SkillTier.T0, 40.0, "M-B-CONSCRIPT")
            event_log.append(
                f"T{t}: A国全面动员！A4农机厂启动民转军(ok={ok})，A1/A2核心T2保留职业豁免，实征 A(T0={da0:.1f},T1={da1:.1f},T2={da2:.1f})、B(T0={db0:.1f})"
            )

        elif t == 9:
            # Diplomatic thaw: restore transit rights & lift coal cap
            w.mandates["M-PASS-L-B3-A1-XRAIL"].active = True
            w.mandates["M-PASS-L-B1-A1-XRAIL"].active = True
            w.mandates["M-PASS-L-C2-A3-XSEA"].active = True
            w.mandates["M-PASS-L-C1-A2-XSEA"].active = True
            if "M-A1-COALCAP" in w.mandates:
                w.mandates["M-A1-COALCAP"].active = False
            event_log.append(f"T{t}: 外交解封！恢复全部跨境铁路与海运通行权，解除 A1 煤炭限价")

    def combat_hook(w: WorldState, ledger: ConservationLedger) -> None:
        if w.tick == 9:
            a_forces = [fid for fid, f in w.military_forces.items() if f.country_id == "A" and f.headcount > 5.0]
            b_forces = [fid for fid, f in w.military_forces.items() if f.country_id == "B" and f.headcount > 5.0]
            k_tot, d_tot = 0.0, 0.0
            if a_forces:
                k, d = op_apply_combat_casualties(w, ledger, a_forces[0], killed=6.0, disabled=4.0, pension_per_disabled=0.35)
                k_tot += k
                d_tot += d
            if b_forces:
                k, d = op_apply_combat_casualties(w, ledger, b_forces[0], killed=9.0, disabled=5.0, pension_per_disabled=0.25)
                k_tot += k
                d_tot += d
            event_log.append(f"T{w.tick}: 边境冲突战损结算：阵亡 {k_tot:.1f} 人、重伤致残退伍 {d_tot:.1f} 人（转入抚养桶并挂国家抚恤）")

    return pre_tick_hook, combat_hook, event_log
