// Each row gives its share of national population and of each historical output series.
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
    { id: "US-WEST", name: "落基山脉与太平洋沿岸", anchor: null, people: 0.10, farm: 0.19, output: [0.02, 0.01, 0.01, 0.15, 0.3] },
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
};
export const capitals = { GB: 12038, US: 19352, FR: 19865, DE: 6184 };
export const hubs = { GB: "GB-INDUSTRY", US: "US-EAST", FR: "FR-NORTH", DE: "DE-NORTH" };
export const ports = { GB: 11264, US: 19343, FR: 13346, DE: 18767 };

export const historicalGoods = ["coal", "iron", "steel", "grain", "crude"];
export const goods = {
  grain: { name: "小麦", unit: "千吨", base: 22, tier: "L1", labor: 300 },
  coal: { name: "煤炭", unit: "千吨", base: 4, tier: "L2", labor: 18 },
  iron: { name: "生铁", unit: "千吨", base: 16, tier: "industrial", inputs: { coal: 1.4 }, labor: 50 },
  steel: { name: "粗钢", unit: "千吨", base: 38, tier: "industrial", inputs: { coal: 0.8, iron: 0.55 }, labor: 110 },
  crude: { name: "原油", unit: "千吨", base: 8, tier: "industrial", labor: 14 },
  fuel: { name: "成品油折算品", unit: "千吨", base: 17, tier: "L2", inputs: { crude: 1.12 }, labor: 22 },
  manufactures: { name: "民用制成品篮子", unit: "千吨等效", base: 66, tier: "L2", inputs: { coal: 0.1, steel: 0.42 }, labor: 650 },
  services: { name: "民用服务篮子", unit: "千人季度服务", base: 35, tier: "L2", inputs: {}, labor: 120 },
};
export const strata = {
  farmers: { name: "自营农业住户", residence: "rural", cash: 24, grain: 0.031, coal: 0.023, manufactures: 0.0023, fuel: 0.002 },
  workers: { name: "工矿工资住户", residence: "urban", cash: 18, grain: 0.031, coal: 0.035, manufactures: 0.0032, fuel: 0.006 },
  service: { name: "商贸与服务工资住户", residence: "urban", cash: 28, grain: 0.031, coal: 0.030, manufactures: 0.0045, fuel: 0.008 },
  owners: { name: "经营与资产持有住户", residence: "mixed", cash: 160, grain: 0.033, coal: 0.050, manufactures: 0.0095, fuel: 0.017 },
};
