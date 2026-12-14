import assert from "node:assert/strict";
import test from "node:test";
import { AgentToolkit } from "../dist/tools.js";
import { decisionBriefing } from "../dist/model-context.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { runDecisionAgents } from "../dist/decision-agents.js";
import { session, instructions, respond } from "../../runtime/test/directive-session.mjs";
import { identity, seat } from "../../runtime/test/directive-fixture.mjs";

test("组织公务工具只在本轮实发后可见，紧凑上下文保留待办，不注入材料全文", async () => {
  const calls = [];
  const toolkit = new AgentToolkit({ branch: "main", seatId: "first", roundId: "round", dryRun: false, hasDeliveredBriefing: true,
    callMcp: async (name, args) => { calls.push({ name, args }); return {}; } });
  const has = () => toolkit.definitions().some(d => d.function.name === "world_query_directives");
  const refresh = organization => toolkit.refreshCapabilities(async () => ({ organization, views: [], receipt_nodes: [], formal_contacts: [] }));
  await refresh(false);
  assert.equal(has(), false);
  await refresh(true);
  assert.ok(has());
  assert.ok((await toolkit.execute("world_query_directives",'{"directive_id":"item"}')).ok);
  assert.equal((await toolkit.execute("world_query_directives",'{"branch":"hidden"}')).ok, false);
  assert.deepEqual(calls,[{ name:"query_directives", args:{ branch:"main", directive_id:"item" } }]);
  const compact = decisionBriefing({ views:{}, intel:[], organization:{ actors:[{ office:"first" }], orders:[],
    records:[{ directive_id:"item", status:"delivered", respond_as:{ office:"first" }, text:"正文" }] } }, "compact", true);
  assert.deepEqual(compact.organization.pending, [{ directive_id:"item", status:"delivered" }]);
  assert.doesNotMatch(JSON.stringify(compact),/正文/);
});


test("单席离线模型按真实 HTTP MCP 提示查实发件并独立异议，主持不得代转执行", async t => {
  const s = await session();
  t.after(() => s.close());
  const round = await s.begin(["finance"]);
  await s.submit(round, "finance", [instructions()[1]]);
  await s.publish();
  const { register } = await s.records();
  await s.bind("first", "one-offline-model", "ai_agent");
  await s.begin(["first"]);
  const requests = [];
  const model = createServer(async (request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    for await (const chunk of request) raw += chunk;
    const data = JSON.parse(raw);
    requests.push(data);
    const message = requests.length === 1 ?
      { tool_calls: [{ id: "lookup", type: "function", function: { name: "world_query_directives",
        arguments: JSON.stringify({ directive_id: register.directive_id }) } }] } :
      { content: JSON.stringify({ submission_status: "submitted",
        items: [respond("first", register, "object", "登记口径有疑义，请复核")] }) };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "offline-" + requests.length, choices: [{ message }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => new Promise(resolve => model.close(resolve)));
  const [result] = await runDecisionAgents({ runtime: s.url, branch: "main", baseUrl: "http://127.0.0.1:" + model.address().port,
    apiKey: "offline", model: "fixture", timeoutMs: 10000, concurrency: 1, stream: false, enableTools: true, maxToolSteps: 1,
    memoryPath: ":memory:", politicalAdjudication: true }, [{ id: seat("first"), token: s.tokens.first, role: "登记负责人" }]);
  assert.equal(result.status, "submitted", JSON.stringify(result));
  assert.equal(result.tool_calls, 1);
  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools.some(t => t.function.name === "world_query_directives"));
  assert.ok(JSON.stringify(requests[0].messages).includes(register.directive_id));
  const details = requests[1].messages.find(message => message.role === "tool").content;
  assert.ok(details.includes(register.text) && details.includes("respond_as"));
  assert.ok(!details.includes("observers"));
  const bundle = await s.freeze();
  assert.equal(bundle.commands.length, 0);
  await s.publish(bundle);
  const original = (await s.records()).register;
  assert.equal(original.status, "object");
  assert.deepEqual(original.responses[0].actor, identity("first"));
  assert.equal(original.responses[0].text, "登记口径有疑义，请复核");
});
