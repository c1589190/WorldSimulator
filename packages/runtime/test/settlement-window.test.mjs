import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { applyGovernmentChange, simulateTurn } from "@worldsim/core";
import { CampaignRuntime } from "@worldsim/runtime";
import { nodePeriod } from "../dist/node-archive.js";
import { governmentChangeSchema } from "../dist/government-schema.js";
import { actor } from "../../core/test/fixtures.mjs";
import { opening, funded, opts, statement, reserve, draw } from "../../core/test/support-fixture.mjs";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";

const day = "1936-01-01", branch = "main", seat_id = "government:home/minister";
const evidence = { source: "测试", status: "verified" };
const base = { country: "home", date: day, reason: "财政", evidence };
function budget(month, cap) {
  return { kind: "enact_budget", budget: { budget_id: "act" + month, treasury_id: "treasury", enacted_case_id: null,
    effective_from_month: month, expires_after_month: null, debt_ceiling: 0,
    lines: [{ kind: "public_works", priority: 1, monthly_cap: cap, contractor_id: "town" }] } };
}

function setup(t, file = ":memory:", months = 3) {
  const w = opening();
  w.actors.treasury = actor("treasury", "home", { cash: 100, org_kind: "state" });
  w.actors.town = actor("town", "home");
  const access = { actor_ids: ["firm"], mandate_ids: ["position"], query_views: ["accounts", "mandates"], mode: "human" };
  const world = applyGovernmentChange(w, { ...base, mode: "initialize", operations: [
    ...["minister", "chair"].flatMap((id, i) => [
      { kind: "put_node", node: { id, name: id, kind: "office", parent: null, lawful: true, operational: true, evidence,
        ...(i === 0 && { access }) } },
      { kind: "put_person", person: { id: id + "1", name: id, evidence } },
      { kind: "assign", appointment: { id: id + "2", office: id, person: id + "1", kind: "incumbent", from: day, evidence } },
      { kind: "put_power", power: { id: id + "3", node: id, role: i ? "approve" : "propose", subject: "finance", evidence } },
    ]),
    { kind: "put_procedure", procedure: { id: "fiscal", subject: "finance",
      steps: [{ id: "a", role: "approve", body: "chair", quorum: 1, threshold: 1 }], evidence } }, budget(1, 4),
  ] });
  const rt = new CampaignRuntime(file);
  if (file === ":memory:") t.after(() => rt.close());
  const host = rt.initialize({ economy_rules_version: "dynamic-market-v2", months_per_turn: months,
    spectators_enabled: false, seats: [], scopes: [] }, world, day);
  function enact(effects, date = "1936-02-05") {
    function post(mode, operations) {
      const d = rt.saveGovernmentDraft(host, { branch }, { ...base, date, mode, operations, ...(mode === "enact" && { case_id: "law" }) });
      const p = rt.previewGovernmentChange(host, d);
      if (p.blockers.length) throw Error(JSON.stringify(p.blockers));
      rt.commitGovernmentChange(host, d, p.digest);
    }
    post("procedure", [{ kind: "open_case", id: "law", title: "财政", office: "minister", person: "minister1", procedure: "fiscal", effects },
      { kind: "record_step", case_id: "law", step: "a", mode: "vote", votes: [{ office: "chair", person: "chair1", choice: "yes" }] }]);
    post("enact", effects);
  }
  async function trial(orders = []) {
    const token = rt.bindSeat(host, branch, seat_id, "representative", "human").active_session_token;
    const anchor = openReviewedFixture(rt, host, branch, "2099-01-01T00:00:00.000Z", [seat_id]);
    const commands = orders.map(c => ({ ...c, authority_claim: { ...c.authority_claim, seat_id, effective_tick: anchor.turn } }));
    const items = commands.map(c => ({ item_id: c.cmd_id, raw_order: "办理原单 " + c.cmd_id, structured:
      { op_type: c.op_type, target_id: "firm", mandate_id: c.authority_claim.mandate_id, payload: c.payload } }));
    rt.submit(token, { ...anchor, seat_id, political_identity: { office: "minister", person: "minister1", appointment: "minister2" }, submission_id: "order", submission_status: items.length ? "submitted" : "abstained", items });
    const frozen = rt.freeze(host, branch);
    const bundle = { ...anchor, bundle_id: "approved", gm_mode: "human", loaded_skills: [],
      frozen_submission_hashes: frozen.map(row => row.content_hash), rules_version: "dynamic-market-v2", commands,
      rulings: commands.map(row => ({ ruling_id: row.cmd_id, source_ref: row.cmd_id, source_type: row.source_type,
        outcome: "approved", authority_basis: "正式授权", evidence: "签发", command_ids: [row.cmd_id] })) };
    const result = await rt.previewTurn(host, bundle);
    assert.equal(result.kind, "valid", result.message);
    return { ...result, bundle };
  }
  return { rt, host, enact, trial };
}

test("正式签发出资授权，受托席位可冻结100并实付60", async t => {
  const { rt, host, enact, trial } = setup(t, ":memory:", 1);
  const grant = { kind: "issue_mandate", office: "minister", mandate: funded().mandates.fund };
  const invalid = structuredClone(grant);
  delete invalid.mandate.commitment_terms;
  assert.equal(governmentChangeSchema.safeParse({ ...base, mode: "enact", case_id: "law", operations: [invalid] }).success, false);
  enact([grant], day);
  const result = await trial([statement(), reserve(), draw()]);
  const node = rt.commitTurn(host, branch, result.bundle_digest);
  assert.equal(node.snapshot.actors.press.cash, 60);
  assert.equal(node.snapshot.support.commitments[0].remaining, 40);
  assert.equal((await rt.replay(host, branch)).at(-1).state_hash, node.state_hash);
});

test("二月批准不能倒签一月", t => {
  const { enact } = setup(t);
  assert.throws(() => enact([budget(1, 8)]), /不得追溯/);
});

test("二月修订保留一月原预算，重启后提交只保留单份快照，重试与重放一致", async t => {
  const dir = mkdtempSync(join(tmpdir(), "period-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "trial.sqlite");
  const { rt, host, enact, trial } = setup(t, file);
  enact([budget(2, 8)]);
  const result = await trial();
  assert.deepEqual(result.preview.snapshot.fiscal_reports.map(r => r.spend_public_works), [4, 8, 8]);
  assert.equal(result.preview.snapshot.state_economy.home.pending_fiscal, undefined);
  rt.close();
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const pending = () => db.prepare("SELECT count(*) AS n FROM pending_trials").get().n;
  assert.equal(pending(), 1);
  const restored = new CampaignRuntime(file);
  t.after(() => restored.close());
  const commit = () => restored.commitTurn(host, branch, result.bundle_digest);
  db.exec("UPDATE pending_trials SET preview_json='{}'");
  assert.throws(commit, { code: "ERR_STALE_DRAFT" });
  const retry = await restored.previewTurn(host, result.bundle);
  assert.equal(retry.bundle_digest, result.bundle_digest);
  db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON factual_receipts BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  assert.throws(commit, /injected failure/);
  assert.equal(pending(), 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM timeline_nodes WHERE preview_json IS NOT NULL").get().n, 0);
  db.exec("DROP TRIGGER fail_receipt");
  const node = commit();
  assert.equal(node.sim_date, "1936-04-01");
  assert.equal(db.prepare("SELECT count(*) AS n FROM node_periods").get().n, 4);
  const hostReceipt = restored.chronicle(host, node.node_hash).receipts.host;
  assert.deepEqual(hostReceipt.months, result.preview.months);
  assert.deepEqual(hostReceipt.accounts, result.preview.accounts);
  assert.deepEqual(hostReceipt.facts, result.preview.receipts);
  assert.equal(JSON.parse(db.prepare("SELECT receipt_json FROM factual_receipts WHERE audience='host'").get().receipt_json).accounts, undefined);
  assert.equal(pending(), 0);
  assert.equal(commit().node_hash, node.node_hash);
  const row = db.prepare("SELECT snapshot_json,preview_json FROM timeline_nodes WHERE node_hash=?").get(node.node_hash);
  assert.deepEqual(JSON.parse(row.snapshot_json), result.preview.snapshot);
  assert.equal(JSON.parse(row.preview_json).snapshot, undefined);
  assert.equal((await restored.replay(host, branch)).at(-1).state_hash, node.state_hash);
});

test("二月签发的出资授权不能在一月预留，原币不符不能签发", async t => {
  const { rt, host, enact } = setup(t);
  const grant = { kind: "issue_mandate", office: "minister", mandate: funded().mandates.fund };
  enact([grant]);
  const world = rt.worldView(host, branch).snapshot;
  assert.equal(world.mandates.fund.commitment_from_month, 2);
  await assert.rejects(simulateTurn(world, { ...opts, commands: [statement(), reserve()] }), /提前使用/);
  grant.mandate.commitment_terms.currency = "wrong";
  assert.throws(() => setup(t).enact([grant]), /原币/);
});

test("税法与单月预算分月生效，期满不恢复旧预算", async t => {
  const { enact, trial, rt, host } = setup(t);
  const act = budget(2, 8);
  act.budget.expires_after_month = 2;
  enact([act, { kind: "set_tax_code", tax_code: { treasury_id: "treasury", corporate_profit_tax: 0.3 } }]);
  const world = rt.worldView(host, branch).snapshot;
  assert.equal(world.state_economy.home.tax_code.corporate_profit_tax, 0);
  assert.equal(world.state_economy.home.pending_fiscal.length, 2);
  const { preview } = await trial();
  assert.equal(preview.snapshot.state_economy.home.tax_code.corporate_profit_tax, 0.3);
  assert.deepEqual(preview.snapshot.fiscal_reports.map(r => r.spend_public_works), [4, 8, 0]);
});

test("闰月的本期日历无需访问祖先，旧档从原始锚点恢复", () => {
  const isolated = { row(sql, key) {
    assert.match(sql, /FROM node_periods/);
    assert.equal(key, "current");
    return { period_start: "1936-02-29", calendar_day: 31 };
  } };
  const legacy = { row(sql) {
    if (sql.includes("FROM node_periods")) return undefined;
    return { sim_date: "1936-01-31", world_tick: 10 };
  } };
  const expected = { start: "1936-02-29", end: "1936-03-31", calendarDay: 31 };
  assert.deepEqual(nodePeriod(isolated, "current", 11, 1), expected);
  assert.deepEqual(nodePeriod(legacy, "old", 11, 1), expected);
});

test("作废回合释放临时正文，留下审签凭据", async t => {
  const dir = mkdtempSync(join(tmpdir(), "cancel-"));
  const file = join(dir, "trial.sqlite");
  const { rt, host, trial } = setup(t, file);
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => { db.close(); rt.close(); rmSync(dir, { recursive: true, force: true }); });
  const result = await trial();
  rt.cancelRoundPlan(host, result.bundle.round_id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pending_trials").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM previews").get().n, 1);
  assert.throws(() => rt.commitTurn(host, branch, result.bundle_digest));
});

test("二月政治节点作为新根，整季执行与完整库相同", async t => {
  const { rt, host, enact, trial } = setup(t);
  enact([budget(2, 8)]);
  const saved = rt.exportNode(host, branch);
  const original = await trial();
  const restored = new CampaignRuntime(":memory:");
  t.after(() => restored.close());
  const gm = restored.importNode(saved);
  const token = restored.bindSeat(gm, branch, seat_id, "replacement", "human").active_session_token;
  const anchor = openReviewedFixture(restored, gm, branch, "2099-01-01T00:00:00.000Z", [seat_id]);
  restored.submit(token, { ...anchor, seat_id, submission_id: "new", submission_status: "abstained", items: [],
    political_identity: { office: "minister", person: "minister1", appointment: "minister2" } });
  const frozen = restored.freeze(gm, branch);
  const result = await restored.previewTurn(gm, { ...original.bundle, ...anchor, frozen_submission_hashes: frozen.map(s => s.content_hash) });
  assert.equal(result.kind, "valid", result.message);
  assert.deepEqual(result.preview.journal, original.preview.journal);
  for (const field of ["sna_actor_logs", "sna_unit_logs", "fiscal_reports", "l1_breakdown_logs", "sam_snapshots"]) {
    assert.deepEqual([...result.preview.period_reports[field], ...result.preview.snapshot[field] ?? []],
      original.preview.snapshot[field] ?? [], field);
  }
  const node = restored.commitTurn(gm, branch, result.bundle_digest);
  assert.equal(node.sim_date, "1936-04-01");
  assert.equal(node.snapshot.actors.town.cash, original.preview.snapshot.actors.town.cash);
  assert.equal((await restored.replay(gm, branch)).at(-1).state_hash, node.state_hash);
});

test("监管、国有控股和央行规则经正式程序同步到批准月", async t => {
  const { rt, host, enact, trial } = setup(t);
  const old = rt.worldView(host, branch).snapshot.state_economy.home.central_bank;
  enact([{ kind: "set_central_bank", central_bank: { ...old, policy_rate: 0.02 } },
    { kind: "set_market_regulation", regulation: { minimum_wages: {}, ban_inventory_investment: true } },
    { kind: "set_state_holding", org_id: "firm" }]);
  assert.equal(rt.worldView(host, branch).snapshot.state_economy.home.pending_fiscal.length, 3);
  const result = await trial();
  const node = rt.commitTurn(host, branch, result.bundle_digest);
  const regime = node.snapshot.state_economy.home;
  assert.equal(regime.central_bank.policy_rate, 0.02);
  assert.equal(regime.state_holding_org_id, "firm");
  assert.equal(regime.regulation.ban_inventory_investment, true);
  assert.equal((await rt.replay(host, branch)).at(-1).state_hash, node.state_hash);
});

test("有依据的工程申请按实际任期、共用工时和国库余额核销", async t => {
  const { rt, host } = setup(t);
  const base = rt.worldView(host, branch).snapshot;
  for (const [kind, hours, cash, approved, paid] of [
    ["incumbent", 10, 100, 100, 100], ["vacant", 10, 100, 0, 0], ["acting", 5, 100, 50, 50], ["incumbent", 8, 50, 80, 50],
  ]) {
    const w = structuredClone(base);
    w.actors.treasury.cash = cash;
    const gov = w.government.countries.home;
    const term = gov.appointments.minister2;
    Object.assign(term, { kind, hours, powers: ["execute"] });
    if (kind === "vacant") term.person = null;
    gov.powers.minister3.role = "execute";
    const line = w.state_economy.home.budget.lines[0];
    Object.assign(line, { monthly_cap: 100, application: { id: "contract", office: "minister", subject: "finance",
      amount: 100, amount_per_hour: 10 } });
    w.state_economy.home.budget.lines.push({ ...line, priority: 2, application: { ...line.application, id: "later" } });
    const result = await simulateTurn(w, opts);
    const current = result.snapshot;
    const work = current.administration.contract;
    assert.equal(work.pending, 100 - approved);
    assert.equal(work.payable, approved - paid);
    assert.equal(current.actors.town.cash, paid);
    assert.equal(current.administration.later.pending, 100);
    if (paid === 50 && kind === "incumbent") {
      const follow = structuredClone(current);
      follow.actors.treasury.cash = 50;
      const next = await simulateTurn(follow, { ...opts, start_date: "1936-02-01" });
      assert.equal(next.snapshot.actors.town.cash, 100);
      assert.equal(next.snapshot.administration.contract.payable, 0);
    }
  }
});
test("同岗等工时按相关履历和实作恢复，熟练平调不扣减，缺钱只影响实付", async t => {
  const {rt, host} = setup(t);
  const open = (prior, training = "核账", cash=1000) => {
    const seed = structuredClone(rt.worldView(host,branch).snapshot);
    seed.actors.treasury.cash = cash;
    const gov = seed.government.countries.home;
    gov.appointments.minister2.hours = 10;
    gov.powers.minister3.role = "execute";
    const line = seed.state_economy.home.budget.lines[0];
    Object.assign(line,{ monthly_cap:100, application:{id:"bill",office:"minister",subject:"finance",amount:800,
      amount_per_hour:10,learning:{training:"核账",start_fraction:0.4,hours_to_standard:20}} });
    return applyGovernmentChange(seed,{ ...base,mode:"correction",operations:[
      {kind:"put_node",node:{id:"unit",name:"经办处",kind:"institution",parent:null,lawful:true,operational:true,evidence}},
      {kind:"register_pool",pool:{id:"pool",department:"unit",region:"home",grade:"经办",training,experience_months:prior,available:1}},
      {kind:"identify_person",pool:"pool",person:"minister1",monthly_hours:10},
    ]});
  };
  const series = async seed => {
    let world = seed;
    const result = [];
    for (let i=1;i<=3;i++) {
      const run = await simulateTurn(world,{...opts,start_date:"1936-0"+i+"-01"});
      result.push(run.snapshot.actors.town.cash - world.actors.town.cash);
      world = run.snapshot;
    }
    return {world,result};
  };
  assert.deepEqual((await series(open(2))).result,[100,100,100]);
  const novice = await series(open(0));
  assert.deepEqual(novice.result,[40,70,100]);
  assert.equal(novice.world.government.countries.home.personnel.profiles.minister1.practice["核账"],30);
  assert.deepEqual((await series(open(20,"收文"))).result,novice.result);
  const unloaded = open(0);
  unloaded.government.countries.home.office_load = {1:{people:{minister1:10},offices:{minister:10}}};
  assert.deepEqual((await series(unloaded)).result,[0,40,70]);
  const scarce = (await simulateTurn(open(0,"核账",20),opts)).snapshot;
  assert.equal(scarce.actors.town.cash,20);
  assert.equal(scarce.administration.bill.payable,20);
  assert.equal(scarce.administration.bill.pending,760);
});
