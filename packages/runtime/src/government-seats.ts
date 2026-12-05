import { activeAppointment, type CanonicalWorldSnapshot, type Id } from "@worldsim/core";
import type { CampaignSettings, DecisionSeat, TimelineNode, VisibilityScope } from "./contracts.js";

type SnapshotGovernment = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];

export interface PoliticalSeat {
  country: Id;
  office: Id;
  appointment: Id;
  person: Id;
  mode: "human" | "ai_agent" | "caretaker";
  visible_nodes: readonly Id[];
  seat: DecisionSeat;
  scope: VisibilityScope;
}

export function governmentSeatId(country: Id, office: Id): Id { return `government:${country}/${office}`; }

export function politicalSeats(node?: TimelineNode): PoliticalSeat[] {
  if (!node) return [];
  return Object.values(node.snapshot.government?.countries ?? {}).flatMap(government =>
    Object.values(government.nodes).flatMap(office => {
      const access = office.access;
      if (!office.operational || office.retired || !access || access.mode === "rule") return [];
      const appointment = activeAppointment(government, office.id, node.sim_date);
      if (!appointment?.person || appointment.kind === "vacant") return [];
      const id = governmentSeatId(government.country, office.id);
      const permitted = appointment.kind === "incumbent" || appointment.powers?.includes("execute");
      const mandates = permitted ? access.mandate_ids.filter(id => {
        const mandate = node.snapshot.mandates[id];
        const turn = node.snapshot.tick + 1;
        return mandate?.active && mandate.starts_at_tick <= turn &&
          (mandate.ends_before_tick === null || turn < mandate.ends_before_tick);
      }) : [];
      return [{
        country: government.country, office: office.id, appointment: appointment.id, person: appointment.person, mode: access.mode,
        visible_nodes: [...new Set([office.id, ...(access.visible_node_ids ?? [])])],
        seat: { seat_id: id, tier: 2 as const, actor_ids: access.actor_ids,
          mandate_ids: mandates, offline_behavior: "hold" as const },
        scope: { scope_id: "office/" + id, seat_id: id, owned_actor_ids: access.actor_ids,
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

export function useGovernmentSeats(config: CampaignSettings, at: TimelineNode | undefined): CampaignSettings {
  if (!at?.snapshot.government && !at?.snapshot.politics) return config;
  const removed = new Set(Object.values(at.snapshot.government?.countries ?? {}).flatMap(government => government.legacy_seats));
  const actors = Object.values(at.snapshot.politics?.actors ?? {}).filter(actor => actor.mode !== "rule").map(actor => {
    const seatId = actorSeatId(actor.id);
    return { seat: { seat_id: seatId, tier: 2 as const, actor_ids: [], mandate_ids: [], offline_behavior: "hold" as const },
      scope: { scope_id: seatId, seat_id: seatId, owned_actor_ids: [], intel_channels: [], allowed_query_views: [] } };
  });
  const allocated = [...politicalSeats(at), ...actors];
  const excluded = new Set([...removed, ...allocated.map(item => item.seat.seat_id)]);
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
    powers: Object.fromEntries(Object.values(government.powers).filter(item => visible.has(item.node)).map(item => [item.id, item])),
    cases: Object.fromEntries(Object.values(government.cases).filter(item =>
      visible.has(item.proposal_office) && item.procedure.steps.every(step =>
        visible.has(step.body) && step.waiver?.every(id => visible.has(id)) !== false)).map(item => [item.id, {
        ...item, effects: [], records: item.records.map(record => ({ ...record, votes: record.votes.filter(vote => visible.has(vote.office)) })),
      }])) ,
  };
}
