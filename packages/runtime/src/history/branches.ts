import { requireId } from "../input-validation.js";
import { historyAt } from "../history/lookup.js";
import { readDispatches } from "../history/receipts.js";
import { HistoryWorkspace } from "../history/workspace.js";
import { replayTimeline } from "../timeline-replay.js";
import type { Plan } from "../history/schema.js";
import { type Id } from "@worldsim/core";
import type { NarrativeReport, TimelineNode, TimelineSummary } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { politicalSeats } from "../government-seats.js";
import { MapWorkspace } from "../map-workspace.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { DecisionPreparation } from "../decision/preparation.js";
import { seatAudience } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly now: () => string;
  readonly notifyWaiters: () => void;
  readonly events: HistoryWorkspace;
  readonly mapWorkspace: MapWorkspace;
  readonly mutate: <T>(run: () => T) => T;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead" | "withSeat">;
  readonly settlementSources: Pick<SettlementSources, "plan" | "economyReceipt">;
  readonly decisionPreparation: Pick<DecisionPreparation, "voidPlan">;
}

export class HistoryBranches {
  constructor(private readonly deps: Dependencies) {}

  undoTurn(host: string, branch: Id): TimelineNode {
    const head = this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const head = this.deps.identityAccess.mustHead(branch);
      if (head.parent_node_hash === null) throw new RuntimeError("ERR_WORKFLOW");
      const plan = this.deps.settlementSources.plan(branch);
      if (plan) this.deps.decisionPreparation.voidPlan(plan);
      for (const message of this.deps.communication.messages(branch)) {
        if (message.base_node_hash !== head.node_hash || message.kind === "correction") continue;
        this.deps.communication.correct(message);
        const binding = message.payload.packet && this.deps.communication.binding(branch, message.seat_id);
        if (!binding) continue;
        const current = bindingAudience(binding);
        if (current.participant !== message.participant_id && this.deps.communication.transportPublications(current)
          .some(item => item.message.message_id === message.message_id)) this.deps.communication.correct(message, current);
      }
      this.deps.communication.invalidate("branch=? AND base_hash=? AND kind!='correction'", branch, head.node_hash);
      this.deps.store.run("UPDATE branches SET head_hash=?, epoch=epoch+1 WHERE branch=?", head.parent_node_hash, branch);
      const epoch = Number(this.deps.store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch);
      this.deps.store.run("INSERT INTO withdrawals VALUES(?, ?, ?, ?)", branch, head.node_hash, epoch, this.deps.now());
      return this.deps.identityAccess.mustHead(branch);
    });
    this.deps.notifyWaiters();
    return head;
  }

  forkBranch(host: string, branch: Id, fromNode: string): TimelineNode {
    requireId(branch);
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const parent = this.deps.store.lookupNode(fromNode);
      if (!parent) throw new RuntimeError("ERR_SCOPE");
      if (this.deps.store.row("SELECT branch FROM branches WHERE branch=?", branch)) throw new RuntimeError("ERR_WORKFLOW");
      this.deps.store.run("INSERT INTO branches(branch,head_hash) VALUES(?, ?)", branch, parent.node_hash);
      return parent;
    });
  }

  timeline(host: string): TimelineSummary[] {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      return this.deps.store.rows(`SELECT node_hash,branch,sim_date,world_tick FROM timeline_nodes
        ORDER BY world_tick DESC,created_at DESC,node_hash`).map(row => ({
        node_hash: String(row.node_hash), branch: String(row.branch), sim_date: String(row.sim_date), tick: Number(row.world_tick),
      }));
    });
  }

  signHistory(token:string,event:Plan["events"][number]){
    return this.deps.identityAccess.withSeat(token,b=>this.deps.events.documents.signHistory(b,event));
  }

  documents(host:string,branch:string){
    this.deps.identityAccess.host(host);
    return this.deps.events.documents.documents(branch);
  }

  seatDocuments(token:string){
    return this.deps.identityAccess.withSeat(token,b=>this.deps.events.documents.seatDocuments(b));
  }

  seatEvents(token:string){
    return this.deps.identityAccess.withSeat(token,b=>{
      const head=this.deps.identityAccess.mustHead(String(b.branch));
      const country=politicalSeats(head).find(s=>s.seat.seat_id===b.seat)?.country;
      if(!country)throw new RuntimeError("ERR_SCOPE");
      return readDispatches(this.deps.store,head,String(b.seat),country);
    });
  }

  async previewHistory(host:string,plan:Plan){
    this.deps.identityAccess.host(host);
    return this.deps.events.previewHistory(plan);
  }

  async commitHistory(host:string,plan:Plan,approval:string){
    this.deps.identityAccess.host(host);
    return this.deps.events.commitHistory(plan,approval);
  }

  historyAt(host:string,branch:string,at:string,tile:number){
    this.deps.identityAccess.host(host);
    return historyAt(this.deps.store,this.deps.identityAccess.mustHead(branch),at,tile);
  }

  readHistory(host:string,branch:string,at:string,country?:string){
    this.deps.identityAccess.host(host);
    return this.deps.events.readHistory(branch,at,country);
  }

  async replay(host: string, branch: Id): Promise<readonly { node_hash: string; state_hash: string }[]> {
    this.deps.identityAccess.host(host);
    return replayTimeline(this.deps.store,this.deps.mapWorkspace,this.deps.identityAccess.mustHead(branch).node_hash);
  }

  chronicle(host: string, nodeHash: string): unknown {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const node = this.deps.store.row("SELECT bundle_json,replay_input_json,preview_json,created_at FROM timeline_nodes WHERE node_hash=?", nodeHash);
      if (!node) throw new RuntimeError("ERR_SCOPE");
      const facts = this.deps.store.rows("SELECT audience,receipt_json FROM factual_receipts WHERE node_hash=? ORDER BY audience", nodeHash);
      const government = this.deps.store.row(`SELECT d.change_json,d.draft_id,d.version,c.digest FROM government_changes c JOIN government_drafts d
        ON d.draft_id=c.draft_id AND d.version=c.version WHERE c.node_hash=?`, nodeHash);
      const amended = this.deps.store.row("SELECT amendment_json FROM preparation_amendments WHERE node_hash=?", nodeHash);
      const map = this.deps.mapWorkspace.change(nodeHash);
      const history=node.replay_input_json&&JSON.parse(String(node.replay_input_json)).history;
      return { node_hash: nodeHash,...(history?{history,actual:json(node,"preview_json")}:{}), ...(government ? { government_change: json(government, "change_json"),
        government_approval: { draft_id: government.draft_id, version: government.version, digest: government.digest } } : {}),
        ...(map ? { map_change: map } : {}),
        ...(amended ? { amendment: json(amended, "amendment_json") } : {}), created_at: node.created_at, archive: node.bundle_json ? json(node, "bundle_json") : null,
        receipts: Object.fromEntries(facts.map(row => [String(row.audience),
          row.audience === "host" ? this.deps.settlementSources.economyReceipt(nodeHash) : json(row, "receipt_json")])),
        narratives: this.deps.store.rows("SELECT * FROM narrative_reports WHERE node_hash=? ORDER BY audience,version", nodeHash),
        withdrawals: this.deps.store.rows("SELECT branch,epoch,withdrawn_at FROM withdrawals WHERE node_hash=? ORDER BY branch,epoch", nodeHash) };
    });
  }

  saveNarrative(host: string, nodeHash: string, text: string, seat?: Id): NarrativeReport {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      if (typeof text !== "string" || !text.trim()) throw new RuntimeError("ERR_INVALID_INPUT");
      const audience = seat === undefined ? "host" : seatAudience(seat);
      if (!this.deps.store.row("SELECT 1 AS present FROM factual_receipts WHERE node_hash=? AND audience=?", nodeHash, audience)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const last = this.deps.store.row("SELECT MAX(version) AS version FROM narrative_reports WHERE node_hash=? AND audience=?", nodeHash, audience);
      const version = Number(last?.version ?? 0) + 1;
      const now = this.deps.now();
      this.deps.store.run("INSERT INTO narrative_reports VALUES(?, ?, ?, ?, ?)", nodeHash, audience, version, text, now);
      const report = { node_hash: nodeHash, version, text_markdown: text, created_at: now };
      if (seat !== undefined) {
        const node = this.deps.store.lookupNode(nodeHash)!;
        const binding = this.deps.communication.binding(node.branch, seat);
        const informed = binding && this.deps.store.row(`SELECT 1 AS known FROM delivery_drafts WHERE branch=? AND seat=?
          AND participant=? AND base_hash=? AND kind='receipt' AND state IN ('draft','approved','delivered')`,
        node.branch, seat, bindingAudience(binding).participant, nodeHash);
        if (binding && informed) this.deps.communication.add({ ...bindingAudience(binding), base: nodeHash,
          kind: "narrative", payload: { narrative: report } });
      }
      return report;
    });
  }

  readNarrative(token: string, nodeHash: string, version: number): NarrativeReport {
    return this.deps.identityAccess.withSeat(token, binding => {
      const report = this.deps.communication.inbox(bindingAudience(binding)).find(message => message.kind === "narrative" &&
        message.base_node_hash === nodeHash && message.payload.narrative?.version === version)?.payload.narrative;
      if (!report) throw new RuntimeError("ERR_SCOPE");
      return report;
    });
  }
}
