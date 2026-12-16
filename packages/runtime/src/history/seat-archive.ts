import { canonicalizeJson, type Id, type TurnPreview } from "@worldsim/core";
import type { BriefingPacket, SeatArchive, SeatReceipt, TimelineNode, WorkbenchMeasurements, VisibilityScope, ActivityFeedEntry } from "../contracts.js";
import { decisionEffectiveMonth, pendingLetter } from "../decision-intent.js";
import { settlementsAt } from "../currency-view.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest, type Row } from "../store.js";
import { receiptHead, receiptPage, type ReceiptQuery } from "../receipt-page.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { projectReceiptSummary } from "../receipt-summary.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { BriefingAccess } from "../briefing/access.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { SettlementSources } from "../settlement/sources.js";
import { seatAudience } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly measurements: () => WorkbenchMeasurements | undefined;
  readonly identityAccess: Pick<IdentityAccess, "credentialRole" | "binding" | "mustHead" | "withSeat">;
  readonly briefingAccess: Pick<BriefingAccess, "latestBriefing" | "briefingAccess">;
  readonly briefingMessages: Pick<BriefingMessages, "effectivePayloads">;
  readonly settlementSources: Pick<SettlementSources, "economyReceipt">;
}

export class HistorySeatArchive {
  constructor(private readonly deps: Dependencies) {}

  exportSeatArchive(token: string, branch: Id, seat: Id): SeatArchive {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.credentialRole(token);
      if (role === "seat") {
        const binding = this.deps.identityAccess.binding(token);
        if (binding.branch !== branch || binding.seat !== seat) throw new RuntimeError("ERR_SCOPE");
        const messages = this.deps.communication.inbox(bindingAudience(binding));
        const briefings = new Map(messages.filter(message => message.kind === "briefing")
          .map(message => [message.round_id, message]));
        const rounds = messages.filter(message => message.kind === "receipt").flatMap(message => {
          const briefing = briefings.get(message.round_id);
          return briefing?.payload.packet && message.payload.receipt ? [{ briefing: briefing.payload.packet,
            delivery: { status: "delivered" as const, sent_at: briefing.sent_at, read_at: briefing.read_at, message_id: briefing.message_id },
            receipt: message.payload.receipt,
            narratives: messages.flatMap(item => item.payload.narrative?.node_hash === message.base_node_hash ? [item.payload.narrative] : []) }] : [];
        });
        return { branch, seat_id: seat, head_node_hash: this.deps.briefingAccess.latestBriefing(binding, branch)?.base_node_hash ?? "", rounds };
      } else if (role !== "host") throw new RuntimeError("ERR_SCOPE");
      const head = this.deps.identityAccess.mustHead(branch);
      if (!this.deps.store.settings(branch).seats.some(item => item.seat_id === seat && item.tier === 2) &&
        !this.deps.store.rows("SELECT seat FROM seat_operator_bindings WHERE branch=? AND seat=?", branch, seat).length) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const audience = seatAudience(seat);
      const messages = this.deps.communication.messages(branch).filter(message => message.kind === "briefing" && message.seat_id === seat);
      const rounds = this.deps.store.archivedBriefings(head.node_hash, seat).reverse().flatMap(row => {
        const hash = String(row.node_hash);
        const fact = this.deps.store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?", hash, audience);
        if (!fact) return [];
        const narratives = this.deps.store.rows(`SELECT version,text_markdown,created_at FROM narrative_reports
          WHERE node_hash=? AND audience=? ORDER BY version`, hash, audience).map(report => ({
          node_hash: hash, version: Number(report.version), text_markdown: String(report.text_markdown), created_at: String(report.created_at),
        }));
        const sent = messages.find(message => message.round_id === row.round_id);
        const delivery = sent ? { status: "delivered" as const, sent_at: sent.sent_at, read_at: sent.read_at, message_id: sent.message_id } :
          { status: "legacy_issued" as const, sent_at: String(row.issued_at), read_at: null };
        return [{ briefing: json<BriefingPacket>(row, "packet_json"), delivery, receipt: json<SeatReceipt>(fact, "receipt_json"), narratives }];
      });
      return { branch, seat_id: seat, head_node_hash: head.node_hash, rounds };
    });
  }

  readReceipt(token: string, nodeHash: string): SeatReceipt {
    return this.deps.identityAccess.withSeat(token, binding => {
      const messages = this.deps.communication.inbox(bindingAudience(binding));
      const item = messages.find(message =>
        message.kind === "receipt" && message.base_node_hash === nodeHash);
      const inherited = messages
        .flatMap(message => message.payload.inherited ?? []).find(entry => entry.payload.receipt?.node_hash === nodeHash);
      const receipt = item?.payload.receipt ?? inherited?.payload.receipt;
      if (!receipt) throw new RuntimeError("ERR_SCOPE");
      const decisions = item?.payload.decisions ?? inherited?.payload.decisions;
      const archived = receipt.decisions || decisions === undefined ? receipt : { ...receipt, decisions };
      const publications = this.deps.briefingAccess.briefingAccess(binding);
      const current = publications.find(row => row.node.node_hash === nodeHash);
      if (!current || !this.deps.briefingMessages.effectivePayloads(bindingAudience(binding)).some(({ payload }) => payload.receipt?.node_hash === nodeHash)) {
        return archived;
      }
      return { ...archived, summary: this.projectReceipt(archived, current, publications).summary };
    });
  }

  projectReceipt(archived: SeatReceipt, current: { packet: BriefingPacket; scope: VisibilityScope; node: TimelineNode },
    publications: readonly { packet: BriefingPacket; scope: VisibilityScope; node: TimelineNode }[]) {
    const nodeHash = archived.node_hash;
    const opening = publications.find(row => row.node.node_hash === current.node.parent_node_hash)?.packet;
    const stored = this.deps.store.row(`SELECT json_extract(preview_json,'$.budget_coverage') AS coverage,
      json_extract(preview_json,'$.months') AS months FROM timeline_nodes WHERE node_hash=?`, nodeHash);
    const months = stored?.months ? json<NonNullable<TurnPreview["months"]>>(stored, "months").map(row => row.month) :
      current.node.snapshot.economy_month === undefined ? [] : [current.node.snapshot.economy_month];
    const allowedActors = new Set(current.scope.owned_actor_ids);
    const source = this.deps.settlementSources.economyReceipt(nodeHash);
    const disclosedBatches = new Map(archived.settlements?.map(batch =>
      [batch.batch_id, new Set(batch.payments.map(line => canonicalizeJson(line)))]));
    const settlements = current.scope.allowed_query_views.includes("logistics") && disclosedBatches.size
      ? settlementsAt(current.node.snapshot, source?.logistics, allowedActors).flatMap(batch => {
        const issued = disclosedBatches.get(batch.batch_id);
        return issued ? [{ ...batch, payments: batch.payments.filter(line => issued.has(canonicalizeJson(line))) }] : [];
      })
      : [];
    return { settlements, summary: projectReceiptSummary(current.node, current.scope, current.packet, opening, months, settlements,
      stored?.coverage ? json<NonNullable<TurnPreview["budget_coverage"]>>(stored, "coverage") : []) };
  }

  effectiveReceipt(binding: Row, nodeHash: string, publications: readonly { packet: BriefingPacket; scope: VisibilityScope; node: TimelineNode }[]) {
    const source = this.deps.briefingMessages.effectivePayloads(bindingAudience(binding)).find(({ payload }) => payload.receipt?.node_hash === nodeHash);
    if (!source?.payload.receipt) throw new RuntimeError("ERR_SCOPE");
    const archived = source.payload.receipt;
    const current = publications.find(row => row.node.node_hash === nodeHash);
    const decisions = archived.decisions ?? source.payload.decisions;
    // An acknowledged handover may carry own historical decisions but not live ledger authority.
    const receipt: SeatReceipt = {
      ...receiptHead(archived), facts: archived.facts, ...(decisions ? { decisions } : {}),
      ...(current ? this.projectReceipt(archived, current, publications) : {}),
    };
    return { receipt, source: source.message_id, scope: digest([binding.session_epoch, bindingAudience(binding),
      this.deps.communication.scope(String(binding.seat), String(binding.branch)), current?.scope ?? null, source.message_id,
      receipt.settlements ?? [], receipt.summary ?? null]) };
  }

  modelReceiptPage(token: string, nodeHash: string, query: ReceiptQuery) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const { receipt, source, scope } = this.effectiveReceipt(binding, nodeHash, this.deps.briefingAccess.briefingAccess(binding));
      return receiptPage(receipt, source, scope, query);
    });
  }

  modelDocument(token: string, messageId: Id) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const source = this.deps.briefingMessages.effectivePayloads(bindingAudience(binding)).find(item => item.message_id === messageId);
      if (!source) throw new RuntimeError("ERR_SCOPE");
      const { note, narrative, activity_digest, correction_of } = source.payload;
      return { message_id: messageId, note, narrative, activity_digest, correction_of };
    });
  }

  modelHistory(token: string, reference = false, includeFacts = false) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const entries = this.deps.briefingMessages.effectivePayloads(bindingAudience(binding));
      const receipts = new Map<string, { message_id: string; delivery_message_id: string; receipt: SeatReceipt }>();
      for (const entry of entries) {
        const receipt = entry.payload.receipt;
        if (receipt && !receipts.has(receipt.node_hash)) receipts.set(receipt.node_hash, { message_id: entry.message_id, delivery_message_id: entry.delivery_message_id, receipt });
      }
      const publications = this.deps.briefingAccess.briefingAccess(binding);
      const goodUnits = includeFacts ? this.deps.measurements()?.good_units : undefined;
      const executionFacts = (facts: readonly import("../contracts.js").SeatFact[]) => facts.map(
        ({ cmd_id, status, applied_qty, unit, budget, procurement }) => ({
          cmd_id, status, applied_qty, unit, budget, procurement: procurement?.map(row => ({
            ...row, unit: row.unit ?? goodUnits?.[row.good_id],
          })),
        }));
      const activitySummary = (items: readonly ActivityFeedEntry[]) => items.slice(-2).map(({ seat_id, country, item }) =>
        ({ seat_id, country, id: item.item_id, title: item.title, detail: item.detail.slice(0, 140) }));
      return {
        messages: entries.filter(({ payload }) => payload.note || payload.correction_of || payload.activity_digest || payload.narrative)
          .slice(0, reference ? 12 : 6).map(({ message_id, delivery_message_id, payload }) => ({
            message_id, delivery_message_id, ...(payload.matter_notice && {matter_notice:payload.matter_notice}),
            ...(payload.note ? { note: payload.note.slice(0, reference ? 1500 : 320) } : {}),
            ...(payload.correction_of ? { correction_of: payload.correction_of } : {}),
            ...(payload.narrative ? { narrative: payload.narrative.text_markdown.slice(0, reference ? 1800 : 420) } : {}),
            ...(payload.activity_digest ? { activity_digest: {
              activity_round_id: payload.activity_digest.activity_round_id, turn: payload.activity_digest.turn,
              public_statements: reference ? payload.activity_digest.public_statements.slice(-4) : activitySummary(payload.activity_digest.public_statements),
              direct_messages: reference ? payload.activity_digest.direct_messages.slice(-4) : activitySummary(payload.activity_digest.direct_messages),
              ...(payload.activity_digest.domestic_initiatives ?
                { domestic_initiatives: reference ? payload.activity_digest.domestic_initiatives.slice(-4) : activitySummary(payload.activity_digest.domestic_initiatives) } : {}),
            } } : {}),
          })),
        receipts: [...receipts.values()].slice(0, 24).map(({ message_id, delivery_message_id, receipt }, index) => {
          const head = { message_id, delivery_message_id, ...receiptHead(receipt) };
          if (!reference && index >= 2 && !includeFacts) return head;
          if (!reference && index >= 2) return { ...head, facts: executionFacts(receipt.facts) };
          const effective = this.effectiveReceipt(binding, receipt.node_hash, publications).receipt;
          if (reference) return { ...head, ...effective };
          const summary = effective.summary ? { fiscal: effective.summary.fiscal, treasury_cash: effective.summary.treasury_cash,
            inventories: effective.summary.inventories.slice(0, 6) } : null;
          return { ...head, summary, ...(includeFacts ? { facts: executionFacts(effective.facts) } : {}), decisions: (effective.decisions ?? []).map(item => ({
            item_id: item.intent.item_id, effective_month: decisionEffectiveMonth(item.intent), ruling: item.ruling?.outcome,
            command_ids: item.facts.map(fact => fact.cmd_id), order: item.intent.raw_order.slice(0, 240),
          })) };
        }),
        carry: this.carryItems(binding),
      };
    });
  }

  carryItems(binding: Row) {
    const target = bindingAudience(binding);
    const entries = this.deps.briefingMessages.effectivePayloads(target);
    const eligible = entries.map(entry => entry.payload);
    const feedback = entries.filter(entry=>entry.payload.matter_notice?.reply_to);
    const today = eligible.some(payload=>payload.receipt?.decisions?.some(d=>d.ruling?.matters?.some(m=>m.revisit)))
      ? this.deps.briefingAccess.latestBriefing(binding,target.branch)?.sim_date : undefined;
    type Matter = NonNullable<import('../contracts.js').AdjudicationRuling['matters']>[number];
    const versions = new Map<string,{parents:string[],updates:readonly Matter[]}>();
    const confirmed = new Set<string>();
    for (const payload of eligible) {
      const receipt=payload.receipt;
      if (!receipt) continue;
      for (const {intent,ruling} of receipt.decisions ?? payload.decisions ?? []) {
        if (!ruling) continue;
        const parents=[...(intent.references ?? []), ...(intent.carried_from ? [digest(intent.carried_from)] : [])];
        for (const parent of parents) confirmed.add(parent);
        versions.set(digest({receipt_node:receipt.node_hash,item_id:intent.item_id}),{parents,updates:ruling.matters ?? []});
      }
    }
    // Replay only delivered versions. A partial update never closes an omitted sibling.
    function currentMatters(reference:string) {
      const chain:string[]=[];
      const seen=new Set<string>();
      let cursor:string|undefined=reference;
      while (cursor && versions.has(cursor) && !seen.has(cursor)) {
        seen.add(cursor);
        chain.push(cursor);
        cursor=versions.get(cursor)!.parents.find(parent=>versions.has(parent));
      }
      const active=new Map<string,Matter>();
      for (const version of chain.reverse()) {
        for (const [index,update] of versions.get(version)!.updates.entries()) {
          const key=update.matter_id && active.has(update.matter_id) ? update.matter_id : digest([version,index]);
          if (update.state==='closed') active.delete(key);
          else active.set(key,{...active.get(key),...update,matter_id:key});
        }
      }
      return [...active.values()];
    }
    return eligible.flatMap(payload => {
      const receipt = payload.receipt;
      if (!receipt) return [];
      return (receipt.decisions ?? payload.decisions ?? []).flatMap(({ intent, ruling }) => {
        const reference = digest({ receipt_node:receipt.node_hash,item_id:intent.item_id });
        if (!ruling || confirmed.has(reference)) return [];
        const matters=currentMatters(reference);
        if (ruling.outcome!=='deferred' && !matters.length) return [];
        const effective_month = decisionEffectiveMonth(intent);
        const pending = pendingLetter(intent);
        const review = matters.flatMap(m=>{
          const due=!!(today && m.revisit && m.revisit<=today);
          const replies=feedback.filter(entry=>entry.payload.matter_notice?.matter_id===m.matter_id && !confirmed.has(entry.message_id))
            .map(entry=>entry.message_id);
          return due || replies.length ? [{matter_id:m.matter_id,due,replies}] : [];
        });
        return [{ reference, receipt_node: receipt.node_hash, intent, ...(review.length && {review}),
          ...(ruling.reason && {reason:ruling.reason}), ...(matters.length && {matters}),
          ...(effective_month && { effective_month }), ...(pending && { pending_letter: true }) }];
      });
    });
  }

  seatCarryItems(token: string) {
    return this.deps.identityAccess.withSeat(token, binding => this.carryItems(binding));
  }

  history(token: string): readonly BriefingPacket[] {
    return this.deps.identityAccess.withSeat(token, binding => this.deps.communication.inbox(bindingAudience(binding))
      .reverse().flatMap(message => message.kind === "briefing" ? [message.payload.packet!] :
        message.payload.inherited?.flatMap(item => item.payload.packet?.round_id ? [item.payload.packet] : []) ?? []));
  }
}
