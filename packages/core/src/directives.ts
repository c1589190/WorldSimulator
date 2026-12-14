import type { Id } from "./domain.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { activeAppointment, isPoliticalDate, requireRule } from "./government-rules.js";

export interface OfficeIdentity { office: Id; appointment: Id; person: Id }
export interface DirectiveTime { date: string; turn: number }
export interface DirectiveSource extends DirectiveTime { seat_id: Id; submission_id: Id; item_id: Id }
export interface ResponseCapacity { requested: number; available: number; unit: string }
export interface DirectiveResponse {
  choice: "accept" | "object" | "refuse" | "unable";
  actor: OfficeIdentity;
  source: DirectiveSource;
  text: string;
  capacity?: ResponseCapacity;
}
export interface DirectiveReaction {
  choice: "wait" | "support" | "oppose" | "report";
  actor: OfficeIdentity;
  source: DirectiveSource;
  response_turn: number;
  text: string;
}
export interface OrderAddress {
  actor: OfficeIdentity;
  recipient: OfficeIdentity;
  power_id: Id;
  force_id: Id;
  node_id: Id;
}
export interface DirectiveRecord {
  directive_id: Id;
  kind: "order" | "request" | "negotiation";
  actor: OfficeIdentity;
  recipient: OfficeIdentity;
  observers: OfficeIdentity[];
  source: DirectiveSource;
  text: string;
  power_id?: Id;
  force_id?: Id;
  node_id?: Id;
  authority?: { path: Id[]; recipient_power_id: Id; document_id: Id };
  delivered?: DirectiveTime;
  responses: DirectiveResponse[];
  reactions: DirectiveReaction[];
  invalidated?: { date: string; reason: string };
}

type Government = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];
type RecordAtNode = NonNullable<Government["directives"]>[string];
type Power = Government["powers"][string];
const get = <T>(rows: Readonly<Record<string, T>>, key: string) => Object.hasOwn(rows, key) ? rows[key] : undefined;

export function sameOffice(a: OfficeIdentity, b: OfficeIdentity): boolean {
  return a.office === b.office && a.appointment === b.appointment && a.person === b.person;
}

/** 公务发给实有任期。法定机关、工作状态、任期和具名自然人分别核实。 */
export function officeIdentity(world: CanonicalWorldSnapshot, country: Id, office: Id, date: string): OfficeIdentity | undefined {
  const g = get(world.government?.countries ?? {}, country);
  const node = g && get(g.nodes, office);
  if (!g || node?.kind !== "office" || node.retired || !node.lawful || !node.operational) return;
  const term = activeAppointment(g, office, date);
  const person = term?.person;
  if (!term || term.kind === "vacant" || !person || !get(g.people, person)?.name.trim() ||
    Object.hasOwn(world.actors, person) || Object.hasOwn(world.politics?.actors ?? {}, person)) return;
  return { office, appointment: term.id, person };
}

function active(power: Power, date: string) {
  return power.role === "command" && power.formation && (!power.from || power.from <= date) && (!power.until || power.until > date);
}

function holder(world: CanonicalWorldSnapshot, g: Government, actor: OfficeIdentity, date: string) {
  const actual = officeIdentity(world, g.country, actor.office, date);
  if (!actual || !sameOffice(actor, actual)) return false;
  const term = g.appointments[actor.appointment];
  return term?.kind === "incumbent" || term?.kind === "acting" && term.powers?.includes("command");
}

/** 仅从目标沿实编向上查找。授予本级不允许指挥另一名同级任职者。 */
export function directiveAuthority(world: CanonicalWorldSnapshot, country: Id, address: OrderAddress, date: string) {
  const { actor, recipient, power_id, force_id, node_id } = address;
  const g = get(world.government?.countries ?? {}, country);
  const force = get(world.military_forces, force_id);
  const tree = force?.formation?.actual;
  const power = g && get(g.powers, power_id);
  if (!g || g.country !== country || !tree || force?.country_id !== country || !power?.formation ||
    !active(power, date) || power.node !== actor.office || power.subject !== force_id ||
    !holder(world, g, actor, date) || !holder(world, g, recipient, date)) return;
  const root = power.formation.node_id;
  if (root === node_id && !sameOffice(actor, recipient)) return;
  const grants = Object.values(g.powers).filter(row => row.subject === force_id && active(row, date));
  const direct = grants.find(row => row.node === recipient.office && row.formation?.node_id === node_id);
  if (!direct) return;
  const excluded = new Set(power.formation.reserved_node_ids ?? []);
  for (const row of grants) if (row.formation?.independent && row.formation.node_id !== root) excluded.add(row.formation.node_id);
  const path: Id[] = [];
  let id: Id | null = node_id;
  const visited = new Set<Id>();
  while (id !== null && !visited.has(id)) {
    const entry: { parent_id: Id | null } | undefined = get(tree.nodes, id);
    if (!entry || excluded.has(id)) return;
    visited.add(id);
    path.push(id);
    if (id === root) return { path, document_id: tree.document_id, recipient_power_id: direct.id };
    id = entry.parent_id;
  }
}

function validHistory(row: RecordAtNode) {
  const validTime = (time: DirectiveTime) => Number.isSafeInteger(time.turn) && time.turn > 0 && isPoliticalDate(time.date);
  const after = (time: DirectiveTime, earlier: DirectiveTime) =>
    validTime(time) && time.turn > earlier.turn && time.date >= earlier.date;
  const sourced = (item: { source: DirectiveSource; text: string }) => item.text.trim() && validTime(item.source) &&
    item.source.seat_id && item.source.submission_id && item.source.item_id;
  const observers = new Set(row.observers.map(r => r.person));
  if (!sourced(row) || observers.size !== row.observers.length || observers.has(row.actor.person) ||
    observers.has(row.recipient.person) || !["order", "request", "negotiation"].includes(row.kind)) return false;
  if (row.kind === "order" ? !row.authority || !row.power_id || !row.force_id || !row.node_id :
    row.actor.person === row.recipient.person || row.authority || row.power_id || row.force_id || row.node_id) return false;
  if (!row.delivered) return !row.responses.length && !row.reactions.length;
  if (!after(row.delivered, row.source)) return false;
  for (const [i, reply] of row.responses.entries()) {
    const prior = row.responses[i - 1];
    const quantity = reply.capacity;
    if (!sourced(reply) || !sameOffice(row.recipient, reply.actor) || !["object", "accept", "refuse", "unable"].includes(reply.choice) ||
      (prior ? prior.choice !== "object" || !after(reply.source, prior.source) :
        reply.source.turn < row.delivered.turn || reply.source.date < row.delivered.date) ||
      (quantity && (reply.choice !== "unable" || !quantity.unit.trim() || !(quantity.available >= 0 &&
        quantity.requested > quantity.available && Number.isFinite(quantity.requested))))) return false;
  }
  const reacted = new Set<string>();
  for (const reply of row.reactions) {
    const known = row.responses.filter(r => r.source.turn < reply.source.turn).at(-1);
    const key = JSON.stringify([reply.actor.person, reply.response_turn]);
    if (!known || known.source.turn !== reply.response_turn || !sourced(reply) || !after(reply.source, known.source) ||
      !["wait", "report", "support", "oppose"].includes(reply.choice) ||
      !row.observers.some(actor => sameOffice(actor, reply.actor)) || reacted.has(key)) return false;
    reacted.add(key);
  }
  return true;
}

export function directiveInvalidReason(world: CanonicalWorldSnapshot, country: Id, row: RecordAtNode, date: string): string | undefined {
  if (row.invalidated) return row.invalidated.reason;
  if (row.source.date > date || !validHistory(row)) return "收发或回应依据不完整";
  for (const party of [row.actor, row.recipient]) {
    const actual = officeIdentity(world, country, party.office, date);
    if (!actual || !sameOffice(party, actual)) return "当事人已离任或职务失效";
  }
  if (row.kind !== "order") return;
  const { actor, recipient, power_id, force_id, node_id, authority } = row;
  const now = power_id && force_id && node_id && directiveAuthority(world, country,
    { actor, recipient, power_id, force_id, node_id }, date);
  if (!now || !authority || now.recipient_power_id !== authority.recipient_power_id ||
    now.document_id !== authority.document_id || now.path.length !== authority.path.length ||
    now.path.some((id, i) => id !== authority.path[i])) return "授权到期、保留范围或隶属关系变化";
}

export function directiveStatus(world: CanonicalWorldSnapshot, country: Id, row: RecordAtNode, date: string) {
  if (row.invalidated || directiveInvalidReason(world, country, row, date)) return "invalidated";
  return row.responses.at(-1)?.choice ?? (row.delivered ? "delivered" : "undelivered");
}

/** 人事或编制校订产生新节点时固定失效事实，调回原岗也不恢复旧令。 */
export function recheckDirectives(world: WorldState, date: string) {
  for (const g of Object.values(world.government?.countries ?? {})) for (const row of Object.values(g.directives ?? {})) {
    if (row.invalidated) continue;
    const reason = directiveInvalidReason(world, g.country, row, date);
    if (reason) row.invalidated = { date, reason };
  }
}

export function validateCommandPowers(world: CanonicalWorldSnapshot) {
  for (const g of Object.values(world.government?.countries ?? {})) {
    for (const [id, row] of Object.entries(g.directives ?? {})) {
      requireRule(id === row.directive_id && validHistory(row), "directive/" + id, "原单、收件或独立回应记录不一致");
    }
    for (const node of Object.values(g.nodes)) {
      const extra = node.access?.combined_offices;
      if (!extra?.length || node.retired) continue;
      requireRule(!node.access?.representation && node.kind === "office" && new Set(extra).size === extra.length &&
        extra.every(id => id !== node.id && get(g.nodes, id)?.kind === "office" && !g.nodes[id]!.retired &&
          !g.nodes[id]!.access?.representation), "node/" + node.id, "兼办须指明本国其他职务，不能借用组织代表资格");
    }
    for (const power of Object.values(g.powers)) {
      const scope = power.formation;
      if (power.role !== "command" && !scope) continue;
      const unit = get(world.military_forces, power.subject);
      const tree = unit?.formation?.actual;
      const excluded = scope?.reserved_node_ids ?? [];
      requireRule(power.role === "command" && get(g.nodes, power.node)?.kind === "office" && unit?.country_id === g.country &&
        tree && scope && get(tree.nodes, scope.node_id) && !power.jurisdiction?.length &&
        excluded.every(id => id !== scope.node_id && get(tree.nodes, id)) && new Set(excluded).size === excluded.length &&
        (!power.from || isPoliticalDate(power.from)) && (!power.until || isPoliticalDate(power.until)) &&
        (!power.from || !power.until || power.from < power.until) && power.evidence.source.trim() &&
        power.evidence.status !== "unknown", "power/" + power.id, "须核对本国实编、职务、保留范围、依据及有效日期");
    }
  }
}
