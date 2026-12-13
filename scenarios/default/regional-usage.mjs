import { readOptional } from "./pilot-settlement.mjs";

// A replay can encounter the same observation more than once. A fresh invocation,
// including a retry from the same phase and step, receives its own request_id.
export async function readUsage(file, turn) {
  const lines = await readOptional(file, "");
  const rows = [];
  let missing = !lines;
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row.kind !== "model") continue;
      if (!row.turn || !row.request_id) missing = true;
      else if (row.turn === turn) rows.push(row);
    } catch {
      missing = true;
    }
  }
  return { rows, missing };
}

const sends = rows => rows.reduce((n, row) => n + (row.attempts ?? 1), 0);

function modelUsage(rows, phases, missing) {
  const observed = sends(rows);
  const sent = rows.filter(r => r.attempts !== 0);
  const sum = get => !missing && sent.every(r => Number.isSafeInteger(get(r)))
    ? sent.reduce((n,r) => n + get(r), 0) : null;
  const tokens = key => sum(r => (r.attempts ?? 1) === 1 ? r.usage?.[key] : null);
  return {
    requests: missing ? null : observed, observed_requests: observed,
    observed_by_phase: Object.fromEntries(phases.map(p => [p, sends(rows.filter(r => r.phase === p))])),
    prompt_tokens: tokens("prompt_tokens"), cached_tokens: tokens("cached_tokens"),
    duration_ms: sum(r => r.duration_ms), queue_ms: sum(r => r.timing_ms?.queue),
  };
}

export function regionalUsage({ turn, regions, plan, submissions, rows, missing, mock, external }) {
  const unique = new Map();
  for (const row of rows) {
    if (!row.request_id) missing = true;
    else unique.set(row.request_id, row);
  }
  const all = [...unique.values()];
  const dm = all.filter(r => r.role !== "gm");
  const gm = all.filter(r => r.role === "gm");
  const local = new Set(regions.flatMap(r => r.slots.map(s => s.seat_id)));
  const decisions = submissions.map(s => s.decision);
  const off = "offline_default";
  const group = (filter, capacity) => {
    const frozen = decisions.filter(d => filter(d.seat_id));
    const calls = dm.filter(r => filter(r.seat));
    const active = new Set(calls.filter(r => (r.attempts ?? 1) > 0 && r.phase !== "feedback").map(r => r.seat));
    for (const d of frozen) if (d.submission_status !== off) active.add(d.seat_id);
    const incomplete = missing || frozen.some(d => ["activity","decision"].some(phase =>
      !calls.some(r => r.seat === d.seat_id && r.phase === phase)));
    const count = status => frozen.filter(d => d.submission_status === status).length;
    return {
      ...(capacity !== undefined && { capacity, selected: plan?.active.filter(filter).length ?? 0 }),
      participants: active.size, frozen: frozen.length, submitted: count("submitted"), abstained: count("abstained"),
      offline: count(off), ...modelUsage(calls, ["activity","political","decision","communication","feedback"], incomplete),
    };
  };
  const host = modelUsage(gm, ["translation","summary"], missing);
  return {
    turn, measurement: mock ? "mock" : "observed", cost: null,
    regions: regions.map(r => ({ id: r.id, ...group(id => r.slots.some(s => s.seat_id === id), r.slots.length) })),
    local: group(id => local.has(id), local.size), other: group(id => !local.has(id)), dm: group(() => true),
    gm: { ...host, external_requests: external ? null : 0, total_requests: external ? null : host.requests },
  };
}

export function usageSummary(turns) {
  const display = n => n ?? "未知";
  return [
    "## 大区参演及请求",
    "",
    "按实际发送次数计，包含通信和重试。GM 栏含程序内翻译、摘要与外部主持。缺报为未知，未估算费用。详见 regional-usage.json。",
    "",
    "| 回合 | 地方名额 | 地方参演 | 地方交单 | 弃权 | 离线 | 地方请求 | 其他 DM 请求 | GM 请求 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...turns.map(({ turn,local,other,gm }) => [turn,local.capacity,local.participants,local.submitted,local.abstained,
      local.offline,display(local.requests),display(other.requests),display(gm.total_requests)].join(" | ")).map(s => "| " + s + " |"),
    "",
  ];
}
