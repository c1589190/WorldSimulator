import { enactedAgreements } from "../diplomacy.js";
import { readHandover } from "../independent-node.js";
import { type CommandReceipt, type Id, type LogisticsResult, type TurnPreview, type EffectiveTradeAgreement } from "@worldsim/core";
import type { TimelineNode, RoundPreparation, VisibilityScope } from "../contracts.js";
import { currenciesAt } from "../currency-view.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, type Row } from "../store.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import { anchor } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly now: () => string;
  readonly identityAccess: Pick<IdentityAccess, "host">;
}

export class SettlementSources {
  constructor(private readonly deps: Dependencies) {}

  round(branch: Id): Row {
    const round = this.deps.store.currentRound(branch);
    if (!round) throw new RuntimeError("ERR_STALE_ROUND");
    return round;
  }

  receiving(branch: Id): Row {
    const round = this.round(branch);
    if (round.frozen_at !== null || this.deps.now() >= String(round.deadline)) throw new RuntimeError("ERR_FROZEN");
    return round;
  }

  plan(branch: Id): Row | undefined {
    return this.deps.store.row(`SELECT * FROM round_preparations WHERE branch=?
      AND state IN ('preparing','locked','accepting','frozen')`, branch);
  }

  decodePreparation(row: Row): RoundPreparation {
    const base = this.deps.store.lookupNode(String(row.base_hash))!;
    const money = currenciesAt(base.snapshot);
    return { ...(money ? { monetary: money } : {}), ...anchor({ ...row, turn: base.snapshot.tick + 1 }), round_id: String(row.round_id),
      state: row.state as RoundPreparation["state"], seats: json(row, "seats_json"), sim_date: base.sim_date };
  }

  preparation(host: string, branch: Id): RoundPreparation | null {
    this.deps.identityAccess.host(host);
    const row = this.plan(branch);
    return row ? this.decodePreparation(row) : null;
  }

  briefingAncestors(base: TimelineNode, scope: VisibilityScope) {
    const depth = scope.intel_channels.reduce((max, channel) => Math.max(max, channel.delay_turns), 0);
    if (depth === 0) return [base];
    const handover = readHandover(this.deps.store, base);
    if (handover) return [{ ...base, delayed: handover.observations }];
    const history = new Map<number, TimelineNode>();
    for (const node of this.deps.store.ancestors(base.node_hash)) {
      if (!history.has(node.snapshot.tick)) history.set(node.snapshot.tick, node);
      if (base.snapshot.tick - node.snapshot.tick >= depth) break;
    }
    return [...history.values()];
  }

  effectiveTradeAgreements(head: TimelineNode, branch: Id): EffectiveTradeAgreement[] {
    return enactedAgreements(this.deps.store,head,branch);
  }

  economyReceipt(hash: string) {
    const receipt = this.deps.store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience='host'", hash);
    if (!receipt) return undefined;
    const fact = json<{ node_hash: string; turn: number; archive_version?: number; logistics?: LogisticsResult;
      facts: CommandReceipt[]; months?: TurnPreview["months"] }>(receipt, "receipt_json");
    if (fact.archive_version !== 2) return fact;
    const stored = this.deps.store.row("SELECT preview_json FROM timeline_nodes WHERE node_hash=?", hash);
    if (!stored?.preview_json) throw new Error("节点缺少正式结算结果 " + hash);
    const { receipts, conservation, accounts, logistics, months } = json<Omit<TurnPreview, "snapshot">>(stored, "preview_json");
    return { node_hash: hash, turn: fact.turn, facts: receipts, conservation, accounts, logistics, ...(months && { months }) };
  }

  economyJournal(node: TimelineNode): TurnPreview["journal"] | undefined {
    if (node.snapshot.economy_month === undefined) return undefined;
    const snapshot = this.deps.store.row("SELECT json_extract(preview_json, '$.journal') AS journal FROM timeline_nodes WHERE node_hash=?",
      node.node_hash);
    return snapshot?.journal ? json<TurnPreview["journal"]>(snapshot, "journal") : undefined;
  }
}
