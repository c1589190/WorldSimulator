// Unified 1936-01-01 default scenario calibration across all integrated countries (GB, US, FR, DE, BE, NL, LU).
// Each zone row specifies its share of national population, farm share, and historical output shares:
// output = [coal, iron, steel, grain, crude].
export const zoneCalibration = {
  GB: [
    { id: "GB-SOUTH", name: "英格兰南部与伦敦", anchor: 12038, people: 0.48, farm: 0.09, output: [0.06, 0.12, 0.15, 0.65, 0] },
    { id: "GB-INDUSTRY", name: "英格兰中北部与威尔士工矿区", anchor: 11264, people: 0.41, farm: 0.06, output: [0.78, 0.73, 0.72, 0.28, 0] },
    { id: "GB-NORTH", name: "苏格兰与北爱尔兰", anchor: 19394, people: 0.11, farm: 0.16, output: [0.16, 0.15, 0.13, 0.07, 0] },
  ],
  US: [
    { id: "US-EAST", name: "大西洋沿岸与中阿巴拉契亚", anchor: 19343, people: 0.30, farm: 0.08, output: [0.49, 0.42, 0.47, 0.05, 0.04] },
    { id: "US-MIDWEST", name: "五大湖与大平原", anchor: null, people: 0.36, farm: 0.27, output: [0.26, 0.54, 0.47, 0.73, 0.14] },
    { id: "US-SOUTH", name: "南部与墨西哥湾沿岸", anchor: null, people: 0.24, farm: 0.34, output: [0.23, 0.03, 0.05, 0.07, 0.52] },
    { id: "US-WEST", name: "落基山脉与太平洋沿岸", anchor: null, people: 0.10, farm: 0.19, output: [0.02, 0.01, 0.01, 0.15, 0.30] },
  ],
  FR: [
    { id: "FR-NORTH", name: "巴黎盆地与大西洋北岸", anchor: 19865, people: 0.42, farm: 0.24, output: [0.10, 0.11, 0.15, 0.54, 0.13] },
    { id: "FR-INDUSTRY", name: "法国北部矿区与阿尔萨斯-洛林", anchor: 13059, people: 0.19, farm: 0.19, output: [0.68, 0.75, 0.69, 0.22, 0.12] },
    { id: "FR-SOUTH", name: "法国中南部与科西嘉", anchor: 8560, people: 0.39, farm: 0.37, output: [0.22, 0.14, 0.16, 0.24, 0.75] },
  ],
  DE: [
    { id: "DE-NORTH", name: "德国北部、柏林与东普鲁士", anchor: 6184, people: 0.44, farm: 0.26, output: [0.24, 0.16, 0.17, 0.57, 0.67] },
    { id: "DE-WEST", name: "莱茵、鲁尔与萨尔", anchor: 5650, people: 0.36, farm: 0.12, output: [0.72, 0.78, 0.76, 0.25, 0.28] },
    { id: "DE-SOUTH", name: "德国中南部", anchor: 3476, people: 0.20, farm: 0.33, output: [0.04, 0.06, 0.07, 0.18, 0.05] },
  ],
  BE: [
    { id: "BE-CENTRAL", name: "布鲁塞尔—安特卫普", anchor: 12389, people: 0.62, farm: 0.20, output: [0.0, 0.0, 0.0, 0.72, 0] },
    { id: "BE-WALLONIA", name: "瓦隆煤钢区", anchor: 5375, people: 0.38, farm: 0.12, output: [1.0, 1.0, 1.0, 0.28, 0] },
  ],
  NL: [
    { id: "NL-PORT", name: "荷兰西部和港口腹地", anchor: 11886, people: 0.77, farm: 0.18, output: [0.0, 1.0, 0.0, 0.75, 0] },
    { id: "NL-LIMBURG", name: "南荷兰工业与林堡矿区", anchor: 12256, people: 0.23, farm: 0.16, output: [1.0, 0.0, 0.0, 0.25, 0] },
  ],
  LU: [
    { id: "LU-MINETTE", name: "卢森堡米内特矿钢区", anchor: 12895, people: 1.0, farm: 0.18, output: [0.0, 1.0, 1.0, 1.0, 0] },
  ],
};

export const capitals = {
  GB: 12038,
  US: 19352,
  FR: 19865,
  DE: 6184,
  BE: 12389,
  NL: 11729,
  LU: 12895,
};

export const hubs = {
  GB: "GB-INDUSTRY",
  US: "US-EAST",
  FR: "FR-NORTH",
  DE: "DE-NORTH",
  BE: "BE-CENTRAL",
  NL: "NL-PORT",
  LU: "LU-MINETTE",
};

export const ports = {
  GB: 11264,
  US: 19343,
  FR: 13346,
  DE: 18767,
  BE: 12389,
  NL: 11886,
  LU: 12895,
};

export const currencyNames = {
  GBP: "英镑",
  USD: "美元",
  FRF: "法国法郎",
  RM: "帝国马克",
  BEF: "比利时法郎",
  NLG: "荷兰盾",
  LUF: "卢森堡法郎",
};

export const historicalGoods = ["coal", "iron", "steel", "grain", "crude"];
export const goods = {
  grain: { name: "小麦", unit: "千吨", base: 22, tier: "L1", labor: 1150 },
  coal: { name: "煤炭", unit: "千吨", base: 4, tier: "L2", labor: 18 },
  iron: { name: "生铁", unit: "千吨", base: 16, tier: "industrial", inputs: { coal: 1.4 }, labor: 50 },
  steel: { name: "粗钢", unit: "千吨", base: 38, tier: "industrial", inputs: { coal: 0.8, iron: 0.55 }, labor: 110 },
  crude: { name: "原油", unit: "千吨", base: 8, tier: "industrial", labor: 14 },
  fuel: { name: "成品油折算品", unit: "千吨", base: 17, tier: "L2", inputs: { crude: 1.12 }, labor: 60 },
  manufactures: { name: "民用制成品篮子", unit: "千吨等效", base: 66, tier: "L2", inputs: { steel: 0.42, coal: 2.2 }, labor: 650 },
  services: { name: "民用服务篮子", unit: "千人季度服务", base: 35, tier: "L2", inputs: { coal: 0.65 }, labor: 420 },
};

export const strata = {
  farmers: { name: "自营农业住户", residence: "rural", cash: 75, grain: 0.025, coal: 0.085, manufactures: 0.065, fuel: 0.012, services: 0.300 },
  workers: { name: "工矿工资住户", residence: "urban", cash: 65, grain: 0.025, coal: 0.115, manufactures: 0.090, fuel: 0.018, services: 0.380 },
  service: { name: "商贸与服务工资住户", residence: "urban", cash: 85, grain: 0.025, coal: 0.110, manufactures: 0.110, fuel: 0.022, services: 0.440 },
  owners: { name: "经营与资产持有住户", residence: "mixed", cash: 420, grain: 0.026, coal: 0.160, manufactures: 0.220, fuel: 0.045, services: 0.800 },
};

// Institutional political-economy regime calibration for WorldState.state_economy (1936-01-01).
export const stateEconomyCalibration = {
  GB: {
    corporate_profit_tax: 0.06,
    wealth_tax_rate: 0.0005,
    policy_rate: 0.004,
    min_reserve_ratio: 0.10,
    discount_window_enabled: true,
    lolr_collateral_haircut: 0.15,
    deposit_insurance: false,
    monetization_share: 0,
    fx_regime: "floating",
    collective_bargaining_weight: 0.25,
    ban_portfolio_exchange: false,
    social_transfer: false,
    rearmament_procurement: false,
  },
  US: {
    corporate_profit_tax: 0.07,
    wealth_tax_rate: 0.0008,
    policy_rate: 0.003,
    min_reserve_ratio: 0.10,
    discount_window_enabled: true,
    lolr_collateral_haircut: 0.15,
    deposit_insurance: true,
    monetization_share: 0,
    fx_regime: "floating",
    collective_bargaining_weight: 0.35,
    ban_portfolio_exchange: false,
    social_transfer: true,
    rearmament_procurement: false,
  },
  FR: {
    corporate_profit_tax: 0.07,
    wealth_tax_rate: 0.001,
    policy_rate: 0.006,
    min_reserve_ratio: 0.10,
    discount_window_enabled: true,
    lolr_collateral_haircut: 0.15,
    deposit_insurance: false,
    monetization_share: 0,
    fx_regime: "fixed",
    collective_bargaining_weight: 0.30,
    ban_portfolio_exchange: false,
    social_transfer: true,
    rearmament_procurement: false,
  },
  DE: {
    corporate_profit_tax: 0.08,
    wealth_tax_rate: 0.0006,
    policy_rate: 0.005,
    min_reserve_ratio: 0.10,
    discount_window_enabled: true,
    lolr_collateral_haircut: 0.20,
    deposit_insurance: false,
    monetization_share: 0.25,
    fx_regime: "fixed",
    collective_bargaining_weight: 0.0,
    ban_portfolio_exchange: true,
    social_transfer: false,
    rearmament_procurement: true,
  },
  BE: {
    corporate_profit_tax: 0.06,
    wealth_tax_rate: 0.0005,
    policy_rate: 0.004,
    min_reserve_ratio: 0.10,
    discount_window_enabled: true,
    lolr_collateral_haircut: 0.15,
    deposit_insurance: false,
    monetization_share: 0,
    fx_regime: "floating",
    collective_bargaining_weight: 0.35,
    ban_portfolio_exchange: false,
    social_transfer: true,
    rearmament_procurement: false,
  },
  NL: {
    corporate_profit_tax: 0.06,
    wealth_tax_rate: 0.0005,
    policy_rate: 0.005,
    min_reserve_ratio: 0.10,
    discount_window_enabled: true,
    lolr_collateral_haircut: 0.15,
    deposit_insurance: false,
    monetization_share: 0,
    fx_regime: "fixed",
    collective_bargaining_weight: 0.25,
    ban_portfolio_exchange: false,
    social_transfer: false,
    rearmament_procurement: false,
  },
  LU: {
    corporate_profit_tax: 0.05,
    wealth_tax_rate: 0.0003,
    policy_rate: 0.004,
    min_reserve_ratio: 0.10,
    discount_window_enabled: true,
    lolr_collateral_haircut: 0.15,
    deposit_insurance: false,
    monetization_share: 0,
    fx_regime: "fixed",
    collective_bargaining_weight: 0.20,
    ban_portfolio_exchange: false,
    social_transfer: false,
    rearmament_procurement: false,
  },
};
