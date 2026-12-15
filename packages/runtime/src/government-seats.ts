import { activeAppointment, effectiveGrants, type CanonicalWorldSnapshot, type Id } from "@worldsim/core";
import type { CampaignSettings, DecisionSeat, TimelineNode, VisibilityScope } from "./contracts.js";

type SnapshotGovernment = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];

export interface PoliticalSeat {
  country: Id;
  office: Id;
  appointment: Id;
  person: Id;
  mode: "human" | "ai_agent" | "caretaker";
  representation?: NonNullable<SnapshotGovernment["nodes"][string]["access"]>["representation"];
  visible_nodes: readonly Id[];
  seat: DecisionSeat;
  scope: VisibilityScope;
}

export function governmentSeatId(country: Id, office: Id): Id { return `government:${country}/${office}`; }

export function politicalSeats(node?: TimelineNode, strict = node?.snapshot.government?.identity_policy === "person"): PoliticalSeat[] {
  if (!node) return [];
  return Object.values(node.snapshot.government?.countries ?? {}).flatMap(government => node.snapshot.chronology?.extinct.includes(government.country)?[]:
    Object.values(government.nodes).flatMap(office => {
      const access = office.access;
      if (!office.operational || office.retired || !access || access.mode === "rule") return [];
      const appointment = activeAppointment(government, office.id, node.sim_date);
      if (!appointment?.person || appointment.kind === "vacant") return [];
      const rep = access.representation;
      if ((strict || rep) && (!office.lawful || !government.people[appointment.person]?.name.trim() ||
        Object.hasOwn(node.snapshot.actors, appointment.person) || Object.hasOwn(node.snapshot.politics?.actors ?? {}, appointment.person))) return [];
      if (rep && (rep.appointment !== appointment.id || rep.from > node.sim_date || (rep.until && node.sim_date >= rep.until) ||
        !rep.source.trim() || (rep.kind === "political" ? rep.seat_id !== actorSeatId(rep.subject) ||
          !actorFromSeat(node, rep.seat_id) || actorFromSeat(node, rep.seat_id)?.mode === "rule" :
          node.snapshot.actors[rep.subject]?.country_id !== government.country))) return [];
      const id = rep?.seat_id ?? governmentSeatId(government.country, office.id);
      const permitted = appointment.kind === "incumbent" || appointment.powers?.includes("execute");
      const mandates = permitted ? access.mandate_ids.filter(id => {
        const mandate = node.snapshot.mandates[id];
        const turn = node.snapshot.tick + 1;
        return mandate?.active && access.actor_ids.includes(mandate.agent_id) &&
          (!rep || rep.kind !== "political" && mandate.principal_id === rep.subject) && mandate.starts_at_tick <= turn &&
          (mandate.ends_before_tick === null || turn < mandate.ends_before_tick);
      }) : [];
      return [{
        country: government.country, office: office.id, appointment: appointment.id, person: appointment.person, mode: access.mode,
        ...(rep ? { representation: rep } : {}),
        visible_nodes: [...new Set([office.id, ...(access.visible_node_ids ?? [])])],
        seat: { seat_id: id, tier: 2 as const, actor_ids: access.actor_ids,
          mandate_ids: mandates, offline_behavior: "hold" as const },
        scope: { scope_id: "office/" + id, seat_id: id, owned_actor_ids: access.read_actor_ids ?? access.actor_ids,
          intel_channels: [], allowed_query_views: access.query_views,
          ...(access.visible_province_ids ? { visible_province_ids: access.visible_province_ids } : {}) },
      }];
    }));
}

export function actorSeatId(actor: Id): Id { return "actor:" + actor; }

export function actorFromSeat(node: TimelineNode | undefined, seat: Id) {
  const actors = node?.snapshot.politics?.actors;
  const id = seat.slice(6);
  return actors && seat.startsWith("actor:") && Object.hasOwn(actors, id) ? actors[id] : undefined;
}

function reservedSeats(node: TimelineNode): Set<Id> {
  return new Set(Object.values(node.snapshot.government?.countries ?? {}).flatMap(country =>
    Object.values(country.nodes).flatMap(node => node.access?.representation ? [node.access.representation.seat_id] : [])));
}

/** 组织本身的权源仍由核心计算，人物接单只能使用其被明确委托的子集。 */
export function representedGrants(node: TimelineNode, actor: Id, grants = effectiveGrants(node.snapshot, actor, node.sim_date)) {
  const id = actorSeatId(actor);
  const current = politicalSeats(node).find(item => item.seat.seat_id === id);
  if (!current) return node.snapshot.government?.identity_policy === "person" || reservedSeats(node).has(id) ? [] : grants;
  const term = node.snapshot.government!.countries[current.country]!.appointments[current.appointment]!;
  const ids = current.representation?.political_grant_ids ?? [];
  return grants.flatMap(grant => {
    if (!ids.includes(grant.id) || (grant.target.kind === "office" && grant.target.appointment !== current.appointment)) return [];
    if (term.kind !== "acting") return [grant];
    const permissions = grant.permissions.filter(permission => {
      if (permission === "vote") return term.powers?.includes("vote");
      if (permission === "sign" || permission === "respond") return term.powers?.some(p => p === "approve" || p === "countersign");
      return term.powers?.includes("propose");
    });
    return permissions.length ? [{ ...grant, permissions }] : [];
  });
}

export function useGovernmentSeats(config: CampaignSettings, at: TimelineNode | undefined): CampaignSettings {
  if (!at) return config;
  const strict = config.identity_policy === "person" || at.snapshot.government?.identity_policy === "person";
  const offices = politicalSeats(at, strict);
  if (strict) {
    // 旧区划席的轮值分配不能覆盖代表的委托或读权。
    const { regions: _regions, ...fixed } = config;
    return { ...fixed, identity_policy: "person",
      seats: offices.map(item => item.seat), scopes: offices.map(item => item.scope) };
  }
  if (!at.snapshot.government && !at.snapshot.politics) return config;
  const reserved = reservedSeats(at);
  const removed = new Set(Object.values(at.snapshot.government?.countries ?? {}).flatMap(government => government.legacy_seats));
  const actors = Object.values(at.snapshot.politics?.actors ?? {}).filter(actor => actor.mode !== "rule" && !reserved.has(actorSeatId(actor.id))).map(actor => {
    const seatId = actorSeatId(actor.id);
    return { seat: { seat_id: seatId, tier: 2 as const, actor_ids: [], mandate_ids: [], offline_behavior: "hold" as const },
      scope: { scope_id: seatId, seat_id: seatId, owned_actor_ids: [], intel_channels: [], allowed_query_views: [] } };
  });
  const allocated = [...offices, ...actors];
  const excluded = new Set([...removed, ...reserved, ...allocated.map(item => item.seat.seat_id)]);
  return { ...config,
    seats: [...config.seats.filter(item => !excluded.has(item.seat_id)), ...allocated.map(item => item.seat)],
    scopes: [...config.scopes.filter(item => !excluded.has(item.seat_id)), ...allocated.map(item => item.scope)],
  };
}

export function governmentProjection(government: SnapshotGovernment, allowed: readonly Id[]): Partial<SnapshotGovernment> {
  const visible = new Set(allowed);
  const nodes = Object.values(government.nodes).filter(node => visible.has(node.id));
  const appointments = Object.values(government.appointments).filter(entry => visible.has(entry.office));
  const people = new Set(appointments.flatMap(entry => entry.person ? [entry.person] : []));
  return {
    country: government.country,
    nodes: Object.fromEntries(nodes.map(({ access: _access, ...node }) => [node.id, {
      ...node, parent: node.parent && visible.has(node.parent) ? node.parent : null,
    }])),
    appointments: Object.fromEntries(appointments.map(appointment => [appointment.id, appointment])),
    people: Object.fromEntries(Object.values(government.people).filter(item => people.has(item.id)).map(item => [item.id, item])),
    relations: Object.fromEntries(Object.values(government.relations)
      .filter(item => visible.has(item.from) && visible.has(item.to)).map(item => [item.id, item])),
    powers: Object.fromEntries(Object.values(government.powers).filter(item => item.role !== "command" && visible.has(item.node)).map(item => [item.id, item])),
    cases: Object.fromEntries(Object.values(government.cases).filter(item =>
      visible.has(item.proposal_office) && item.procedure.steps.every(step =>
        visible.has(step.body) && step.waiver?.every(id => visible.has(id)) !== false)).map(item => [item.id, {
        ...item, effects: [], records: item.records.map(record => ({ ...record, votes: record.votes.filter(vote => visible.has(vote.office)) })),
      }])) ,
  };
}
