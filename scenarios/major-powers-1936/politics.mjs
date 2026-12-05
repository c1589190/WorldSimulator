import { applyGovernmentChange } from "@worldsim/core";

const politicalDesign = {
  GB: { system: "联合王国君主立宪政府", executive: "国民政府内阁", legislature: "联合王国议会",
    head: "国王", premier: "首相", party: "Conservative", capacity: 615, upper: { name: "上议院" },
    finance: "财政大臣", foreign: "外交大臣", local: [["GB-INDUSTRY", "liverpool", "利物浦市政府"], ["GB-NORTH", "glasgow", "格拉斯哥市政府"]] },
  US: { system: "美利坚合众国联邦政府", executive: "联邦行政部门", legislature: "国会",
    head: "总统", party: "Democratic", capacity: 435, upper: { name: "联邦参议院", capacity: 96 },
    finance: "财政部长", foreign: "国务卿", local: [["US-EAST", "new-york", "纽约州政府", "纽约市政府"]] },
  FR: { system: "法兰西第三共和国", executive: "部长会议", legislature: "国民议会",
    head: "共和国总统", premier: "部长会议主席", party: "cabinet", capacity: 615, upper: { name: "参议院", capacity: 314 },
    finance: "财政部长", foreign: "外交部长", local: [["FR-INDUSTRY", "lille", "里尔市政府"], ["FR-SOUTH", "marseille", "马赛市政府"]] },
  DE: { system: "德意志国", executive: "帝国政府", legislature: "帝国国会",
    head: "元首兼总理", party: "NSDAP", capacity: 661,
    finance: "财政部长", foreign: "外交部长", local: [] },
};
const labels = {
  Conservative: "保守党", Labour: "工党", "Liberal National": "国家自由党", Democratic: "民主党",
  Republican: "共和党", Progressive: "进步党", "Farmer-Labor": "农工党", Radical: "激进党",
  SFIO: "工人国际法国支部", Communist: "法国共产党", NSDAP: "纳粹党", nonparty_guests: "无党籍国会来宾",
  other: "其余席位（未细分）",
};
const permissions = ["propose", "amend", "sign"];
const operationalParties = new Set(["Conservative", "Labour", "Liberal National", "Democratic", "Republican", "Radical", "SFIO", "Communist", "NSDAP"]);

export function openPolitics(world, date, country, treasury, profiles) {
  const spec = politicalDesign[country.id];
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
  function node(key, name, kind, parent, evidence = historical, capacity) {
    operations.push({ kind: "put_node", node: { id: id(key), name, kind,
      parent: parent ? id(parent) : null, lawful: true, operational: true, evidence, ...(capacity ? { seats: capacity } : {}) } });
  }
  function addActor(actor, objective) {
    actors.push(actor);
    if (actor.mode === "ai_agent") profiles["actor:" + actor.id] = { role: country.name + " · " + actor.name, objective };
  }

  node("state", spec.system, "institution", null);
  node("executive", spec.executive, "body", "state");
  node("legislature", spec.legislature, "body", "state");
  node("local", country.id === "US" ? "州和市政府" : "地方行政", "body", "state", estimated);
  node("defense", "国防与军务机关", "body", "executive", estimated);
  if (spec.upper) node("upper", spec.upper.name, "body", "legislature", historical, spec.upper.capacity);

  const officials = [
    ["head", spec.head, government.head_of_state, "state"],
    ...(spec.premier ? [["premier", spec.premier, government.head_of_government, "executive"]] : []),
    ["finance", spec.finance, government.finance_minister, "executive"],
    ["foreign", spec.foreign, government.foreign_minister, "executive"],
  ];
  const people = new Map();
  for (const [key, title, name, parent] of officials) {
    node(key, title, "office", parent);
    if (!people.has(name)) {
      const person = { id: id("person/" + key), name, evidence: historical };
      people.set(name, person.id);
      operations.push({ kind: "put_person", person });
    }
    const appointment = { id: id("appointment/" + key), office: id(key), person: people.get(name), kind: "incumbent", from: date, evidence: historical };
    operations.push({ kind: "assign", appointment });
    if (key !== "head" || !spec.premier) grants.push({ id: id("grant/" + key), actor: id(spec.party),
      jurisdiction: country.id, target: { kind: "office", id: id(key), appointment: appointment.id }, permissions,
      from: date, source: estimated.source });
  }

  const primary = government.parliament;
  const division = { ...primary.seats };
  const remaining = spec.capacity - Object.values(division).reduce((sum, value) => sum + value, 0);
  if (remaining > 0) division.other = remaining;
  node("lower", primary.chamber, "body", "legislature", { status: "verified", source: primary.source }, spec.capacity);
  const names = new Set(Object.keys(division));
  for (const party of Object.keys(government.upper_house?.seats ?? {})) names.add(party);
  for (const party of names) {
    if (!operationalParties.has(party)) continue;
    addActor({ id: id(party), name: labels[party], party, jurisdiction: country.id, kind: "party", mode: "ai_agent" },
      "根据 GM 已发送的本席简报行使当前党团与政府职权，处理预算、贸易和民生提案；以议事案及当前委托为准。");
  }
  if (spec.party === "cabinet") addActor({ id: id("cabinet"), name: "赖伐尔内阁", jurisdiction: country.id, kind: "coalition", mode: "ai_agent" },
    "代表现任行政内阁处理预算与贸易提议并寻求议会支持，当前法定委托以 GM 送达简报为准。");

  function registerChamber(key, institution, capacity, partySeats, source) {
    const chamber = id(key);
    chambers.push({ id: chamber, name: institution, jurisdiction: country.id, capacity });
    for (const [party, count] of Object.entries(partySeats)) {
      const caucus = chamber + "/" + party;
      caucuses.push({ id: caucus, name: labels[party], chamber, party });
      if (operationalParties.has(party) && country.id !== "DE") {
        grants.push({ id: caucus + "/vote", actor: id(party), jurisdiction: country.id,
          target: { kind: "caucus", id: caucus }, permissions: ["amend", "vote", "sign"], from: date, source });
      }
      for (let index = 1; index <= count; index++) {
        const seat = caucus + "/" + index;
        seats.push({ id: seat, chamber, district: chamber + "/aggregate" });
        terms.push({ id: seat + "/opening", seat, person: "unknown-member/" + seat, caucus,
          from: date, origin: "elected", source });
      }
    }
  }
  registerChamber("lower", primary.chamber, spec.capacity, division, primary.source);
  if (government.upper_house?.seats) registerChamber("upper", spec.upper.name, spec.upper.capacity,
    government.upper_house.seats, government.upper_house.source);
  for (const [zone, key, name, child] of spec.local) {
    const branch = child ? key + "-city" : key;
    node("local/" + key, name, "body", "local", estimated);
    if (child) node("local/" + branch, child, "body", "local/" + key, estimated);
    if (child) jurisdictions.push({ id: id(key), name, country: country.id, parent: country.id });
    const localId = id(branch);
    jurisdictions.push({ id: localId, name: child ?? name, country: country.id,
      parent: child ? id(key) : country.id, treasury: zone + "/local", treasury_node: zone });
    addActor({ id: localId, name: child ?? name, jurisdiction: localId, kind: "municipality", mode: "ai_agent" },
      "依据 GM 实发的市场和地方预算简报，登记对可执行拨款、港务与公共服务的立场。");
    grants.push({ id: localId + "/local", actor: localId, jurisdiction: localId, target: { kind: "municipality", id: localId },
      permissions: ["propose", "offer", "respond", "sign"], from: date, source: estimated.source });
  }
  return applyGovernmentChange(world, {
    country: country.id, date, mode: "initialize", reason: "登记开局政府、正式职位与议会席额",
    evidence: historical, operations, political: [{ kind: "configure", jurisdictions, actors, grants, chambers, caucuses, seats, terms }],
  });
}
