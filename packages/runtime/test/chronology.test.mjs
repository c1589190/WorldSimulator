import test from "node:test";
import assert from "node:assert/strict";
import { CampaignRuntime } from "@worldsim/runtime";
import { readBaseline } from "../../../scenarios/default/baseline.mjs";
import { compactWorld } from "@worldsim/core";
const { world, settings, date } = await readBaseline();
const event = (id, at, changes) => ({
  id,
  at,
  title: id,
  description: "交接记录",
  participants: ["DE", "PL"],
  locations: [420],
  changes,
});
const change = (from, to) => ({ kind: "control", tile: 420, from, to });
const events = [
  {
    ...event("first", "1936-01-09T09:00", [change("PL", "DE")]),
    delivery: [{ country: "PL", at: "1936-01-09T12:00" }],
  },
  {
    ...event("second", "1936-01-09T11:00", [
      change("DE", "PL"),
      { kind: "payment", from: "PL", to: "DE", currency: "PLN", amount: 1000, due: "1936-02-01" },
    ]),
    agreement: "三方协议",
    participants: ["DE", "PL", "FR"],
  },
];
test("同日两次交接、月中及期界恢复不改变世界", async (t) => {
  async function run(stops, each = false) {
    let rt = new CampaignRuntime(":memory:"),
      h = rt.initialize(settings, compactWorld(world), date);
    t.after(() => rt.close());
    const doc = events[1];
    let last = 0;
    const months = [];
    for (const [i, until] of stops.entries()) {
      const batch = each ? events.slice(last, events.filter((e) => e.at <= until).length) : i ? [] : events;
      last += batch.length;
      if (batch.includes(doc)) {
        for (const seat of ["DE/DE/head", "PL/PL/premier", "FR/FR/premier"]) {
          const token = rt.bindSeat(h, "main", "government:" + seat, seat, "ai_agent").active_session_token;
          rt.signHistory(token, doc);
        }
      }
      const plan = { branch: "main", base: rt.worldView(h, "main").node_hash, until, events: batch };
      const p = await rt.previewHistory(h, plan);
      months.push(...p.months);
      await rt.commitHistory(h, plan, p.digest);
      assert.equal((await rt.commitHistory(h, plan, p.digest)).node_hash, rt.worldView(h, "main").node_hash);
      if (!i && !each) {
        assert.equal(rt.readHistory(h, "main", "1936-01-09T10:00")[0].id, "first");
        assert.equal(rt.readHistory(h, "main", "1936-01-09T10:00", "PL").length, 0);
        assert.equal(rt.readHistory(h, "main", "1936-01-09T12:00", "PL").length, 2);
      }
      await rt.replay(h, "main");
      const saved = rt.exportNode(h, "main");
      console.log("独立节点", until, Buffer.byteLength(JSON.stringify(saved)));
      rt.close();
      rt = new CampaignRuntime(":memory:");
      h = rt.importNode(saved);
    }
    return { hash: rt.worldView(h, "main").state_hash, months };
  }
  const end = "1936-03-07T14:20";
  const a = await run([end]);
  assert.equal(a.months.length, 2);
  assert.deepEqual(await run(["1936-01-09T09:00", "1936-01-09T11:00", end], true), a);
  assert.deepEqual(await run(["1936-01-15", "1936-02-01", end]), a);
});
test("三格州、宣称、无主、未知和 17/83", async (t) => {
  const w = compactWorld(world),
    region = "PL/state/82";
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const h = rt.initialize(settings, w, date);
  const distribute = { kind: "allocate", region, metric: "population", total: 100, exceptions: { PL: 17 } };
  const data = {
    branch: "main",
    base: rt.worldView(h, "main").node_hash,
    until: date,
    events: [
      {
        ...event("test", date, [
          { kind: "capital", region, tile: 420, basis: "演练" },
          { kind: "claim", country: "DE", active: true, tile: 420 },
          { ...distribute, exceptions: {} },
          { ...change("PL", "uncontrolled"), tile: 7045 },
          { ...change("PL", "unknown"), tile: 11362 },
          change("PL", "DE"),
          distribute,
          change("DE", "PL"),
        ]),
        locations: [420, 7045, 11362],
      },
    ],
  };
  const p = await rt.previewHistory(h, data);
  const rows = p.results[0].changes;
  assert.deepEqual(rows[5].district.figures[0].values, { DE: 100 });
  assert.deepEqual(rows[6].figures[0].values, { DE: 83, PL: 17 });
  assert.deepEqual(rows[7].district.figures[0].values, { PL: 100 });
  const invalid = structuredClone(data);
  invalid.events[0].changes[6].exceptions.PL = 101;
  await assert.rejects(rt.previewHistory(h, invalid), /超额/);
  await assert.rejects(rt.commitHistory(h, { ...data, until: "1936-01-02" }, p.digest));
  await rt.commitHistory(h, data, p.digest);
  const node = rt.worldView(h, "main");
  assert.equal(node.snapshot.overlay.province_controls[7045].controller_id, "uncontrolled");
  assert.equal(node.snapshot.overlay.province_controls[11362].controller_id, "unknown");
  assert.deepEqual(node.snapshot.funds, w.funds);
});
test("多方关系、单独停火、战斗实绩、改判及签署异版", async (t) => {
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const h = rt.initialize(settings, compactWorld(world), date);
  const base = rt.worldView(h, "main").node_hash;
  const relation = (b, type) => ({ kind: "relation", a: "DE", b, type, directional: false, active: true });
  const battle = {
    ...event("incident", date, [
      relation("PL", "war"),
      relation("FR", "war"),
      { kind: "withdraw", force: "PL/service", count: 13 },
      { kind: "damage", fund: "PL-CENTRAL/coal", amount: 12 },
    ]),
    participants: ["DE", "PL", "FR"],
    locations: [11800],
  };
  const doc = {
    ...event("agreement", date, [relation("PL", "truce")]),
    agreement: "V1",
    participants: battle.participants,
  };
  const plan = { branch: "main", base, events: [battle, doc], until: date };
  let last;
  for (const seat of ["DE/DE/head", "PL/PL/premier", "FR/FR/premier"]) {
    last = rt.bindSeat(h, "main", "government:" + seat, seat, "ai_agent").active_session_token;
    rt.signHistory(last, seat.startsWith("FR") ? { ...doc, agreement: "V2" } : doc);
  }
  await assert.rejects(rt.previewHistory(h, plan), /签署/);
  assert.equal(rt.documents(h, "main").length, 2);
  const other = rt.bindSeat(h, "main", "government:GB/GB/premier", "GB", "ai_agent").active_session_token;
  assert.deepEqual(rt.seatDocuments(other), []);
  assert.equal(rt.seatDocuments(last).find((x) => x.event.agreement === "V1").missing[0], "FR");
  rt.signHistory(last, doc);
  const invalid = structuredClone(battle);
  invalid.changes[2].count = 1e9;
  await assert.rejects(rt.previewHistory(h, { ...plan, events: [invalid] }), /超额/);
  const trial = await rt.previewHistory(h, plan);
  await rt.commitHistory(h, plan, trial.digest);
  const w = rt.worldView(h, "main").snapshot;
  assert.deepEqual(
    w.chronology.relations.map((r) => r.type),
    ["war", "truce"],
  );
  assert.equal(w.funds["PL-CENTRAL/coal"].capacity, world.funds["PL-CENTRAL/coal"].capacity - 12);
  assert.equal(w.military_forces["PL/service"].headcount, world.military_forces["PL/service"].headcount - 13);
  assert.deepEqual(w.overlay, world.overlay);
  await rt.replay(h, "main");
});

test("MCP 改判、同刻排序、分支、拒绝伪造原单及独立节点迟到送达", async (t) => {
  const { RuntimeMcpClient, createRuntimeServer, runtimeMcpUrl } = await import("@worldsim/runtime");
  const { once } = await import("node:events");
  const rt = new CampaignRuntime(":memory:");
  const h = rt.initialize(settings, compactWorld(world), date);
  const { server, close } = createRuntimeServer(rt);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const gm = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:" + server.address().port), h, "events");
  t.after(async () => {
    await gm.close();
    await close();
    rt.close();
  });
  await gm.connect();
  const base = rt.worldView(h, "main").node_hash;
  const plan = {
    base,
    branch: "main",
    until: date,
    events: [
      { ...event("one", date, [change("PL", "DE")]), delivery: [{ country: "PL", at: "1936-01-01T12:00" }] },
      event("two", date, [change("DE", "PL")]),
      event("story", date, []),
    ],
  };
  await assert.rejects(
    gm.call("gm_preview_history", {
      ...plan,
      events: [{ ...plan.events[0], orders: ["sha256:" + "1".repeat(64)] }],
    }),
  );
  const trial = await gm.call("gm_preview_history", plan);
  const altered = structuredClone(plan);
  altered.events[2].title = "校订";
  await assert.rejects(gm.call("gm_commit_history", { ...altered, digest: trial.digest }));
  const saved = await gm.call("gm_commit_history", { ...plan, digest: trial.digest });
  const log=await gm.call("gm_operation_log",{after:0});
  assert.deepEqual(log.map(row=>row.status),["ERR_SCOPE","ok","ERR_STALE_DRAFT","ok"]);
  assert.equal(log.at(-1).node_hash,saved.node_hash);
  assert.equal(log[1].approval,trial.digest);
  assert.equal(log.at(-1).approval,trial.digest);
  assert.equal(JSON.stringify(log).includes("校订"),false);
  assert.equal(JSON.stringify(log).includes(h),false);
  assert.deepEqual((await gm.call("gm_operation_log",{after:2,limit:1}))[0],log[2]);
  assert.throws(()=>rt.operationLog(rt.grantSpectator(h),0,5));
  const after = log.at(-1).sequence;
  await gm.call("gm_read_history", { branch: "main", at: date });
  await assert.rejects(gm.call("gm_read_history", { branch: "main", at: "私有日期" }));
  await assert.rejects(gm.call("gm_wait_for_round", { branch: "missing-private-branch", timeout_ms: 0 }));
  const failures = await gm.call("gm_operation_log", { after });
  assert.deepEqual(failures.map(row => row.operation), ["gm_read_history", "gm_wait_for_round"]);
  assert.equal(failures[0].status, "invalid");
  assert.equal(failures[0].branch, "main");
  assert.equal(failures[1].status, "ERR_SCOPE");
  assert.equal(failures[1].branch, null);
  assert.doesNotMatch(JSON.stringify(failures), /私有日期|missing-private-branch/);
  assert.equal(rt.chronicle(h, saved.node_hash).actual.results.length, 3);
  assert.deepEqual(
    (await gm.call("gm_read_history", { branch: "main", at: date })).map((x) => x.id),
    ["one", "two", "story"],
  );
  await gm.call("fork_branch", { branch: "alt", from_node: base });
  assert.equal(rt.readHistory(h, "alt", date).length, 0);
  const next = new CampaignRuntime(":memory:");
  t.after(() => next.close());
  const key = next.importNode(rt.exportNode(h, "main"));
  const bind = (seat) => next.bindSeat(key, "main", "government:" + seat, seat, "ai_agent").active_session_token;
  const pl = bind("PL/PL/premier"),
    de = bind("DE/DE/head");
  assert.deepEqual(next.seatEvents(pl), []);
  const wait = {
    branch: "main",
    base: next.worldView(key, "main").node_hash,
    until: "1936-01-01T12:01",
    events: [],
  };
  await next.commitHistory(key, wait, (await next.previewHistory(key, wait)).digest);
  assert.equal(next.seatEvents(pl)[0].event.id, "one");
  assert.deepEqual(next.seatEvents(de), []);
});
test("无地仍能履职，明示终止失权，单向承认独立于交战", async (t) => {
  const w = compactWorld(world);
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const h = rt.initialize(settings, w, date);
  const tiles = Object.keys(w.overlay.province_controls)
    .map(Number)
    .filter((id) => w.overlay.province_controls[id].controller_id === "PL");
  const transfer = {
    ...event(
      "all",
      date,
      tiles.map((tile) => ({ ...change("PL", "DE"), tile })),
    ),
    locations: tiles,
  };
  const plan = {
    branch: "main",
    base: rt.worldView(h, "main").node_hash,
    until: date,
    events: [
      transfer,
      event("recognition", date, [
        { kind: "relation", type: "recognize", a: "DE", b: "PL", directional: true, active: true },
      ]),
    ],
  };
  await rt.commitHistory(h, plan, (await rt.previewHistory(h, plan)).digest);
  const canAct = () => rt.atlasView(h, "main").seats.some((s) => s.seat_id === "government:PL/PL/premier");
  assert.ok(canAct());
  const prior = rt.worldView(h, "main");
  assert.equal(prior.snapshot.chronology.relations.length, 1);
  const end = {
    ...plan,
    base: prior.node_hash,
    events: [event("end", date, [{ kind: "terminate", country: "PL" }])],
  };
  await rt.commitHistory(h, end, (await rt.previewHistory(h, end)).digest);
  assert.ok(!canAct());
  assert.equal(rt.readHistory(h, "main", date).length, 3);
});
test("到期款不足不透支，跨节点待办保留", async (t) => {
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const h = rt.initialize(settings, compactWorld(world), date);
  const doc = {
    ...event("debt", date, [{ kind: "payment", from: "PL", to: "DE", currency: "PLN", amount: 1e12, due: date }]),
    agreement: "V1",
  };
  for (const seat of ["DE/DE/head", "PL/PL/premier"]) {
    rt.signHistory(rt.bindSeat(h, "main", "government:" + seat, seat, "ai_agent").active_session_token, doc);
  }
  const plan = { branch: "main", base: rt.worldView(h, "main").node_hash, until: date, events: [doc] };
  const p = await rt.previewHistory(h, plan);
  assert.ok(p.payments[0].blocked);
  await rt.commitHistory(h, plan, p.digest);
  const restored = rt.exportNode(h, "main").snapshot;
  assert.equal(restored.chronology.pending.length, 1);
  assert.equal(restored.actors["PL-CENTRAL/treasury"].cash, world.actors["PL-CENTRAL/treasury"].cash);
});

test("跨部门实绩、产权和分席回执随原子发布，重复提交不重发", async (t) => {
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const h = rt.initialize(settings, compactWorld(world), date);
  const account = "PL-CENTRAL/coal-operator";
  const plan = {
    branch: "main",
    base: rt.worldView(h, "main").node_hash,
    until: date,
    events: [
      {
        ...event("local", date, [
          { kind: "stock_loss", account, good: "coal", amount: 2 },
          { kind: "damage", fund: "PL-CENTRAL/coal", amount: 1 },
        ]),
        participants: ["FR", "DE"],
        locations: [11800],
        delivery: [{ country: "FR", at: date }],
      },
    ],
  };
  const preview = await rt.previewHistory(h, plan);
  const invalid = structuredClone(plan);
  invalid.events[0].changes[0].amount = 1e8;
  await assert.rejects(rt.previewHistory(h, invalid), /库存不足/);
  assert.equal(rt.worldView(h, "main").node_hash, plan.base);
  const { node_hash } = await rt.commitHistory(h, plan, preview.digest);
  await rt.commitHistory(h, plan, preview.digest);
  const { actual, receipts } = rt.chronicle(h, node_hash);
  assert.equal(actual.journal.length, 2);
  assert.equal(receipts.host.events[0].changes[0].country, "PL");
  assert.equal(receipts.host.events[0].changes[1].owner, world.funds["PL-CENTRAL/coal"].owner_id);
  const audience = "seat/government:FR/FR/premier";
  assert.deepEqual(Object.keys(receipts).sort(), ["host", audience]);
  assert.equal(receipts[audience].events.length, 1);
  assert.equal(receipts[audience].events[0].event.changes[1].owner, undefined);
  const fresh = rt.worldView(h, "main").snapshot;
  assert.equal(fresh.actors[account].inventory.coal, world.actors[account].inventory.coal - 2);
  await rt.replay(h, "main");
});

test("条款付款检查实际国库、现任及授权，缺权时不使用其他账户", async (t) => {
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const w = compactWorld(world);
  w.mandates["econ/PL/transfer_money"].active = false;
  const h = rt.initialize(settings, w, date);
  const doc = {
    ...event("owed", date, [{ kind: "payment", from: "PL", to: "DE", currency: "PLN", amount: 1, due: date }]),
    agreement: "signed",
  };
  for (const seat of ["DE/DE/head", "PL/PL/premier"])
    rt.signHistory(rt.bindSeat(h, "main", "government:" + seat, seat, "ai_agent").active_session_token, doc);
  const plan = { branch: "main", base: rt.worldView(h, "main").node_hash, until: date, events: [doc] };
  const preview = await rt.previewHistory(h, plan);
  assert.equal(preview.payments[0].blocked, "no_authority");
  const saved = await rt.commitHistory(h, plan, preview.digest);
  const { receipts } = rt.chronicle(h, saved.node_hash);
  assert.equal(receipts["seat/government:PL/PL/premier"].payments[0].blocked, "no_authority");
  assert.deepEqual(receipts["seat/government:FR/FR/premier"].payments, []);
  assert.equal(rt.worldView(h, "main").snapshot.chronology.pending[0].amount, 1);
});
test("实际时点查询不依赖中间节点，拒绝预读未来", async (t) => {
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const h = rt.initialize(settings, compactWorld(world), date);
  const base = rt.worldView(h, "main").node_hash;
  const plan = {
    branch: "main",
    base,
    events: [events[0], event("return", "1936-01-09T11:00", [change("DE", "PL")])],
    until: "1936-01-10",
  };
  const saved = await rt.commitHistory(h, plan, (await rt.previewHistory(h, plan)).digest);
  assert.equal((await rt.historyAt(h, "main", "1936-01-09T10:00", 420)).controller, "DE");
  assert.equal((await rt.historyAt(h, "main", "1936-01-09T11:00", 420)).controller, "PL");
  assert.equal((await rt.historyAt(h, "main", date, 420)).controller, "PL");
  await assert.rejects(rt.historyAt(h, "main", "1936-01-11", 420));
  assert.equal(rt.worldView(h, "main").node_hash, saved.node_hash);
});
