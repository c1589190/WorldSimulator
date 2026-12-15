import { canonicalizeJson } from "@worldsim/core";
import { digest, type CampaignStore } from "../store.js";
import type { TimelineNode } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import type { FrozenSubmission } from "../contracts.js";
import { savePeriod } from "../node-archive.js";
import { Documents } from "./documents.js";
import { time, instant, historyPlan, type Plan } from "./schema.js";
import { dispatch, publishDispatches } from "./receipts.js";
import { advance } from "./advance.js";
interface Hooks {
  mustHead(branch: string): TimelineNode;
  readAncestor(branch: string, key: string): TimelineNode;
  plan(branch: string): unknown;
  economicWindow(base: TimelineNode): { start: string; calendarDay: number };
  carry(base: TimelineNode, branch: string, key: string, world?: TimelineNode["snapshot"]): void;
  now(): string;
}
export class HistoryWorkspace {
  readonly documents: Documents;
  constructor(
    private readonly store: CampaignStore,
    private readonly hooks: Hooks,
  ) {
    this.documents = new Documents(store, hooks.mustHead);
  }
  async #history(raw: Plan) {
    const plan = historyPlan.parse(raw);
    const base = this.hooks.mustHead(plan.branch);
    if (base.node_hash !== plan.base || this.hooks.plan(plan.branch) || this.store.currentRound(plan.branch))
      throw new RuntimeError("ERR_STALE_DRAFT");
    const period = this.hooks.economicWindow(base);
    const orders = new Set(plan.events.flatMap((e) => e.orders ?? []));
    if (orders.size) {
      for (const node of this.store.ancestors(plan.base)) {
        const row = this.store.row("SELECT bundle_json FROM timeline_nodes WHERE node_hash=?", node.node_hash);
        if (row?.bundle_json)
          for (const original of (JSON.parse(String(row.bundle_json)) as { submissions: FrozenSubmission[] })
            .submissions)
            orders.delete(original.content_hash);
      }
      if (orders.size) throw new RuntimeError("ERR_SCOPE", "找不到本分支的冻结原单");
    }
    const signatures = this.documents.signatures(plan, base);
    const input = {
      version: 2 as const,
      plan,
      signatures,
      start: period.start,
      day: period.calendarDay,
      date: base.sim_date,
    };
    const map = this.store.mapTopology(plan.base, this.store.settings().topology);
    const trial = await advance(base.snapshot, input, map);
    return { input, trial, base };
  }

  async previewHistory(plan: Plan) {
    return (await this.#history(plan)).trial.summary;
  }

  async commitHistory(plan: Plan, approval: string) {
    const saved = this.store.row(
      "SELECT node_hash,replay_input_json FROM timeline_nodes WHERE branch=? AND bundle_digest=?",
      plan.branch,
      approval,
    );
    if (
      saved &&
      digest(JSON.parse(String(saved.replay_input_json))?.history?.plan ?? null) === digest(historyPlan.parse(plan))
    )
      return { node_hash: this.hooks.readAncestor(plan.branch, String(saved.node_hash)).node_hash };
    const { input, trial, base } = await this.#history(plan);
    const { world, start, archive, summary } = trial;
    return this.store.transaction(() => {
      const { branch, base: key } = input.plan;
      if (
        approval !== summary.digest ||
        key !== this.hooks.mustHead(branch).node_hash ||
        this.hooks.plan(branch) ||
        this.store.currentRound(branch)
      )
        throw new RuntimeError("ERR_STALE_DRAFT");
      if (digest(this.documents.signatures(input.plan, base)) !== digest(input.signatures))
        throw new RuntimeError("ERR_STALE_DRAFT");
      const hash = digest([key, branch, approval]);
      this.store.run(
        `INSERT INTO timeline_nodes(node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,
       bundle_digest,bundle_json,replay_input_json,preview_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        hash,
        branch,
        key,
        world.tick,
        input.plan.until.slice(0, 10),
        summary.state,
        canonicalizeJson(world),
        approval,
        null,
        canonicalizeJson({ history: input }),
        canonicalizeJson(archive),
        this.hooks.now(),
      );
      savePeriod(this.store, hash, { start, calendarDay: input.day });
      this.hooks.carry(base, branch, hash, archive.months.length ? world : undefined);
      const node = this.store.lookupNode(hash)!;
      this.store.run(
        "INSERT INTO factual_receipts VALUES(?, 'host', ?)",
        hash,
        canonicalizeJson({
          node_hash: hash,
          turn: world.tick,
          facts: [],
          events: archive.results,
          payments: archive.payments,
          digest: approval,
        }),
      );
      publishDispatches(this.store, node, dispatch(base, node, input.plan.events, archive.payments));
      this.store.run("UPDATE branches SET head_hash=? WHERE branch=?", hash, branch);
      return { node_hash: hash };
    });
  }

  readHistory(branch: string, at: string, country?: string) {
    const end = time(instant.parse(at));
    const head = this.hooks.mustHead(branch);
    const limit = [end, head.snapshot.chronology?.at ?? time(head.sim_date)].sort()[0]!;
    return this.store
      .ancestors(head.node_hash)
      .reverse()
      .flatMap((node) => {
        const row = this.store.row(
          "SELECT replay_input_json FROM timeline_nodes WHERE node_hash=?",
          node.node_hash,
        );
        const events: Plan["events"] = row?.replay_input_json
          ? (JSON.parse(String(row.replay_input_json)).history?.plan.events ?? [])
          : [];
        return events.filter(
          (e) =>
            time(e.at) <= limit &&
            (!country || !e.delivery || e.delivery.some((d) => d.country === country && time(d.at) <= limit)),
        );
      });
  }
}
