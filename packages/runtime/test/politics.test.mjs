import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { applyGovernmentChange, canonicalizeJson, countElection, newWorld, simulateBallots, simulateTurn } from "@worldsim/core";
import { actor, mandate as makeMandate, node, zone } from "../../core/test/fixtures.mjs";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "../dist/index.js";

const opening = "1936-04-01";
const evidence = { source: "test:politics", status: "estimated" };
const row = (id, jurisdiction, kind = "party", mode = "human") => ({ id, jurisdiction, name: id, kind, mode });
const grant = (id, actor, jurisdiction, target, permissions, extra = {}) => ({
  id, actor, jurisdiction, target, permissions, from: opening, source: evidence.source, ...extra,
});
const change = (political, date = opening, operations = [], mode = "procedure") =>
  ({ country: "US", date, ...(political ? { political } : {}), operations, mode, evidence, reason: "试验" });
const step = (chamber, quorum = 1, basis = "capacity") => ({ chamber, quorum, basis, numerator: 1, denominator: 2, strict: true });
const configure = {
  kind: "configure",
  jurisdictions: [{ id: "US", name: "纽约州（对照）", country: "US", parent: null, treasury: "state" },
    { id: "NYC", name: "纽约市（对照）", country: "US", parent: "US", treasury: "city", treasury_node: "local" },
    { id: "NY-B", name: "对照市（合成）", country: "US", parent: "US", treasury: "cityB", treasury_node: "local" }],
  actors: [row("party", "US", "party", "ai_agent"), row("municipal", "NYC", "municipality"),
    row("municipalB", "NY-B", "municipality"), row("reform", "US"), row("individual", "US")],
  chambers: [{ id: "assembly", name: "州议会", jurisdiction: "US", capacity: 4 },
    { id: "council", name: "市议会", jurisdiction: "NYC", capacity: 1 }],
  caucuses: [{ id: "state-team", name: "党州议会党团", chamber: "assembly", party: "team" },
    { id: "reform-team", name: "改革党团", chamber: "assembly", party: "reform" },
    { id: "city-team", name: "党市议会党团", chamber: "council", party: "team" }],
  seats: ["A", "B", "C", "D"].map(id => ({ id, chamber: "assembly", district: id }))
    .concat([{ id: "CITY", chamber: "council", district: "CITY" }]),
  terms: ["A", "B", "C", "CITY"].map((seat, index) => ({ id: "term-" + seat, seat, person: seat,
    caucus: seat === "CITY" ? "city-team" : seat === "C" ? "reform-team" : "state-team", from: opening,
    origin: index % 2 ? "appointed" : "elected", source: evidence.source })),
  grants: [
    grant("party-state", "party", "US", { kind: "caucus", id: "state-team" }, ["amend", "vote", "sign"]),
    grant("party-city", "party", "NYC", { kind: "caucus", id: "city-team" }, ["vote"]),
    grant("cabinet", "party", "US", { kind: "office", id: "finance", appointment: "finance-old" }, ["propose", "sign"]),
    grant("joint", "party", "US", { kind: "office", id: "finance", appointment: "finance-old" }, ["propose"],
      { required: ["party", "reform"], consents: ["party"] }),
    grant("individual", "individual", "US", { kind: "seat", id: "B", term: "term-B" }, ["vote"]),
    grant("reform", "reform", "US", { kind: "caucus", id: "reform-team" }, ["vote", "sign"]),
    grant("local", "municipal", "NYC", { kind: "municipality", id: "NYC" }, ["offer", "respond"]),
    grant("localB", "municipalB", "NY-B", { kind: "municipality", id: "NY-B" }, ["offer", "respond"]),
  ],
};
const offices = ["finance", "mayor"].flatMap(office => [
  { kind: "put_node", node: { id: office, name: office, kind: "office", lawful: true, operational: true, parent: null, evidence } },
  { kind: "put_person", person: { id: office + "-person", name: office, evidence } },
  { kind: "assign", appointment: { id: office + "-old", office, from: opening, person: office + "-person", kind: "incumbent", evidence } },
]).concat([{ kind: "put_person", person: { id: "new-mayor", name: "新市长", evidence } }]);

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-politics-"));
  const path = join(directory, "campaign.sqlite");
  const rt = new CampaignRuntime(path);
  const world = newWorld();
  world.market_zones.US = zone("US");
  world.nodes.US = node("US", "US", "US");
  world.nodes.local = node("local", "US", "US");
  world.actors.state = actor("state", "US", { cash: 10000 });
  const host = rt.initialize({ seats: [], scopes: [], spectators_enabled: true }, world, opening);
  t.after(() => { rt.close(); rmSync(directory, { recursive: true, force: true }); });
  const preview = draft => rt.previewGovernmentChange(host, draft);
  const save = (ops, date, branch = "main", operations, mode) => rt.saveGovernmentDraft(host, { branch }, change(ops, date, operations, mode));
  const commit = draft => {
    const checked = preview(draft);
    assert.deepEqual(checked.blockers, []);
    return rt.commitGovernmentChange(host, draft, checked.digest);
  };
  const apply = (...args) => commit(save(...args));
  apply([configure], opening, "main", offices, "initialize");
  const bind = (id, type = "human") => rt.bindSeat(host, "main", "actor:" + id, id, type).active_session_token;
  const ship = actorIds => {
    const drafts = rt.stagePoliticalAgenda(host, "main", "bill", actorIds);
    rt.approveDeliveries(host, drafts);
    return rt.deliver(host, drafts);
  };
  const funding = { id: "bill", jurisdiction: "US", title: "地方道路", text: "两地可竞标公路维护", kind: "budget", budget: 1700,
    signers: ["party"], deadline: "1936-06-20", steps: [step("assembly", 2, "present")] };
  const open = (overrides = {}) => apply([{ kind: "open_matter", matter: { ...funding, ...overrides } }]);
  const read = () => rt.queryPolitics(host, { branch: "main" }).politics;
  const record = (actor, grant, input, request = input.kind) =>
    ({ id: actor + "/" + request, actor, grant, at: opening, revision: read().matters.bill.revision, source: "fixture/external", input });
  const register = (...records) => apply([{ kind: "register_actions", matter: "bill", records }]);
  return { rt, host, path, directory, apply, bind, ship, open, read, register, record, save, preview, commit };
}

test("同一政治主体有两个身份，跨辖区、联合授权、审发、竞争和换任各自校验", async t => {
  const { rt, host, apply, bind, open, read, save, preview, commit, path, record } = setup(t);
  const token = bind("party", "ai_agent");
  const observer = rt.grantSpectator(host);
  const before = open();
  assert.equal(rt.queryPolitics(observer, { branch: "main" }).politics.chambers.assembly.capacity, 4);
  const staged = rt.stagePoliticalAgenda(host, "main", "bill", ["party"])[0];
  assert.deepEqual(rt.seatPoliticalInbox(token), []);
  assert.throws(() => rt.deliver(host, [staged]), { code: "ERR_STALE_DRAFT" });
  rt.approveDeliveries(host, [staged]);
  assert.deepEqual(rt.seatPoliticalInbox(token), []);
  const [sent] = rt.deliver(host, [staged]);
  assert.deepEqual(sent.payload.political.grants.map(item => item.id), ["cabinet", "party-state"]);
  assert.equal(rt.queryPolitics(token, { branch: "main" }).agendas.length, 1);
  assert.throws(() => rt.queryPolitics(token, { branch: "other" }), { code: "ERR_SCOPE" });
  assert.throws(() => rt.submitPolitical(token, { message_id: sent.message_id, request_id: "wrong", grant: "party-city",
    input: { kind: "vote", ballots: [{ seat: "CITY", choice: "yes" }] } }), { code: "ERR_SCOPE" });
  const request = { message_id: sent.message_id, request_id: "draft-1", grant: "cabinet", input: { kind: "propose", text: "州财政意见" } };
  const accepted = rt.submitPolitical(token, request);
  assert.deepEqual(rt.submitPolitical(token, request), accepted);
  assert.throws(() => rt.submitPolitical(token, { ...request, input: { kind: "propose", text: "修改旧原单" } }), { code: "ERR_INVALID_INPUT" });
  const forbidden = save([{ kind: "register_actions", matter: "bill",
    records: [record("party", "joint", { kind: "propose", text: "少一方委托" })] }]);
  assert.match(preview(forbidden).blockers[0].message, /缺少有效授权/);
  const first = rt.savePoliticalIntake(host, "main", "bill", [accepted.id]);
  const second = save([{ kind: "revise_matter", matter: "bill", text: "第二方拟修订" }]);
  const old = preview(second);
  const other = new CampaignRuntime(path);
  t.after(() => other.close());
  const verified = preview(first);
  const committed = other.commitGovernmentChange(host, first, verified.digest);
  assert.equal(rt.commitGovernmentChange(host, first, verified.digest).node_hash, committed.node_hash);
  assert.throws(() => rt.commitGovernmentChange(host, second, old.digest), { code: "ERR_STALE_DRAFT" });
  const handover = apply([{ kind: "revoke", grant: "cabinet" }], "1936-04-02");
  assert.equal(read().grants.cabinet.until, handover.sim_date);
  assert.equal(rt.seatPoliticalInbox(token).length, 1);
  assert.equal(rt.seatMessages(token).filter(message => message.kind === "political").length, 1);
  assert.equal(rt.seatMessages(token).filter(message => message.kind === "authority").length, 0);
  const notices = rt.deliveryDrafts(host, "main").filter(item => item.kind === "authority");
  assert.equal(notices[0].payload.authority.lost[0].id, "cabinet");
  rt.approveDeliveries(host, notices);
  rt.deliver(host, notices);
  assert.equal(rt.seatMessages(token).filter(message => message.kind === "authority").length, 1);
  assert.equal(rt.seatPoliticalInbox(token).length, 0);
  rt.forkBranch(host, "comparison", before.node_hash);
  assert.equal(rt.queryPolitics(host, { branch: "comparison" }).politics.grants.cabinet.until, undefined);
  assert.deepEqual(rt.politicalRequests(host, "comparison", "bill"), []);
  assert.equal((await rt.replay(host, "main")).at(-1).state_hash, handover.state_hash);
  const draft = save([{ kind: "revise_matter", matter: "bill", text: "经恢复继续" }], "1936-04-02");
  assert.ok(commit(draft));
});

function standingGrant(snapshot, cap) {
  const world = structuredClone(snapshot);
  world.actors.issuer = actor("issuer", "US", { org_kind: "issuer" });
  world.state_economy = { US: {
    country_id: "US", tax_code: { corporate_profit_tax: 0, treasury_id: "state" },
    central_bank: { issuer_org_id: "issuer", policy_rate: 0, discount_window_enabled: false,
      lolr_collateral_haircut: 0, lolr_monthly_limit: 0, min_reserve_ratio: 0, deposit_insurance: false,
      monetization_limit_per_quarter: 0, fx_regime: "fixed" },
    budget: { budget_id: "annual", enacted_case_id: null, effective_from_month: 1, expires_after_month: null,
      treasury_id: "state", debt_ceiling: 0, lines: [{ kind: "local_grant", commitment_id: "nyc", monthly_cap: cap, priority: 1 }] },
    regulation: {}, sovereign_bonds: {},
  } };
  return world;
}

test("地方预算按版本受理，个人异议和回避入账，批准后限定受方和累计拨款", async t => {
  const { rt, host, apply, open, read, record, register } = setup(t);
  open({ steps: [step("assembly", 2, "present")] });
  const offer = (id, jurisdiction, recipient) => ({ id, jurisdiction, title: id, recipient,
    payer: "state", amount: 900, own_funding: 80, obligation: "按季度维护", due: "1936-09-01" });
  register(record("municipal", "local", { kind: "offer", offer: offer("nyc", "NYC", "city") }),
    record("municipalB", "localB", { kind: "offer", offer: offer("other", "NY-B", "cityB") }));
  register(record("municipal", "local", { kind: "respond", offer: "nyc", accept: true }),
    record("municipalB", "localB", { kind: "respond", offer: "other", accept: false }),
    record("party", "cabinet", { kind: "sign" }));
  apply([{ kind: "revise_matter", matter: "bill", text: "保留一市", offers: ["nyc"] }]);
  assert.equal(read().matters.bill.history[0].offers.find(item => item.id === "other").status, "rejected");
  assert.deepEqual(read().matters.bill.approvals, []);
  register(record("municipal", "local", { kind: "respond", offer: "nyc", accept: true }, "revised"),
    record("party", "cabinet", { kind: "sign" }, "revised"));
  apply([{ kind: "freeze_vote", matter: "bill" }]);
  register(record("party", "party-state", { kind: "vote", ballots: [{ seat: "A", choice: "yes" }, { seat: "B", choice: "abstain" }] }),
    record("individual", "individual", { kind: "vote", ballots: [{ seat: "B", choice: "yes" }] }),
    record("reform", "reform", { kind: "vote", ballots: [{ seat: "C", choice: "recused" }] }));
  const result = apply([{ kind: "count_vote", matter: "bill" }, { kind: "enact_matter", matter: "bill" }]);
  const matter = result.snapshot.politics.matters.bill;
  assert.equal(matter.votes[0].result.yes, 2);
  assert.equal(matter.votes[0].result.recused, 1);
  assert.equal(matter.votes[0].result.vacant, 1);
  assert.equal(matter.phase, "enacted");
  const mandate = matter.offers[0].mandate;
  const command = (id, recipient, qty) => ({ cmd_id: id, op_type: "TransferMoney", source_type: "gm_override",
    source_ruling_id: "budget-execution", apply_phase: "pre_stage1", quantity_policy: "strict",
    authority_claim: { seat_id: null, operator_id: "gm", actor_id: "state", principal_id: "state", target_id: "state",
      effective_tick: 1, mandate_id: mandate }, payload: { recipient, qty } });
  const context = { seats: {}, host_operator_ids: ["gm"] };
  const resolve = cmds => simulateTurn(result.snapshot, { commands: cmds, authority: context });
  await assert.rejects(() => resolve([command("divert", "cityB", 100)]), /受方/);
  await assert.rejects(() => resolve([command("first", "city", 600), command("extra", "city", 301)]), /额度/);
  const paid = await resolve([command("first", "city", 600), command("last", "city", 300)]);
  assert.equal(paid.snapshot.actors.city.cash, 900);
  assert.equal(rt.worldView(host, "main").snapshot.actors.city.cash, 0);
  const followup = election("post-payment", { kind: "office", id: "mayor" }, "citywide",
    [["mayor-person", "old"], ["new-mayor", "new"]]);
  followup.signals = [{ district: "citywide", list: "new-mayor", program: "公路维护", spending: 0,
    policy: 0, source: "已公开的工程拨款", funding: { mandate, weight: 240 } }];
  const model = [{ kind: "announce", election: followup }, { kind: "freeze_election", election: followup.id }];
  const unspent = applyGovernmentChange(result.snapshot, change(model, "1936-05-20")).politics.elections[followup.id];
  const spent = applyGovernmentChange(paid.snapshot, change(model, "1936-05-20")).politics.elections[followup.id];
  assert.equal(spent.signals[0].observed_funding.applied, 900);
  assert.equal(unspent.signals[0].observed_funding.applied, 0);
  const mixed = await simulateTurn(standingGrant(result.snapshot, 600), {
    economy_version: "dynamic-market-v2", months: 2, start_date: opening, authority: context,
    commands: [{ ...command("balance", "city", 600), economic_substep: 2, quantity_policy: "best_effort" }],
  });
  assert.equal(mixed.receipts[0].applied_qty, 300);
  const reach = { version: "reach/v2", issue: "roads", cutoff_month: 1, responses: [
    { list: "new-mayor", group: "citywide/urban", turnout_bp: 0, preference: 200 }] };
  const row = { election: followup.id, issue: "roads", list: "new-mayor", group: "citywide/urban", district: "citywide",
    delivery_record: "mail", month: 1, offset: 0, verified_unique: 50 };
  const withDelivery = { ...mixed.snapshot, support: { positions: [], outreach: [row] } };
  const confirm = { kind: "certify_election", election: followup.id };
  const certify = ballots => applyGovernmentChange(withDelivery, change([
    { kind: "announce", election: { ...followup, reach, ballots } }, model[1], confirm], "1936-06-01"));
  const confirmed = certify([]);
  const frozen = confirmed.politics.elections[followup.id].evidence[0];
  assert.deepEqual(frozen.signals[0].observed_funding, spent.signals[0].observed_funding);
  assert.equal(frozen.frozen_reach.inputs.find(r => r.list === row.list).preference_delta, 20);
  const history = [{ ...spent.ballots[0], source: "原票" }];
  assert.deepEqual(certify(history).politics.elections[followup.id].ballots, history);
  const revised = applyGovernmentChange({ ...confirmed, support: { positions: [], outreach: [] } }, change([
    { kind: "recount", election: followup.id, ballots: history }, confirm], "1936-06-02")).politics.elections[followup.id];
  assert.deepEqual(revised.evidence[0], frozen);
  assert.deepEqual(revised.evidence[1].ballots, history);
  assert.equal(revised.evidence[1].frozen_reach, undefined);
  const observed = applyGovernmentChange(mixed.snapshot, change(model, "1936-06-01")).politics.elections[followup.id];
  assert.deepEqual(observed.signals[0].observed_funding, spent.signals[0].observed_funding);
  assert.deepEqual(observed.ballots, spent.ballots);
  assert.ok(spent.ballots[0].votes["new-mayor"] > unspent.ballots[0].votes["new-mayor"]);
  const maintenance = { kind: "record_maintenance", matter: "bill", offer: "nyc", status: "verified", source: "首段验收记录" };
  const afterInspection = applyGovernmentChange(paid.snapshot, change([maintenance], "1936-05-21"));
  assert.equal(afterInspection.politics.matters.bill.offers[0].maintenance[0].source, "首段验收记录");
  assert.throws(() => applyGovernmentChange(paid.snapshot, change([{ ...maintenance, status: "missed" }], "1936-05-21")), /维护/);
});

test("旧档自动拨款仅补实付凭据，续跑、分支、重放既不重付也不改旧节点", async t => {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-allocation-"));
  const file = join(directory, "campaign.sqlite");
  const runtime = new CampaignRuntime(file);
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const world = standingGrant(newWorld(), 20);
  world.market_zones.US = zone("US");
  world.nodes.US = node("US", "US");
  world.actors.state = actor("state", "US", { cash: 100, org_kind: "state" });
  world.actors.city = actor("city", "US", { org_kind: "state" });
  const id = "allocation/bill/nyc";
  world.mandates[id] = makeMandate(id, "state", "transfer_money", "state", { principal_id: "state", params: { maximum: 30 } });
  world.politics = { actors: {}, grants: {}, jurisdictions: {}, elections: {}, chambers: {}, caucuses: {}, terms: {}, seats: {},
    matters: { bill: { id: "bill", revision: 1, phase: "enacted", kind: "budget", offers: [
      { id: "nyc", payer: "state", recipient: "city", status: "accepted", amount: 30, mandate: id },
    ] } } };
  const host = runtime.initialize({ seats: [], scopes: [], spectators_enabled: false, months_per_turn: 1 }, world, opening);
  const root = runtime.worldView(host, "main");
  const input = { economy_version: "dynamic-market-v2", months: 1, start_date: opening, commands: [] };
  const old = await simulateTurn(root.snapshot, { ...input, allocation_version: 1 });
  assert.equal(old.snapshot.actors.city.cash, 20);
  const hash = "sha256:" + "8".repeat(64);
  const bytes = canonicalizeJson(old);
  db.prepare(`INSERT INTO timeline_nodes (node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,
    preview_json,replay_input_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(hash, "main", root.node_hash, 1,
    "1936-05-01", old.state_hash, canonicalizeJson(old.snapshot), bytes, canonicalizeJson(input), "1936-05-01");
  db.prepare("UPDATE branches SET head_hash=? WHERE branch='main'").run(hash);
  runtime.forkBranch(host, "fork", hash);
  for (const branch of ["main", "fork"]) {
    for (const due of [10, 0]) {
      const anchor = openReviewedFixture(runtime, host, branch, "2099-02-01T00:00:00.000Z", []);
      runtime.freeze(host, branch);
      const bundle = { ...anchor, bundle_id: branch + anchor.turn, rules_version: "dynamic-market-v2",
        gm_mode: "human", loaded_skills: [], frozen_submission_hashes: [], rulings: [], commands: [] };
      const trial = await runtime.previewTurn(host, bundle);
      assert.equal(trial.kind, "valid", trial.message);
      assert.equal((await runtime.previewTurn(host, bundle)).bundle_digest, trial.bundle_digest);
      const node = runtime.commitTurn(host, branch, trial.bundle_digest);
      assert.equal(node.snapshot.actors.city.cash, 30);
      assert.equal(node.snapshot.fiscal_reports.at(-1).spend_local_grant, due);
      assert.deepEqual(node.snapshot.op_log.filter(op => op.mandate_id === id).map(op => op.payload.applied_qty), [20, 10]);
      assert.equal((await runtime.replay(host, branch)).at(-1).state_hash, node.state_hash);
    }
  }
  assert.equal(db.prepare("SELECT preview_json FROM timeline_nodes WHERE node_hash=?").get(hash).preview_json, bytes);
});

function election(id, target, district, nominees, electorate = 500) {
  const candidates = nominees.map(([person, list, caucus], index) => ({
    id: person, name: person, person, district, list, rank: index + 1, ...(caucus ? { caucus } : {}),
  }));
  return { id, title: id, jurisdiction: "NYC", target, election_day: "1936-05-20", nominations_close: "1936-05-15",
    takes_office: "1936-06-02", rule: { id: "plurality/v1", kind: "plurality", tie: "manual" },
    districts: [{ id: district, name: district, electorate, seats: [target.kind === "office" ? target.id : "CITY"] }],
    candidates, groups: [{ id: district + "/urban", district, eligible: electorate, turnout_bp: 7600,
      preferences: Object.fromEntries(candidates.map(candidate => [candidate.id, 250])) }],
    signals: [], ballots: [], seed: "same-seed", coverage: "complete" };
}

test("市长与市议会分别认证和就职，合成政策分支的两种结果可重放", async t => {
  const { rt, host, apply, read, save, preview } = setup(t);
  const mayor = election("mayoral", { id: "mayor", kind: "office" }, "citywide", [["mayor-person", "old"], ["new-mayor", "new"]]);
  mayor.candidates[1].actor = "municipal";
  mayor.office_permissions = ["propose", "sign"];
  const council = election("council", { id: "council", kind: "chamber" }, "CITY", [["new-councillor", "new", "city-team"], ["existing-councillor", "old"]]);
  const setupNode = apply([{ kind: "announce", election: mayor }, { kind: "announce", election: council }]);
  rt.forkBranch(host, "alternative", setupNode.node_hash);
  const risk = save([{ kind: "nominate", election: "mayoral", candidates: mayor.candidates }], "1936-05-17");
  assert.match(preview(risk).blockers[0].message, /提名已截止/);
  const policy = id => ({ list: id, district: "citywide", policy: 450, spending: 120, program: "就业与公路", source: "试验政策" });
  for (const [branch, beneficiary] of [["main", "new-mayor"], ["alternative", "mayor-person"]]) {
    apply([{ kind: "election_input", election: "mayoral", signals: [policy(beneficiary)] },
      { kind: "election_input", election: "council", signals: [{ ...policy("new-councillor"), district: "CITY" }] }], "1936-05-12", branch);
    const check = ["mayoral", "council"].flatMap(election => [
      { kind: "freeze_election", election }, { kind: "certify_election", election },
    ]);
    const certified = apply(check, "1936-05-20", branch);
    assert.equal(certified.snapshot.politics.elections.mayoral.results[0].person, beneficiary);
    assert.equal(certified.snapshot.government.countries.US.appointments["mayor-old"].until, undefined);
    assert.equal(certified.snapshot.politics.grants["elected/mayoral/1"], undefined);
    assert.equal(certified.snapshot.politics.terms["term-CITY"].until, undefined);
    const early = save([{ kind: "seat_election", election: "mayoral" }], "1936-05-21", branch);
    assert.match(preview(early).blockers[0].message, /尚未/);
    const seated = apply([{ kind: "seat_election", election: "mayoral" }, { kind: "seat_election", election: "council" }], "1936-06-02", branch);
    assert.equal(seated.snapshot.tick, certified.snapshot.tick);
    assert.equal(seated.snapshot.politics.terms["council/1/CITY"].person, "new-councillor");
    assert.equal(seated.snapshot.government.countries.US.appointments["mayoral/1"].person, beneficiary);
    assert.equal(seated.snapshot.politics.grants["elected/mayoral/1"]?.actor, branch === "main" ? "municipal" : undefined);
    assert.equal((await rt.replay(host, branch)).at(-1).state_hash, seated.state_hash);
  }
  const correct = read().elections.mayoral;
  const corrected = apply([{ kind: "recount", election: "mayoral",
    ballots: [{ ...correct.ballots[0], votes: { "mayor-person": 340, "new-mayor": 30 } }] }], "1936-06-06");
  assert.equal(corrected.snapshot.politics.elections.mayoral.evidence[0].results[0].person, "new-mayor");
  assert.equal(corrected.snapshot.government.countries.US.appointments["mayoral/1"].person, "new-mayor");
  rt.undoTurn(host, "main");
  assert.equal(read().elections.mayoral.phase, "seated");
});

test("完整名单比例、门槛、余席、联票和并列按登记规则计算", () => {
  const withMethod = (method, threshold_bp = 0) => ({ ...election("list", { kind: "chamber", id: "council" }, "CITY", []),
    rule: { id: method + "/2026", kind: "list", method, tie: "priority", priority: ["alpha", "beta", "CITY", "OUT"], threshold_bp },
    districts: [{ id: "CITY", name: "城市", seats: ["01", "02", "03", "04"] }],
    candidates: ["alpha", "beta", "minor"].flatMap(list => [1, 2, 3, 4].map(rank => ({
      id: list + rank, person: list + rank, name: list + rank, district: "CITY", list, rank,
    }))),
    ballots: [{ district: "CITY", invalid: 11, votes: { alpha: 52, beta: 29, minor: 19 }, source: "test" }],
  });
  const dhondt = withMethod("dhondt", 2000);
  assert.deepEqual(countElection(dhondt).map(award => award.list), ["alpha", "beta", "alpha", "alpha"]);
  const remainder = withMethod("largest_remainder");
  assert.deepEqual(countElection(remainder).map(award => award.list).sort(), ["alpha", "alpha", "beta", "minor"]);
  const tie = { ...dhondt, ballots: [{ district: "CITY", invalid: 0, votes: { alpha: 50, beta: 50 }, source: "test" }] };
  assert.equal(countElection(tie)[0].list, "alpha");
  assert.throws(() => countElection({ ...tie, rule: { ...tie.rule, tie: "manual" } }), /并列/);
  const pooled = { ...dhondt, rule: { ...dhondt.rule, pooling: true },
    districts: [{ id: "CITY", name: "城市", group: "P", seats: ["01", "02"] }, { id: "OUT", name: "外区", group: "P", seats: ["03", "04"] }],
    candidates: [...dhondt.candidates, ...dhondt.candidates.map(candidate => ({
      ...candidate, district: "OUT", id: candidate.id + "-O", person: candidate.person + "-O",
    }))],
    ballots: [...dhondt.ballots, { district: "OUT", invalid: 0, votes: { alpha: 81, beta: 20, minor: 4 }, source: "test" }] };
  assert.equal(countElection(pooled).filter(award => award.district === "OUT").length, 2);
  assert.equal(countElection(pooled).filter(award => award.list === "alpha").length, 3);
  const seeded = election("model", { id: "mayor", kind: "office" }, "citywide", [["left", "left"], ["right", "right"]]);
  assert.deepEqual(simulateBallots(seeded), simulateBallots(seeded));
  const revised = { ...seeded, signals: [{ district: "citywide", list: "left", spending: 100, policy: 200, source: "就业改善" }] };
  assert.ok(simulateBallots(revised)[0].votes.left > simulateBallots(seeded)[0].votes.left);
});

test("模型经席位 MCP 恢复同一政治主体的授权待办，撤权材料不会用于后续请求", async t => {
  const { rt, host, bind, open, ship, apply, directory } = setup(t);
  const token = bind("party", "ai_agent");
  open();
  const seen = [];
  const relay = createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    const prompt = JSON.parse(JSON.parse(data).messages[1].content);
    seen.push(prompt);
    const id = prompt.docket.grants[0].id;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ model: "fixture-model", choices: [{ message: { content: JSON.stringify({
      actions: [{ grant: id, input: { kind: id === "cabinet" ? "propose" : "amend", text: "有效身份意见" } }],
      strategy: id === "cabinet" ? "仅财政职权可用的记录" : "议会策略保留",
    }) } }] }));
  });
  const endpoint = createRuntimeServer(rt);
  relay.listen(0, "127.0.0.1");
  endpoint.server.listen(0, "127.0.0.1");
  await Promise.all([once(relay, "listening"), once(endpoint.server, "listening")]);
  t.after(async () => { await endpoint.close(); await new Promise(resolve => relay.close(resolve)); });
  const seatFile = join(directory, "tokens.json");
  writeFileSync(seatFile, JSON.stringify({ "actor:party": token }), { mode: 0o600 });
  const run = async () => {
    const entry = fileURLToPath(new URL("../../decision-agent/dist/cli.js", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [entry, "--seats", seatFile,
      "--memory", join(directory, "memory.sqlite"), "--runtime", "http://127.0.0.1:" + endpoint.server.address().port,
      "--timeout-ms", "10000", "--concurrency", "1"], { env: {
      WORLDSIM_LLM_BASE_URL: "http://127.0.0.1:" + relay.address().port, WORLDSIM_LLM_MODEL: "fixture-model",
      WORLDSIM_LLM_API_KEY: "local-fixture",
    } });
    return JSON.parse(stdout);
  };
  ship(["party"]);
  assert.equal((await run())[0].submitted, 2);
  assert.equal((await run())[0].submitted, 0);
  assert.deepEqual(rt.politicalRequests(host, "main", "bill").map(item => item.record.grant), ["cabinet", "party-state"]);
  apply([{ kind: "revoke", grant: "cabinet" }, { kind: "revise_matter", matter: "bill", text: "新版只由党团审议" }]);
  ship(["party"]);
  assert.equal((await run())[0].submitted, 1);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[2].prior, ["议会策略保留"]);
  assert.ok(!JSON.stringify(seen[2]).includes("仅财政职权可用的记录"));
  const client = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:" + endpoint.server.address().port), token, "scope");
  await client.connect();
  try { assert.equal((await client.call("seat_political_inbox", {})).length, 1); }
  finally { await client.close(); }
});

test("党组阁由有效表决和独立同意决定，替代议会构成改变财政职权", async t => {
  const { rt, host, apply, record, read, save, preview } = setup(t);
  const initial = rt.worldView(host, "main");
  rt.forkBranch(host, "refusal", initial.node_hash);
  const grantToReform = grant("finance-new", "reform", "US", { kind: "office", id: "finance", appointment: "turnover" }, ["propose"]);
  const open = { kind: "open_matter", matter: {
    id: "bill", title: "组阁协议", jurisdiction: "US", text: "改革党负责财政与报告", kind: "formation",
    deadline: "1936-06-11", signers: ["party", "reform"], steps: [step("assembly", 2, "present")],
    formation: { country: "US", appointments: [{ office: "finance", appointment: "turnover", person: "new-mayor" }],
      grants: [grantToReform], revoke: ["cabinet"] },
  } };
  for (const branch of ["main", "refusal"]) {
    if (branch === "refusal") {
      apply([{ kind: "end_term", term: "term-B" }, { kind: "configure", terms: [{
        id: "term-B-defected", seat: "B", person: "B", caucus: "reform-team", from: opening, origin: "appointed", source: evidence.source,
      }] }], opening, branch);
    }
    apply([open], opening, branch);
    apply([{ kind: "register_actions", matter: "bill", records: [
      record("party", "cabinet", { kind: "sign" }, "party"), record("reform", "reform", { kind: "sign" }, "reform"),
    ] }, { kind: "freeze_vote", matter: "bill" }], opening, branch);
    const voters = branch === "main" ? [["A", "B"], ["C"]] : [["A"], ["B", "C"]];
    const votes = { kind: "register_actions", matter: "bill", records: [
      record("party", "party-state", { kind: "vote", ballots: voters[0].map(seat => ({ seat, choice: "yes" })) }),
      record("reform", "reform", { kind: "vote", ballots: voters[1].map(seat => ({ seat, choice: "no" })) }),
    ] };
    const counted = apply([votes, { kind: "count_vote", matter: "bill" }], opening, branch);
    assert.equal(counted.snapshot.politics.matters.bill.phase, branch === "main" ? "passed" : "rejected");
    if (branch === "main") {
      apply([{ kind: "enact_matter", matter: "bill" }], "1936-04-08", branch);
      assert.equal(read().grants["finance-new"].target.appointment, "turnover");
      assert.equal(read().grants.cabinet.until, "1936-04-08");
    } else {
      assert.match(preview(save([{ kind: "enact_matter", matter: "bill" }], "1936-04-08", branch)).blockers[0].message, /尚缺/);
      assert.equal(counted.snapshot.government.countries.US.appointments["finance-old"].until, undefined);
    }
    assert.ok((await rt.replay(host, branch)).length > 2);
  }
});

test("州与市逐级表决，州原单不能替代市议会同意", t => {
  const { apply, open, register, record, read, save, preview } = setup(t);
  open({ jurisdiction: "NYC", steps: [step("council"), step("assembly", 2, "present")], signers: [] });
  register(record("municipal", "local", { kind: "offer", offer: { id: "new-road", jurisdiction: "NYC", payer: "state",
    recipient: "city", title: "新道路", amount: 800, own_funding: 250, obligation: "市政府维修", due: "1936-07-22" } }));
  register(record("municipal", "local", { kind: "respond", offer: "new-road", accept: true }));
  apply([{ kind: "freeze_vote", matter: "bill" }]);
  const invalid = save([{ kind: "register_actions", matter: "bill", records: [
    record("party", "party-state", { kind: "vote", ballots: [{ seat: "CITY", choice: "yes" }] }),
  ] }]);
  assert.match(preview(invalid).blockers[0].message, /缺少有效授权/);
  register(record("party", "party-city", { kind: "vote", ballots: [{ seat: "CITY", choice: "yes" }] }, "municipal-vote"));
  apply([{ kind: "count_vote", matter: "bill" }]);
  assert.equal(read().matters.bill.phase, "negotiation");
  assert.match(preview(save([{ kind: "enact_matter", matter: "bill" }])).blockers[0].message, /尚缺/);
  apply([{ kind: "freeze_vote", matter: "bill" }]);
  register(record("party", "party-state", { kind: "vote", ballots: [{ seat: "A", choice: "yes" }, { seat: "B", choice: "yes" }] }, "state-vote"),
    record("reform", "reform", { kind: "vote", ballots: [{ seat: "C", choice: "no" }] }));
  apply([{ kind: "count_vote", matter: "bill" }, { kind: "enact_matter", matter: "bill" }]);
  assert.deepEqual(read().matters.bill.votes.map(vote => [vote.rule.chamber, vote.result.status]), [
    ["council", "passed"], ["assembly", "passed"],
  ]);
  assert.ok(read().matters.bill.offers[0].mandate);
});

test("迁移仅撤销指定职位的行动凭证，原会话保留实收原件和祖先节点", async t => {
  const { rt, host, apply, preview, save } = setup(t);
  const pre = rt.worldView(host, "main");
  const access = { actor_ids: [], mandate_ids: [], query_views: [], mode: "human" };
  apply(undefined, opening, "main", [{ kind: "edit_node", node: "finance", access }], "correction");
  const oldSeat = "government:US/finance";
  const before = rt.bindSeat(host, "main", oldSeat, "office-holder", "human");
  const invitation = rt.deliveryDrafts(host, "main").filter(draft => draft.seat_id === oldSeat);
  rt.approveDeliveries(host, invitation);
  const [sent] = rt.deliver(host, invitation);
  const migrated = apply([{ kind: "configure", migrated_seats: [oldSeat] }], "1936-04-02");
  assert.equal(migrated.snapshot.government.countries.US.nodes.finance.access, undefined);
  assert.throws(() => rt.seatContext(before.active_session_token), { code: "ERR_AUTHENTICATION" });
  assert.equal(rt.seatMessage(before.active_session_token, sent.message_id).message_id, sent.message_id);
  assert.ok(rt.bindSeat(host, "main", "actor:party", "party-agent", "ai_agent"));
  const wrong = preview(save([{ kind: "revoke", grant: "missing" }], "1936-04-02"));
  assert.equal(wrong.blockers[0].path, "grant/missing");
  assert.ok((await rt.replay(host, "main")).some(node => node.node_hash === pre.node_hash));
});

test("工作台从政治辖区解析决策人归属，并只显示有登记的代表姓名", t => {
  const { rt, host, apply, bind, open, ship } = setup(t);
  const token = bind("party", "ai_agent");
  apply([{ kind: "end_term", term: "term-A" }, { kind: "configure", terms: [{
    id: "term-A-named", seat: "A", person: "finance-person", caucus: "state-team", from: opening,
    origin: "elected", source: evidence.source,
  }] }]);
  const hostMap = rt.atlasView(host, "main");
  const party = hostMap.seats.find(seat => seat.seat_id === "actor:party");
  assert.deepEqual(party.countries, ["US"]);
  assert.equal(party.display_name, "party");
  assert.equal(party.political_kind, "party");
  assert.equal(party.operator_type, "ai_agent");
  assert.equal(hostMap.country_names.US, "纽约州（对照）");
  const observer = rt.grantSpectator(host);
  assert.equal(rt.queryPolitics(observer, { branch: "main" }).member_names.US["finance-person"], "finance");
  assert.equal(rt.queryPolitics(observer, { branch: "main" }).member_names.US.B, undefined);
  assert.equal("member_names" in rt.queryPolitics(token, { branch: "main" }), false);

  open();
  apply([{ kind: "freeze_vote", matter: "bill" }]);
  const [message] = ship(["party"]);
  assert.deepEqual(message.payload.political.seat_names, { "finance-person": "finance" });
  const [task] = rt.seatPoliticalInbox(token);
  assert.equal(task.message.message_id, message.message_id);
  assert.equal(task.message.payload.political.seats.length, 2);
});

test("议事通信在实发后开启，迟答、收件和撤换参与者分别留证", async t => {
  const { rt, host, open, bind, ship } = setup(t);
  const branch = "main", deadline = "2099-01-01T00:00:00.000Z", run_id = "review";
  const a = bind("party", "ai_agent"), b = bind("reform");
  open();
  rt.startHostRun(host, branch, run_id);
  assert.throws(() => rt.openPoliticalMail(host,branch,"bill",deadline), { code: "ERR_SCOPE" });
  ship(["party"]);
  const { phase_id } = rt.openPoliticalMail(host,branch,"bill",deadline);
  assert.equal(rt.openPoliticalMail(host,branch,"bill",deadline).phase_id, phase_id);
  assert.throws(() => rt.prepareRound(host,branch), { code: "ERR_WORKFLOW" });
  const start = await rt.waitForHostEvents(host,branch,{ run_id, timeout_ms: 0 });
  assert.ok(start.milestones.some(m => m.kind === "consultation_opened"));
  const arrival = rt.waitForHostEvents(host,branch,{ run_id, cursor: start.cursor, timeout_ms: 2000 });
  const question = rt.askGm(a,{ phase_id, request_id:"request", category:"inquiry", text:"请访谈负责人" });
  const { question_id } = question;
  assert.equal((await arrival).questions[0].question_id,question_id);
  const wait = { phase_id, question_id, after: 0, timeout_ms: 2000 };
  await assert.rejects(rt.waitForGmAnswer(b, wait), { code:"ERR_SCOPE" });
  const response = rt.waitForGmAnswer(a,wait);
  const source = { kind:"interview", date:opening, origin:"地方负责人" };
  const answer = { request_id:"answer", disposition:"answered", text:"对方声称愿意接任", source };
  assert.throws(() => rt.resolveGmQuestion(host,question_id,{ ...answer,source:{ ...source,date:"1937-01-01" } }));
  const { sequence } = rt.resolveGmQuestion(host,question_id,answer).answers[0];
  assert.deepEqual((await response).answers[0].source,source);
  assert.equal(rt.gmQuestions(host,branch)[0].answers[0].model_inputs,undefined);
  assert.throws(() => rt.confirmAnswers(b,phase_id,[sequence]),{ code:"ERR_SCOPE" });
  rt.confirmAnswers(a,phase_id,[sequence]);
  rt.confirmAnswers(a,phase_id,[sequence]);
  assert.equal(rt.gmQuestions(host,branch)[0].answers[0].model_inputs.length,1);
  const letter = rt.sendSeatLetter(b,{ phase_id, recipient:"actor:party", text:"保留异议", request_id:"letter" });
  rt.readSeatLetter(a,letter.message_id,true);
  assert.equal(rt.consultationContext(a).letters[0].handled,1);
  assert.equal(rt.consultationContext(b).letters[0].text,"保留异议");
  assert.equal(await rt.waitForGmAnswer(a,{ ...wait, after:sequence,timeout_ms:0 }),null);
  const blocked = rt.waitForGmAnswer(a,{ ...wait,after:sequence });
  rt.closePoliticalMail(host,branch,phase_id);
  assert.equal(await blocked,null);
  assert.throws(() => rt.askGm(a,{ ...question.question, request_id:"late" }),{ code:"ERR_STALE_ROUND" });
  rt.resolveGmQuestion(host,question_id,{ ...answer,request_id:"late",text:"补充口信" });
  assert.equal(rt.consultationContext(a).questions[0].answers.at(-1).text,"补充口信");
  const successor = rt.bindSeat(host,branch,"actor:party","another","ai_agent").active_session_token;
  assert.deepEqual(rt.consultationContext(successor),{ letters:[], activities:[], questions:[] });
  assert.throws(() => rt.openPoliticalMail(host,branch,"bill",deadline), { code:"ERR_SCOPE" });
  ship(["party"]);
  const next = rt.openPoliticalMail(host,branch,"bill",deadline);
  rt.announceMailCutoff(host,branch,next.phase_id,0);
  assert.equal(rt.seatLetterStatus(successor).window,null);
});
