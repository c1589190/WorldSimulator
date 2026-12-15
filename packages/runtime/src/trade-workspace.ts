import {
  agreementEntry,
  checkAgreement,
  enactedAgreements,
  partyEntry,
  sameAuthority,
  treatyAuthority,
  treatyView,
} from "./diplomacy.js";
import { agreementTermsSchema } from "./trade-agreement-schema.js";
import { canonicalizeJson, type TradeAgreementTerms, type CanonicalWorldSnapshot, type Id } from "@worldsim/core";
import type { TimelineNode } from "./contracts.js";
import { digest, type CampaignStore, type Row } from "./store.js";
import { audience as bindingAudience, type Audience } from "./communications.js";
import { readHandover } from "./independent-node.js";
import { RuntimeError } from "./visibility.js";
interface Context {
  mustHead(branch: Id): TimelineNode;
  publishedNode(audience: Audience): TimelineNode | undefined;
  economicWindow(node: TimelineNode): { first: number | null | undefined; months: number };
  binding(branch: Id, seat: Id): Row | undefined;
  liveBinding(binding: Row): boolean;
  mailWindow(branch: Id): { id: string; base: string } | undefined;
  politicalWindow(branch: Id): unknown;
  now(): string;
}
function nextEconomicMonth(world: Pick<CanonicalWorldSnapshot, "tick" | "economy_month">) {
  return (world.economy_month ?? world.tick * 3) + 1;
}

export class TradeWorkspace {
  constructor(
    private readonly store: CampaignStore,
    private readonly context: Context,
  ) {}
  #agreementAuthority(node: TimelineNode, seat: Id, country: Id, terms?: TradeAgreementTerms) {
    return treatyAuthority(node, this.store.settings(node), seat, country, terms);
  }

  #checkAgreement(
    head: TimelineNode,
    branch: Id,
    parties: { seat: Id; country: Id }[],
    terms: TradeAgreementTerms,
  ) {
    const previous = terms.replaces
      ? enactedAgreements(this.store, head, branch).find((r) => r.agreement_id === terms.replaces)
      : undefined;
    if (
      previous &&
      (!previous.signatures?.length ||
        !parties.every((p) => previous.signatures?.some((s) => s.country === p.country && s.seat === p.seat)))
    )
      throw new RuntimeError("ERR_SCOPE");
    const { first, months } = this.context.economicWindow(head);
    checkAgreement(head.snapshot, terms, nextEconomicMonth(head.snapshot) + (first ?? months + 1) - 1, previous);
  }

  propose(binding: Row, requestId: Id, recipient: Id, terms: TradeAgreementTerms) {
    const proposer = bindingAudience(binding);

    if (!agreementTermsSchema.safeParse(terms).success) throw new RuntimeError("ERR_INVALID_INPUT");
    const other = this.context.binding(proposer.branch, recipient);
    if (!other || !this.context.liveBinding(other) || recipient === proposer.seat)
      throw new RuntimeError("ERR_SCOPE");
    const head = this.context.mustHead(proposer.branch);
    const published = this.context.publishedNode(proposer);
    const [from, to] = terms.countries;
    if (
      !published ||
      !this.#agreementAuthority(published, proposer.seat, from, terms) ||
      !this.#agreementAuthority(head, proposer.seat, from, terms) ||
      !this.#agreementAuthority(head, recipient, to)
    ) {
      throw new RuntimeError("ERR_SCOPE");
    }
    const month = nextEconomicMonth(published.snapshot);
    const agreementId = "agreement/" + digest([proposer.branch, proposer.participant, requestId]);
    const parties = [
      { seat: proposer.seat, participant: proposer.participant, country: from },
      { seat: recipient, participant: bindingAudience(other).participant, country: to },
    ];
    const content = canonicalizeJson(terms);
    const audience = canonicalizeJson(parties);
    const existing = this.store.row("SELECT * FROM trade_agreements WHERE agreement_id=?", agreementId);
    if (existing) {
      if (existing.terms !== content || existing.parties !== audience) throw new RuntimeError("ERR_WORKFLOW");
      return partyEntry(agreementEntry(existing, month));
    }
    const phase = this.context.mailWindow(proposer.branch);
    if (!phase || phase.id.startsWith("consult/") || phase.base !== head.node_hash)
      throw new RuntimeError("ERR_STALE_ROUND");
    this.#checkAgreement(head, proposer.branch, parties, terms);
    this.store.run(
      "INSERT INTO trade_agreements VALUES(?,?,?,?,?,?,'[]',NULL)",
      agreementId,
      proposer.branch,
      phase.id,
      phase.base,
      audience,
      content,
    );
    return partyEntry(
      agreementEntry(this.store.row("SELECT * FROM trade_agreements WHERE agreement_id=?", agreementId)!, month),
    );
  }

  #currentSignatures(head: TimelineNode, entry: ReturnType<typeof agreementEntry>) {
    return entry.parties.flatMap((p) => {
      const binding = this.context.binding(entry.branch, p.seat);
      if (!binding || !this.context.liveBinding(binding) || bindingAudience(binding).participant !== p.participant)
        return [];
      const authority = this.#agreementAuthority(head, p.seat, p.country, entry.terms);
      const signed =
        authority && entry.approvals.find((a) => sameAuthority(a, authority) && a.epoch === binding.session_epoch);
      return signed ? [signed] : [];
    });
  }

  list(
    role: "seat" | "host" | "spectator",
    audience: Audience | undefined,
    head: TimelineNode,
    node: TimelineNode | undefined,
    branch: Id,
  ) {
    if (!node) return [];
    const current = node.node_hash === head.node_hash;
    const month = nextEconomicMonth(node.snapshot);
    const mayRead = (s: { seat: Id; country: Id; office?: Id }) => {
      if (!audience || s.seat !== audience.seat) return false;
      const now = this.#agreementAuthority(head, s.seat, s.country);
      return !!now && (!s.office || s.office === now.office) && !!this.#agreementAuthority(node, s.seat, s.country);
    };
    const live = current
      ? enactedAgreements(this.store, head, branch, true)
      : (readHandover(this.store, node)?.agreements ?? node.snapshot.trade_agreements ?? []);
    const entries = this.store
      .rows("SELECT * FROM trade_agreements WHERE branch=? ORDER BY agreement_id", branch)
      .map((row) => agreementEntry(row, month));
    const written = new Map(entries.map((e) => [e.agreement_id, e]));
    const settled = live.flatMap((row) => {
      const signed = written.get(row.agreement_id);
      const privileged =
        role === "host" ||
        !!row.signatures?.some(mayRead) ||
        (!row.signatures &&
          !!signed &&
          signed.parties.some((p) => p.participant === audience?.participant && mayRead(p)));
      const view = treatyView(row, month, privileged);
      return view ? [{ ...(role === "host" && signed), ...view }] : [];
    });
    // 草案不随分叉或继任转交，不向第三席公布已签人数。
    const drafts =
      current && role !== "spectator"
        ? entries
            .filter(
              (e) =>
                !e.signed_at &&
                e.terms.through_month >= month &&
                (e.terms.replaces
                  ? live.some((r) => r.agreement_id === e.terms.replaces)
                  : e.terms.from_month >= month) &&
                this.store.hasAncestor(head.node_hash, e.base_node_hash) &&
                (role === "host" || e.parties.some((p) => p.participant === audience?.participant && mayRead(p))),
            )
            .map((e) => {
              const approvals = this.#currentSignatures(head, e);
              const current = {
                ...e,
                approvals,
                status: approvals.length === 2 ? "awaiting_gm" : "awaiting_parties",
              };
              if (role === "host") return current;
              const party = e.parties.find((p) => p.seat === audience!.seat);
              return {
                ...partyEntry(current),
                can_sign:
                  !!party &&
                  !approvals.some((s) => s.seat === party.seat) &&
                  !!this.context.mailWindow(branch) &&
                  !this.context.politicalWindow(branch) &&
                  !!this.#agreementAuthority(head, party.seat, party.country, e.terms),
              };
            })
        : [];
    return [...settled, ...drafts];
  }

  sign(binding: Row, id: Id) {
    const target = bindingAudience(binding);
    const row = this.store.row(
      "SELECT * FROM trade_agreements WHERE agreement_id=? AND branch=?",
      id,
      target.branch,
    );
    if (!row) throw new RuntimeError("ERR_SCOPE");
    const head = this.context.mustHead(target.branch);
    const published = this.context.publishedNode(target);
    const month = published && nextEconomicMonth(published.snapshot);
    const entry = agreementEntry(row, month);
    const party = entry.parties.find((p) => p.seat === target.seat && p.participant === target.participant);
    const signature =
      party && published && this.#agreementAuthority(published, party.seat, party.country, entry.terms);
    const current = party && this.#agreementAuthority(head, party.seat, party.country, entry.terms);
    if (!signature || !current || !sameAuthority(signature, current)) throw new RuntimeError("ERR_SCOPE");
    if (!this.store.hasAncestor(head.node_hash, entry.base_node_hash)) throw new RuntimeError("ERR_STALE_ROUND");
    if (
      entry.signed_at ||
      entry.approvals.some((a) => sameAuthority(a, current) && a.epoch === binding.session_epoch)
    )
      return partyEntry(entry);
    if (this.context.politicalWindow(target.branch) || !this.context.mailWindow(target.branch))
      throw new RuntimeError("ERR_STALE_ROUND");
    this.#checkAgreement(head, target.branch, entry.parties, entry.terms);
    const approvals = [
      ...entry.approvals.filter((a) => a.country !== current.country),
      {
        ...current,
        epoch: Number(binding.session_epoch),
        at: this.context.now(),
      },
    ];
    this.store.run("UPDATE trade_agreements SET approvals=? WHERE agreement_id=?", canonicalizeJson(approvals), id);
    return partyEntry(agreementEntry({ ...row, approvals: canonicalizeJson(approvals) }, month));
  }

  approve(id: Id) {
    const row = this.store.row("SELECT * FROM trade_agreements WHERE agreement_id=?", id);
    if (!row) throw new RuntimeError("ERR_SCOPE");
    const head = this.context.mustHead(String(row.branch));
    const month = nextEconomicMonth(head.snapshot);
    const entry = agreementEntry(row, month);
    if (entry.signed_at) return entry;
    if (
      this.store.currentRound(entry.branch)?.frozen_at ||
      !this.store.hasAncestor(head.node_hash, entry.base_node_hash) ||
      this.#currentSignatures(head, entry).length !== 2
    )
      throw new RuntimeError("ERR_REVIEW_REQUIRED");
    this.#checkAgreement(head, entry.branch, entry.parties, entry.terms);
    const signed_at = this.context.now();
    this.store.run("UPDATE trade_agreements SET signed_at=? WHERE agreement_id=?", signed_at, id);
    this.store.run("INSERT INTO trade_enactments VALUES(?,?)", id, head.node_hash);
    return agreementEntry({ ...row, signed_at }, month);
  }
}
