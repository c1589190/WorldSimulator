import type { Id } from "./domain.js";
import { facilityKinds } from "./spatial.js";
import type { CanonicalWorldSnapshot } from "./snapshot.js";
import { finiteQuantity, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON } from "./state.js";

type Overlay = NonNullable<CanonicalWorldSnapshot["overlay"]>;
type Infrastructure = NonNullable<Overlay["infrastructure"]>;
type Facility = NonNullable<Infrastructure["facilities"]>[Id];

export function infrastructureMonth(world: Pick<CanonicalWorldSnapshot, "economy_month" | "tick">): number {
  return world.economy_month ?? world.tick * 3;
}

export function activeFacilityRevision(facility: Facility, month: number) {
  for (let index = facility.revisions.length - 1; index >= 0; index--) {
    const revision = facility.revisions[index]!;
    if (revision.effective_from_month <= month) return revision;
  }
}

export function facilityCapacity(facility: Facility, month: number): number | null {
  const revision = activeFacilityRevision(facility, month);
  return revision?.evidence === "confirmed" ? revision.rated_capacity * revision.condition : null;
}

export function transportLinkCapacity(world: CanonicalWorldSnapshot, id: Id, month = infrastructureMonth(world)): number {
  const link = lookup(world.transport_links, id);
  let capacity = link?.phys_capacity ?? 0;
  const facilities = world.overlay?.infrastructure?.facilities;
  if (!facilities) return capacity;
  for (const facility of orderedValues(facilities)) {
    if (!facility.link_ids.includes(id) || facility.id === link?.load_facility_id || facility.id === link?.unload_facility_id) continue;
    capacity = Math.min(capacity, facilityCapacity(facility, month) ?? Infinity);
  }
  return capacity;
}

export function closedTransportFacility(world: CanonicalWorldSnapshot, linkId: Id): Id | undefined {
  const facilities = world.overlay?.infrastructure?.facilities;
  if (!facilities) return;
  const link = lookup(world.transport_links, linkId);
  const month = infrastructureMonth(world);
  return orderedValues(facilities).find(facility => facility.link_ids.includes(linkId) &&
    facility.id !== link?.load_facility_id && facility.id !== link?.unload_facility_id &&
    (facilityCapacity(facility, month) ?? Infinity) <= QUANTITY_EPSILON)?.id;
}

export function validateInfrastructure(world: CanonicalWorldSnapshot): void {
  const overlay = world.overlay;
  const infrastructure = overlay?.infrastructure;
  if (!overlay || !infrastructure) return;
  if (infrastructure.schema_version !== 1) throw new Error("设施及河段登记版本无效");
  for (const id of orderedKeys(infrastructure.rivers ?? {})) {
    const river = infrastructure.rivers![id]!;
    validateFeature(id, river);
    if (!river.source.trim() || !Number.isSafeInteger(river.version) || river.version < 1 ||
      (river.line && (river.line.length < 2 || river.line.some(point => point.length !== 2 || !point.every(Number.isFinite))))) {
      throw new Error(`河段来源、版本或几何无效 ${id}`);
    }
  }
  for (const id of orderedKeys(infrastructure.facilities ?? {})) {
    const facility = infrastructure.facilities![id]!;
    validateFeature(id, facility);
    if (!facilityKinds.includes(facility.kind) || !facility.revisions.length ||
      facility.link_ids.length !== new Set(facility.link_ids).size) throw new Error(`设施分类、版本或通道重复 ${id}`);
    if (facility.river_segment_id !== undefined && !lookup(infrastructure.rivers ?? {}, facility.river_segment_id)) {
      throw new Error(`设施引用未知河段 ${id}/${facility.river_segment_id}`);
    }
    if (facility.fund_id !== undefined && !lookup(world.funds, facility.fund_id)) {
      throw new Error(`设施引用未知资产 ${id}/${facility.fund_id}`);
    }
    let lastMonth = -1;
    let lastVersion = 0;
    for (const revision of facility.revisions) {
      if (!revision.source.trim() || !Number.isSafeInteger(revision.version) || revision.version <= lastVersion ||
        !Number.isSafeInteger(revision.effective_from_month) || revision.effective_from_month < Math.max(0, lastMonth)) {
        throw new Error(`设施版本须递增且生效月不得倒退 ${id}`);
      }
      lastMonth = revision.effective_from_month;
      lastVersion = revision.version;
      if (revision.evidence === "location_only") continue;
      if (revision.evidence !== "estimated" && revision.evidence !== "confirmed") throw new Error(`设施证据状态无效 ${id}`);
      finiteQuantity(revision.rated_capacity, id + "/rated_capacity");
      finiteQuantity(revision.condition, id + "/condition");
      if (revision.condition > 1) throw new Error(`设施工况须在 0 到 1 之间 ${id}`);
      for (const [good, qty] of Object.entries(revision.maintenance_materials ?? {})) {
        if (lookup(world.commodities, good)?.kind !== "flow") throw new Error(`设施引用未知实物 ${id}/${good}`);
        finiteQuantity(qty, id + "/maintenance/" + good);
      }
    }
    for (const linkId of facility.link_ids) {
      const binding = lookup(overlay.transport_link_bindings, linkId);
      if (!lookup(world.transport_links, linkId) || !binding ||
        !facility.province_ids.some(province => binding.province_chain.includes(province) || binding.through_province_ids.includes(province))) {
        throw new Error(`设施须位于关联通道的路线或通行节点 ${id}/${linkId}`);
      }
    }
  }
}

function validateFeature(id: Id, feature: { readonly id: Id; readonly name: string; readonly province_ids: readonly number[] }): void {
  if (!id.trim() || id !== feature.id || !feature.name.trim() || !feature.province_ids.length ||
    feature.province_ids.length !== new Set(feature.province_ids).size ||
    feature.province_ids.some(province => !Number.isSafeInteger(province) || province < 0)) {
    throw new Error(`地图设施或河段编号及位置无效 ${id}`);
  }
}

/** 通道独立额度与共享设施额度都按本期实际发运扣减。 */
export class FreightCapacity {
  readonly remaining = new Map<Id, number>();
  readonly #links = new Map<Id, number>();
  readonly #facilities = new Map<Id, { link_ids: readonly Id[]; remaining: number }>();
  readonly #byLink = new Map<Id, Id[]>();

  constructor(world: CanonicalWorldSnapshot, month = infrastructureMonth(world)) {
    for (const facility of orderedValues(world.overlay?.infrastructure?.facilities ?? {})) {
      const capacity = facilityCapacity(facility, month);
      if (capacity === null || !facility.link_ids.length) continue;
      const transitLinks = facility.link_ids.filter(id => {
        const link = lookup(world.transport_links, id);
        return link?.load_facility_id !== facility.id && link?.unload_facility_id !== facility.id;
      });
      this.#facilities.set(facility.id, { link_ids: transitLinks, remaining: capacity });
      for (const id of transitLinks) {
        const current = this.#byLink.get(id) ?? [];
        current.push(facility.id);
        this.#byLink.set(id, current);
      }
    }
    for (const link of orderedValues(world.transport_links)) {
      if (this.#byLink.has(link.id)) {
        this.#links.set(link.id, link.phys_capacity);
        this.#update(link.id);
      } else this.remaining.set(link.id, link.phys_capacity);
    }
  }

  handlingRemaining(facilityId: Id): number {
    return this.#facilities.get(facilityId)?.remaining ?? 0;
  }

  consumeHandling(facilityId: Id, load: number): boolean {
    const facility = this.#facilities.get(facilityId);
    if (!facility || facility.remaining + QUANTITY_EPSILON < load) return false;
    facility.remaining = Math.max(0, facility.remaining - load);
    for (const linkId of facility.link_ids) this.#update(linkId);
    return true;
  }

  #update(linkId: Id): void {
    let free = this.#links.get(linkId)!;
    for (const facilityId of this.#byLink.get(linkId) ?? []) {
      free = Math.min(free, this.#facilities.get(facilityId)!.remaining);
    }
    this.remaining.set(linkId, free);
  }

  consume(route: readonly Id[], load: number): Iterable<Id> {
    if (!this.#facilities.size) {
      for (const id of route) this.remaining.set(id, Math.max(0, this.remaining.get(id)! - load));
      return [];
    }
    const affected = new Set<Id>();
    const facilities = new Set<Id>();
    for (const id of route) {
      const linked = this.#byLink.get(id);
      if (linked) {
        this.#links.set(id, Math.max(0, this.#links.get(id)! - load));
        for (const facilityId of linked) facilities.add(facilityId);
      } else this.remaining.set(id, Math.max(0, this.remaining.get(id)! - load));
    }
    for (const id of facilities) {
      const facility = this.#facilities.get(id)!;
      facility.remaining = Math.max(0, facility.remaining - load);
      for (const linkId of facility.link_ids) affected.add(linkId);
    }
    for (const id of affected) this.#update(id);
    return facilities;
  }

  copyRemainingFrom(source: FreightCapacity): void {
    for (const [id, value] of source.#links) this.#links.set(id, value);
    for (const [id, facility] of source.#facilities) this.#facilities.get(id)!.remaining = facility.remaining;
    for (const [id, value] of source.remaining) this.remaining.set(id, value);
  }
}
