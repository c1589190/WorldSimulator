import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentToolkit } from "../dist/tools.js";

test("按简报和当前读权提供编制工具，不向模型暴露整树或写接口", async () => {
  const calls = [];
  const options = { branch: "main", seatId: "east", roundId: "round", dryRun: false,
    callMcp: async (name, args) => { calls.push({ name, args }); return {}; } };
  const names = toolkit => toolkit.definitions().map(tool => tool.function.name).filter(name => name.includes("formation"));
  assert.deepEqual(names(new AgentToolkit({ ...options, hasDeliveredBriefing: false })), []);
  const toolkit = new AgentToolkit({ ...options, hasDeliveredBriefing: true });
  const refresh = views => toolkit.refreshCapabilities(async () => ({ views, receipt_nodes: [], formal_contacts: [] }));
  await refresh(["map", "forces"]);
  assert.deepEqual(names(toolkit), ["world_query_formations"]);
  assert.equal((await toolkit.execute("world_query_formations", "{}")).ok, true);
  assert.equal((await toolkit.execute("world_query_formations", '{"force_id":"east","limit":5,"offset":2}')).ok, true);
  assert.equal((await toolkit.execute("world_query_formations", '{"branch":"private"}')).ok, false);
  assert.deepEqual(calls, [
    { name: "query_formations", args: { branch: "main", detail: false, limit: 10 } },
    { name: "query_formations", args: { branch: "main", detail: true, force_id: "east", limit: 5, offset: 2 } },
  ]);
  await refresh(["map"]);
  assert.deepEqual(names(toolkit), []);
});
