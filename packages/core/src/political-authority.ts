import type { PoliticalGrant, PoliticalRegister, PoliticalPermission, SeatTerm } from "./politics.js";
import { canonicalizeJson, type CanonicalWorldSnapshot } from "./snapshot.js";
import { isEffectiveTerm, lookupPolitical as lookup, politicalRule as require } from "./political-rules.js";

export type PoliticalSnapshot = NonNullable<CanonicalWorldSnapshot["politics"]>;

export function newPoliticalRegister(): PoliticalRegister {
  return { jurisdictions: {}, actors: {}, chambers: {}, caucuses: {}, seats: {}, terms: {}, grants: {}, matters: {}, elections: {} };
}

export function isWithin(state: Pick<PoliticalSnapshot, "jurisdictions">, id: string, ancestor: string): boolean {
  const seen = new Set<string>();
  let current: string | null = id;
  while (current && !seen.has(current)) {
    if (current === ancestor) return true;
    seen.add(current);
    current = lookup(state.jurisdictions, current)?.parent ?? null;
  }
  return false;
}

export function currentSeatTerms(state: PoliticalSnapshot, chamber: string, date: string): readonly Readonly<SeatTerm>[] {
  return Object.values(state.terms).filter(item => lookup(state.seats, item.seat)?.chamber === chamber && isEffectiveTerm(item, date) &&
    (!state.seats[item.seat]?.until || date < state.seats[item.seat]!.until!));
}

const actingPowers = {
  propose: ["propose"], amend: ["propose"], offer: ["propose"], respond: ["approve", "countersign"],
  vote: ["vote"], sign: ["approve", "countersign"], nominate: ["propose"], campaign: ["propose"],
} as const;

export function effectiveGrants(snapshot: CanonicalWorldSnapshot, actor: string, date: string) {
  const state = snapshot.politics;
  if (!state || !lookup(state.actors, actor)) return [];
  return Object.values(state.grants).flatMap(grant => {
    if (grant.actor !== actor || !isEffectiveTerm(grant, date) ||
      grant.required?.some(id => !grant.consents?.includes(id))) return [];
    const target = grant.target;
    if (target.kind === "office") {
      const jurisdiction = lookup(state.jurisdictions, grant.jurisdiction);
      const gov = lookup(snapshot.government?.countries ?? {}, jurisdiction?.country ?? "");
      const office = gov && lookup(gov.nodes, target.id);
      const app = gov && lookup(gov.appointments, target.appointment);
      if (!office?.operational || (office.retired && date >= office.retired) || !app?.person ||
        app.kind === "vacant" || app.office !== target.id || !isEffectiveTerm(app, date)) return [];
      if (app.kind === "acting") {
        const permissions = grant.permissions.filter(permission => actingPowers[permission].some(power => app.powers?.includes(power)));
        return permissions.length ? [{ ...grant, permissions }] : [];
      }
    }
    if (target.kind === "seat") {
      const term = lookup(state.terms, target.term);
      if (term?.seat !== target.id || !isEffectiveTerm(term, date)) return [];
    }
    return [grant];
  });
}

export function authorizePolitical(snapshot: CanonicalWorldSnapshot, actor: string, grantId: string, permission: PoliticalPermission,
  jurisdiction: string, date: string, matter?: string) {
  const grant = effectiveGrants(snapshot, actor, date).find(item => item.id === grantId);
  require(grant && grant.permissions.includes(permission) && (!grant.matter || grant.matter === matter) &&
    (grant.jurisdiction === jurisdiction || ((permission === "offer" || permission === "respond") &&
      grant.target.kind === "municipality" && isWithin(snapshot.politics!, grant.jurisdiction, jurisdiction))),
  "grant/" + grantId, "该身份在本案缺少有效授权");
  return grant;
}

export function politicalChamberFor(state: PoliticalSnapshot, grant: { readonly target: PoliticalGrant["target"] | PoliticalSnapshot["grants"][string]["target"] }) {
  const target = grant.target;
  return target.kind === "caucus" ? lookup(state.caucuses, target.id)?.chamber
    : target.kind === "seat" ? lookup(state.seats, target.id)?.chamber : undefined;
}

export function putPolitical<T extends { id: string }>(table: Record<string, T>, record: T, area: string): void {
  const existing = lookup(table, record.id);
  require(!existing || canonicalizeJson(existing) === canonicalizeJson(record), area + "/" + record.id,
    "编号已登记，请用终止或明确的变更程序");
  table[record.id] = record;
}

export function politicalMatterIdentity(snapshot: CanonicalWorldSnapshot, actor: string, date: string,
  matter: PoliticalSnapshot["matters"][string]) {
  const current = matter.phase === "voting" ? matter.votes.at(-1) : undefined;
  const jurisdiction = current ? snapshot.politics?.chambers[current.rule.chamber]?.jurisdiction : matter.jurisdiction;
  const permissions: PoliticalPermission[] = current ? ["vote"] : matter.phase === "negotiation"
    ? ["propose", "amend", "offer", "respond", "sign"] : matter.phase === "passed" ? ["sign"] : [];
  const grants = effectiveGrants(snapshot, actor, date).flatMap(grant => {
    if (grant.matter && grant.matter !== matter.id) return [];
    const usable = grant.permissions.filter(permission => permissions.includes(permission) &&
      (permission !== "sign" || matter.signers.includes(actor)) &&
      (permission !== "vote" || (current && politicalChamberFor(snapshot.politics!, grant) === current.rule.chamber &&
        current.seats.some(seat => grant.target.kind === "caucus" ? seat.caucus === grant.target.id :
          grant.target.kind === "seat" && seat.seat === grant.target.id))) &&
      (grant.jurisdiction === jurisdiction || ((permission === "offer" || permission === "respond") &&
        grant.target.kind === "municipality" && isWithin(snapshot.politics!, grant.jurisdiction, matter.jurisdiction))));
    return usable.length ? [{ ...grant, permissions: usable }] : [];
  }).sort((a, b) => a.id.localeCompare(b.id));
  return { grants, current };
}
