import { mapDefectKinds, type MapEditChange } from "@worldsim/core";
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
export const mapDraftRefSchema = z.strictObject({ draft_id: id, version: z.number().int().positive() });
export const mapCommitSchema = mapDraftRefSchema.extend({ digest: hash });
