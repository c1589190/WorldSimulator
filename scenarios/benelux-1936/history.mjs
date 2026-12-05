export const coverage = "1936-01-01 欧陆本土，荷属海外占位州另计";
export const history = {
  BE: {
    tag: "BEL", name: "比利时", sovereign: "利奥波德三世", premier: "保罗·范泽兰", capital: 12389,
    population: 8299940, provinceCount: 83, serviceCount: 60000, serviceBasis: "参照国联本土常备军口径作粗估",
    zones: [
      { id: "BE-CENTRAL", name: "布鲁塞尔—安特卫普", anchor: 12389, share: 62, stateIds: null },
      { id: "BE-WALLONIA", name: "瓦隆煤钢区", anchor: 5375, share: 38, stateIds: [480, 482, 485, 487, 500, 2368, 2369, 2370] },
    ],
    // Commodity quantities in thousands of metric tonnes per year.
    industries: [
      ["BE-CENTRAL", "grain", 1800, "估算的粮食篮子"],
      ["BE-WALLONIA", "coal", 26500, "1935 英国矿务统计"],
      ["BE-WALLONIA", "iron", 164.52, "1935 Statbel 铁矿石"],
      ["BE-WALLONIA", "steel", 2965, "1935 Statbel 钢产量"],
    ],
  },
  NL: {
    tag: "HOL", name: "荷兰", sovereign: "威廉明娜", premier: "亨德里克斯·科莱恩", capital: 11729,
    serviceCount: 6033, serviceBasis: "国联本土常勤人员年均数的开局代理值", population: 8474506, provinceCount: 109,
    zones: [
      { id: "NL-PORT", name: "荷兰西部和港口腹地", anchor: 11886, share: 77, stateIds: null },
      { id: "NL-LIMBURG", name: "南荷兰工业与林堡矿区", anchor: 12256, share: 23, stateIds: [432, 479, 2344, 2713, 2717, 2845, 2875] },
    ],
    industries: [
      ["NL-PORT", "grain", 1850, "估算的粮食篮子"],
      ["NL-LIMBURG", "coal", 11878, "1935 CBS 煤炭"],
    ],
  },
  LU: {
    tag: "LUX", name: "卢森堡", sovereign: "夏洛特", premier: "约瑟夫·贝希", capital: 12895,
    serviceCount: 176, serviceBasis: "国联 1937 年志愿连员额的邻年代理值", population: 296913, provinceCount: 6,
    zones: [{ id: "LU-MINETTE", name: "卢森堡米内特矿钢区", anchor: 12895, share: 100, stateIds: null }],
    industries: [
      ["LU-MINETTE", "grain", 64, "估算的粮食篮子"],
      ["LU-MINETTE", "iron", 3133.808, "卢森堡灰皮书 1935 铁矿石"],
      ["LU-MINETTE", "steel", 1836.836, "卢森堡灰皮书 1935 钢产量"],
    ],
  },
};

export const sources = {
  borders: "https://icr.ethz.ch/data/cshapes/",
  population: "https://api.parliament.uk/historic-hansard/commons/1937/jun/23/european-countries-population-statistics",
  luxCensus: "https://statistiques.public.lu/dam-assets/recensement/rp21-02-23-en.pdf#page=2",
  belgianCoal: "https://api.parliament.uk/historic-hansard/commons/1937/jul/05/coal-production-europe-and-america",
  belgianIron: "https://doc.statbel.fgov.be/publications/S000.A4/S000.A4N_Stat_jaar_1937_059.pdf#page=94",
  steel: "https://doc.statbel.fgov.be/publications/S000.A4/S000.A4F_Ann_stat_1938_060.pdf#page=166",
  dutchCoal: "https://www.cbs.nl/nl-nl/longread/diversen/2025/tijdlijn-steenkoolwinning?onepage=true",
  luxSteel: "https://www.ibiblio.org/hyperwar/UN/Luxembourg/GreyBook/fn.html",
  governmentBE: "https://www.commissionroyalehistoire.be/belelite/fr/gov/govid/fed/vanzeelandi",
  governmentNL: "https://parlement.com/kabinet-colijn-iii-1935-1937",
  governmentLU: "https://sip.gouvernement.lu/dam-assets/publications/brochure-livre/minist-etat/sip/livre/gouvernements_depuis_1848_-_version_2011/Gouvernements_depuis_1848-version_2011.pdf#page=94",
  serviceBE: "https://deriv.nls.uk/dcn23/1945/6814/194568142.23.pdf#page=65",
  serviceNL: "https://deriv.nls.uk/dcn23/1952/8738/195287389.23.pdf#page=614",
  serviceLU: "https://deriv.nls.uk/dcn23/1952/8738/195287389.23.pdf#page=595",
};
