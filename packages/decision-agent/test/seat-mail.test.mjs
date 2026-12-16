import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { test } from "node:test";
import { newWorld } from "@worldsim/core";
import { CampaignRuntime, RuntimeMcpClient, RuntimeMcpError, createRuntimeServer, runtimeMcpUrl } from "@worldsim/runtime";
import { OocFeedbackStore, SeatMailCoordinator, WorkspaceManager, createFileAgentContextProvider, runActivityRound, runDecisionAgents } from "@worldsim/decision-agent";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";

const branch = "main";
const due = () => new Date(Date.now() + 30_000).toISOString();
const names = ["A", "B", "C"];

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

function initialize(filename) {
  const runtime = new CampaignRuntime(filename);
  const host = runtime.initialize({ spectators_enabled: true,
    seats: names.map(seat_id => ({ seat_id, tier: 2, actor_ids: [], mandate_ids: [] })),
    scopes: names.map(seat_id => ({ scope_id: seat_id, seat_id, owned_actor_ids: [], allowed_query_views: [], intel_channels: [] })),
  }, newWorld(), "1936-01-01");
  const seats = names.map(id => ({ id, role: id, objective: "测试联络", token: runtime.bindSeat(host, branch, id, id, "ai_agent").active_session_token }));
  return { runtime, host, seats };
}

test("重复断线后续听使用原游标，收尾不丢掉已经完成的席位工作", async () => {
  const cursors = [];
  const host = { async call(tool, args) {
    if (tool === "gm_announce_mail_cutoff") return { deadline: due() };
    cursors.push(args.after);
    if (cursors.length <= 3) throw new RuntimeMcpError(tool, "ERR_TRANSPORT_DISCONNECT");
    if (cursors.length === 4) return { reason: "letters_pending", recipients: [{ seat_id: "B", sequence: 9 }] };
    return { reason: "no_active_round", recipients: [] };
  } };
  const mail = new SeatMailCoordinator({ host, branch, phase: "activity", phaseId: "fixture",
    deadline: due(), finishAfterMs: 1000 }, []);
  assert.equal(await mail.run(async () => "saved"), "saved");
  assert.deepEqual(cursors, [0, 0, 0, 0, 9]);
});

test("监听抛出持续断线时，运行器仍能遵循已确认的收尾截止", async () => {
  const host = { async call(tool) {
    if (tool === "gm_announce_mail_cutoff") return { deadline: new Date(Date.now() + 5).toISOString() };
    throw new RuntimeMcpError(tool, "ERR_TRANSPORT_DISCONNECT");
  } };
  const mail = new SeatMailCoordinator({ host, branch, phase: "decision", phaseId: "fixture",
    deadline: due(), finishAfterMs: 5 }, []);
  assert.equal(await mail.run(async () => "saved"), "saved");
});

test("持久信件区分取件、已读、处理和回复，跨阶段与重启保持权限和去重", async t => {
  const dir = await mkdtemp(join(tmpdir(), "worldsim-letters-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = join(dir, "campaign.sqlite");
  const first = initialize(filename);
  const { host, seats: [a, b, c] } = first;
  const activity = first.runtime.openActivityRound(host, branch, { seat_ids: ["A", "B"], auto_deliver: true, deadline: due() });
  const phase_id = activity.activity_round_id;
  const idle = first.runtime.waitForSeatLetters(host, branch, { phase_id, after: 0, timeout_ms: 5000 });
  const request = { phase_id, request_id: "send-a", recipient: "B", text: "第一封" };
  const letter = first.runtime.sendSeatLetter(a.token, request);
  assert.deepEqual((await idle).recipients, [{ seat_id: "B", sequence: letter.sequence }]);
  assert.deepEqual(first.runtime.seatLetters(c.token), []);
  assert.throws(() => first.runtime.readSeatLetter(c.token, letter.message_id), { code: "ERR_SCOPE" });
  assert.equal(first.runtime.readSeatLetter(b.token, letter.message_id).handled_at, null);
  const second = first.runtime.sendSeatLetter(a.token, { ...request, request_id: "send-b", text: "第二封" });
  first.runtime.closeActivityRound(host, branch, { activity_round_id: phase_id });
  first.runtime.close();
  const runtime = new CampaignRuntime(filename);
  t.after(() => runtime.close());
  assert.deepEqual(runtime.seatLetters(b.token, 0, true).map(row => row.message_id), [letter.message_id, second.message_id]);
  assert.ok(runtime.seatLetters(b.token, 0, true)[0].read_at);
  assert.equal(runtime.sendSeatLetter(a.token, request).message_id, letter.message_id);
  assert.throws(() => runtime.sendSeatLetter(a.token, { ...request, text: "内容篡改" }), { code: "ERR_INVALID_INPUT" });
  const decision = openReviewedFixture(runtime, host, branch, due(), ["A"]);
  const reply = runtime.sendSeatLetter(b.token, { phase_id: decision.round_id, request_id: "reply", recipient: "A", text: "确认",
    reply_to: letter.message_id });
  assert.equal(reply.phase, "decision");
  assert.deepEqual(runtime.seatLetters(b.token, 0, true).map(row => row.message_id), [second.message_id]);
  assert.equal(runtime.readSeatLetter(b.token, letter.message_id).handling, "replied");
  assert.equal(runtime.readSeatLetter(b.token, second.message_id, true).handling, "confirmed");
  assert.throws(() => runtime.submit(b.token, { ...decision, seat_id: "B", submission_id: "not-authorized",
    submission_status: "abstained", items: [] }), { code: "ERR_STALE_ROUND" });
  const successor = runtime.bindSeat(host, branch, "B", "other", "ai_agent");
  assert.deepEqual(runtime.seatLetters(successor.active_session_token), []);
  assert.throws(() => runtime.seatLetters(b.token), { code: "ERR_AUTHENTICATION" });
});

test("自由阶段与正式阶段即时唤醒，未交单席回信在 A 交单前送达，反馈独立落盘", async t => {
  const dir = await mkdtemp(join(tmpdir(), "worldsim-mail-integration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { runtime, host, seats: [a, b, c] } = initialize(join(dir, "campaign.sqlite"));
  const feedbackFile = join(dir, "ooc-feedback.jsonl");
  const workspaceBaseDir = join(dir, "workspaces");
  const provider = createFileAgentContextProvider({ workspaceBaseDir, oocFeedbackPath: feedbackFile });
  const api = createRuntimeServer(runtime, { agentContext: provider, allowObserverAgentContext: true, observerToken: runtime.grantSpectator(host) });
  const address = await listen(api.server);
  const gm = new RuntimeMcpClient(runtimeMcpUrl(address), host, "letters-test-host");
  t.after(async () => { await gm.close(); await api.close(); provider.close(); runtime.close(); });
  await gm.connect();
  let phase = "activity";
  const attempts = new Map();
  const evidence = [];
  const relay = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      if (phase === "timeout") return;
      const messages = input.messages;
      const currentSeat = JSON.parse(messages[1].content).role;
      const wake = messages[0].content.includes("你因收到新信");
      const pending = messages.filter(row => row.role === "user" && row.content.startsWith("待处理席间信件\n"))
        .flatMap(row => JSON.parse(row.content.slice(row.content.indexOf("\n") + 1)));
      const key = [phase, currentSeat, wake].join("/");
      const step = attempts.get(key) ?? 0;
      attempts.set(key, step + 1);
      const tool = (name, args, index = 0) => ({ id: "call-" + step + "-" + index, type: "function",
        function: { name, arguments: JSON.stringify(args) } });
      let message;
      if (wake && currentSeat === "B" && !pending.length) {
        message = { content: "已处理。" };
      } else if (wake && currentSeat === "B") {
        assert.ok(JSON.parse(messages[1].content).contacts.includes("A"));
        assert.equal(pending.length, 1);
        assert.ok(input.tools.every(row => !/submit|offer|respond/u.test(row.function.name)));
        const original = pending[0];
        evidence.push([phase, step, original.message_id]);
        message = { content: null, tool_calls: step === 0 ? [tool("world_read_letter", { message_id: original.message_id }),
          tool("activity_list_feed", {}, 1)] : [tool("world_send_letter", { request_id: "reply-" + phase, recipient: "A",
            reply_to: original.message_id, text: "已核对资料并回复" })] };
      } else if (currentSeat === "A") {
        if (step === 0) {
          const item = { category: "tool_or_ux_friction", severity: "minor", title: "单位说明", detail: "测试工程反馈" };
          message = { content: null, tool_calls: [tool("world_send_letter", { request_id: "send-" + phase, recipient: "B", text: "请先核对资料" }),
            tool("world_report_engineering_feedback", { request_id: "units-" + phase, item }, 1),
            tool("world_report_engineering_feedback", { request_id: "units-" + phase, item }, 2)] };
        } else if (step === 1 && !pending.length) {
          message = { content: null, tool_calls: [tool("world_wait_letters", { after: 0, timeout_ms: 3000 })] };
        } else if (pending.length) {
          assert.equal(pending[0].sender_seat_id, "B");
          message = { content: null, tool_calls: [tool("world_handle_letter", { message_id: pending[0].message_id })] };
        } else {
          assert.equal(runtime.seatLetters(a.token, 0, true).length, 0);
          message = { content: JSON.stringify(phase === "activity" ? { activity_status: "quiet", items: [] } :
            { submission_status: "abstained", rationale: "已收信并阅读", items: [] }) };
        }
      } else {
        message = { content: JSON.stringify({ activity_status: "quiet", items: [] }) };
      }
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ id: key + "/" + step, model: input.model, choices: [{ message }] }));
    } catch (error) {
      evidence.push(error);
      response.writeHead(500).end();
    }
  });
  const baseUrl = await listen(relay);
  t.after(() => new Promise(resolve => relay.close(resolve)));
  const options = { runtime: address, branch, baseUrl, apiKey: "local-fixture", model: "fixture-chat", apiFormat: "chat_completions", stream: false,
    timeoutMs: 10000, concurrency: 1, maxToolSteps: 8, enableTools: true,
    memoryPath: join(dir, "memory.sqlite"), workspaceBaseDir };
  const activity = runtime.openActivityRound(host, branch, { seat_ids: ["A", "B", "C"], deadline: due(), auto_deliver: true });
  const activityMail = new SeatMailCoordinator({ ...options, host: gm, phase, phaseId: activity.activity_round_id,
    deadline: activity.deadline, feedbackFile }, [a, b, c]);
  const activities = await activityMail.run(() => runActivityRound({ ...options, mail: activityMail }, [a, b, c]));
  assert.deepEqual(activities.map(row => row.status), ["quiet", "quiet", "quiet"], JSON.stringify(evidence));
  runtime.closeActivityRound(host, branch, { activity_round_id: activity.activity_round_id });
  phase = "decision";
  const decision = openReviewedFixture(runtime, host, branch, due(), ["A"]);
  const deadline = runtime.roundStatus(host, branch).round.deadline;
  const decisionMail = new SeatMailCoordinator({ ...options, host: gm, phase, phaseId: decision.round_id, deadline, feedbackFile }, [a, b, c]);
  const submitted = await decisionMail.run(() => runDecisionAgents({ ...options, mail: decisionMail }, [a]));
  assert.equal(submitted[0].status, "submitted", JSON.stringify(evidence));
  assert.equal(evidence.length, 4);
  for (const name of ["activity", "decision"]) {
    const rows = evidence.filter(row => Array.isArray(row) && row[0] === name);
    assert.equal(rows.length, 2);
    assert.equal(attempts.get(name+"/B/true"),2,"回函清空待办后不再多调一次模型");
    assert.equal(rows[0][2], rows[1][2], "已读未处理时重复提醒同一 ID");
  }
  assert.equal(runtime.seatLetters(a.token, 0, true).length, 0);
  assert.equal(runtime.seatLetters(b.token, 0, true).length, 0);
  assert.deepEqual(runtime.seatLetters(c.token), []);
  const feedback = new OocFeedbackStore(feedbackFile).readAll();
  assert.deepEqual(feedback.map(row => [row.stage, row.branch, row.seat_id]), [["activity", branch, "A"], ["decision", branch, "A"]]);
  const observe = await fetch(address + "/observe/agent-context/seat?seat_id=A");
  assert.deepEqual((await observe.json()).ooc_feedback, []);
  const own = await fetch(address + "/api/agent-context/seat?seat_id=A", { headers: { authorization: "Bearer " + a.token } });
  assert.equal((await own.json()).ooc_feedback.length, 2);
  const identity = runtime.seatContext(a.token);
  const workspace = new WorkspaceManager({ baseDir: options.workspaceBaseDir, campaignId: identity.campaign_id });
  try {
    const seat = workspace.seat("A");
    assert.match(await readFile(join(seat.rootDir, "01-shared-guide.md"), "utf8"), /world_report_engineering_feedback/u);
    assert.throws(() => seat.workspaceWrite("01-shared-guide.md", "no"), { code: "READ_ONLY_PATH" });
  } finally { workspace.close(); }
  const frozen = runtime.freeze(host, branch);
  const anchor = runtime.adjudicationInput(host, branch).anchor;
  const preview = await runtime.previewTurn(host, { ...anchor, bundle_id: "mail-fixture", rules_version: "fixed-v1",
    gm_mode: "human", frozen_submission_hashes: frozen.map(row => row.content_hash), rulings: [], commands: [], loaded_skills: [] });
  assert.equal(preview.kind, "valid", JSON.stringify(preview));
  const committed = runtime.commitTurn(host, branch, preview.bundle_digest);
  assert.equal((await runtime.replay(host, branch)).at(-1).node_hash, committed.node_hash);

  phase = "timeout";
  const stalled = runtime.openActivityRound(host, branch, { seat_ids: ["C"], deadline: due(), auto_deliver: true });
  const stalledMail = new SeatMailCoordinator({ ...options, host: gm, phase: "activity", phaseId: stalled.activity_round_id,
    deadline: stalled.deadline, feedbackFile }, [c]);
  const failed = await stalledMail.run(() => runActivityRound({ ...options, timeoutMs: 1500, mail: stalledMail }, [c]));
  assert.equal(failed[0].status, "failed");
  assert.match(new OocFeedbackStore(feedbackFile).readAll({ seatId: "C" })[0].items[0].detail, /时限/u);
});

test("固定收尾与私密主持答复跨重启留痕，冻结不等待未答问题", async t => {
  const dir = await mkdtemp(join(tmpdir(), "worldsim-gm-questions-"));
  const file = join(dir, "campaign.sqlite");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { runtime, host, seats: [a, b] } = initialize(file);
  const activity = runtime.openActivityRound(host, branch, { seat_ids: ["A"], deadline: due() });
  const phase_id = activity.activity_round_id;
  const notice = runtime.seatMessages(a.token)[0];
  const q = { phase_id, request_id: "rule-1", category: "rules", text: "结果属于哪一月？", message_id: notice.message_id };
  const question = runtime.askGm(a.token, q);
  assert.equal(runtime.askGm(a.token, q).question_id, question.question_id);
  assert.throws(() => runtime.askGm(a.token, { ...q, text: "另一问题" }), { code: "ERR_WORKFLOW" });
  assert.throws(() => runtime.askGm(b.token, q), { code: "ERR_SCOPE" });
  assert.deepEqual(runtime.seatQuestions(b.token), []);
  const listen = runtime.waitForSeatLetters(host, branch, { phase_id, after: 0, after_answer: 0, timeout_ms: 1000 });
  const resolution = { request_id: "answer-1", disposition: "answered", text: "以实发回执列明的结算月份为准。" };
  const answer = runtime.resolveGmQuestion(host, question.question_id, resolution);
  assert.deepEqual((await listen).answers, [{ seat_id: "A", sequence: answer.answers[0].sequence }]);
  assert.deepEqual(runtime.resolveGmQuestion(host, question.question_id, resolution), answer);
  const second = runtime.askGm(a.token, { ...q, request_id: "rule-2" });
  const cutoff = runtime.announceMailCutoff(host, branch, phase_id, 0);
  assert.deepEqual(runtime.announceMailCutoff(host, branch, phase_id, 5000), cutoff);
  assert.equal((await runtime.waitForSeatLetters(host, branch, { phase_id, after: 0, after_answer: 0, timeout_ms: 1000 })).reason, "no_active_round");
  runtime.closeActivityRound(host, branch, { activity_round_id: phase_id });
  runtime.resolveGmQuestion(host, second.question_id, { ...resolution, request_id: "late" });
  runtime.close();
  const reopened = new CampaignRuntime(file);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.announceMailCutoff(host, branch, phase_id, 30000), cutoff);
  assert.equal(reopened.seatQuestions(a.token).length, 2);
  const swapped = reopened.bindSeat(host, branch, "A", "new-A", "ai_agent");
  assert.deepEqual(reopened.seatQuestions(swapped.active_session_token), []);
});

test("仅由主持答复唤醒的席位仍能接收自己的工具结果", async t => {
  const dir = await mkdtemp(join(tmpdir(), "worldsim-gm-tool-loop-"));
  const { runtime, host, seats } = initialize(join(dir, "campaign.sqlite"));
  const [a] = seats;
  const phase = runtime.openActivityRound(host, branch, { seat_ids: ["A"], deadline: due() });
  const question = runtime.askGm(a.token, { phase_id: phase.activity_round_id, request_id: "rules", category: "rules", text: "查什么？" });
  const http = createRuntimeServer(runtime);
  const url = await listen(http.server);
  let receiveTool;
  const receivedTool = new Promise(resolve => { receiveTool = resolve; });
  const llm = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const input = JSON.parse(Buffer.concat(parts).toString("utf8"));
    const reply = input.messages.some(row => row.role === "tool") ? { content: "已核对。" } : {
      tool_calls: [{ id: "capability", type: "function", function: { name: "world_capabilities", arguments: "{}" } }],
    };
    if (reply.content) receiveTool();
    res.end(JSON.stringify({ choices: [{ message: reply }] }));
  });
  const baseUrl = await listen(llm);
  const gm = new RuntimeMcpClient(runtimeMcpUrl(url), host, "answers-integration-test");
  t.after(async () => {
    await gm.close();
    await http.close();
    runtime.close();
    llm.close();
    await rm(dir, { recursive: true, force: true });
  });
  await gm.connect();
  const mail = new SeatMailCoordinator({ host: gm, runtime: url, branch, baseUrl, apiKey: "mock", model: "mock",
    apiFormat: "chat_completions", phase: "activity", phaseId: phase.activity_round_id, deadline: phase.deadline, timeoutMs: 3000 }, seats);
  await mail.run(async () => {
    runtime.resolveGmQuestion(host, question.question_id, { request_id: "answer", disposition: "answered", text: "请检查本席当前工具。" });
    let timer;
    try {
      await Promise.race([receivedTool, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("工具结果未送给模型")), 3500); })]);
    } finally {
      clearTimeout(timer);
    }
  });
});

test("忙席在下一步领取主持答复，请求失败可原样重取，确认后不重复注入", async () => {
  const mail = new SeatMailCoordinator({ phase: "decision", phaseId: "formal", deadline: due() }, []);
  const convo = [{ role: "system", content: "fixture" }];
  const seen = [];
  const confirmations = [];
  const call = async (name, args) => {
    if (name === 'seat_confirm_answers') return confirmations.push(args);
    assert.equal(name, "seat_model_inbox");
    seen.push(args.after);
    return { pending: [], questions: [{ phase_id: "formal", question_id: "q", question: { text: "单位是什么" },
      answers: [{ sequence: 7, text: "本币", disposition: "answered" }] }] };
  };
  const failed = await mail.modelInbox("A", convo, call);
  assert.match(failed.messages.at(-1).content, /本币/u);
  const retried = await mail.modelInbox("A", convo, call);
  assert.deepEqual(retried.messages, failed.messages);
  assert.deepEqual(confirmations, []);
  await retried.confirm();
  assert.deepEqual(confirmations, [{phase_id:'formal', sequences:[7]}]);
  const next = await mail.modelInbox("A", convo, call);
  assert.equal(next.messages, convo);
  assert.deepEqual(seen, [0, 0, 7]);
  assert.equal(convo.filter(message => message.content.includes("本币")).length, 1);
  const resumed = [{ role: "system", content: "new model session" }];
  assert.match((await mail.modelInbox("A", resumed, call)).messages.at(-1).content, /本币/u);
  assert.equal((await mail.modelInbox("A", resumed, call, true)).messages, resumed);
  assert.deepEqual(seen, [0, 0, 7, 0, 7]);
});
