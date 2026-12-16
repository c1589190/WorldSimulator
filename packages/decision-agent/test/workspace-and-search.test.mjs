import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import {
  DeepSeekSearchProvider,
  WebResearchError,
  WebResearchTool,
  createSearchProvider,
  detectSpoilerFlags,
  validatePublicHttpUrl,
} from "../dist/search/index.js";
import { WorkspaceError, WorkspaceManager } from "../dist/workspace.js";

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SeatWorkspace initializes standard layout, keeps OOC isolated, and protects read-only files", () => {
  const base = makeTempDir("ws-init-");
  const manager = new WorkspaceManager({ baseDir: base, campaignId: "campaign-1936" });
  try {
    assert.ok(!manager.oocFeedbackDir.startsWith(manager.workspacesDir), "OOC feedback dir must live outside workspaces/");
    assert.ok(existsSync(manager.oocFeedbackDir));

    const wsA = manager.seat("government:DE/DE/head");
    const wsB = manager.seat("government:DE/DE_head");
    assert.notEqual(wsA.rootDir, wsB.rootDir, "distinct seat IDs must never collide on disk");
    assert.deepEqual(manager.listKnownSeats(), ["government:DE/DE/head", "government:DE/DE_head"]);

    const dirs = wsA.workspaceList().map(e => `${e.path}:${e.kind}:${e.writable}`);
    assert.ok(dirs.includes("drafts:dir:true"));
    assert.ok(dirs.includes("inbox-archive:dir:false"));
    assert.ok(dirs.includes("working-notes:dir:true"));

    const firstCharter = wsA.syncCharter({
      seat_id: "government:DE/DE/head",
      country: "DE",
      office: "Reichskanzler",
      role: "德国国家元首",
      objective: "维持工业产能并平衡外汇",
    }, { roundId: "round-1" });
    assert.equal(firstCharter.changed, true);

    const secondCharter = wsA.syncCharter({
      seat_id: "government:DE/DE/head",
      country: "DE",
      office: "Reichskanzler",
      role: "德国国家元首",
      objective: "维持工业产能并平衡外汇",
    });
    assert.equal(secondCharter.changed, false);

    const charterRead = wsA.workspaceRead("00-charter.md");
    assert.equal(charterRead.writable, false);
    assert.match(charterRead.content, /Reichskanzler/);

    assert.throws(
      () => wsA.workspaceWrite("00-charter.md", "tampered"),
      err => err instanceof WorkspaceError && err.code === "READ_ONLY_PATH",
    );
    assert.throws(
      () => wsA.workspaceDelete("00-charter.md"),
      err => err instanceof WorkspaceError && err.code === "READ_ONLY_PATH",
    );

    const msg = {
      draft_id: "d1",
      version: 1,
      branch: "main",
      seat_id: "government:DE/DE/head",
      participant_id: "p1",
      kind: "briefing",
      base_node_hash: "node-1",
      round_id: "round-1",
      payload: { note: "1936年2月季度简报" },
      digest: "abc",
      state: "delivered",
      created_at: "2026-01-01T00:00:00Z",
      approved_at: "2026-01-01T00:00:00Z",
      message_id: "msg-001",
      sequence: 7,
      sent_at: "2026-01-01T00:01:00Z",
      read_at: null,
    };
    const synced1 = wsA.syncInboxMessage(msg);
    assert.equal(synced1.changed, true);
    const synced2 = wsA.syncInboxMessage(msg);
    assert.equal(synced2.changed, false);

    const msgRead = wsA.workspaceRead(synced1.path);
    assert.equal(msgRead.writable, false);
    assert.match(msgRead.content, /1936年2月季度简报/);

    assert.throws(
      () => wsA.workspaceWrite(synced1.path, "{}"),
      err => err instanceof WorkspaceError && err.code === "READ_ONLY_PATH",
    );
  } finally {
    manager.close();
  }
});

test("SeatWorkspace supports read/write/patch/delete, rejects escapes/symlinks, and enforces quotas", () => {
  const base = makeTempDir("ws-ops-");
  const outsideFile = join(base, "outside-secret.txt");
  writeFileSync(outsideFile, "TOP SECRET", "utf8");

  const manager = new WorkspaceManager({
    baseDir: base,
    campaignId: "c1",
    limits: { maxFileBytes: 120, maxWorkspaceBytes: 220, maxFiles: 3 },
  });
  try {
    const ws = manager.seat("government:GB/GB/premier");
    const wr = ws.workspaceWrite("working-notes/brief-summary.md", "line1\nalpha target\nline3\nalpha target\n", {
      roundId: "r1",
    });
    assert.ok(wr.bytes > 0);

    const partial = ws.workspaceRead("working-notes/brief-summary.md", { startLine: 2, endLine: 3 });
    assert.equal(partial.start_line, 2);
    assert.equal(partial.end_line, 3);
    assert.equal(partial.content, "alpha target\nline3");
    assert.equal(partial.truncated, false);

    const truncated = ws.workspaceRead("working-notes/brief-summary.md", { maxChars: 10 });
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.content.length, 10);

    assert.throws(
      () => ws.workspacePatch("working-notes/brief-summary.md", "nonexistent", "x"),
      err => err instanceof WorkspaceError && err.code === "PATCH_TARGET_NOT_FOUND",
    );
    assert.throws(
      () => ws.workspacePatch("working-notes/brief-summary.md", "alpha target", "beta"),
      err => err instanceof WorkspaceError && err.code === "PATCH_TARGET_AMBIGUOUS",
    );

    const patchedAll = ws.workspacePatch("working-notes/brief-summary.md", "alpha target", "beta", {
      roundId: "r1",
      replaceAll: true,
    });
    assert.equal(patchedAll.replacements, 2);
    assert.match(ws.workspaceRead("working-notes/brief-summary.md").content, /beta/);

    for (const badPath of [
      "../ooc-feedback/leak.md",
      "working-notes/../../outside.md",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "working-notes/bad\0.md",
    ]) {
      assert.throws(
        () => ws.workspaceWrite(badPath, "x"),
        err => err instanceof WorkspaceError && (err.code === "WORKSPACE_ESCAPE" || err.code === "INVALID_PATH"),
      );
      assert.throws(
        () => ws.workspaceRead(badPath),
        err => err instanceof WorkspaceError && (err.code === "WORKSPACE_ESCAPE" || err.code === "INVALID_PATH"),
      );
    }

    const linkPath = join(ws.rootDir, "working-notes", "escape-link.txt");
    symlinkSync(outsideFile, linkPath);
    assert.throws(
      () => ws.workspaceRead("working-notes/escape-link.txt"),
      err => err instanceof WorkspaceError && err.code === "WORKSPACE_ESCAPE",
    );
    assert.throws(
      () => ws.workspaceWrite("working-notes/escape-link.txt", "overwrite"),
      err => err instanceof WorkspaceError && err.code === "WORKSPACE_ESCAPE",
    );

    assert.throws(
      () => ws.workspaceWrite("working-notes/script.sh", "#!/bin/sh\n"),
      err => err instanceof WorkspaceError && err.code === "INVALID_PATH",
    );

    assert.throws(
      () => ws.workspaceWrite("working-notes/too-big.md", "x".repeat(121)),
      err => err instanceof WorkspaceError && err.code === "QUOTA_EXCEEDED",
    );

    ws.workspaceWrite("drafts/d1.json", "{\"a\":1}");
    ws.workspaceWrite("working-notes/dossiers/fr.md", "France note");
    assert.throws(
      () => ws.workspaceWrite("working-notes/d4.md", "4th file"),
      err => err instanceof WorkspaceError && err.code === "QUOTA_EXCEEDED",
    );

    // Overwriting existing file stays within file-count quota.
    ws.workspaceWrite("drafts/d1.json", "{\"a\":2}");
    // Deleting frees a slot.
    ws.workspaceDelete("drafts/d1.json", { roundId: "r1" });
    ws.workspaceWrite("working-notes/d4.md", "now fits");

    const audit = manager.auditLog({ seatId: "government:GB/GB/premier", roundId: "r1" });
    assert.ok(audit.some(entry => entry.actor === "agent" && entry.op === "write" && entry.rel_path === "working-notes/brief-summary.md"));
    assert.ok(audit.some(entry => entry.actor === "agent" && entry.op === "delete" && entry.rel_path === "drafts/d1.json"));
  } finally {
    manager.close();
  }
});

test("SeatWorkspace snapshots & restores branch state cleanly and exports viewer snapshot", () => {
  const base = makeTempDir("ws-snap-");
  const manager = new WorkspaceManager({ baseDir: base, campaignId: "c-snap" });
  try {
    const ws = manager.seat("government:FR/FR/premier");
    ws.syncCharter({ seat_id: "government:FR/FR/premier", role: "法国总理" });
    ws.workspaceWrite("working-notes/plan.md", "v1 gold defense");

    const snap1 = ws.snapshotBranchState("node-001");
    assert.equal(snap1.file_count, 2);

    ws.workspaceWrite("working-notes/plan.md", "v2 devalue franc");
    ws.workspaceWrite("working-notes/future-turn.md", "post-fork secret");
    assert.equal(ws.workspaceRead("working-notes/plan.md").content, "v2 devalue franc");

    const snap2 = ws.snapshotBranchState("node-002");
    assert.equal(snap2.file_count, 3);
    assert.deepEqual(ws.listSnapshots().map(s => s.node_hash), ["node-002", "node-001"]);

    const restored = ws.restoreBranchState("node-001");
    assert.equal(restored.restored_files, 2);
    assert.equal(restored.removed_files, 1);

    assert.equal(ws.workspaceRead("working-notes/plan.md").content, "v1 gold defense");
    assert.throws(
      () => ws.workspaceRead("working-notes/future-turn.md"),
      err => err instanceof WorkspaceError && err.code === "NOT_FOUND",
    );

    const viewer = ws.exportForViewer(20);
    assert.equal(viewer.seat_id, "government:FR/FR/premier");
    assert.ok(viewer.files.some(f => f.path === "00-charter.md" && !f.writable));
    assert.ok(viewer.files.some(f => f.path === "working-notes/plan.md" && f.writable));
    assert.ok(viewer.recent_audit.some(a => a.op === "restore" && a.actor === "host"));
    assert.equal(readFileSync(resolve(ws.rootDir, "working-notes/plan.md"), "utf8"), "v1 gold defense");
  } finally {
    manager.close();
  }
});

test("DeepSeekSearchProvider posts to /v1/tools/search & /v1/tools/fetch and redacts API key in errors", async () => {
  const requests = [];
  const secretKey = "sk-test-secret-do-not-leak-999";
  let mode = "ok";

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: bodyText ? JSON.parse(bodyText) : null,
      });

      if (mode === "error") {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: `invalid token ${secretKey}` }));
        return;
      }

      if (req.url === "/v1/tools/search") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          results: [
            {
              rerank_score: 0.92,
              title: "1936 Tripartite Monetary Agreement",
              url: "https://example.org/1936-monetary",
              snippet: "Signed in September 1936 by France, Britain, and the US.",
              summary: "Monetary stabilization pact.",
            },
          ],
        }));
        return;
      }

      if (req.url === "/v1/tools/fetch") {
        res.statusCode = 200;
        res.setHeader("content-type", "text/markdown; charset=utf-8");
        res.end("# 1936 Gold Bloc\nDetailed historical overview.");
        return;
      }

      res.statusCode = 404;
      res.end("not found");
    });
  });

  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const provider = createSearchProvider({ provider: "deepseek", apiKey: secretKey, baseUrl });
    assert.ok(provider instanceof DeepSeekSearchProvider);

    const searchOut = await provider.search({ query: "1936 gold standard", count: 5, need_content: false });
    assert.equal(searchOut.results.length, 1);
    assert.equal(searchOut.results[0].title, "1936 Tripartite Monetary Agreement");
    assert.equal(searchOut.results[0].rerank_score, 0.92);

    const fetchOut = await provider.fetch({ url: "https://example.org/1936-monetary" });
    assert.match(fetchOut.content, /1936 Gold Bloc/);

    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, "/v1/tools/search");
    assert.equal(requests[0].auth, `Bearer ${secretKey}`);
    assert.deepEqual(requests[0].body, { query: "1936 gold standard", count: 5, need_content: false });
    assert.equal(requests[1].url, "/v1/tools/fetch");
    assert.deepEqual(requests[1].body, { url: "https://example.org/1936-monetary" });

    mode = "error";
    await assert.rejects(
      () => provider.search({ query: "trigger error" }),
      err => err instanceof WebResearchError && err.code === "PROVIDER_HTTP_ERROR" && !err.message.includes(secretKey),
    );
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('联网检索默认不限调用次数，显式配额仍可选', async t => {
  const tool = new WebResearchTool({provider:{name:'local', async search(){return {results:[]};}}});
  t.after(()=>tool.close());
  for(let i=0;i<12;i++) {
    const answer=await tool.search({seatId:'seat',roundId:'round',simDate:'1936-01'},{query:`历史资料 ${i}`});
    assert.equal(answer.remaining_quota,null);
  }
});

test("WebResearchTool enforces caching, per-round quotas, SSRF guard, and anti-spoiler audit", async () => {
  let searchCalls = 0;
  let fetchCalls = 0;
  const mockProvider = {
    name: "mock-search",
    async search(req) {
      searchCalls += 1;
      return {
        results: [
          {
            title: `Result for ${req.query}`,
            url: "https://example.org/article",
            snippet: req.query.includes("Battle of France")
              ? "In 1945 post-war reconstruction began after 1940 campaign."
              : "In 1936 industrial output recovered.",
          },
        ],
      };
    },
    async fetch(req) {
      fetchCalls += 1;
      return {
        title: "Fetched 1936 note",
        content: `Article from ${req.url}: ` + "A".repeat(3000),
      };
    },
  };

  assert.throws(
    () => validatePublicHttpUrl("http://127.0.0.1:4140/mcp"),
    err => err instanceof WebResearchError && err.code === "SSRF_BLOCKED",
  );
  assert.throws(
    () => validatePublicHttpUrl("http://localhost/secret"),
    err => err instanceof WebResearchError && err.code === "SSRF_BLOCKED",
  );
  assert.throws(
    () => validatePublicHttpUrl("http://169.254.169.254/latest/meta-data/"),
    err => err instanceof WebResearchError && err.code === "SSRF_BLOCKED",
  );
  assert.throws(
    () => validatePublicHttpUrl("http://10.0.0.1/admin"),
    err => err instanceof WebResearchError && err.code === "SSRF_BLOCKED",
  );
  assert.throws(
    () => validatePublicHttpUrl("file:///etc/passwd"),
    err => err instanceof WebResearchError && err.code === "SSRF_BLOCKED",
  );
  assert.deepEqual(
    detectSpoilerFlags("1936-02", { query: "1940 Battle of France", results: ["after 1945 ended"] }),
    ["query_future_year:1940", "result_future_year:1945"],
  );

  const dir = makeTempDir("web-cache-");
  const cacheDbPath = join(dir, "research.sqlite");
  const tool = new WebResearchTool({
    provider: mockProvider,
    cacheDbPath,
    maxCallsPerRound: 2,
    maxFetchChars: 600,
    blockSpoilers: false,
  });

  try {
    const ctx = { seatId: "seat-fr", roundId: "round-1", simDate: "1936-02" };
    const r1 = await tool.search(ctx, { query: "1936 franc devaluation" });
    assert.equal(r1.cached, false);
    assert.equal(r1.remaining_quota, 1);
    assert.equal(searchCalls, 1);
    assert.deepEqual(r1.spoiler_flags, []);

    const r2 = await tool.search(ctx, { query: "  1936 Franc Devaluation " });
    assert.equal(r2.cached, true);
    assert.equal(r2.remaining_quota, 0);
    assert.equal(searchCalls, 1, "identical cached query must not call upstream provider again");

    await assert.rejects(
      () => tool.search(ctx, { query: "another query" }),
      err => err instanceof WebResearchError && err.code === "QUOTA_EXCEEDED",
    );

    const spoilerCtx = { seatId: "seat-fr", roundId: "round-2", simDate: "1936-02" };
    const r3 = await tool.search(spoilerCtx, { query: "1940 Battle of France" });
    assert.ok(r3.spoiler_flags.includes("query_future_year:1940"));
    assert.ok(r3.spoiler_flags.includes("result_future_year:1945"));

    const fetched = await tool.fetch(spoilerCtx, { url: "https://example.org/doc" });
    assert.equal(fetched.truncated, true);
    assert.equal(fetched.content.length, 600);
    assert.equal(fetchCalls, 1);

    await assert.rejects(
      () => tool.fetch({ seatId: "seat-gb", roundId: "round-1", simDate: "1936-02" }, { url: "http://127.0.0.1:4140/mcp" }),
      err => err instanceof WebResearchError && err.code === "SSRF_BLOCKED",
    );
    assert.equal(fetchCalls, 1, "SSRF blocked URL must never invoke provider");

    const spoilerAudit = tool.auditLog({ onlySpoilers: true });
    assert.equal(spoilerAudit.length, 1);
    assert.equal(spoilerAudit[0].seat_id, "seat-fr");
  } finally {
    tool.close();
  }

  const strictTool = new WebResearchTool({
    provider: mockProvider,
    maxCallsPerRound: 3,
    blockSpoilers: true,
  });
  try {
    await assert.rejects(
      () => strictTool.search({ seatId: "seat-de", roundId: "r1", simDate: "1936-02" }, { query: "1940 Battle of France" }),
      err => err instanceof WebResearchError && err.code === "SPOILER_BLOCKED",
    );
    assert.equal(strictTool.auditLog({ onlySpoilers: true })[0].error_code, "SPOILER_BLOCKED");
  } finally {
    strictTool.close();
  }
});
