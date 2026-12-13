import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function readOptional(file, fallback) {
  try { return await readFile(file, "utf8"); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}

export async function replaceFile(file, text) {
  const pending = file + "." + randomUUID() + ".tmp";
  await writeFile(pending, text, { mode: 0o600 });
  await rename(pending, file);
}

export function activityReport(round) {
  if (!round) return undefined;
  return {
    activity_round_id: round.activity_round_id,
    participants: round.seats.length,
    active_seats: round.stats?.active_seats ?? round.submitted_seats.length,
    quiet_seats: round.stats?.quiet_seats ?? 0,
    failed_seats: Math.max(0, round.seats.length - round.submitted_seats.length),
    public_statements: round.stats?.public_statements ?? 0,
    direct_messages: round.stats?.direct_messages ?? 0,
    gm_initiatives: round.stats?.gm_initiatives ?? 0,
    relayed_messages: round.seats.length,
  };
}

// The world and factual receipts are one runtime transaction. A local checkpoint
// cannot authorize a delivery. Re-read the runtime's actual versions after a crash.
export function settlementFinisher({
  directory, runtime, host, gm, seats, drafts, gmUpdate, collectFeedback, fiscal,
  unmappedStore, interrupt, modelMetrics, usage,
}) {
  const updatesFile = join(directory, "gm-non-seat-updates.jsonl");
  return async function finish(node, activity, { recover = false } = {}) {
    const { node_hash: hash, sim_date, state_hash, snapshot } = node;
    const facts = runtime.chronicle(host, hash);
    const { round_id, bundle, submissions } = facts.archive;
    const quarter = snapshot.tick;
    const file = join(directory, "settlement-" + hash + ".json");
    const checkpoint = JSON.parse(await readOptional(file, "null")) ?? {
      node_hash: hash, quarter, round_id, sim_date, state_hash, published: true,
      receipts: Object.keys(facts.receipts), delivered: [], handovers: [], feedback: [],
    };
    if (checkpoint.node_hash !== hash || checkpoint.round_id !== round_id || checkpoint.state_hash !== state_hash) {
      throw new Error("收尾进度与世界归档不符");
    }
    const save = () => replaceFile(file, JSON.stringify(checkpoint) + "\n");
    if (checkpoint.complete) return checkpoint.report;
    await save();
    const parent = runtime.readArchivedNode(host, "main", node.parent_node_hash);
    const selected = new Set(submissions.map(sub => sub.decision.seat_id));
    const eligible = seats.filter(s => selected.has(s.id));
    const updates = (await readOptional(updatesFile, "")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    let published = updates.find(entry => entry.node_hash === hash);
    if (!published) {
      const update = await gmUpdate(quarter, sim_date, snapshot, parent.snapshot);
      if (update) {
        published = { quarter, round_id, node_hash: hash, sim_date, ...update };
        updates.push(published);
        await replaceFile(updatesFile, updates.map(entry => JSON.stringify(entry) + "\n").join(""));
      }
    }
    if (published) {
      // Older JSONL rows omitted markdown. Reuse the archived original where possible.
      const markdown = published.markdown ?? facts.narratives.find(row => row.audience === "host")?.text_markdown;
      if (markdown) {
        for (const seat of [undefined, ...eligible.map(s => s.id)]) {
          const audience = seat === undefined ? "host" : "seat/" + seat;
          if (!facts.receipts[audience] || facts.narratives.some(n =>
            n.audience === audience && n.text_markdown === markdown)) continue;
          await gm.call("render_reports", { node_hash: hash, ...(seat && { seat_id: seat }), text_markdown: markdown });
        }
      }
    }
    checkpoint.summary = published ? "published" : "not_applicable";
    await save();
    interrupt("after-summary");
    const settlement = d => selected.has(d.seat_id) && d.base_node_hash === hash &&
      (d.kind === "receipt" || d.kind === "narrative");
    await drafts(settlement, true);
    const history = await gm.call("gm_list_delivery_drafts", { branch: "main" });
    checkpoint.delivered = history.filter(d => settlement(d) && d.state === "delivered").map(d => d.draft_id);
    checkpoint.handovers = history.filter(d => selected.has(d.seat_id) && d.kind === "handover" &&
      d.base_node_hash === node.parent_node_hash && d.state === "delivered").map(d => d.draft_id);
    await save();
    // Never send a predecessor's missed feedback request to a replacement.
    const deliveredTo = eligible.filter(s => history.some(d => settlement(d) && d.kind === "receipt" &&
      d.state === "delivered" && d.seat_id === s.id && d.participant_id === runtime.seatContext(s.token).participant_id));
    checkpoint.feedback = await collectFeedback(deliveredTo, node, parent, round_id);
    const submitted = submissions.filter(s => s.decision.submission_status !== "offline_default").length;
    checkpoint.report = {
      quarter, round_id, sim_date, state_hash,
      ...(usage && { regional_usage: await usage(facts.archive, quarter) }),
      ...(facts.receipts.host?.months && { months_closed: facts.receipts.host.months.length }),
      ...(activity && { activity_round: activity }),
      submitted_seats: submitted, failed_seats: submissions.length - submitted,
      translated_commands: bundle.commands.length, unmapped_orders: unmappedStore.readAll({ roundId: round_id }).length,
      ...(!recover && { model_timing: modelMetrics() }), fiscal: fiscal(snapshot),
      ...(published && { gm_non_seat_updates: published.countries }),
    };
    checkpoint.complete = true;
    await save();
    return checkpoint.report;
  };
}
