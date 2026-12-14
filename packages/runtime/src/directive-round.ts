import { canonicalizeJson, directiveAuthority, directiveInvalidReason, directiveStatus, officeIdentity, sameOffice,
  type CanonicalWorldSnapshot, type DirectiveRecord, type DirectiveSource, type DirectiveTime, type OfficeIdentity,
  type OrderAddress } from "@worldsim/core";
import type { BriefingPacket, DecisionSubmission, FrozenSubmission, GovernmentSnapshot, TimelineNode, TurnBundle } from "./contracts.js";
import { directiveSchema, type Directive } from "./directive-schema.js";
import { politicalSeats, type PoliticalSeat } from "./government-seats.js";
import { digest } from "./store.js";
import { RuntimeError } from "./visibility.js";

type Stored = NonNullable<GovernmentSnapshot["directives"]>[string];
type Issue = Extract<Directive, { recipient: OfficeIdentity }>;
const same = (a: unknown, b: unknown) => canonicalizeJson(a) === canonicalizeJson(b);
const contains = (list: readonly OfficeIdentity[], who: OfficeIdentity) => list.some(id => sameOffice(id, who));
function requireScope(ok: unknown): asserts ok {
  if (!ok) throw new RuntimeError("ERR_SCOPE");
}

function recipients(node: TimelineNode, country: string, offices: readonly string[]) {
  return offices.flatMap(office => {
    const actor = officeIdentity(node.snapshot, country, office, node.sim_date);
    return actor ? [actor] : [];
  });
}

function permittedOrders(node: TimelineNode, g: GovernmentSnapshot, actors: OfficeIdentity[], contacts: OfficeIdentity[]) {
  const powers = Object.values(g.powers).filter(p => p.role === "command" && p.formation);
  const results: (OrderAddress & { kind: "order" })[] = [];
  for (const actor of actors) for (const from of powers.filter(p => p.node === actor.office)) {
    for (const target of powers.filter(p => p.subject === from.subject)) {
      const recipient = contacts.find(p => p.office === target.node);
      if (!recipient) continue;
      const order = { kind: "order" as const, actor, recipient, power_id: from.id, force_id: from.subject,
        node_id: target.formation!.node_id };
      if (directiveAuthority(node.snapshot, g.country, order, node.sim_date)?.recipient_power_id === target.id) results.push(order);
    }
  }
  return results;
}

// 原单依据只给发件人及主持。被抄告人之间互不披露私下选择，报告交发件人复核。
function disclose(node: TimelineNode, country: string, actors: OfficeIdentity[], record: Stored) {
  const { directive_id, kind, recipient, actor, observers, source, text, power_id, force_id, node_id, responses } = record;
  const sent = contains(actors, actor);
  const addressed = contains(actors, recipient);
  const witness = observers.find(who => contains(actors, who));
  if (!sent && !addressed && !(witness && responses.length)) return [];
  const state = directiveStatus(node.snapshot, country, record, node.sim_date);
  if (state === "invalidated" && !sent && !record.delivered) return [];
  const first = addressed && state === "undelivered";
  const delivered = first ? { date: node.sim_date, turn: node.snapshot.tick + 1 } : record.delivered;
  const status = first ? "delivered" as const : state;
  const choices = record.reactions.filter(r => (sent && r.choice === "report") || contains(actors, r.actor));
  return [{
    directive_id, kind, actor, recipient, text, status, created: { date: source.date, turn: source.turn },
    ...(sent && { source, observers }), ...(kind === "order" && { power_id, force_id, node_id }),
    ...(delivered && { delivered }), responses: responses.map(r => ({
      actor: r.actor, date: r.source.date, turn: r.source.turn, choice: r.choice, text: r.text, ...(r.capacity && { capacity: r.capacity }),
    })), reactions: choices.map(r => ({ actor: r.actor, date: r.source.date, response_turn: r.response_turn, choice: r.choice, text: r.text })),
    ...(addressed && (status === "delivered" || status === "object") && { respond_as: recipient }),
    ...(witness && status !== "invalidated" && responses.length &&
      !choices.some(r => sameOffice(r.actor, witness) && r.response_turn === responses.at(-1)!.source.turn)
      ? { react_as: witness } : {}),
  }];
}

/** 只嵌入本轮正式简报。收到旧交接、事后回执或政治邀请均不能代替本轮送达。 */
export function organizationalBriefing(node: TimelineNode, seat: PoliticalSeat) {
  const { country, office, person } = seat;
  const g = node.snapshot.government!.countries[country]!;
  const access = g.nodes[office]?.access;
  if (!access || access.representation ||
    !(Object.values(g.powers).some(p => p.role === "command") || g.directives || access.combined_offices?.length)) return;
  const actors = recipients(node, country, [office, ...access.combined_offices ?? []]).filter(id => id.person === person);
  if (!actors.length) return;
  const contacts = recipients(node, country, [...new Set([...seat.visible_nodes, ...actors.map(id => id.office)])]);
  const orders = permittedOrders(node, g, actors, contacts);
  const powers = Object.values(g.powers).filter(row => orders.some(o => o.power_id === row.id));
  const records = Object.values(g.directives ?? {}).flatMap(row => disclose(node, country, actors, row));
  const appointments = actors.map(id => g.appointments[id.appointment]!);
  return { country, actors, appointments, contacts, orders, powers, records };
}
export type OrganizationalBriefing = NonNullable<ReturnType<typeof organizationalBriefing>>;

export function validateDirectiveItems(node: TimelineNode, decision: DecisionSubmission, packet?: BriefingPacket,
  other: DecisionSubmission[] = []) {
  if (!decision.items.some(item => item.directive !== undefined)) return;
  const seat = politicalSeats(node).find(row => row.seat.seat_id === decision.seat_id);
  const issued = packet?.organization;
  requireScope(seat && issued && decision.political_identity && sameOffice(seat, decision.political_identity) &&
    packet.round_id === decision.round_id && packet.base_node_hash === node.node_hash && packet.seat_id === seat.seat.seat_id &&
    same(issued, organizationalBriefing(node, seat) ?? null));
  const replies = new Set(other.flatMap(peer => peer.items.flatMap(({ directive: input }) =>
    input && "directive_id" in input ? [digest([input.directive_id, input.actor])] : [])));
  for (const item of decision.items) {
    if (!item.directive) continue;
    const input = item.directive;
    if (!directiveSchema.safeParse(input).success ||
      Object.keys(item).some(key => !["item_id", "raw_order", "directive", "intent", "mode_hint"].includes(key)) ||
      (item.intent && (item.intent.kind !== "stance" || item.intent.ambiguity))) throw new RuntimeError("ERR_INVALID_INPUT");
    requireScope(contains(issued.actors, input.actor));
    if ("recipient" in input) {
      const { observers = [], actor, recipient, ...action } = input;
      requireScope(contains(issued.contacts, recipient) && new Set(observers.map(id => id.person)).size === observers.length &&
        observers.every(id => id.person !== actor.person && id.person !== recipient.person && contains(issued.contacts, id)));
      if (input.kind === "order") requireScope(issued.orders.some(row => same(row, { actor, recipient, ...action })));
      else requireScope(actor.person !== recipient.person);
    } else {
      const record = issued.records.find(row => row.directive_id === input.directive_id);
      const key = digest([input.directive_id, input.actor]);
      requireScope(record && !replies.has(key));
      replies.add(key);
      const as = input.kind === "response" ? record.respond_as : record.react_as;
      requireScope(as && sameOffice(as, input.actor));
      if (input.kind === "response" && input.capacity &&
        (input.choice !== "unable" || input.capacity.available >= input.capacity.requested)) throw new RuntimeError("ERR_INVALID_INPUT");
    }
  }
}

function issueRecord(world: CanonicalWorldSnapshot, country: string, source: DirectiveSource, text: string, input: Issue) {
  const { observers = [], ...fields } = input;
  const directive_id = digest(["directive", country, source, text, input]);
  const row: DirectiveRecord = { ...fields, observers, directive_id, source, text, responses: [], reactions: [] };
  if (input.kind === "order") {
    const authority = directiveAuthority(world, country, input, source.date);
    requireScope(authority);
    row.authority = authority;
  }
  return row;
}

interface Receipt extends DirectiveTime { country: string; directive_id: string }
interface Filing { country: string; input: Directive; source: DirectiveSource; text: string }
export interface DirectiveRound { receipts: Receipt[]; filings: Filing[] }

/** 本轮送达来自实际获发且进入受理的简报，席位弃权或缺席也照记。 */
export function directiveRound(head: TimelineNode, packets: readonly BriefingPacket[], submissions: readonly FrozenSubmission[],
  bundle: TurnBundle, live: (seat: string) => boolean): DirectiveRound | undefined {
  const receipts: Receipt[] = [];
  const filings: Filing[] = [];
  const date = head.sim_date;
  for (const packet of packets) {
    const data = packet.organization;
    if (!data) continue;
    const { country } = data;
    for (const item of data.records) {
      if (!contains(data.actors, item.recipient) || item.delivered?.turn !== packet.turn) continue;
      if (!receipts.some(row => row.directive_id === item.directive_id)) receipts.push({ country, directive_id: item.directive_id,
        date, turn: packet.turn });
    }
  }
  const choices = new Set<string>();
  for (const { decision } of submissions) {
    if (!decision.items.some(item => item.directive)) continue;
    const { seat_id, submission_id, turn } = decision;
    const packet = packets.find(row => row.seat_id === seat_id);
    requireScope(live(seat_id));
    validateDirectiveItems(head, decision, packet);
    const country = packet!.organization!.country;
    for (const item of decision.items) {
      const input = item.directive;
      if (!input) continue;
      const ruling = bundle.rulings.find(row => row.source_type === "seat_item" && row.source_ref === item.item_id &&
        (row.source_seat_id === undefined || row.source_seat_id === seat_id));
      if (!ruling || ruling.command_ids.length || ruling.disposition || ruling.quantity_cap !== undefined ||
        (ruling.intent && ruling.intent.kind !== "stance") || (ruling.outcome !== "approved" &&
          (!("recipient" in input) || !["deferred","rejected_unauthorized"].includes(ruling.outcome)))) {
        throw new RuntimeError("ERR_WORKFLOW", "组织原单只能独立登记。不得替换回应、附加执行命令或套用程序。");
      }
      if (ruling.outcome !== "approved") continue;
      if ("directive_id" in input) {
        const key = digest([input.directive_id, input.actor]);
        if (choices.has(key)) throw new RuntimeError("ERR_WORKFLOW", "同一任期不能重复回应");
        choices.add(key);
      }
      filings.push({ country, input, text: item.raw_order, source: { seat_id, submission_id, item_id: item.item_id, date, turn } });
    }
  }
  return receipts.length || filings.length ? { receipts, filings } : undefined;
}

/** 只复制有变化的政府和收发账，避免把同轮经济大账再复制一遍。 */
export function applyDirectiveRound(world: CanonicalWorldSnapshot, round: DirectiveRound): CanonicalWorldSnapshot {
  requireScope(world.government);
  const countries = { ...world.government.countries };
  const updated = new Map<string, Record<string, DirectiveRecord>>();
  function ledger(country: string): Record<string, DirectiveRecord> {
    const previous = updated.get(country);
    if (previous) return previous;
    const g = countries[country];
    requireScope(g);
    const directives: Record<string, DirectiveRecord> = structuredClone(g.directives ?? {}) as Record<string, DirectiveRecord>;
    countries[country] = { ...g, directives };
    updated.set(country, directives);
    return directives;
  }
  for (const { country, directive_id, ...time } of round.receipts) {
    const row = ledger(country)[directive_id];
    requireScope(row && directiveStatus(world, country, row, time.date) === "undelivered");
    row.delivered = time;
  }
  for (const { country, input, text, source } of round.filings) {
    const records = ledger(country);
    if ("recipient" in input) {
      const row = issueRecord(world, country, source, text, input);
      requireScope(!Object.hasOwn(records, row.directive_id));
      records[row.directive_id] = row;
      continue;
    }
    const row = records[input.directive_id];
    requireScope(row?.delivered && directiveStatus(world, country, row, source.date) !== "invalidated");
    const { actor } = input;
    if (input.kind === "response") {
      requireScope(sameOffice(row.recipient, actor) && (!row.responses.length || row.responses.at(-1)?.choice === "object"));
      row.responses.push({ actor, choice: input.choice, source, text, ...(input.capacity && { capacity: input.capacity }) });
    } else {
      // 同轮另一个人可能已提交了新回应，只关联本轮实发件中可知的上一次表态。
      const known = row.responses.filter(r => r.source.turn < source.turn).at(-1);
      requireScope(contains(row.observers, actor) && known &&
        !row.reactions.some(r => sameOffice(r.actor, actor) && r.response_turn === known.source.turn));
      row.reactions.push({ actor, choice: input.choice, source, response_turn: known.source.turn, text });
    }
  }
  return { ...world, government: { ...world.government, countries } };
}

export function directiveHostView(node: TimelineNode, country: string | undefined, id: string | undefined, packets: BriefingPacket[]) {
  const governments = Object.values(node.snapshot.government?.countries ?? {}).filter(g => country === undefined || g.country === country);
  const records = governments.flatMap(g => Object.values(g.directives ?? {}).filter(row => id === undefined || row.directive_id === id)
    .map(row => {
      const current = packets.flatMap(p => p.organization?.records ?? []).find(r => r.directive_id === row.directive_id && r.respond_as);
      const delivered = row.delivered ?? current?.delivered;
      const effective = delivered ? { ...row, delivered } : row;
      const reason = directiveInvalidReason(node.snapshot, g.country, effective, node.sim_date);
      return { ...effective, country: g.country, status: directiveStatus(node.snapshot, g.country, effective, node.sim_date),
        ...(reason && { reason }) };
    }));
  if (id && !records.length) throw new RuntimeError("ERR_SCOPE");
  const mandates = governments.flatMap(g => {
    const actors = recipients(node, g.country, Object.keys(g.nodes));
    const powers = Object.values(g.powers).filter(p => p.role === "command");
    const appointments = actors.map(id => g.appointments[id.appointment]!);
    return powers.length ? [{ country: g.country, powers, appointments, orders: permittedOrders(node, g, actors, actors) }] : [];
  });
  return { audience: "host" as const, node_hash: node.node_hash, sim_date: node.sim_date, mandates, records };
}
