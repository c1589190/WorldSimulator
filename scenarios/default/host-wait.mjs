import { existsSync, readFileSync, watch } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";

export const hostRunFile = "host-run.json";
export const hostRunIdPattern = /^[\w-]{1,100}$/u;

function processStart(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? "exited" : fields[19] ?? null;
  } catch { return null; }
}

export async function publishHostRun(directory, run, state) {
  const file = join(directory, hostRunFile);
  const pending = file + "." + run.run_id + ".tmp";
  await writeFile(pending, JSON.stringify({ ...run, pid: process.pid, process_start: processStart(process.pid), ...state }) + "\n", { mode: 0o600 });
  await rename(pending, file);
}

export function readHostRun(directory) {
  try { return JSON.parse(readFileSync(join(directory, hostRunFile), "utf8")); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function exited(pid, started) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  const current = processStart(pid);
  return current === "exited" || (started != null && current != null && current !== started);
}

function waitForState(dir, evaluate, signal) {
  return new Promise((resolveState, reject) => {
    let watcher;
    let watchedDir;
    let processCheck;
    let finished = false;
    const finish = (callback, value) => {
      if (finished) return;
      finished = true;
      watcher?.close();
      clearInterval(processCheck);
      signal.removeEventListener("abort", abort);
      callback(value);
    };
    const abort = () => finish(reject, signal.reason);
    const check = () => {
      if (finished) return;
      try {
        let available = resolve(dir);
        while (!existsSync(available)) available = dirname(available);
        if (!watcher || available !== watchedDir) {
          watcher?.close();
          watchedDir = available;
          watcher = watch(available, check);
          watcher.on("error", error => finish(reject, error));
        }
        const result = evaluate();
        if (result) finish(resolveState, result);
      } catch (error) { finish(reject, error); }
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    // A process can die without making a filesystem change.
    processCheck = setInterval(check, 1000);
    check();
  });
}

export async function waitForPilotHost({ dir, branch, runId, cursor, pid, timeoutMs }) {
  const start = Date.now();
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
  const monitor = new AbortController();
  let state;
  let client;
  let latestCursor = cursor ?? null;
  const result = (reason, extra = {}) => ({
    reason, run_id: runId, branch, waited_ms: Date.now() - start, cursor: latestCursor,
    questions: [], milestones: [], ...extra,
  });
  const inspect = () => {
    const current = readHostRun(dir);
    if (current?.run_id === runId) {
      if (current.status !== "running") return { state: current, terminal: current.status };
      if (exited(current.pid, current.process_start)) return { state: current, terminal: "process_exited" };
      return current.mcp ? { state: current } : null;
    }
    if (state && current?.run_id && current.run_id !== runId) return { state, terminal: "run_replaced" };
    return exited(pid) ? { terminal: "process_exited" } : null;
  };
  const request = (ms, signal) => client.call("gm_wait_host_events",
    { branch, run_id: runId, ...(latestCursor ? { cursor: latestCursor } : {}), timeout_ms: ms }, signal, ms + 15_000);
  const end = (terminal, page) => {
    const { question_sequence, unanswered_count } = terminal.state ?? {};
    if (page?.cursor) latestCursor = page.cursor;
    if (page?.reason === "host_events") {
      return { ...page, pilot_status: terminal.terminal, question_sequence, unanswered_count };
    }
    const snapshotCursor = terminal.state?.cursor;
    if (snapshotCursor && snapshotCursor.branch !== branch) {
      latestCursor = null;
      return result("run_mismatch");
    }
    const trustedCursor = page?.cursor ?? snapshotCursor;
    if (latestCursor && (!trustedCursor || latestCursor.branch !== branch ||
        latestCursor.campaign !== trustedCursor.campaign)) latestCursor = null;
    const seen = new Set(latestCursor?.run_id === runId ? latestCursor.events : []);
    const milestones = (terminal.state?.milestones ?? []).filter(event => !seen.has(event.id));
    for (const event of milestones) seen.add(event.id);
    const base = latestCursor ?? snapshotCursor;
    if (base) latestCursor = { ...base, run_id: runId, events: [...seen] };
    return result(terminal.terminal, {
      question_sequence, unanswered_count, milestones, phases: terminal.state?.phases ?? [],
      recovery_needed: !Number.isSafeInteger(question_sequence) || question_sequence > (latestCursor?.question_after ?? 0),
    });
  };

  try {
    const initial = inspect() ?? (timeoutMs > 0 ? await waitForState(dir, inspect, timeout) : null);
    if (!initial) return result("wait_timeout");
    state = initial.state;
    if (!state?.mcp || initial.terminal === "process_exited") return end(initial);
    const url = runtimeMcpUrl(state.mcp);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("主持连接必须指向方案 A 的本机运行时");
    const { host } = JSON.parse(await readFile(join(dir, "credentials.json"), "utf8"));
    client = new RuntimeMcpClient(url, host, "worldsim-host-wait");
    const connection = AbortSignal.any([timeout, AbortSignal.timeout(15_000)]);
    await client.connect(timeoutMs === 0 ? AbortSignal.timeout(5000) : connection);
    if (initial.terminal || timeoutMs === 0) {
      const page = await request(0, AbortSignal.timeout(5000));
      return initial.terminal ? end(initial, page) : page;
    }

    const terminal = waitForState(dir, () => {
      const current = inspect();
      return current?.terminal ? current : null;
    }, monitor.signal).then(value => ({ terminal: value }), error => ({ error }));
    const remaining = Math.max(0, timeoutMs - (Date.now() - start));
    const wait = request(remaining, AbortSignal.any([monitor.signal, AbortSignal.timeout(remaining + 1000)]))
      .then(page => ({ page }), error => ({ error }));
    const next = await Promise.race([terminal, wait]);
    if (next.page) return next.page;
    monitor.abort();
    const stopped = next.terminal ?? inspect();
    if (stopped?.terminal) {
      if (stopped.terminal !== "process_exited") {
        try {
          return end(stopped, await request(0, AbortSignal.timeout(2000)));
        } catch { /* The durable inbox is available when the host reconnects. */ }
      }
      return end(stopped);
    }
    if (timeout.aborted || next.error?.name === "TimeoutError") return result("wait_timeout");
    if (next.error?.code === "ERR_STALE_ROUND") return result("run_mismatch");
    if (next.error) return result("transport_disconnected", { code: next.error.code ?? "ERR_HOST_WAIT" });
    return result("wait_timeout");
  } catch (error) {
    if (timeout.aborted && timeoutMs > 0) return result("wait_timeout");
    const stopped = inspect();
    if (stopped?.terminal) return end(stopped);
    if (error?.code === "ERR_STALE_ROUND") return result("run_mismatch");
    if (error?.code === "ERR_TRANSPORT_DISCONNECT") return result("transport_disconnected", { code: error.code });
    throw error;
  } finally {
    monitor.abort();
    await client?.close();
  }
}
