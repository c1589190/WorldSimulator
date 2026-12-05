const sources = {
  BE: "https://www.commissionroyalehistoire.be/belelite/fr/gov/govid/fed/vanzeelandi",
  NL: "https://www.parlement.com/kabinet-colijn-iii-1935-1937",
  LU: "https://sip.gouvernement.lu/dam-assets/publications/brochure-livre/minist-etat/sip/livre/gouvernements_depuis_1848_-_version_2011/Gouvernements_depuis_1848-version_2011.pdf#page=94",
  reform: "https://www.commissionroyalehistoire.be/belelite/fr/gov/govid/fed/vanzeelandii",
  council: "https://conseil-etat.public.lu/fr/conseil-d-etat/historique/origine/1868.html",
};

const profiles = {
  BE: [
    ["sovereign", "国王", "leopold", "利奥波德三世", "crown"],
    ["premier", "首相", "van-zeeland", "保罗·范泽兰", "government"],
    ["finance", "财政部长", "gerard", "马克斯-莱奥·热拉尔", "government", "state", "FUND"],
    ["defence", "国防部长", "deveze", "阿尔贝·德韦兹", "government", "service", "RESERVE"],
    ["foreign", "外交与对外贸易部长", "van-zeeland", "保罗·范泽兰", "government"],
    ["economy", "经济事务部长", "van-isacker", "菲利普·范伊萨克", "government", "industry", "TRANSFER"],
  ],
  NL: [
    ["sovereign", "女王", "wilhelmina", "威廉明娜", "crown"],
    ["premier", "首相", "colijn", "亨德里克斯·科莱恩", "government"],
    ["colonies", "殖民事务部长", "colijn", "亨德里克斯·科莱恩", "government"],
    ["defence", "国防部长", "colijn", "亨德里克斯·科莱恩", "government", "service", "RESERVE"],
    ["finance", "财政部长", "oud", "彼得·奥德", "government", "state", "FUND"],
    ["foreign", "外交部长", "de-graeff", "德赫拉夫", "government"],
    ["economy", "经济事务部长", "gelissen", "亨利·赫利森", "government", "industry", "TRANSFER"],
  ],
  LU: [
    ["sovereign", "女大公", "charlotte", "夏洛特", "crown"],
    ["premier", "政府主席", "bech", "约瑟夫·贝希", "government"],
    ["foreign", "外交、教育与农业", "bech", "约瑟夫·贝希", "government"],
    ["finance", "财政、社会保障与劳动", "dupong", "皮埃尔·迪蓬", "government", "state", "FUND"],
    ["interior", "司法与内政", "dumont", "诺贝尔·迪蒙", "government"],
    ["economy", "公共工程、商工", "schmit", "艾蒂安·施米特", "government", "industry", "TRANSFER"],
  ],
};

function source(url, status = "verified") {
  return { source: url, status };
}

function node(id, name, kind, parent, evidence, access) {
  return { kind: "put_node", node: { id, name, kind, parent, lawful: true, operational: true, evidence,
    ...(access ? { access } : {}) } };
}

function power(id, nodeId, role, subject, evidence) {
  return { kind: "put_power", power: { id, node: nodeId, role, subject, evidence } };
}

export function beneluxGovernment(country, date = "1936-01-01", snapshot) {
  const evidence = source(sources[country]);
  const operations = [
    node("crown", country === "LU" ? "大公府" : "王室", "institution", null, evidence),
    node("government", "政府", "institution", null, evidence),
    node("cabinet", "内阁", "body", "government", evidence),
    node("parliament", "议会", "institution", null, evidence),
    node("chamber", country === "NL" ? "第二院" : "众议院", "body", "parliament", evidence),
    ...(country === "LU" ? [node("council", "国务委员会", "body", null, source(sources.council))] :
      [node("senate", country === "NL" ? "第一院" : "参议院", "body", "parliament", evidence)]),
    { kind: "set_legacy_seats", seats: [country + "-government", country + "-economy",
      ...(country === "LU" ? [] : [country + "-defense"])] },
  ];
  const people = new Set();
  for (const [id, name, person, personName, parent, actor, grant] of profiles[country]) {
    if (!people.has(person)) {
      operations.push({ kind: "put_person", person: { id: person, name: personName, evidence } });
      people.add(person);
    }
    const actorId = country + "-" + (actor ?? "state");
    const acting = country === "NL" && id === "defence";
    const seat = ["premier","finance","defence","foreign","economy"].includes(id);
    const registered = snapshot?.actors[actorId];
    const mandateId = country + "/" + grant;
    const access = seat ? {
      actor_ids: actor && registered ? [actorId] : [],
      mandate_ids: grant && registered && snapshot?.mandates[mandateId] ? [mandateId] : [],
      visible_node_ids: ["government", "cabinet", id, ...(id === "premier" ? profiles[country].map(entry => entry[0]) : [])],
      query_views: ["accounts", "forces", "logistics", "mandates", "sna", "capacity"],
      mode: "human",
    } : undefined;
    operations.push(node(id, name, "office", parent, evidence, access), {
      kind: "assign", appointment: { id: id + "-opening", office: id, person, kind: acting ? "acting" : "incumbent", from: date,
        ...(acting ? { until: "1937-06-24", powers: ["propose", "execute", "vote"] } : {}), evidence },
    });
    if (parent === "government") operations.push({ kind: "put_relation",
      relation: { id: id + "-cabinet", type: "member", from: id, to: "cabinet", evidence } });
  }
  operations.push({ kind: "put_relation",
    relation: { id: "crown-premier", type: "appoints", from: "sovereign", to: "premier", evidence } });
  if (country === "BE") {
    operations.push(power("premier-proposals", "premier", "propose", "cabinet-change", evidence),
      power("sovereign-appointment", "sovereign", "approve", "cabinet-change", evidence),
      power("premier-countersign", "premier", "countersign", "cabinet-change", evidence), {
        kind: "put_procedure", procedure: { id: "cabinet-formation", subject: "cabinet-change", evidence, steps: [
          { id: "appointment", role: "approve", body: "sovereign", quorum: 1, threshold: 1 },
          { id: "countersign", role: "countersign", body: "premier", quorum: 1, threshold: 1, independent_of: ["appointment"] },
        ] },
      });
  }
  if (country === "NL") {
    operations.push(power("premier-agenda", "premier", "propose", "cabinet-agenda", evidence),
      power("cabinet-vote", "cabinet", "vote", "cabinet-agenda", evidence), {
        kind: "put_procedure", procedure: { id: "cabinet-agenda", subject: "cabinet-agenda", evidence, steps: [
          { id: "cabinet-vote", role: "vote", body: "cabinet", quorum: 2, threshold: 2, distinct_people: true },
        ] },
      });
  }
  if (country === "LU") {
    // Aggregate representatives are explicit rehearsal fixtures, not an invented historical roll call.
    const proxy = source("fixture:LU-1936-aggregate-institutional-votes", "estimated");
    for (const body of ["chamber", "council"]) {
      const id = body + "-delegate";
      operations.push(node(id, body === "chamber" ? "众议院表决记录代表" : "国务委员会表决记录代表", "office", body, proxy),
        { kind: "put_person", person: { id, name: body === "chamber" ? "众议院表决记录代表" : "国务委员会表决记录代表", evidence: proxy } },
        { kind: "assign", appointment: { id: id + "-opening", office: id, person: id, kind: "incumbent", from: date, evidence: proxy } },
        { kind: "put_relation", relation: { id: id + "-member", type: "member", from: id, to: body, evidence: proxy } },
        power(body + "-waiver", body, "approve", "bill", source(sources.council)));
    }
    operations.push(power("premier-bill", "premier", "propose", "bill", evidence),
      power("chamber-vote", "chamber", "vote", "bill", source(sources.council)), {
        kind: "put_procedure", procedure: { id: "ordinary-bill", subject: "bill", evidence: source(sources.council), steps: [
          { id: "first-reading", role: "vote", body: "chamber", quorum: 1, threshold: 1 },
          { id: "second-reading", role: "vote", body: "chamber", quorum: 1, threshold: 1, wait_months: 3,
            waiver: ["chamber", "council"] },
        ] },
      });
  }
  return { country, date, mode: "initialize", evidence, reason: "1936 年开局政府编制与程序", operations };
}

export function belgianJuneReform(date = "1936-06-13") {
  const evidence = source(sources.reform);
  const effects = [
    ["finance", "de-man", "亨德里克·德曼"],
    ["defence", "denis", "亨利·德尼"],
    ["foreign", "spaak", "保罗-亨利·斯巴克"],
  ].flatMap(([office, person, name]) => [
    { kind: "put_person", person: { id: person, name, evidence } },
    { kind: "end_appointment", appointment: office + "-opening" },
    { kind: "assign", appointment: { id: office + "-second-cabinet", office, person, kind: "incumbent", from: date, evidence } },
  ]);
  return { effects, evidence, date };
}
