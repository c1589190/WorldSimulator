import type { Id } from "@worldsim/core";
import type { BriefingPacket, DisclosedSupplyStock, MapLink, TransportDispatchGrant, WorkbenchMap } from "./contracts.js";

interface ObservedRoute {
  readonly source_node_id: Id;
  readonly path: readonly Id[];
  readonly max_quantity?: number;
  readonly blocked?: true;
}
interface State extends ObservedRoute {
  readonly id: Id;
  readonly time: number;
}

export function disclosedSupplyPaths(
  packet: BriefingPacket, map: WorkbenchMap, links: readonly MapLink[], stocks: readonly DisclosedSupplyStock[],
  country: Id, good: Id, firstMonth: number, month: number, grants: readonly TransportDispatchGrant[],
): ReadonlyMap<number, ObservedRoute> {
  const visible = (id: number) => Object.hasOwn(packet.map?.provinces ?? {}, id) && Object.hasOwn(map.provinces, id);
  const reported = new Map(packet.map?.links.map(link => [link.id, link]));
  const results = new Map<number, ObservedRoute>();
  const knownCountries = (p: number) => packet.map?.provinces[String(p)]?.controller_id === country &&
    map.provinces[String(p)]?.controller_id === country;
  const matches = (kind: TransportDispatchGrant["resource"], id: Id, from: number, through: number) =>
    grants.some(item => item.resource === kind && item.resource_id === id && item.from_month <= from && item.through_month >= through);
  const base = new Date(packet.sim_date);
  const window = (time: number) => {
    const date = new Date(time);
    return firstMonth + (date.getUTCFullYear() - base.getUTCFullYear()) * 12 + date.getUTCMonth() - base.getUTCMonth();
  };
  const outgoing = new Map<Id, { link: Id; target: Id; passable: boolean; next: (arrival: number) => number | undefined }[]>();
  const provinces = new Map<Id, number>();
  if (month === firstMonth) for (const link of links) {
    const signed = reported.get(link.id);
    const physical = signed?.freight;
    if (!physical || signed.as_of_turn !== packet.map?.as_of_turn || link.as_of_turn !== signed.as_of_turn ||
        signed.passable === null || link.passable !== signed.passable) continue;
    const chain = [...signed.province_chain, ...signed.through_province_ids];
    const from = signed.province_chain[0], to = signed.province_chain.at(-1);
    if (from === undefined || to === undefined || !chain.every(visible)) continue;
    const crossBorder = !chain.every(knownCountries);
    const schedules = (packet.freight?.sections.services ?? []).flatMap(service => service.kind === "service" && service.link_id === link.id &&
      service.bookable && service.from.node_id === physical.from_node_id && service.to.node_id === physical.to_node_id
      ? [{ departure: Date.parse(service.departure), arrival: Date.parse(service.arrival) }] : [])
      .sort((a, b) => a.arrival - b.arrival || a.departure - b.departure);
    function next(arrival: number) {
      const start = physical!.water ? schedules.find(row => row.departure >= arrival) : undefined;
      const departure = physical!.water ? start?.departure : arrival;
      const current = new Date(arrival);
      const finish = physical!.water ? start?.arrival : physical!.transit_months === 0 ? arrival :
        Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + physical!.transit_months, 1);
      if (departure === undefined || finish === undefined || (crossBorder && !matches("corridor", link.id, window(departure), window(finish)))) return;
      const publishedPorts = physical!.water && packet.freight?.ports.filter(port => port.evidence === "confirmed");
      if (physical!.facility_ids.some(id => !(publishedPorts && publishedPorts.some(port => port.id === id)) &&
          !matches("facility", id, window(departure), window(finish)))) return;
      return finish;
    }
    const list = outgoing.get(physical.from_node_id) ?? [];
    list.push({ link: signed.id, target: physical.to_node_id, passable: signed.passable, next });
    outgoing.set(physical.from_node_id, list);
    provinces.set(physical.from_node_id, from);
    provinces.set(physical.to_node_id, to);
  }
  const queue: State[] = [];
  const best = new Map<Id, State>();
  for (const stock of stocks) {
    const qty = Object.hasOwn(stock.goods, good) ? stock.goods[good] ?? 0 : 0;
    if (qty <= 0 || !visible(stock.province_id) || !knownCountries(stock.province_id)) continue;
    const time = Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + month - firstMonth, 1);
    const origin = { id: stock.node_id, time, source_node_id: stock.node_id, max_quantity: qty, path: [] };
    if (qty > (best.get(stock.node_id)?.max_quantity ?? 0)) best.set(stock.node_id, origin);
    provinces.set(stock.node_id, stock.province_id);
  }
  queue.push(...best.values());
  while (queue.length) {
    const state = queue.shift()!;
    if (best.get(state.id) !== state) continue;
    for (const { link, target: id, passable, next } of outgoing.get(state.id) ?? []) {
      const arrival = next(state.time);
      if (arrival === undefined) continue;
      const path = [...state.path, link];
      if (!passable) {
        const province = provinces.get(id);
        if (province !== undefined && !results.has(province)) results.set(province, { source_node_id: state.source_node_id, path, blocked: true });
        continue;
      }
      if ((best.get(id)?.time ?? Infinity) <= arrival) continue;
      const found = { id, time: arrival, source_node_id: state.source_node_id, path };
      best.set(id, found);
      queue.push(found);
    }
  }
  for (const state of best.values()) {
    const province = provinces.get(state.id);
    if (province === undefined) continue;
    const current = results.get(province);
    if (!current || current.blocked || (state.max_quantity ?? 0) > (current.max_quantity ?? 0)) {
      results.set(province, { source_node_id: state.source_node_id, path: state.path,
        ...(state.max_quantity === undefined ? {} : { max_quantity: state.max_quantity }) });
    }
  }
  return results;
}
