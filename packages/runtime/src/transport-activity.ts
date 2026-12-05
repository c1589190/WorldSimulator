import type { CanonicalWorldSnapshot, Id, LogisticsResult, TransitBatch } from "@worldsim/core";
import type { MapLinkActivity } from "./contracts.js";

export function transportActivity(world: CanonicalWorldSnapshot, report: LogisticsResult, prior?: CanonicalWorldSnapshot) {
  const links = Object.values(world.transport_links);
  const dispatch = new Map<Id, Map<Id, number>>();
  const arrivals = new Map<Id, Map<Id, number>>();
  const load = new Map<Id, number>();
  function add(summary: typeof dispatch, link: Id, good: Id, qty: number) {
    const goods = summary.get(link) ?? new Map();
    goods.set(good, (goods.get(good) ?? 0) + qty);
    summary.set(link, goods);
  }
  let knownDispatches = true;
  let knownArrivals = true;
  if (report.route_flows) {
    for (const flow of report.route_flows) {
      const dispatched = flow.kind === "dispatch";
      add(dispatched ? dispatch : arrivals, flow.link_id, flow.good_id, flow.qty);
      if (dispatched) load.set(flow.link_id, (load.get(flow.link_id) ?? 0) + (flow.load ?? 0));
    }
  } else {
    const lastKnownLink = new Map<Id, Id>();
    for (const link of Object.values(prior?.transport_links ?? {})) {
      for (const batch of link.in_transit) lastKnownLink.set(batch.batch_id, link.id);
    }
    // Legacy dispatches lack path IDs. A direct route is certain only in a one-link network.
    const singleRoute = (batch: TransitBatch) => links.length === 1 && links[0]!.from_zone_id === batch.origin_zone &&
      links[0]!.to_zone_id === batch.target_zone ? links[0]!.id : undefined;
    for (const batch of report.dispatches) {
      const route = singleRoute(batch);
      if (route) add(dispatch, route, batch.good_id, batch.qty);
      else knownDispatches = false;
    }
    for (const batch of report.arrivals) {
      const route = lastKnownLink.get(batch.batch_id) ?? singleRoute(batch);
      if (route) add(arrivals, route, batch.good_id, batch.qty);
      else knownArrivals = false;
    }
  }
  return new Map<Id, MapLinkActivity>(links.map(({ id }) => [id, {
    dispatched: knownDispatches ? Object.fromEntries(dispatch.get(id) ?? []) : null,
    arrived: knownArrivals ? Object.fromEntries(arrivals.get(id) ?? []) : null,
    load_used: report.route_flows ? load.get(id) ?? 0 : null,
  }]));
}
