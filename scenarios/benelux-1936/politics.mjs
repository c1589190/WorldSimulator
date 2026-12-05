import previousBelgianRoll from "./be-seats-1932.json" with { type: "json" };
import historical from "./be-election-1936.json" with { type: "json" };

const combined = "试局政治委托 / 1936 年政府与议会记录";
const beLists = {
  social: "比利时工人党",
  catholic: "天主教党",
  liberal: "自由党",
  rex: "雷克斯党",
  vnv: "弗拉芒民族联盟",
  communist: "共产党",
  "christian-democrats": "基督教民主派",
};
const beCoalition = ["catholic", "social", "liberal"];

function party(country, id, name, mode = "human") {
  return { id: country + "/" + id, name, jurisdiction: country, party: id, kind: "party", mode };
}

function office(country, actor, id, date, permissions, source = combined) {
  return { id: country + "/office/" + id + "/" + actor, actor: country + "/" + actor, jurisdiction: country,
    target: { kind: "office", id, appointment: id + "-opening" }, from: date, permissions, source };
}

function caucusGrant(country, entry, from) {
  return { id: entry.id + "/vote", actor: country + "/" + entry.party, jurisdiction: country,
    target: { kind: "caucus", id: entry.id }, permissions: ["amend", "vote", "sign"], from, source: combined };
}

function beElection() {
  const seatRows = [];
  const awards = [];
  const districts = historical.districts.map((district, index) => {
    const id = "BE/district/" + String(index + 1).padStart(2, "0");
    const seats = [];
    for (const [list, , quantity] of district.lists) {
      for (let number = 1; number <= quantity; number++) {
        const seat = id + "/" + String(seats.length + 1).padStart(2, "0");
        seats.push(seat);
        seatRows.push({ id: seat, chamber: "BE/chamber", district: id });
        awards.push({ district: id, seat, person: "unknown-member/" + seat, list, caucus: "BE/chamber/" + list });
      }
    }
    if (seats.length !== district.seats) throw new Error(district.name + " 的档案席额不一致");
    return { id, name: district.name, seats, electorate: district.eligible };
  });
  const ballots = historical.districts.map((district, index) => ({ district: districts[index].id,
    votes: Object.fromEntries(district.lists.map(([list, votes]) => [list, votes])),
    invalid: district.invalid, eligible: district.eligible, source: historical.source }));
  const openingTerms = districts.flatMap(district => {
    let number = 0;
    return Object.entries(previousBelgianRoll.districts[district.name]).flatMap(([list, quantity]) => Array.from({ length: quantity }, () => {
      const index = number++;
      const current = district.seats[index];
      const seat = current ?? district.id + "/retired-" + (index + 1);
      const retirement = current ? {} : { until: "1936-06-02" };
      if (!current) seatRows.push({ id: seat, chamber: "BE/chamber", district: district.id, ...retirement });
      return { id: "1932/" + seat, seat, person: "unknown-member/1932/" + seat, caucus: "BE/chamber/" + list,
        from: "1932-12-01", origin: "elected", source: previousBelgianRoll.source, ...retirement };
    }));
  });
  const official = Object.fromEntries(historical.official.lists.map(([list, votes, seats]) => [list, { votes, seats }]));
  return {
    seats: seatRows, openingTerms,
    announce: { kind: "announce", election: { id: "BE/election-1936", jurisdiction: "BE", title: "1936 年比利时众议院选举",
      target: { kind: "chamber", id: "BE/chamber" }, election_day: "1936-05-24", nominations_close: "1936-05-24",
      takes_office: "1936-06-02", rule: { id: "BE-1936-IBZ-archived", kind: "list", tie: "manual" },
      coverage: "results_only", districts, candidates: [], groups: [], signals: [], ballots: [],
      national_total: historical.official.seats, official_lists: official } },
    importData: { ballots, archived_awards: awards },
  };
}

const lowerHouses = {
  NL: { source: "https://www.cbs.nl/nl-nl/cijfers/detail/37993", seats: {
    rksp: 28, sdap: 22, arp: 14, chu: 10, liberal: 7, vdb: 6, cpn: 4, sgp: 3, cdu: 1,
    hgsp: 1, nbt: 1, rsp: 1, rkvp: 1, vnh: 1,
  }, other: { cpn: "共产党", sgp: "改革宗政治党", cdu: "基督教民主联盟", hgsp: "荷兰改革宗国家党",
    nbt: "农民及园艺者联盟", rsp: "革命社会主义党", rkvp: "罗马天主教人民党", vnh: "国家复兴联盟" } },
  LU: { source: "https://en.wikipedia.org/wiki/1934_Luxembourg_general_election", seats: {
    right: 25, workers: 15, liberal: 7, east: 3, independents: 1, farmers: 2, north: 1,
  }, other: { east: "东部独立党", independents: "独立议员", farmers: "农民与中产阶级党", north: "北部进步民主党" } },
};

const nationalActors = {
  NL: [["arp", "反革命党"], ["rksp", "罗马天主教国家党"], ["chu", "基督教历史联盟"], ["vdb", "自由民主联盟"],
    ["sdap", "社会民主工党"], ["liberal", "自由党"], ["municipal-amsterdam", "阿姆斯特丹市政府"], ["municipal-rotterdam", "鹿特丹市政府"]],
  LU: [["right", "右翼党"], ["workers", "工人党"], ["liberal", "自由派"], ["municipal-luxembourg", "卢森堡市政府"],
    ["municipal-esch", "阿尔泽特河畔埃施市政府"]],
};

export function beneluxPolitics(country, date, snapshot, ai = false) {
  const jurisdiction = { id: country, name: { BE: "比利时", NL: "荷兰", LU: "卢森堡" }[country], country, parent: null,
    ...(snapshot.actors[country + "-state"] ? { treasury: country + "-state" } : {}) };
  const governorMode = ai ? "ai_agent" : "human";
  const localRows = country === "BE" ? [["antwerp", "安特卫普市政府", "BE-CENTRAL"], ["liege", "列日市政府", "BE-WALLONIA"]] :
    nationalActors[country].filter(([slug]) => slug.startsWith("municipal-"));
  const localJurisdictions = localRows.map(([id, name, location]) => ({ id: country + "/" + id, name, country, parent: country,
    ...(location && snapshot.nodes[location] ? { treasury: country + "/" + id + "/treasury", treasury_node: location } : {}) }));
  const local = localJurisdictions.map(item => ({ id: item.id, name: item.name, jurisdiction: item.id, kind: "municipality", mode: governorMode }));
  const parties = country === "BE" ? Object.entries(beLists).map(([id, name]) => party(country, id, name,
    beCoalition.includes(id) ? governorMode : "rule")) : nationalActors[country].filter(([id]) => !id.startsWith("municipal-"))
    .map(([id, name]) => party(country, id, name, governorMode));
  const chambers = [{ id: country + "/chamber", name: country === "NL" ? "第二院" : "众议院", jurisdiction: country,
    capacity: { BE: 202, NL: 100, LU: 54 }[country] },
  ...(country === "LU" ? [] : [{ id: country + "/senate", name: country === "NL" ? "第一院" : "参议院", jurisdiction: country,
    capacity: country === "NL" ? 50 : 167 }])];
  const lower = lowerHouses[country];
  const partyNames = new Map(parties.map(actor => [actor.party, actor.name]));
  for (const [id, name] of Object.entries(lower?.other ?? {})) partyNames.set(id, name);
  const caucuses = Array.from(partyNames, ([id, name]) => ({ id: country + "/chamber/" + id, name,
    chamber: country + "/chamber", party: id }));
  const grants = [
    ...caucuses.filter(item => parties.some(actor => actor.party === item.party && actor.mode !== "rule"))
      .map(item => caucusGrant(country, item, date)),
    ...local.map(actor => ({ id: actor.id + "/local", actor: actor.id, jurisdiction: actor.jurisdiction,
      target: { kind: "municipality", id: actor.jurisdiction }, permissions: ["propose", "offer", "respond", "sign"],
      from: date, source: "试局地方职权与财政法定范围" })),
  ];
  if (country === "BE") grants.push(
    { ...office(country, "catholic", "premier", date, ["propose", "sign"]), required: beCoalition.map(id => "BE/" + id),
      consents: beCoalition.map(id => "BE/" + id) },
    office(country, "liberal", "finance", date, ["propose", "amend", "sign"]),
    office(country, "liberal", "defence", date, ["propose"]),
    office(country, "catholic", "economy", date, ["propose", "amend"]),
    office(country, "catholic", "foreign", date, ["propose"]));
  if (country === "NL") grants.push(...["premier", "defence", "colonies"].map(id => office(country, "arp", id, date, ["propose", "sign"])),
    office(country, "vdb", "finance", date, ["propose", "amend", "sign"]), office(country, "rksp", "economy", date, ["propose", "amend"]));
  if (country === "LU") grants.push(...["premier", "foreign", "finance", "interior", "economy"].map(id =>
    office(country, "right", id, date, ["propose", "amend", "sign"])));
  const election = country === "BE" ? beElection() : null;
  const aggregateSeats = Object.entries(lower?.seats ?? {}).flatMap(([party, count]) => Array.from({ length: count }, (_, index) => ({
    id: country + "/aggregate/" + party + "/" + (index + 1), district: country + "/districts-not-yet-indexed", chamber: country + "/chamber",
  })));
  const aggregateTerms = aggregateSeats.map(seat => ({ id: "opening/" + seat.id, seat: seat.id, person: "unknown-member/" + seat.id,
    caucus: country + "/chamber/" + seat.id.split("/")[2], from: date, origin: "elected", source: lower.source }));
  const migrated = ["premier", "finance", "foreign", "economy", ...(country === "LU" ? [] : ["defence"])]
    .map(office => "government:" + country + "/" + office);
  return {
    political: [{ kind: "configure", jurisdictions: [jurisdiction, ...localJurisdictions], actors: [...parties, ...local],
      chambers, caucuses, grants, migrated_seats: migrated, seats: election?.seats ?? aggregateSeats, terms: election?.openingTerms ?? aggregateTerms },
    ...(election ? [election.announce] : [])],
    importData: election?.importData,
    source: country === "BE" ? historical.source : combined,
  };
}
