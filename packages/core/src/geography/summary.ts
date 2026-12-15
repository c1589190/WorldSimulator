import { type CanonicalWorldSnapshot, compareIds } from "../snapshot.js";
import { finalWorld, different, changes } from "./patch.js";
import { type ResolvedMapPatch, type MapEditSummary } from "./edit-types.js";
import { type MapIndex, auditMapTopology, type MapFinding, mapDefectKinds, controlAt, bindingProvinces } from "../map-topology.js";
import { orderedValues, lookup } from "../state.js";
import { type Id } from "../domain.js";
import { infrastructureMonth, facilityCapacity, transportLinkCapacity } from "../infrastructure.js";
import { transportCommitments } from "../transport-records.js";
import { passageBlocker } from "../logistics.js";

function summarize(before: CanonicalWorldSnapshot, result: ReturnType<typeof finalWorld>, patch: ResolvedMapPatch, index: MapIndex): MapEditSummary {
  const after = result.snapshot;
  const was = auditMapTopology(before, index);
  const now = auditMapTopology(after, index);
  const key = (finding: MapFinding) => finding.kind + "/" + finding.key;
  const oldKeys = new Set(was.map(key));
  const newKeys = new Set(now.map(key));
  const counts = (findings: readonly MapFinding[]) => Object.fromEntries(mapDefectKinds.map(kind =>
    [kind, findings.reduce((total, finding) => total + Number(finding.kind === kind), 0)]));
  const affected = {
    nodes: orderedValues(after.nodes).filter(node => different(node, before.nodes[node.id])).map(node => node.id),
    accounts: orderedValues(after.actors).filter(actor => actor.market_zone_id !== before.actors[actor.id]?.market_zone_id).map(actor => actor.id),
    units: orderedValues(after.units).filter(unit => unit.market_zone_id !== before.units[unit.id]?.market_zone_id).map(unit => unit.id),
    forces: patch.forces.map(([id]) => id),
    links: [] as Id[],
    markets: [...new Set([...patch.zones.map(([id]) => id), ...patch.controls.flatMap(([id, control]) =>
      [control?.market_zone_id ?? [], controlAt(before, Number(id))?.market_zone_id ?? []]).flat()])].sort(compareIds),
    stat_regions: patch.regions.map(([id]) => id),
  };
  const touched = new Set(patch.controls.map(([id]) => Number(id)));
  const editedLinks = new Set([...patch.bindings, ...patch.links].map(([id]) => id));
  let infrastructure: MapEditSummary["infrastructure"];
  if (patch.infrastructure || patch.infrastructure_delta) {
    const old = before.overlay!.infrastructure;
    const next = after.overlay!.infrastructure;
    const rivers = changes(old?.rivers ?? {}, next?.rivers ?? {}).map(([id]) => id);
    const facilities = changes(old?.facilities ?? {}, next?.facilities ?? {}).map(([id]) => id);
    const affectedLinks = new Set(facilities.flatMap(id => [
      ...old?.facilities?.[id]?.link_ids ?? [], ...next?.facilities?.[id]?.link_ids ?? [],
    ]));
    for (const id of affectedLinks) editedLinks.add(id);
    const month = infrastructureMonth(after);
    const promises = transportCommitments(before, month);
    const resource_changes = facilities.flatMap(facility_id => {
      const previous = old?.facilities?.[facility_id];
      const current = next?.facilities?.[facility_id];
      const months = new Set([month, ...[...previous?.revisions ?? [], ...current?.revisions ?? []]
        .map(row => row.effective_from_month).filter(period => period >= month),
      ...promises.filter(row => row.resource === "facility" && row.resource_id === facility_id).map(row => row.month)]);
      return [...months].sort((left, right) => left - right).flatMap(period => {
        const was = previous ? facilityCapacity(previous, period) : null;
        const becomes = current ? facilityCapacity(current, period) : null;
        return was === becomes ? [] : [{ facility_id, month: period, before: was, after: becomes }];
      });
    });
    const changed = new Set(resource_changes.map(row => JSON.stringify([row.facility_id, row.month])));
    const cargo = [...new Set(promises.filter(row => row.resource === "facility" && changed.has(JSON.stringify([row.resource_id, row.month])))
      .map(row => row.batch_id))].sort(compareIds);
    infrastructure = { rivers, facilities, resource_changes, cargo, capacity_changes: [...affectedLinks].sort(compareIds).map(link_id => ({
      link_id, before: transportLinkCapacity(before, link_id), after: transportLinkCapacity(after, link_id),
    })) };
  }
  let waterborne: MapEditSummary["waterborne"];
  const oldFleet = before.waterborne;
  const fleet = after.waterborne;
  if (fleet && (patch.waterborne || patch.waterborne_delta || infrastructure || editedLinks.size || touched.size)) {
    const ports = new Set<Id>([...Object.keys(fleet.berths).filter(id =>
      fleet.berths[id] !== oldFleet?.berths[id] || fleet.storage?.[id] !== oldFleet?.storage?.[id]),
      ...infrastructure?.facilities.filter(id => lookup(fleet.berths, id) !== undefined) ?? []]);
    const waterways = new Set<Id>(Object.keys(fleet.waterways).filter(id => {
      const link = after.transport_links[id]!;
      return different(fleet.waterways[id], oldFleet?.waterways[id]) || editedLinks.has(id) ||
        ports.has(link.load_facility_id!) || ports.has(link.unload_facility_id!) ||
        after.overlay?.transport_link_bindings[id]?.province_chain.some(province => touched.has(province));
    }));
    const vessels = new Set<Id>(Object.keys(fleet.vessels).filter(id => different(fleet.vessels[id], oldFleet?.vessels[id])));
    const voyages = new Set<Id>(Object.values(fleet.voyages).filter(row =>
      different(row, oldFleet?.voyages[row.id]) || (["candidate", "committed", "sailing"].includes(row.stage) &&
      (vessels.has(row.vessel_id) || waterways.has(row.link_id)))).map(row => row.id));
    for (const id of voyages) {
      const voyage = fleet.voyages[id]!;
      vessels.add(voyage.vessel_id);
      waterways.add(voyage.link_id);
    }
    for (const id of waterways) {
      const link = after.transport_links[id]!;
      ports.add(link.load_facility_id!);
      ports.add(link.unload_facility_id!);
      editedLinks.add(id);
    }
    const cargo = new Set<Id>();
    for (const batch of [...Object.values(after.freight_reservations ?? {}).map(item => item.batch),
      ...Object.values(after.transport_links).flatMap(link => link.in_transit)]) {
      const journey = batch.journey;
      if (!journey) continue;
      const owedUnload = journey.current_holding_location.kind === "link" ? journey.legs[journey.next_leg - 1] : undefined;
      const activeLegs = [...(owedUnload ? [owedUnload] : []), ...journey.legs.slice(journey.next_leg)];
      if (activeLegs.some(leg => leg.voyage_id && (voyages.has(leg.voyage_id) || waterways.has(leg.link_id)))) cargo.add(batch.batch_id);
    }
    if (ports.size || waterways.size || vessels.size || voyages.size || patch.waterborne || patch.waterborne_delta) waterborne = {
      ports: [...ports].sort(compareIds), waterways: [...waterways].sort(compareIds), vessels: [...vessels].sort(compareIds),
      voyages: [...voyages].sort(compareIds), cargo: [...cargo].sort(compareIds),
      berth_changes: [...ports].sort(compareIds).flatMap(port_id => {
        const before = oldFleet?.berths[port_id] ?? null, after = fleet.berths[port_id] ?? null;
        return before === after ? [] : [{ port_id, before, after }];
      }),
      storage_changes: [...ports].sort(compareIds).flatMap(port_id => {
        const before = oldFleet?.storage?.[port_id] ?? null, after = fleet.storage?.[port_id] ?? null;
        return before === after ? [] : [{ port_id, before, after }];
      }),
    };
  }
  const legacyPaths = Object.fromEntries(Object.entries(before.overlay!.transport_link_bindings).map(([id, binding]) =>
    [id, binding.railway_scope === "segments" ? binding : { ...binding, province_chain: [...new Set([
      ...binding.province_chain, ...binding.railway_ids.flatMap(rail => index.railways.get(rail)?.province_ids ?? []),
    ])] }]));
  const previousPassage = { ...before, overlay: { ...before.overlay!, transport_link_bindings: legacyPaths } };
  const passages = orderedValues(after.transport_links).flatMap(link => {
    const oldBinding = lookup(before.overlay!.transport_link_bindings, link.id);
    const newBinding = lookup(after.overlay!.transport_link_bindings, link.id);
    const oldBlocker = passageBlocker(previousPassage, link.id) ?? null;
    const newBlocker = passageBlocker(after, link.id) ?? null;
    if (!editedLinks.has(link.id) && !different(oldBlocker, newBlocker) &&
      (!oldBinding || !bindingProvinces(index, oldBinding).some(id => touched.has(id))) &&
      (!newBinding || !bindingProvinces(index, newBinding).some(id => touched.has(id)))) return [];
    affected.links.push(link.id);
    return [{ link_id: link.id, before: { passable: oldBlocker === null, blocker: oldBlocker },
      after: { passable: newBlocker === null, blocker: newBlocker } }];
  });
  return {
    provinces: { ids: [...touched], added: patch.controls.filter(([id, value]) => value && !controlAt(before, Number(id))).length,
      removed: patch.controls.filter(([, value]) => value === null).length,
      changed: patch.controls.filter(([id, value]) => value && controlAt(before, Number(id))).length },
    affected, passages,
    defects: { before: counts(was), after: counts(now),
      resolved: was.filter(row => !newKeys.has(key(row))), introduced: now.filter(row => !oldKeys.has(key(row))) },
    inventory_transfers: result.inventory_transfers, conservation: result.conservation,
    ...(infrastructure ? { infrastructure } : {}),
    ...(waterborne ? { waterborne } : {}),
  };
}

export { summarize };
