import { applyGovernmentChange, canonicalizeJson, GovernmentError, PoliticalError, politicalCaseStatus, type GovernmentChange, type Id } from "@worldsim/core";
import type { TimelineNode } from "./contracts.js";
import { actorSeatId, politicalSeats, representedGrants } from "./government-seats.js";
import { governmentChangeSchema } from "./government-schema.js";
import { CampaignStore, digest, newToken, type Row } from "./store.js";
import { RuntimeError } from "./visibility.js";

export interface GovernmentPosition {
  branch: Id;
  country?: Id | undefined;
  node_hash?: string | undefined;
  date?: string | undefined;
}

export interface GovernmentDraftRef { draft_id: Id; version: number }
export interface GovernmentDraft extends GovernmentDraftRef {
  branch: Id;
  base_node_hash: string;
  change: GovernmentChange;
  state: "draft" | "superseded" | "cancelled" | "committed";
  created_at: string;
}

export interface GovernmentDelta {
  path: string;
  before: unknown;
  after: unknown;
}

export interface GovernmentPreview {
  draft: GovernmentDraft;
  digest?: string;
  node_hash: string;
  delta: readonly GovernmentDelta[];
  blockers: readonly { path: string; message: string }[];
  recipients: readonly Id[];
  will_reopen_intake: boolean;
  next_economic_date: string;
  retained_submissions: number;
}

function savedDraft(row: Row): GovernmentDraft {
  return { draft_id: String(row.draft_id), version: Number(row.version), branch: String(row.branch), base_node_hash: String(row.base_hash),
    change: JSON.parse(String(row.change_json)) as GovernmentChange,
    state: row.state as GovernmentDraft["state"], created_at: String(row.created_at) };
}

function differences(before: TimelineNode, after: TimelineNode, country: Id): GovernmentDelta[] {
  const a = before.snapshot.government?.countries[country];
  const b = after.snapshot.government?.countries[country];
  const difference = (category: string, left: object, right: object) => {
    const from = new Map(Object.entries(left));
    const to = new Map(Object.entries(right));
    return [...new Set([...from.keys(), ...to.keys()])].sort().flatMap(key => {
      const x: unknown = from.get(key) ?? null;
      const y: unknown = to.get(key) ?? null;
      return canonicalizeJson(x) === canonicalizeJson(y) ? [] : [{ path: category + "/" + key, before: x, after: y }];
    });
  };
  const politicalTables = ["jurisdictions", "actors", "chambers", "caucuses", "seats", "terms", "grants", "matters", "elections"] as const;
  return [
    ...difference("identity", { policy: before.snapshot.government?.identity_policy }, { policy: after.snapshot.government?.identity_policy }),
    ...politicalTables.flatMap(table => difference("politics/" + table, before.snapshot.politics?.[table] ?? {}, after.snapshot.politics?.[table] ?? {})),
    ...difference("support/positions", Object.fromEntries((before.snapshot.support?.positions ?? []).map(p => [p.id,p])),
      Object.fromEntries((after.snapshot.support?.positions ?? []).map(p => [p.id,p]))),
    ...difference("support/resources", Object.fromEntries((before.snapshot.support?.resources ?? []).map(r => [r.month + "/" + r.id,r])),
      Object.fromEntries((after.snapshot.support?.resources ?? []).map(r => [r.month + "/" + r.id,r]))),
    ...difference("fiscal", before.snapshot.state_economy?.[country] ?? {}, after.snapshot.state_economy?.[country] ?? {}),
    ...difference("template", before.snapshot.government?.templates ?? {}, after.snapshot.government?.templates ?? {}),
    ...difference("government-template", a?.template ? { [country]: a.template } : {}, b?.template ? { [country]: b.template } : {}),
    ...difference("node", a?.nodes ?? {}, b?.nodes ?? {}),
    ...difference("person", a?.people ?? {}, b?.people ?? {}),
    ...difference("pool", a?.personnel?.pools ?? {}, b?.personnel?.pools ?? {}),
    ...difference("profile", a?.personnel?.profiles ?? {}, b?.personnel?.profiles ?? {}),
    ...difference("connection", a?.personnel?.links ?? {}, b?.personnel?.links ?? {}),
    ...difference("personnel", Object.fromEntries((a?.personnel?.events ?? []).map(e => [e.id,e])),
      Object.fromEntries((b?.personnel?.events ?? []).map(e => [e.id,e]))),
    ...difference("appointment", a?.appointments ?? {}, b?.appointments ?? {}),
    ...difference("relation", a?.relations ?? {}, b?.relations ?? {}),
    ...difference("power", a?.powers ?? {}, b?.powers ?? {}),
    ...difference("directive", a?.directives ?? {}, b?.directives ?? {}),
    ...difference("procedure", a?.procedures ?? {}, b?.procedures ?? {}),
    ...difference("case", a?.cases ?? {}, b?.cases ?? {}),
    ...difference("effective-case",
      Object.fromEntries(Object.values(a?.cases ?? {}).map(entry => [entry.id, politicalCaseStatus(entry, before.sim_date)])),
      Object.fromEntries(Object.values(b?.cases ?? {}).map(entry => [entry.id, politicalCaseStatus(entry, after.sim_date)]))),
    ...difference("mandate", before.snapshot.mandates, after.snapshot.mandates),
    ...difference("seat", Object.fromEntries(politicalSeats(before).map(seat => [seat.seat.seat_id, seat])),
      Object.fromEntries(politicalSeats(after).map(seat => [seat.seat.seat_id, seat]))),
    ...difference("succession", Object.fromEntries((a?.successions ?? []).map(item => [item.node, item])),
      Object.fromEntries((b?.successions ?? []).map(item => [item.node, item]))),
  ];
}

export class GovernmentWorkspace {
  constructor(private readonly store: CampaignStore) {}

  at(position: GovernmentPosition): TimelineNode {
    const head = this.store.head(position.branch);
    if (!head) throw new RuntimeError("ERR_SCOPE");
    if (position.node_hash !== undefined) {
      if (!this.store.hasAncestor(head.node_hash, position.node_hash)) throw new RuntimeError("ERR_SCOPE");
      return this.store.lookupNode(position.node_hash)!;
    }
    if (position.date !== undefined) {
      const found = this.store.ancestors(head.node_hash).find(node => node.sim_date <= position.date!);
      if (!found) throw new RuntimeError("ERR_SCOPE");
      return found;
    }
    return head;
  }

  list(branch: Id): GovernmentDraft[] {
    return this.store.rows(`SELECT d.* FROM government_drafts d WHERE branch=? AND version=(
      SELECT MAX(p.version) FROM government_drafts p WHERE p.draft_id=d.draft_id)
      ORDER BY created_at,draft_id`, branch).map(savedDraft);
  }

  get(reference: Pick<GovernmentDraftRef, "draft_id"> & { version?: number | undefined }): GovernmentDraft {
    const row = reference.version === undefined
      ? this.store.row("SELECT * FROM government_drafts WHERE draft_id=? ORDER BY version DESC LIMIT 1", reference.draft_id)
      : this.store.row("SELECT * FROM government_drafts WHERE draft_id=? AND version=?", reference.draft_id, reference.version);
    if (!row) throw new RuntimeError("ERR_SCOPE");
    return savedDraft(row);
  }

  save(position: GovernmentPosition, change: GovernmentChange, now: string, previous?: GovernmentDraftRef): GovernmentDraft {
    const parsed = governmentChangeSchema.safeParse(change);
    if (!parsed.success) throw new RuntimeError("ERR_INVALID_INPUT", parsed.error.issues[0]?.path.join("/"));
    const base = this.at(position);
    const old = previous ? this.get(previous) : undefined;
    if (old && (old.branch !== position.branch || old.state !== "draft")) throw new RuntimeError("ERR_STALE_DRAFT");
    if (old) this.store.run("UPDATE government_drafts SET state='superseded' WHERE draft_id=? AND version=?", old.draft_id, old.version);
    const id = old?.draft_id ?? digest(["government-draft", position.branch, newToken()]);
    const version = (old?.version ?? 0) + 1;
    this.store.run("INSERT INTO government_drafts VALUES(?,?,?,?,?,'draft',?)", id, version, position.branch,
      base.node_hash, canonicalizeJson(parsed.data), now);
    return this.get({ draft_id: id, version });
  }

  cancel(reference: GovernmentDraftRef): GovernmentDraft {
    const draft = this.get(reference);
    if (draft.state === "cancelled") return draft;
    if (draft.state !== "draft") throw new RuntimeError("ERR_STALE_DRAFT");
    this.store.run("UPDATE government_drafts SET state='cancelled' WHERE draft_id=? AND version=?", draft.draft_id, draft.version);
    return this.get(reference);
  }

  preview(reference: GovernmentDraftRef, nextEconomicDate: string, periodStart: string, version: string | undefined, intake: { id: string; state: string; receipts: number } | undefined) {
    const draft = this.get(reference);
    const head = this.at({ branch: draft.branch });
    const blockers: { path: string; message: string }[] = [];
    if (draft.state !== "draft") blockers.push({ path: "draft", message: "请选择最新的可审签草稿版本" });
    if (head.node_hash !== draft.base_node_hash) blockers.push({ path: "base", message: "分支头已经改变，请核对并以当前节点另存新版" });
    if (draft.change.date < head.sim_date) blockers.push({ path: "date", message: "不能在此分支补写已发布节点之前的状态，请从历史节点分叉" });
    if (draft.change.date > nextEconomicDate) blockers.push({ path: "date", message: `保留为排期草稿，当前经济期结算边界为 ${nextEconomicDate}` });
    const preview: GovernmentPreview = { draft, node_hash: head.node_hash, delta: [], blockers, recipients: [],
      will_reopen_intake: intake !== undefined, next_economic_date: nextEconomicDate, retained_submissions: intake?.receipts ?? 0 };
    if (blockers.length) return { preview, head };
    try {
      const snapshot = applyGovernmentChange(head.snapshot, draft.change, periodStart);
      if (version && version !== "dynamic-market-v2" && snapshot.state_economy?.[draft.change.country]?.pending_fiscal?.length) {
        blockers.push({ path: "state_economy", message: "期内分月生效须使用自然月动态经济" });
        return { preview, head };
      }
      const stateHash = digest(snapshot);
      const country = draft.change.country;
      const beforeGovernment = head.snapshot.government?.countries[country] ?? null;
      const afterGovernment = snapshot.government?.countries[country] ?? null;
      const governmentChanged = canonicalizeJson(beforeGovernment) !== canonicalizeJson(afterGovernment);
      const relevant = new Set(governmentChanged
        ? [...politicalSeats(head), ...politicalSeats({ ...head, snapshot, sim_date: draft.change.date })]
          .filter(item => item.country === country).map(item => item.seat.seat_id) : []);
      if (head.snapshot.government?.identity_policy !== snapshot.government?.identity_policy) {
        for (const seat of this.store.settings(head).seats) relevant.add(seat.seat_id);
      }
      for (const actor of Object.values(snapshot.politics?.actors ?? {})) {
        if (snapshot.politics!.jurisdictions[actor.jurisdiction]?.country !== country) continue;
        const from = representedGrants(head, actor.id);
        const to = representedGrants({ ...head, snapshot, sim_date: draft.change.date }, actor.id);
        if (canonicalizeJson(from) !== canonicalizeJson(to)) relevant.add(actorSeatId(actor.id));
      }
      for (const seat of afterGovernment?.legacy_seats ?? []) {
        if (!beforeGovernment?.legacy_seats.includes(seat)) relevant.add(seat);
      }
      const bound = this.store.rows("SELECT seat,session_epoch FROM seat_operator_bindings WHERE branch=? ORDER BY seat", draft.branch)
        .filter(row => relevant.has(String(row.seat)));
      const epoch = Number(this.store.row("SELECT epoch FROM branches WHERE branch=?", draft.branch)!.epoch);
      const approval = digest(["government", draft.draft_id, draft.version, draft.base_node_hash,
        draft.change, stateHash, epoch, intake ?? null, bound]);
      const after: TimelineNode = { branch: draft.branch, node_hash: digest([draft.branch, head.node_hash, draft.change.date, stateHash, approval]),
        parent_node_hash: head.node_hash, sim_date: draft.change.date, snapshot, state_hash: stateHash };
      const delta = differences(head, after, draft.change.country);
      return { preview: { ...preview, digest: approval, delta, recipients: bound.map(row => String(row.seat)) }, head, after };
    } catch (error) {
      if (!(error instanceof GovernmentError || error instanceof PoliticalError)) throw error;
      return { preview: { ...preview, blockers: [{ path: error.field, message: error.message }] }, head };
    }
  }

  committed(reference: GovernmentDraftRef, approval: string): TimelineNode | undefined {
    const existing = this.store.row("SELECT node_hash FROM government_changes WHERE draft_id=? AND version=? AND digest=?",
      reference.draft_id, reference.version, approval);
    return existing ? this.store.lookupNode(String(existing.node_hash)) : undefined;
  }

  publish(reference: GovernmentDraftRef, next: TimelineNode, approval: string, now: string): void {
    this.store.run(`INSERT INTO timeline_nodes(node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,
      bundle_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?)`, next.node_hash, next.branch, next.parent_node_hash, next.snapshot.tick,
    next.sim_date, next.state_hash, canonicalizeJson(next.snapshot), approval, now);
    this.store.run("INSERT INTO government_changes VALUES(?,?,?,?)", next.node_hash, reference.draft_id, reference.version, approval);
    this.store.run("UPDATE government_drafts SET state='committed' WHERE draft_id=? AND version=?", reference.draft_id, reference.version);
    this.store.run("UPDATE branches SET head_hash=?,epoch=epoch+1 WHERE branch=?", next.node_hash, next.branch);
  }
}
