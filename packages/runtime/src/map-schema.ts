import { facilityKinds, mapDefectKinds, type MapEditChange } from "@worldsim/core";
import { z } from "zod";

const id = z.string().trim().min(1).max(160);
const evidence = z.string().trim().min(1).max(8000);
const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const province = z.number().int().nonnegative();
const provinceList = z.array(province).min(1).max(10000);
const idList = z.array(id).max(100);
const entityPolicy = z.enum(["reject", "cascade_with_transfer"]);
const routeMode = z.enum(["land", "rail", "maritime", "mixed"]);
const ratio = z.number().min(0).max(1);
const rank = z.number().int().min(0).max(10000);
const neighborCount = z.number().int().min(0).max(100);
const bounds = z.tuple([z.number(), z.number(), z.number(), z.number()])
  .refine(([west, north, east, south]) => west <= east && north <= south, "边界框坐标颠倒");

const endpoint = z.union([z.strictObject({ province_id: province }), z.strictObject({ market_zone_id: id })]);
const selector = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("provinces"), province_ids: provinceList }),
  z.strictObject({ kind: z.literal("states"), state_ids: provinceList, include_unassigned: z.boolean().optional(), only_unassigned: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("zone"), market_zone_id: id }),
  z.strictObject({ kind: z.literal("country"), country_id: id }),
  z.strictObject({ kind: z.literal("bbox"), bounds, country_id: id.optional() }),
  z.strictObject({ kind: z.literal("enclosed_holes"), country_ids: idList.optional(), min_neighbor_ratio: ratio.optional() }),
  z.strictObject({ kind: z.literal("component"), market_zone_id: id, component_rank: rank }),
  z.strictObject({ kind: z.literal("protrusions"), market_zone_id: id,
    max_same_neighbors: neighborCount.optional(), min_other_neighbors: neighborCount.optional() }),
]);
const selection = { selector, max_provinces: z.number().int().min(1).max(25000).optional() };
const feature = { id, name: id, province_ids: provinceList };
const revision = { version: z.number().int().positive(), effective_from_month: z.number().int().nonnegative(), source: evidence };
const facilityKind = z.enum(facilityKinds);
const waterKind = z.enum(["river", "coastal", "ocean"]);
const day = z.number().int().min(-99_999_000).max(99_999_000);
const voyageExpenses = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("port"), recipient_id: id, qty: z.number().nonnegative() }),
  z.strictObject({ kind: z.literal("crew"), recipient_id: id, qty: z.number().nonnegative(), crew_hours: z.number().positive() }),
]);
const operation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("assign_provinces"), ...selection, owner_id: id.optional(), controller_id: id.optional(),
    market_zone_id: id.optional(), stat_region_id: id.nullable().optional(), infer_from_neighbors: z.boolean().optional(),
    entity_policy: entityPolicy.optional() }),
  z.strictObject({ kind: z.literal("unassign_provinces"), ...selection, anchor_guard: z.enum(["reject", "relocate"]).optional() }),
  z.strictObject({ kind: z.literal("reassign_zone"), ...selection, market_zone_id: id, owner_id: id.optional(), controller_id: id.optional(),
    entity_policy: entityPolicy.optional() }),
  z.strictObject({ kind: z.literal("upsert_market_zone"), market_zone_id: id, name: id, country_id: id, currency: id,
    exchange_rate: z.number().positive().optional(), prices: z.record(id, z.number().positive()).optional() }),
  z.strictObject({ kind: z.literal("merge_market_zones"), source_zone_id: id, target_zone_id: id }),
  z.strictObject({ kind: z.literal("upsert_stat_region"), ...selection, selector: selector.optional(), stat_region_id: id,
    name: id, evidence_level: z.enum(["verified", "estimated", "stylized"]), source: evidence }),
  z.strictObject({ kind: z.literal("delete_stat_region"), stat_region_id: id }),
  z.strictObject({ kind: z.literal("upsert_river_segment"),
    river: z.strictObject({ ...feature, source: evidence, version: z.number().int().positive(),
      line: z.array(z.tuple([z.number(), z.number()])).min(2).max(10000).optional() }) }),
  z.strictObject({ kind: z.literal("upsert_transport_facility"),
    facility: z.strictObject({ ...feature, kind: facilityKind, link_ids: idList, river_segment_id: id.optional(), fund_id: id.optional() }),
    revision: z.union([
      z.strictObject({ ...revision, evidence: z.literal("location_only") }),
      z.strictObject({ ...revision, evidence: z.enum(["estimated", "confirmed"]), rated_capacity: z.number().nonnegative(),
        condition: ratio, maintenance_materials: z.record(id, z.number().nonnegative()).optional() }),
    ]) }),
  z.strictObject({ kind: z.literal("configure_waterborne"), epoch_day: day }),
  z.strictObject({ kind: z.literal("set_waterborne_port"), port_id: id, berths: z.number().int().positive(),
    storage_limit: z.number().nonnegative().optional() }),
  z.strictObject({ kind: z.literal("upsert_waterway"), waterway: z.strictObject({ id, waters: waterKind, source: evidence,
    sailing_days: z.number().int().min(1).max(366), turnaround_days: z.number().int().min(1).max(366),
    fuel_good_id: id, fuel_qty: z.number().nonnegative() }) }),
  z.strictObject({ kind: z.literal("upsert_vessel"), vessel: z.strictObject({ id, fund_id: id, port_node_id: id,
    available_day: day, waters: z.array(waterKind).min(1).max(3), out_of_service: z.boolean() }) }),
  z.strictObject({ kind: z.literal("set_vessel_service"), vessel_id: id, out_of_service: z.boolean() }),
  z.strictObject({ kind: z.literal("upsert_voyage_candidate"), voyage: z.strictObject({ id, vessel_id: id, link_id: id,
    departure_day: day, expected_load: z.number().positive(), minimum_load: z.number().nonnegative(), markup: z.number().nonnegative(),
    use_cost: z.number().nonnegative(), expenses: z.array(voyageExpenses).max(100), public_service: z.boolean().optional() }) }),
  z.strictObject({ kind: z.literal("bind_transport_link"), link_id: id, province_chain: provinceList.optional(), railway_ids: idList.optional(),
    auto_route: z.strictObject({ mode: routeMode, prefer_rail: z.boolean().optional(), from: endpoint.optional(), to: endpoint.optional() }).optional(),
    through_province_ids: z.array(province).max(1000).optional(), allowed_controller_ids: idList.optional(),
    required_controller_ids: z.record(z.string().regex(/^(0|[1-9]\d*)$/u), id).optional(), mandate_id: id.nullable().optional() }),
  z.strictObject({ kind: z.literal("relocate_anchor"), entity_type: z.enum(["node", "military_force"]), entity_id: id,
    province_id: province, entity_policy: entityPolicy.optional() }),
]);
export const mapChangeSchema = z.strictObject({
  reason: evidence, evidence, operations: z.array(operation).min(1).max(1000),
}) satisfies z.ZodType<MapEditChange>;

export const mapPositionSchema = z.strictObject({ branch: id.default("main"), node_hash: hash.optional() });
const page = z.number().int().min(1).max(100).default(30);
export const mapSummarySchema = mapPositionSchema.extend({ country_ids: idList.optional(), market_zone_ids: idList.optional() });
export const mapRegionSchema = mapPositionSchema.extend({
  province_ids: provinceList.optional(), country_id: id.optional(), market_zone_id: id.optional(),
  state_ids: provinceList.optional(), bounds: bounds.optional(), name: id.optional(), unassigned_near_hops: z.number().int().min(1).max(12).optional(),
  limit: page, cursor: province.optional(),
});
export const mapAuditSchema = mapSummarySchema.extend({
  kinds: z.array(z.enum(mapDefectKinds)).min(1).max(mapDefectKinds.length).optional(), min_neighbor_ratio: ratio.optional(),
  max_same_neighbors: neighborCount.optional(), min_other_neighbors: neighborCount.optional(), limit: page,
  cursor: z.number().int().nonnegative().optional(),
});
export const mapPathSchema = mapPositionSchema.extend({
  from: endpoint, to: endpoint, mode: routeMode.default("land"), prefer_rail: z.boolean().default(false),
  controlled_land_only: z.boolean().default(false),
});
export const mapInfrastructureSchema = mapPositionSchema.extend({
  entity: z.enum(["river", "facility"]).optional(),
  facility_kind: facilityKind.optional(), id: id.optional(), province_id: province.optional(),
  detail: z.boolean().default(false), cursor: z.string().max(180).optional(), limit: page,
});
export const mapDraftRefSchema = z.strictObject({ draft_id: id, version: z.number().int().positive() });
export const mapCommitSchema = mapDraftRefSchema.extend({ digest: hash });
