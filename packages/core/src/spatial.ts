export type ProvinceKind = "land" | "sea" | "lake";
export type Point = readonly [x: number, y: number];
export type Bounds = readonly [minX: number, minY: number, maxX: number, maxY: number];

export interface ProvincePolygon {
  readonly id: number;
  readonly name: string;
  readonly rgb: number;
  readonly kind: ProvinceKind;
  readonly coastal: boolean;
  readonly terrain: string;
  readonly continent: number;
  readonly state_id: number | null;
  readonly strategic_region_id: number;
  readonly neighbor_ids: readonly number[];
  readonly pixel_area: number;
  readonly heightmap_range: readonly [min: number, max: number];
  readonly bounds: Bounds;
  readonly label_point: Point;
  /** 弧段为一基编号。负编号表示逆向使用同一弧段。 */
  readonly rings: ReadonlyArray<readonly number[]>;
}

export interface ProvinceGroup {
  readonly id: number;
  readonly name: string;
  readonly province_ids: readonly number[];
}

export interface SpecialAdjacency {
  readonly from: number;
  readonly to: number;
  readonly type: string;
  readonly through: number | null;
  readonly rule: string | null;
  readonly start: Point | null;
  readonly end: Point | null;
}

export interface Railway {
  readonly id: string;
  readonly level: number;
  readonly province_ids: readonly number[];
}

export interface SupplyNode {
  readonly id: string;
  readonly province_id: number;
}

export interface MapSubstrate {
  readonly schema_version: 1;
  readonly width: number;
  readonly height: number;
  /** 坐标按 [x0, y0, x1, y1, …] 紧凑编码，单位为源图像素。 */
  readonly arcs: ReadonlyArray<readonly number[]>;
  readonly provinces: readonly ProvincePolygon[];
  readonly states: readonly ProvinceGroup[];
  readonly strategic_regions: readonly ProvinceGroup[];
  readonly railways: readonly Railway[];
  readonly supply_nodes: readonly SupplyNode[];
  readonly special_adjacencies: readonly SpecialAdjacency[];
}

export interface MapTopology {
  readonly provinces: readonly Pick<ProvincePolygon, "id" | "kind" | "neighbor_ids">[];
  readonly railways: readonly Pick<Railway, "id" | "province_ids">[];
}

export interface StatRegion {
  capital?: number;
  capital_basis?: string;
  aggregates?: Record<string,{total:number; exceptions:Record<string,number>}>;
  id: string;
  name: string;
  province_ids: number[];
  evidence_level: "verified" | "estimated" | "stylized";
  source: string;
}

export interface ProvinceControl {
  controller_id: string;
  market_zone_id: string;
  stat_region_id: string | null;
}

export interface TransportLinkBinding {
  railway_ids: string[];
  railway_scope?: "segments";
  province_chain: number[];
  through_province_ids: number[];
  allowed_controller_ids?: string[];
  required_controller_ids?: Record<string, string>;
  mandate_id: string | null;
}

export interface ScenarioOverlay {
  substrate_id: string;
  province_controls: Record<string, ProvinceControl>;
  stat_regions: Record<string, StatRegion>;
  transport_link_bindings: Record<string, TransportLinkBinding>;
  infrastructure?: InfrastructureRegister;
}

export interface RiverSegment {
  id: string;
  name: string;
  source: string;
  version: number;
  province_ids: number[];
  line?: Point[] | undefined;
}

export const facilityKinds = ["bridge", "ferry", "port", "rail_segment", "hub", "waterway", "airfield"] as const;

export type FacilityRevision = {
  version: number;
  source: string;
  effective_from_month: number;
} & (
  { evidence: "location_only" } |
  { evidence: "estimated" | "confirmed"; rated_capacity: number; condition: number; maintenance_materials?: Record<string, number> | undefined }
);

export interface TransportFacility {
  id: string;
  name: string;
  kind: typeof facilityKinds[number];
  province_ids: number[];
  /** 所有关联货运通道共享本设施的吞吐额度。 */
  link_ids: string[];
  river_segment_id?: string | undefined;
  fund_id?: string | undefined;
  revisions: FacilityRevision[];
}

export interface InfrastructureRegister {
  schema_version: 1;
  rivers?: Record<string, RiverSegment>;
  facilities?: Record<string, TransportFacility>;
}
