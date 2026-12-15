import { type Id, type Amounts, type MarketZone, type TransportLink } from "../domain.js";
import { type Bounds, type StatRegion, type RiverSegment, type TransportFacility, type FacilityRevision, type ProvinceControl, type TransportLinkBinding } from "../spatial.js";
import { type Waterway, type Vessel, type Voyage, type WaterborneNetwork } from "../waterborne.js";
import { type RouteMode, type MapEndpoint, type MapFinding } from "../map-topology.js";
import { type WorldState } from "../snapshot.js";
import { type LedgerEntry } from "../ledger.js";
import { type PassageBlocker } from "../logistics.js";

export type ProvinceSelector =
  | { kind: "provinces"; province_ids: readonly number[] }
  | { kind: "states"; state_ids: readonly number[]; include_unassigned?: boolean | undefined; only_unassigned?: boolean | undefined }
  | { kind: "zone"; market_zone_id: Id }
  | { kind: "country"; country_id: Id }
  | { kind: "bbox"; bounds: Bounds; country_id?: Id | undefined }
  | { kind: "enclosed_holes"; country_ids?: readonly Id[] | undefined; min_neighbor_ratio?: number | undefined }
  | { kind: "component"; market_zone_id: Id; component_rank: number }
  | { kind: "protrusions"; market_zone_id: Id; max_same_neighbors?: number | undefined; min_other_neighbors?: number | undefined };

type ProvinceOperation = { selector: ProvinceSelector; max_provinces?: number | undefined };

type EntityPolicy = "reject" | "cascade_with_transfer";

export type MapEditOperation =
  | (ProvinceOperation & { kind: "assign_provinces"; controller_id?: Id | undefined;
    market_zone_id?: Id | undefined; stat_region_id?: Id | null | undefined; infer_from_neighbors?: boolean | undefined;
    entity_policy?: EntityPolicy | undefined })
  | (ProvinceOperation & { kind: "unassign_provinces"; anchor_guard?: "reject" | "relocate" | undefined })
  | (ProvinceOperation & { kind: "reassign_zone"; market_zone_id: Id; controller_id?: Id | undefined;
    entity_policy?: EntityPolicy | undefined })
  | { kind: "upsert_market_zone"; market_zone_id: Id; name: string; country_id: Id; currency: Id;
    exchange_rate?: number | undefined; prices?: Amounts | undefined }
  | { kind: "merge_market_zones"; source_zone_id: Id; target_zone_id: Id }
  | { kind: "upsert_stat_region"; stat_region_id: Id; name: string; evidence_level: StatRegion["evidence_level"]; source: string;
    selector?: ProvinceSelector | undefined; max_provinces?: number | undefined }
  | { kind: "delete_stat_region"; stat_region_id: Id }
  | { kind: "upsert_river_segment"; river: RiverSegment }
  | { kind: "upsert_transport_facility"; facility: Omit<TransportFacility, "revisions">; revision: FacilityRevision }
  | { kind: "configure_waterborne"; epoch_day: number }
  | { kind: "set_waterborne_port"; port_id: Id; berths: number; storage_limit?: number | undefined }
  | { kind: "upsert_waterway"; waterway: Waterway }
  | { kind: "upsert_vessel"; vessel: Vessel }
  | { kind: "set_vessel_service"; vessel_id: Id; out_of_service: boolean }
  | { kind: "upsert_voyage_candidate"; voyage: Pick<Voyage, "id" | "vessel_id" | "link_id" | "departure_day" |
    "expected_load" | "minimum_load" | "markup" | "use_cost" | "expenses"> & { public_service?: boolean | undefined } }
  | { kind: "bind_transport_link"; link_id: Id; province_chain?: readonly number[] | undefined; railway_ids?: readonly Id[] | undefined;
    auto_route?: { mode: RouteMode; prefer_rail?: boolean | undefined; from?: MapEndpoint | undefined; to?: MapEndpoint | undefined } | undefined;
    through_province_ids?: readonly number[] | undefined; allowed_controller_ids?: readonly Id[] | undefined;
    required_controller_ids?: Readonly<Record<string, Id>> | undefined; mandate_id?: Id | null | undefined }
  | { kind: "relocate_anchor"; entity_type: "node" | "military_force"; entity_id: Id; province_id: number;
    entity_policy?: EntityPolicy | undefined };

export interface MapEditChange {
  reason: string;
  evidence: string;
  operations: readonly MapEditOperation[];
}

export type MapEditCode =
  | "ERR_MAP_SUBSTRATE_REQUIRED" | "ERR_MAP_ENTITY_ANCHORED" | "ERR_MAP_ZONE_COUNTRY_MISMATCH"
  | "ERR_MAP_NONCONTIGUOUS_PATH" | "ERR_MAP_WATER_PROVINCE" | "ERR_MAP_CAP_EXCEEDED"
  | "ERR_MAP_UNKNOWN_REFERENCE" | "ERR_MAP_EMPTY_SELECTION" | "ERR_MAP_VALIDATION" | "ERR_MAP_CONSERVATION" | "ERR_MAP_NO_CHANGE";

export interface MapEditBlocker {
  code: MapEditCode;
  op_index: number | null;
  message: string;
  province_ids?: number[];
  entity_ids?: Id[];
  suggested_fix: string;
}

export class MapEditError extends Error {
  constructor(readonly blocker: MapEditBlocker, readonly diff_summary?: MapEditSummary) {
    super(blocker.message);
    this.name = "MapEditError";
  }
}

type Updates<T> = readonly (readonly [Id, T | null])[];

export interface ResolvedMapPatch {
  readonly substrate_id: Id;
  readonly controls: Updates<ProvinceControl>;
  readonly regions: Updates<StatRegion>;
  readonly zones: Updates<MarketZone>;
  readonly links: Updates<TransportLink>;
  readonly bindings: Updates<TransportLinkBinding>;
  readonly nodes: readonly (readonly [Id, number | null, Id])[];
  readonly forces: readonly (readonly [Id, number | null])[];
  readonly invoices?: NonNullable<WorldState["monetary"]>["invoices"];
  readonly regulation: Updates<NonNullable<WorldState["state_economy"]>[Id]["regulation"]>;
  readonly infrastructure?: NonNullable<NonNullable<WorldState["overlay"]>["infrastructure"]>;
  readonly waterborne?: WaterborneNetwork;
  readonly infrastructure_delta?: { readonly rivers?: Updates<RiverSegment>; readonly facilities?: Updates<TransportFacility> };
  readonly waterborne_delta?: { readonly epoch_day?: number; readonly waterways: Updates<Waterway>; readonly vessels: Updates<Vessel>;
    readonly voyages: Updates<Voyage>; readonly berths: Updates<number>; readonly storage?: Updates<number> };
}

type Transfer = Extract<LedgerEntry, { type: "flow" }>;

interface PassageStatus { passable: boolean; blocker: PassageBlocker | null }

export interface MapEditSummary {
  provinces: { added: number; removed: number; changed: number; ids: number[] };
  affected: { nodes: Id[]; accounts: Id[]; units: Id[]; forces: Id[]; links: Id[]; markets: Id[]; stat_regions: Id[] };
  defects: {
    before: Record<string, number>; after: Record<string, number>;
    resolved: MapFinding[]; introduced: MapFinding[];
  };
  passages: { link_id: Id; before: PassageStatus; after: PassageStatus }[];
  infrastructure?: {
    rivers: Id[];
    facilities: Id[];
    capacity_changes: { link_id: Id; before: number; after: number }[];
    resource_changes: { facility_id: Id; month: number; before: number | null; after: number | null }[];
    cargo: Id[];
  };
  waterborne?: { ports: Id[]; waterways: Id[]; vessels: Id[]; voyages: Id[]; cargo: Id[];
    berth_changes: { port_id: Id; before: number | null; after: number | null }[];
    storage_changes: { port_id: Id; before: number | null; after: number | null }[] };
  inventory_transfers: Transfer[];
  conservation: Amounts;
}

export { type Updates, type Transfer, type ProvinceOperation, type EntityPolicy };
