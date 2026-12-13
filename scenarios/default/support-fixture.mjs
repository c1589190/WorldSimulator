import { applyGovernmentChange, newWorld } from "@worldsim/core";

const date = "1936-01-01";
const evidence = { status: "estimated", source: "synthetic/support-v2" };
const principals = ["firm", "union"];
const seat = id => "support:US/" + id;
const terms = { currency: "b", purpose: "print", recipient: "press", issue: "investment", until_month: 4, revocable: true };
const draw = { commitment_id: "funding", recipient: terms.recipient, purpose: terms.purpose, currency: terms.currency };

export function supportFixture() {
  const w = newWorld();
  w.market_zones.US = { id: "US", name: "合成市场", country_id: "US", currency: "b", exchange_rate: 1,
    prices: {}, price_caps: {}, ration_tiers: {}, price_history: [] };
  w.nodes.US = { id: "US", name: "合成地区", country_id: "US", market_zone_id: "US", province_id: null,
    urban_rural: "mixed", climate_factor: 1 };
  for (const id of [...principals, "press", "state"]) {
    w.actors[id] = { id, name: id, country_id: "US", node_id: "US", market_zone_id: "US", actor_type: "organization",
      org_kind: "enterprise", cash: id === "firm" ? 120 : 0, inventory: {}, isolated_reserves: {}, deposits: {}, loans: {},
      tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0, preferred_credit_pool_id: null, reserve_spoilage_rate: 0, tax_rate: 0 };
  }
  for (const [id, principal, action] of [["position","firm","record_support"],["outreach","firm","record_outreach"],
    ["fund","firm","political_commitment"],["members","union","record_support"]]) {
    w.mandates[id] = { id, action, agent_id: principal, principal_id: principal, target_ref: principal, active: true,
      starts_at_tick: 0, ends_before_tick: null, priority: 1, fee_rate: 0, params: {},
      ...(id === "fund" && { commitment_terms: terms, params: { maximum: 100 } }) };
  }
  w.support = { positions: [], resources: [{ id: "crew", kind: "hours", capacity: 5, source: "合成排班", subjects: ["firm"], month: 3 },
    { id: "channel", kind: "print", provider: "press", capacity: 5000, subjects: ["firm"], month: 3,
      source: "合成分发台账", contacts_per_hour: 1000 }] };
  const election = { id: "poll", title: "合成议会选举", jurisdiction: "US", target: { kind: "chamber", id: "council" },
    nominations_close: "1936-02-28", election_day: "1936-05-01", takes_office: "1936-06-01",
    rule: { id: "plurality/v1", kind: "plurality", tie: "manual" },
    districts: [{ id: "d", name: "合成选区", electorate: 20000, seats: ["one"] }],
    candidates: ["A","B"].map(id => ({ id, name: id, list: id, person: id, district: "d", rank: 1 })),
    groups: [1000,700].map((A,i) => ({ id: "g" + i, district: "d", eligible: 10000, turnout_bp: 6500, preferences: { A, B: 2000 - A } })),
    reach: { version: "reach/v2", issue: terms.issue, cutoff_month: 4, responses: [
      { group: "g0", list: "A", turnout_bp: 200, preference: 500 }] },
    signals: [], ballots: [], seed: "1936", coverage: "complete" };
  const world = applyGovernmentChange(w, { country: "US", mode: "initialize", date, evidence, reason: "合成选举与非选举议题对照",
    operations: ["A","B"].map(id => ({ kind: "put_person", person: { id, name: id, evidence } })),
    political: [{ kind: "configure", jurisdictions: [{ id: "US", name: "合成地区", parent: null, country: "US", treasury: "state" }],
      chambers: [{ id: "council", jurisdiction: "US", name: "合成议会", capacity: 1 }],
      seats: [{ id: "one", chamber: "council", district: "d" }] }, { kind: "announce", election }] });
  const settings = { spectators_enabled: true, seats: principals.map(id => ({
    seat_id: seat(id), tier: 2, actor_ids: [id], mandate_ids: id === "firm" ? ["position","outreach","fund"] : ["members"],
  })), scopes: principals.map(id => ({ scope_id: id, seat_id: seat(id), owned_actor_ids: [id], intel_channels: [],
    allowed_query_views: ["accounts","mandates"] })) };
  return { date, settings, world, profiles: {
    [seat("firm")]: { role: "企业代表", objective: "依董事会授权办理出资" },
    [seat("union")]: { role: "工会代表", objective: "独立表达成员任免意见" },
  } };
}

export function supportOrders(briefing, variant) {
  const firm = briefing.seat_id === seat("firm");
  const first = briefing.turn === 1;
  const item = (item_id, raw_order, op_type, mandate_id, payload, dependency) => ({
    item_id, raw_order, structured: { op_type, mandate_id, target_id: firm ? "firm" : "union", payload },
    execution: "atomic", ...(dependency && { depends_on: [dependency] }),
  });
  const position = (id, issue, stance, previous) => item(id, "登记本组织正式决定 " + id, "RecordSupport", firm ? "position" : "members", {
    id, issue, stance, beneficiary: "A", evidence: "minutes/" + id, review_month: first ? 2 : 5, until_month: 6,
    visibility: "subject", ...(previous && { previous }),
  });
  let items;
  if (!firm) items = [...(first ? [position("joint", "investment", "support")] : []),
    position(first ? "mandate" : "renew", "appointment", "support", first ? undefined : "mandate")];
  else if (first) items = [position("invest", "investment", "support"), position("opposition", "appointment", "oppose"),
    item("reserve", "按约预留一百", "ReserveCommitment", "fund",
      { ...terms, ...draw, position: "invest", request_id: "reserve", qty: 100 }, "invest")];
  else if (variant === "withdraw") items = [position("withdraw", "investment", "withdraw", "invest"),
    item("release", "依约撤回未用款", "ReleaseCommitment", "fund", { ...draw, request_id: "release", qty: 100 }, "withdraw")];
  else items = [item("payment", "实付六十印刷费", "PayCommitment", "fund", { ...draw, request_id: "pay", qty: 60 }),
    item("dispatch", "登记当月实际分发记录", "RecordOutreach", "outreach", {
      id: "dispatch", issue: "investment", election: "poll", district: "d", group: "g0", list: "A",
      channel: "channel", crew: "crew", work_record: "hours", delivery_record: "mail", payment_request: "pay",
      service_record: "printing", hours: 5, supplied: 5000, contacts: variant === "delivered" ? 5000 : 0,
      unique: variant === "delivered" ? 5000 : 0, offset: 0, evidence: "distribution", outcome: variant === "delivered" ? "delivered" : "failed",
    }, "payment")];
  return { submission_status: "submitted", items };
}

export function certifySupportPoll(runtime, host) {
  const head = runtime.worldView(host, "main");
  if (head.snapshot.tick !== 2 || head.snapshot.politics.elections.poll.phase === "certified") return;
  const draft = runtime.saveGovernmentDraft(host, { branch: "main" }, { country: "US", mode: "procedure", date: head.sim_date,
    evidence, reason: "按期末已发布回执冻结并确认合成票据", operations: [],
    political: ["freeze_election","certify_election"].map(kind => ({ kind, election: "poll" })) });
  const checked = runtime.previewGovernmentChange(host, draft);
  if (checked.blockers.length) throw new Error(checked.blockers[0].message);
  runtime.commitGovernmentChange(host, draft, checked.digest);
}
