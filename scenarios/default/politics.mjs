import { applyGovernmentChange } from "@worldsim/core";
import previousBelgianRoll from "./be-seats-1932.json" with { type: "json" };
import belgianElection1936 from "./be-election-1936.json" with { type: "json" };

const politicalDesign = {
  GB: {
    system: "联合王国君主立宪政府", executive: "国民政府内阁", legislature: "联合王国议会",
    head: "国王", premier: "首相", party: "Conservative", capacity: 615, upper: { name: "上议院" },
    finance: "财政大臣", foreign: "外交大臣",
    local: [["GB-INDUSTRY", "liverpool", "利物浦市政府"], ["GB-NORTH", "glasgow", "格拉斯哥市政府"]],
  },
  US: {
    system: "美利坚合众国联邦政府", executive: "联邦行政部门", legislature: "国会",
    head: "总统", party: "Democratic", capacity: 435, upper: { name: "联邦参议院", capacity: 96 },
    finance: "财政部长", foreign: "国务卿",
    local: [["US-EAST", "new-york", "纽约州政府", "纽约市政府"]],
  },
  FR: {
    system: "法兰西第三共和国", executive: "部长会议", legislature: "国民议会",
    head: "共和国总统", premier: "部长会议主席", party: "cabinet", capacity: 615, upper: { name: "参议院", capacity: 314 },
    finance: "财政部长", foreign: "外交部长",
    local: [["FR-INDUSTRY", "lille", "里尔市政府"], ["FR-SOUTH", "marseille", "马赛市政府"]],
  },
  DE: {
    system: "德意志国", executive: "帝国政府", legislature: "帝国国会",
    head: "元首兼总理", party: "NSDAP", capacity: 661,
    finance: "财政部长", foreign: "外交部长", local: [],
  },
  BE: {
    system: "比利时王国君主立宪政府", executive: "比利时王国政府内阁", legislature: "比利时议会",
    head: "国王", premier: "首相", party: "catholic", capacity: 202, upper: { name: "参议院", capacity: 167 },
    finance: "财政部长", foreign: "外交与对外贸易部长", defence: "国防部长", economy: "经济事务部长",
    local: [["BE-CENTRAL", "antwerp", "安特卫普市政府"], ["BE-WALLONIA", "liege", "列日市政府"]],
  },
  NL: {
    system: "荷兰王国君主立宪政府", executive: "荷兰王国政府内阁", legislature: "荷兰国会",
    head: "女王", premier: "首相", party: "arp", capacity: 100, upper: { name: "第一院", capacity: 50 },
    finance: "财政部长", foreign: "外交部长", defence: "国防部长", economy: "经济事务部长", colonies: "殖民事务部长",
    local: [["NL-PORT", "amsterdam", "阿姆斯特丹市政府"], ["NL-PORT", "rotterdam", "鹿特丹市政府"]],
  },
  LU: {
    system: "卢森堡大公国君主立宪政府", executive: "卢森堡大公国政府", legislature: "卢森堡众议院",
    head: "女大公", premier: "政府主席", party: "right", capacity: 54,
    finance: "财政、社会保障与劳动大臣", foreign: "外交、教育与农业大臣", interior: "司法与内政大臣", economy: "公共工程与商工大臣",
    council: "国务委员会",
    local: [["LU-MINETTE", "luxembourg-city", "卢森堡市政府"], ["LU-MINETTE", "esch", "阿尔泽特河畔埃施市政府"]],
  },
  IT: {
    system: "意大利王国法西斯法团政府", executive: "部长会议", legislature: "意大利议会",
    head: "国王", premier: "政府首脑兼首相", party: "PNF", capacity: 400,
    finance: "财政大臣", foreign: "外交大臣", local: [],
  },
  SU: {
    system: "苏维埃社会主义共和国联盟", executive: "人民委员会", legislature: "苏联中央执行委员会",
    head: "中央执行委员会主席", premier: "人民委员会主席", party: "VKP_b", capacity: 600,
    finance: "财政人民委员", foreign: "外交人民委员", local: [],
  },
  PL: {
    system: "波兰第二共和国政府", executive: "部长会议", legislature: "波兰国民议会",
    head: "共和国总统", premier: "部长会议主席", party: "Sanacja", capacity: 208, upper: { name: "参议院", capacity: 96 },
    finance: "财政部长", foreign: "外交部长", local: [],
  },
  CS: {
    system: "捷克斯洛伐克第一共和国", executive: "联合内阁", legislature: "国民议会",
    head: "共和国总统", premier: "总理", party: "Agrarian", capacity: 300, upper: { name: "参议院", capacity: 150 },
    finance: "财政部长", foreign: "外交部长", local: [],
  },
  ES: {
    system: "西班牙第二共和国政府", executive: "部长会议", legislature: "共和国议会",
    head: "共和国总统", premier: "部长会议主席", party: "CEDA", capacity: 473,
    finance: "财政部长", foreign: "国务与外交部长", local: [],
  },
  AT: {
    system: "奥地利联邦国", executive: "联邦政府", legislature: "联邦议会",
    head: "联邦总统", premier: "联邦总理", party: "VF", capacity: 59,
    finance: "财政部长", foreign: "外交部长", local: [],
  },
  HU: {
    system: "匈牙利王国摄政政府", executive: "王国政府内阁", legislature: "国民议会",
    head: "摄政王", premier: "首相", party: "NEP", capacity: 245,
    finance: "财政部长", foreign: "外交部长", local: [],
  },
  RO: {
    system: "罗马尼亚王国政府", executive: "部长会议", legislature: "罗马尼亚议会",
    head: "国王", premier: "部长会议主席", party: "PNL", capacity: 387,
    finance: "财政部长", foreign: "外交部长", local: [],
  },
  SE: {
    system: "瑞典王国君主立宪政府", executive: "王国政府内阁", legislature: "瑞典国会",
    head: "国王", premier: "首相", party: "SAP", capacity: 230, upper: { name: "国会第一院", capacity: 150 },
    finance: "财政大臣", foreign: "外交大臣", local: [],
  },
};

const executiveObjectives = {
  GB: "代表联合王国国民政府内阁统筹财政、英镑汇率稳定与帝国贸易关税，保障粮食进口与工业就业。",
  US: "代表美国联邦政府推动新政财政扩张、降低结构性失业、维持美元与国内工业及农业均衡。",
  FR: "代表法兰西第三共和国应对金本位通缩与财政赤字压力，权衡法郎稳定、社会福利与国防采购。",
  DE: "代表德意志国政府在外汇管制与固定汇率框架下推进重工业就业、原料安全与再武装财政平衡。",
  BE: "代表比利时王国政府维护安特卫普外贸走廊与瓦隆重工出口，兼顾比卢经济同盟与物价稳定。",
  NL: "代表荷兰王国政府维持荷兰盾稳健与鹿特丹转口贸易，保障粮食供应及国内就业。",
  LU: "代表卢森堡大公国政府保障鲁尔/法比煤炭进口，维护米内特钢铁生产与比卢平价货币稳定。",
  IT: "代表意大利王国政府在进口能源受限下保障粮食与工业原料供应，维持里拉平价及重工运转。",
  SU: "代表苏联人民委员会统筹欧洲核心区五年计划工业与农业生产、军事后勤及能源出口平衡。",
  PL: "代表波兰政府推进工业建设并管理西里西亚煤炭出口，防范外汇流失与物价动荡。",
  CS: "代表捷克斯洛伐克联合内阁兼顾波希米亚工业出口与国防采购，维护克朗稳定与多党议会财政。",
  ES: "代表西班牙第二共和国缓解社会分化与失业问题，稳定比塞塔汇率并保护国内工商农业生产。",
  AT: "代表奥地利联邦政府维系多瑙河与阿尔卑斯贸易通道，控制赤字并降低失业率。",
  HU: "代表匈牙利王国政府依托蒂萨平原粮食出口换取工业品与能源，保持帕戈与财政稳定。",
  RO: "代表罗马尼亚王国政府发挥普洛耶什蒂原油与农业出口优势，改善民生并推进国内工业发展。",
  SE: "代表瑞典社民党政府依靠基律纳铁矿与钢材出口推行充分就业与稳健福利财政。",
};

const labels = {
  Conservative: "保守党", Labour: "工党", "Liberal National": "国家自由党",
  Democratic: "民主党", Republican: "共和党", Progressive: "进步党", "Farmer-Labor": "农工党",
  Radical: "激进党", SFIO: "工人国际法国支部", Communist: "法国共产党",
  NSDAP: "纳粹党", nonparty_guests: "无党籍国会来宾",
  // Belgium
  social: "比利时工人党", catholic: "天主教党", liberal: "自由党", rex: "雷克斯党",
  vnv: "弗拉芒民族联盟", communist: "共产党", "christian-democrats": "基督教民主派",
  // Netherlands
  rksp: "罗马天主教国家党", sdap: "社会民主工党", arp: "反革命党", chu: "基督教历史联盟",
  vdb: "自由民主联盟", cpn: "荷兰共产党", sgp: "改革宗政治党", cdu: "基督教民主联盟",
  hgsp: "荷兰改革宗国家党", nbt: "农民及园艺者联盟", rsp: "革命社会主义党", rkvp: "罗马天主教人民党", vnh: "国家复兴联盟",
  // Luxembourg
  right: "右翼党", workers: "工人党", east: "东部独立党", independents: "独立议员",
  farmers: "农民与中产阶级党", north: "北部进步民主党",
  other: "其余席位（未细分）",
  PNF: "国家法西斯党", VKP_b: "联共（布）", Sanacja: "萨纳齐亚阵营",
  Agrarian: "捷克斯洛伐克农民党", SdP: "苏台德德意志党", CSDSD: "捷克社会民主党", KSC: "捷克斯洛伐克共产党",
  CSNS: "捷克民族社会党", CSL: "捷克人民党", HSLS: "斯洛伐克人民党",
  CEDA: "西班牙自治右翼联盟", PSOE: "西班牙工人社会党",
  VF: "祖国阵线", NEP: "民族统一党", FKGP: "独立小农党", MSZDP: "匈牙利社会民主党",
  PNL: "国家自由党（罗）", PNT: "国家农民党",
  SAP: "瑞典社会民主工党", AVF: "保守党右翼", BF: "瑞典农民联盟", FP: "瑞典人民党",
};

export const gmManagedCountries = new Set(["BE", "NL", "LU", "HU", "RO", "SE"]);

function partyLabel(countryId, party) {
  if (countryId === "ES" && party === "Agrarian") return "西班牙农民党";
  if (countryId === "ES" && party === "Radical") return "西班牙激进共和党";
  return labels[party] ?? party;
}

function partySlug(party) {
  return party.replace(/\s+/gu, "_");
}

const operationalParties = new Set([
  "Conservative", "Labour", "Liberal National",
  "Democratic", "Republican",
  "Radical", "SFIO", "Communist",
  "NSDAP",
  "catholic", "social", "liberal",
  "arp", "rksp", "chu", "vdb", "sdap",
  "right", "workers",
  "PNF", "VKP_b", "Sanacja",
  "Agrarian", "SdP", "CSDSD", "KSC",
  "CEDA", "PSOE", "VF", "NEP", "FKGP", "PNL", "PNT",
  "SAP", "AVF", "BF", "FP",
]);

const permissions = ["propose", "amend", "sign"];

function belgianOpeningElection(chamberId) {
  const seatRows = [];
  const districts = belgianElection1936.districts.map((district, index) => {
    const id = "BE/district/" + String(index + 1).padStart(2, "0");
    const seats = [];
    for (const [list, , quantity] of district.lists) {
      for (let number = 1; number <= quantity; number++) {
        const seat = id + "/" + String(seats.length + 1).padStart(2, "0");
        seats.push(seat);
        seatRows.push({ id: seat, chamber: chamberId, district: id });
      }
    }
    return { id, name: district.name, seats, electorate: district.eligible };
  });
  const openingTerms = districts.flatMap(district => {
    let number = 0;
    return Object.entries(previousBelgianRoll.districts[district.name]).flatMap(([list, quantity]) => Array.from({ length: quantity }, () => {
      const index = number++;
      const current = district.seats[index];
      const seat = current ?? district.id + "/retired-" + (index + 1);
      const retirement = current ? {} : { until: "1936-06-02" };
      if (!current) seatRows.push({ id: seat, chamber: chamberId, district: district.id, ...retirement });
      return {
        id: "1932/" + seat, seat, person: "unknown-member/1932/" + seat, caucus: chamberId + "/" + list,
        from: "1932-12-01", origin: "elected", source: previousBelgianRoll.source, ...retirement,
      };
    }));
  });
  const official = Object.fromEntries(belgianElection1936.official.lists.map(([list, votes, seats]) => [list, { votes, seats }]));
  return {
    seats: seatRows,
    terms: openingTerms,
    partyKeys: Object.keys(official),
    announce: {
      kind: "announce",
      election: {
        id: "BE/election-1936", jurisdiction: "BE", title: "1936 年比利时众议院选举",
        target: { kind: "chamber", id: chamberId }, election_day: "1936-05-24", nominations_close: "1936-05-24",
        takes_office: "1936-06-02", rule: { id: "BE-1936-IBZ-archived", kind: "list", tie: "manual" },
        coverage: "results_only", districts, candidates: [], groups: [], signals: [], ballots: [],
        national_total: belgianElection1936.official.seats, official_lists: official,
      },
    },
  };
}

export function openPolitics(world, date, country, fiscalCountry, profiles) {
  const treasury = typeof fiscalCountry === "string" ? fiscalCountry : fiscalCountry.treasury;
  const execMandates = typeof fiscalCountry === "string" ? [] : (fiscalCountry.mandates ?? []);
  const spec = politicalDesign[country.id];
  const gmManaged = gmManagedCountries.has(country.id);
  const government = country.government;
  const id = suffix => country.id + "/" + suffix;
  const historical = { status: "verified", source: government.source };
  const estimated = { status: "estimated", source: "剧本权力范围，历史开局结构参照 " + government.source };
  const operations = [];
  const jurisdiction = { id: country.id, name: country.name, country: country.id, parent: null, treasury };
  const jurisdictions = [jurisdiction];
  const actors = [];
  const grants = [];
  const chambers = [];
  const seats = [];
  const caucuses = [];
  const terms = [];
  const extraPolitical = [];

  function node(key, name, kind, parent, evidence = historical, capacity, access) {
    operations.push({
      kind: "put_node",
      node: {
        id: id(key), name, kind, parent: parent ? id(parent) : null,
        lawful: true, operational: true, evidence,
        ...(capacity ? { seats: capacity } : {}),
        ...(access ? { access } : {}),
      },
    });
  }
  function addActor(actor, objective) {
    actors.push(actor);
    if (actor.mode === "ai_agent") profiles["actor:" + actor.id] = { role: country.name + " · " + actor.name, objective };
  }
  function power(key, nodeKey, role, subject, evidence = historical) {
    operations.push({ kind: "put_power", power: { id: id(key), node: id(nodeKey), role, subject, evidence } });
  }

  node("state", spec.system, "institution", null);
  node("executive", spec.executive, "body", "state");
  node("legislature", spec.legislature, "body", "state");
  node("local", country.id === "US" ? "州和市政府" : "地方行政", "body", "state", estimated);
  node("defense", "国防与军务机关", "body", "executive", estimated);
  if (spec.upper) node("upper", spec.upper.name, "body", "legislature", historical, spec.upper.capacity);
  if (spec.council) {
    node("council", spec.council, "body", "state", {
      status: "verified",
      source: government.council_of_state?.source ?? government.source,
    });
  }

  const officials = [
    ["head", spec.head, government.head_of_state, "state"],
    ...(spec.premier ? [["premier", spec.premier, government.head_of_government, "executive"]] : []),
    ["finance", spec.finance, government.finance_minister, "executive"],
    ["foreign", spec.foreign, government.foreign_minister, "executive"],
    ...(spec.defence && government.defence_minister ? [["defence", spec.defence, government.defence_minister, "executive"]] : []),
    ...(spec.economy && government.economy_minister ? [["economy", spec.economy, government.economy_minister, "executive"]] : []),
    ...(spec.interior && government.interior_minister ? [["interior", spec.interior, government.interior_minister, "executive"]] : []),
    ...(spec.colonies && government.colonies_minister ? [["colonies", spec.colonies, government.colonies_minister, "executive"]] : []),
  ];
  const execKey = spec.premier ? "premier" : "head";
  for (const force of Object.values(world.military_forces).filter(f => f.country_id === country.id)) {
    operations.push({kind:"put_power",power:{id:id("command/"+force.id),node:id(execKey),role:"command",
      subject:force.id,formation:{node_id:"root"},evidence:{status:"estimated",source:"剧本假设，行政首脑代行本国区域编组总指挥权"}}});
  }
  const execActorIds = Object.values(world.actors)
    .filter(actor => actor.country_id === country.id && !(actor.actor_type === "organization" && actor.org_kind === "fx_reserve"))
    .map(actor => actor.id)
    .sort();
  const people = new Map();
  for (const [key, title, name, parent] of officials) {
    const access = key === execKey ? {
      actor_ids: execActorIds,
      mandate_ids: execMandates,
      query_views: ["accounts", "forces", "logistics", "mandates", "intel", "sna", "map", "capacity"],
      mode: gmManaged ? "rule" : "ai_agent",
    } : undefined;
    node(key, title, "office", parent, historical, undefined, access);
    if (key === execKey && !gmManaged) {
      profiles[`government:${country.id}/${id(execKey)}`] = {
        role: `${country.name} · ${title}（${name}）`,
        objective: executiveObjectives[country.id] ?? "代表本国行政内阁制定经济、财税、货币与贸易政策。",
      };
    }
    if (!people.has(name)) {
      const person = { id: id("person/" + key), name, evidence: historical };
      people.set(name, person.id);
      operations.push({ kind: "put_person", person });
    }
    const acting = country.id === "NL" && key === "defence";
    const appointment = {
      id: id("appointment/" + key), office: id(key), person: people.get(name),
      kind: acting ? "acting" : "incumbent", from: date,
      ...(acting ? { until: "1937-06-24", powers: ["propose", "execute", "vote"] } : {}),
      evidence: historical,
    };
    operations.push({ kind: "assign", appointment });
    if (parent === "executive") {
      operations.push({
        kind: "put_relation",
        relation: { id: id(key + "-cabinet"), type: "member", from: id(key), to: id("executive"), evidence: historical },
      });
    }
    if (key !== "head" || !spec.premier) {
      const officeParty =
        country.id === "BE" && (key === "finance" || key === "defence") ? "liberal" :
        country.id === "NL" && key === "finance" ? "vdb" :
        country.id === "NL" && key === "economy" ? "rksp" :
        spec.party;
      const grant = {
        id: id("grant/" + key), actor: id(officeParty),
        jurisdiction: country.id, target: { kind: "office", id: id(key), appointment: appointment.id },
        permissions, from: date, source: estimated.source,
      };
      if (country.id === "BE" && key === "premier") {
        grant.required = ["BE/catholic", "BE/social", "BE/liberal"];
        grant.consents = ["BE/catholic", "BE/social", "BE/liberal"];
      }
      grants.push(grant);
    }
  }

  // Register lower chamber node before constitutional procedures that reference it
  const primary = government.parliament;
  node("lower", primary.chamber, "body", "legislature", { status: "verified", source: primary.source }, spec.capacity);

  // Constitutional procedures per country (preserving Benelux special rules + general budget/tax legislation for all countries)
  const proposerKey = spec.premier ? "premier" : "head";
  power("budget-propose", proposerKey, "propose", "fiscal-legislation", estimated);
  power("budget-vote", "lower", "vote", "fiscal-legislation", estimated);
  operations.push({
    kind: "put_procedure",
    procedure: {
      id: id("fiscal-legislation"), subject: "fiscal-legislation", evidence: estimated,
      steps: [{ id: "chamber-vote", role: "vote", body: id("lower"), quorum: 1, threshold: 1 }],
    },
  });
  if (country.id === "BE") {
    power("premier-cabinet-propose", "premier", "propose", "cabinet-change", historical);
    power("sovereign-cabinet-approve", "head", "approve", "cabinet-change", historical);
    power("premier-cabinet-countersign", "premier", "countersign", "cabinet-change", historical);
    operations.push({
      kind: "put_procedure",
      procedure: {
        id: id("cabinet-formation"), subject: "cabinet-change", evidence: historical,
        steps: [
          { id: "appointment", role: "approve", body: id("head"), quorum: 1, threshold: 1 },
          { id: "countersign", role: "countersign", body: id("premier"), quorum: 1, threshold: 1, independent_of: ["appointment"] },
        ],
      },
    });
  } else if (country.id === "NL") {
    power("premier-agenda", "premier", "propose", "cabinet-agenda", historical);
    power("cabinet-vote", "executive", "vote", "cabinet-agenda", historical);
    operations.push({
      kind: "put_procedure",
      procedure: {
        id: id("cabinet-agenda"), subject: "cabinet-agenda", evidence: historical,
        steps: [{ id: "cabinet-vote", role: "vote", body: id("executive"), quorum: 2, threshold: 2, distinct_people: true }],
      },
    });
  } else if (country.id === "LU") {
    const councilEvidence = { status: "verified", source: government.council_of_state?.source ?? government.source };
    power("premier-bill", "premier", "propose", "bill", historical);
    power("chamber-bill-vote", "lower", "vote", "bill", councilEvidence);
    power("chamber-waiver", "lower", "approve", "bill", councilEvidence);
    power("council-waiver", "council", "approve", "bill", councilEvidence);
    operations.push({
      kind: "put_procedure",
      procedure: {
        id: id("ordinary-bill"), subject: "bill", evidence: councilEvidence,
        steps: [
          { id: "first-reading", role: "vote", body: id("lower"), quorum: 1, threshold: 1 },
          { id: "second-reading", role: "vote", body: id("lower"), quorum: 1, threshold: 1, wait_months: 3, waiver: [id("lower"), id("council")] },
        ],
      },
    });
  }

  // Legislature & Political Parties

  if (country.id === "BE") {
    const chamberId = id("lower");
    chambers.push({ id: chamberId, name: primary.chamber, jurisdiction: "BE", capacity: spec.capacity });
    chambers.push({ id: id("upper"), name: spec.upper.name, jurisdiction: "BE", capacity: spec.upper.capacity });
    const beData = belgianOpeningElection(chamberId);
    seats.push(...beData.seats);
    terms.push(...beData.terms);
    extraPolitical.push(beData.announce);
    for (const party of beData.partyKeys) {
      const caucus = chamberId + "/" + party;
      const partyName = partyLabel(country.id, party);
      caucuses.push({ id: caucus, name: partyName, chamber: chamberId, party });
      const active = operationalParties.has(party);
      addActor({
        id: id(party), name: partyName, party, jurisdiction: "BE", kind: "party",
        mode: !gmManaged && active ? "ai_agent" : "rule",
      }, "根据 GM 已发送的本席简报行使当前党团与政府职权，处理预算、贸易和民生提案；以议事案及当前委托为准。");
      if (active) {
        grants.push({
          id: caucus + "/vote", actor: id(party), jurisdiction: "BE",
          target: { kind: "caucus", id: caucus }, permissions: ["amend", "vote", "sign"], from: date, source: primary.source,
        });
      }
    }
  } else {
    const division = { ...primary.seats };
    const remaining = spec.capacity - Object.values(division).reduce((sum, value) => sum + value, 0);
    if (remaining > 0) division.other = remaining;
    const names = new Set(Object.keys(division));
    for (const party of Object.keys(government.upper_house?.seats ?? {})) names.add(party);
    for (const party of names) {
      if (!operationalParties.has(party)) continue;
      const slug = partySlug(party);
      addActor({
        id: id(slug), name: partyLabel(country.id, party), party: slug, jurisdiction: country.id, kind: "party", mode: gmManaged ? "rule" : "ai_agent",
      }, "根据 GM 已发送的本席简报行使当前党团与政府职权，处理预算、贸易和民生提案；以议事案及当前委托为准。");
    }
    if (spec.party === "cabinet") {
      addActor({ id: id("cabinet"), name: "赖伐尔内阁", jurisdiction: country.id, kind: "coalition", mode: gmManaged ? "rule" : "ai_agent" },
        "代表现任行政内阁处理预算与贸易提议并寻求议会支持，当前法定委托以 GM 送达简报为准。");
    }

    function registerChamber(key, institution, capacity, partySeats, source) {
      const chamber = id(key);
      chambers.push({ id: chamber, name: institution, jurisdiction: country.id, capacity });
      for (const [party, count] of Object.entries(partySeats)) {
        const slug = partySlug(party);
        const caucus = chamber + "/" + slug;
        caucuses.push({ id: caucus, name: partyLabel(country.id, party), chamber, party: slug });
        if (operationalParties.has(party) && !["DE", "IT", "SU", "PL", "AT"].includes(country.id)) {
          grants.push({
            id: caucus + "/vote", actor: id(slug), jurisdiction: country.id,
            target: { kind: "caucus", id: caucus }, permissions: ["amend", "vote", "sign"], from: date, source,
          });
        }
        for (let index = 1; index <= count; index++) {
          const seat = caucus + "/" + index;
          seats.push({ id: seat, chamber, district: chamber + "/aggregate" });
          terms.push({
            id: seat + "/opening", seat, person: "unknown-member/" + seat, caucus,
            from: date, origin: "elected", source,
          });
        }
      }
    }
    registerChamber("lower", primary.chamber, spec.capacity, division, primary.source);
    if (government.upper_house?.seats) {
      registerChamber("upper", spec.upper.name, spec.upper.capacity, government.upper_house.seats, government.upper_house.source);
    } else if (spec.upper?.capacity) {
      chambers.push({ id: id("upper"), name: spec.upper.name, jurisdiction: country.id, capacity: spec.upper.capacity });
    }
  }

  for (const [zone, key, name, child] of spec.local) {
    const branch = child ? key + "-city" : key;
    node("local/" + key, name, "body", "local", estimated);
    if (child) node("local/" + branch, child, "body", "local/" + key, estimated);
    if (child) jurisdictions.push({ id: id(key), name, country: country.id, parent: country.id });
    const localId = id(branch);
    jurisdictions.push({
      id: localId, name: child ?? name, country: country.id,
      parent: child ? id(key) : country.id, treasury: zone + "/local", treasury_node: zone,
    });
    addActor({ id: localId, name: child ?? name, jurisdiction: localId, kind: "municipality", mode: gmManaged ? "rule" : "ai_agent" },
      "依据 GM 实发的市场和地方预算简报，登记对可执行拨款、港务与公共服务的立场。");
    grants.push({
      id: localId + "/local", actor: localId, jurisdiction: localId, target: { kind: "municipality", id: localId },
      permissions: ["propose", "offer", "respond", "sign"], from: date, source: estimated.source,
    });
  }

  return applyGovernmentChange(world, {
    country: country.id, date, mode: "initialize", reason: "登记 1936 默认剧本开局政府、正式职位、宪制程序与议会席额",
    evidence: historical, operations,
    political: [{ kind: "configure", jurisdictions, actors, grants, chambers, caucuses, seats, terms }, ...extraPolitical],
  });
}
