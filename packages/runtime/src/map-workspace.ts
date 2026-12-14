import {
  activeFacilityRevision, facilityCapacity, infrastructureMonth,
  auditMapTopology, bindingProvinces, canonicalizeJson, compareIds, connectedProvinces, controlAt, createMapIndex, findMapPath,
  intersectsBounds, mapDefectKinds, MapEditError, neighborControls, previewMapEdit, replayMapPatch, sortedProvinces,
  type Id, type MapEditBlocker, type MapEditChange, type MapEditSummary, type MapFinding, type MapIndex, type MapTopology,
  type ResolvedMapPatch, type TopologyDelta,
} from "@worldsim/core";
import type { z } from "zod";
import type { TimelineNode } from "./contracts.js";
import { mapChangeSchema, type mapAuditSchema, type mapInfrastructureSchema, type mapPathSchema, type mapRegionSchema, type mapSummarySchema } from "./map-schema.js";
import type { MountedMapSubstrate } from "./map-substrate.js";
import { scenarioAtlas, scenarioImage, type imageQuery } from "./scenario-atlas.js";
import { selectLand } from "./scenario-geography.js";
import { CampaignStore, digest, newToken, type Row } from "./store.js";
import { RuntimeError } from "./visibility.js";

export interface MapPosition { branch: Id; node_hash?: string | undefined }
export interface MapDraftRef { draft_id: Id; version: number }
type DraftLookup = Pick<MapDraftRef, "draft_id"> & { version?: number | undefined };
export interface MapDraft extends MapDraftRef {
  branch: Id;
  base_node_hash: string;
  change: MapEditChange;
  state: "draft" | "superseded" | "cancelled" | "committed";
  created_at: string;
}
interface MapPlan { round_id: Id; state: string; collected: number }
export interface MapApprovalContext { epoch: number; plan: MapPlan | null }
type RecordRow = { resolved_patch: ResolvedMapPatch; topology_delta: TopologyDelta; diff_summary: MapEditSummary };
export interface MapPreview extends Partial<RecordRow> {
  draft: MapDraft;
  node_hash: string;
  committable: boolean;
  blockers: readonly (MapEditBlocker | { code: "ERR_STALE_DRAFT"; op_index: null; message: string; suggested_fix: string })[];
  digest?: string;
  void_round: MapPlan | null;
}

function record<T>(row: Row, key: string): T {
  return JSON.parse(String(row[key])) as T;
}

function savedDraft(row: Row): MapDraft {
  return { draft_id: String(row.draft_id), version: Number(row.version), branch: String(row.branch), base_node_hash: String(row.base_hash),
    state: row.state as MapDraft["state"], change: record(row, "change_json"), created_at: String(row.created_at) };
}

function decodeChange(row: Row) {
  return { draft_id: String(row.draft_id), version: Number(row.version), digest: String(row.digest),
    resolved_patch: record<ResolvedMapPatch>(row, "resolved_patch_json"), topology_delta: record<TopologyDelta>(row, "topology_delta_json"),
    diff_summary: record<MapEditSummary>(row, "diff_summary_json"), approval_context: record<MapApprovalContext>(row, "approval_context_json"),
    change: record<MapEditChange>(row, "change_json") };
}

function approvalFor(draft: Pick<MapDraft, "draft_id" | "version" | "branch" | "base_node_hash" | "change">,
  audit: RecordRow, state_hash: string, context: MapApprovalContext) {
  return digest(["map-change-v1", draft.draft_id, draft.version, draft.branch, draft.base_node_hash,
    draft.change, audit.resolved_patch, audit.topology_delta, audit.diff_summary, state_hash, context]);
}

function receipt(node: TimelineNode, draft: MapDraftRef, approval: string, summary: MapEditSummary) {
  return { node_hash: node.node_hash, state_hash: node.state_hash, base_node_hash: node.parent_node_hash,
    branch: node.branch, sim_date: node.sim_date, tick: node.snapshot.tick, draft_id: draft.draft_id, version: draft.version, digest: approval,
    provinces: summary.provinces, affected: summary.affected, inventory_transfers: summary.inventory_transfers, conservation: summary.conservation };
}

function counts(findings: readonly MapFinding[]) {
  return Object.fromEntries(mapDefectKinds.map(kind => [kind, findings.filter(row => row.kind === kind).length]));
}

function objectFor<T>(entries: readonly (readonly [Id, T])[]) {
  return Object.fromEntries([...entries].sort(([a], [b]) => compareIds(a, b)));
}

export class MapWorkspace {
  readonly #indices = new Map<string, MapIndex>();

  constructor(private readonly store: CampaignStore, private readonly mounted?: MountedMapSubstrate) {}

  at(position: MapPosition): TimelineNode {
    const head = this.store.head(position.branch);
    if (!head || (position.node_hash !== undefined && !this.store.hasAncestor(head.node_hash, position.node_hash))) {
      throw new RuntimeError("ERR_SCOPE");
    }
    return !position.node_hash || position.node_hash === head.node_hash ? head : this.store.lookupNode(position.node_hash)!;
  }

  #overlay(node: TimelineNode) {
    const spatial = node.snapshot.overlay;
    if (!spatial) throw new RuntimeError("ERR_MAP_SUBSTRATE_REQUIRED", "当前节点没有地图叠层");
    return spatial;
  }

  #index(node: TimelineNode, topology: MapTopology | undefined): MapIndex {
    const overlay = this.#overlay(node);
    if (this.mounted && overlay.substrate_id !== this.mounted.substrate_id) {
      throw new RuntimeError("ERR_MAP_SUBSTRATE_REQUIRED", "挂载底图的 substrate_id 与对局叠层不一致");
    }
    // 有底图时以底图边为准；节点增量只将边纳入经济回合可读的拓扑。
    const key = this.mounted?.substrate_id ?? node.node_hash;
    const cached = this.#indices.get(key);
    if (cached) return cached;
    const index = createMapIndex(topology, this.mounted?.substrate);
    if (this.#indices.size >= 12) this.#indices.delete(this.#indices.keys().next().value!);
    this.#indices.set(key, index);
    return index;
  }

  #context(position: MapPosition) {
    const node = this.at(position);
    const overlay = this.#overlay(node);
    const topology = this.store.mapTopology(node.node_hash, this.store.settings().topology);
    return { node, overlay, topology, index: this.#index(node, topology) };
  }

  async image(position: MapPosition & z.output<typeof imageQuery>) {
    const node = this.at(position);
    const overlay = this.#overlay(node);
    if (!this.mounted || this.mounted.substrate_id !== overlay.substrate_id)
      throw new RuntimeError("ERR_MAP_SUBSTRATE_REQUIRED", "需要与当前节点一致的地理底图");
    let selected: Set<number> | undefined;
    if(position.selection) {
      try { selected = new Set(selectLand(scenarioAtlas("current",this.mounted),{id:"选区",...position.selection})); }
      catch { throw new RuntimeError("ERR_INVALID_INPUT","请核对地块、排除项与选区范围"); }
    }
    const { png,...detail } = await scenarioImage(this.mounted.substrate,overlay,position,selected).catch(() => {
      throw new RuntimeError("ERR_INVALID_INPUT","请核对底图与图像范围");
    });
    return { node_hash:node.node_hash, substrate_id:overlay.substrate_id, ...detail, png_base64:png.toString("base64") };
  }

  summary(position: z.output<typeof mapSummarySchema>) {
    const { node, overlay, index } = this.#context(position);
    const world = node.snapshot;
    const all = Object.entries(overlay.province_controls);
    const findings = auditMapTopology(world, index, position);
    const markets = Object.values(world.market_zones).filter(zone =>
      (!position.country_ids?.length || position.country_ids.includes(zone.country_id)) &&
      (!position.market_zone_ids?.length || position.market_zone_ids.includes(zone.id)));
    const countryIds = [...new Set([...Object.values(world.market_zones).map(zone => zone.country_id),
      ...all.flatMap(([, control]) => [control.owner_id, control.controller_id])])].sort(compareIds);
    function recordFor(ids: number[], marketIds: Set<Id>, country?: Id) {
      return { provinces: ids.length, components: index.hasTopology ? connectedProvinces(index, ids).length : null,
        nodes: Object.values(world.nodes).filter(item => marketIds.has(item.market_zone_id) || (country && item.country_id === country)).length,
        units: Object.values(world.units).filter(item => marketIds.has(item.market_zone_id) || (country && item.country_id === country)).length,
        forces: Object.values(world.military_forces).filter(item => country ? item.country_id === country :
          item.province_id !== null && marketIds.has(controlAt(world, item.province_id)?.market_zone_id ?? "")).length,
        links: Object.values(world.transport_links).filter(link => marketIds.has(link.from_zone_id) || marketIds.has(link.to_zone_id)).length };
    }
    return { node_hash: node.node_hash, substrate_id: overlay.substrate_id, coverage: index.full ? "substrate" : "campaign",
      province_count: all.length, defects: counts(findings),
      countries: countryIds.filter(country => (!position.country_ids?.length || position.country_ids.includes(country)) &&
        (!position.market_zone_ids?.length || markets.some(market => market.country_id === country))).map(country => {
        const owned = all.filter(([, row]) => row.owner_id === country).map(([id]) => Number(id));
        const controlled = all.filter(([, row]) => row.controller_id === country).length;
        const local = new Set(markets.filter(market => market.country_id === country).map(market => market.id));
        return { id: country, ...recordFor(owned, local, country), controlled, markets: local.size,
          defects: counts(findings.filter(finding => finding.country_ids.includes(country))) };
      }),
      markets: markets.sort((a, b) => compareIds(a.id, b.id)).map(market => {
        const provinces = all.filter(([, row]) => row.market_zone_id === market.id).map(([id]) => Number(id));
        return { id: market.id, name: market.name, country_id: market.country_id, currency: market.currency,
          ...recordFor(provinces, new Set([market.id])), defects: counts(findings.filter(finding => finding.market_zone_ids.includes(market.id))) };
      }),
    };
  }

  query(position: z.output<typeof mapRegionSchema>) {
    const { node, overlay, index } = this.#context(position);
    if (!index.full && (position.unassigned_near_hops !== undefined || position.bounds || position.state_ids || position.name)) {
      throw new RuntimeError("ERR_MAP_SUBSTRATE_REQUIRED", "州、名称、边界框和边境空洞检索需要完整底图");
    }
    if (position.unassigned_near_hops !== undefined && !position.country_id && !position.market_zone_id) {
      throw new RuntimeError("ERR_INVALID_INPUT", "附近未归属检索须指定国家或市场区");
    }
    const world = node.snapshot;
    const belongs = (id: number) => {
      const control = controlAt(world, id);
      return (!position.country_id || control?.owner_id === position.country_id || control?.controller_id === position.country_id) &&
        (!position.market_zone_id || control?.market_zone_id === position.market_zone_id);
    };
    const nearby = new Map<number, number>();
    if (position.unassigned_near_hops !== undefined) {
      let edge = Object.keys(overlay.province_controls).map(Number).filter(belongs);
      for (let hop = 1; hop <= position.unassigned_near_hops && edge.length; hop++) {
        const next = new Set<number>();
        for (const id of edge) for (const province of index.provinces.get(id)?.neighbor_ids ?? []) {
          if (!nearby.has(province) && !controlAt(world, province) && index.provinces.get(province)?.kind === "land") {
            nearby.set(province, hop);
            next.add(province);
          }
        }
        edge = [...next];
      }
    }
    const explicit = position.province_ids ? new Set(position.province_ids) : undefined;
    const stateIds = position.state_ids ? new Set(position.state_ids) : undefined;
    const name = position.name?.toLowerCase();
    const ids = sortedProvinces([...index.provinces.keys(), ...Object.keys(overlay.province_controls).map(Number)]).filter(id => {
      const province = index.provinces.get(id);
      if (province && province.kind !== "land") return false;
      return (!explicit || explicit.has(id)) && (!stateIds || (province?.state_id != null && stateIds.has(province.state_id))) &&
        (!position.bounds || (province?.bounds && intersectsBounds(province.bounds, position.bounds))) &&
        (!name || province?.name?.toLowerCase().includes(name)) &&
        (position.unassigned_near_hops === undefined ? belongs(id) : nearby.has(id));
    });
    const eligible = ids.filter(id => position.cursor === undefined || id > position.cursor);
    const page = eligible.slice(0, position.limit);
    return { node_hash: node.node_hash, substrate_id: overlay.substrate_id, total: ids.length,
      next_cursor: eligible.length > page.length ? page.at(-1) : null, provinces: page.map(id => {
        const shape = index.provinces.get(id);
        const groups = new Map<string, { owner_id: Id | null; controller_id: Id | null; market_zone_id: Id | null; count: number }>();
        for (const { control } of neighborControls(world, index, id)) {
          const group = { owner_id: control?.owner_id ?? null, controller_id: control?.controller_id ?? null,
            market_zone_id: control?.market_zone_id ?? null };
          const key = JSON.stringify(group);
          const row = groups.get(key);
          if (row) row.count++;
          else groups.set(key, { ...group, count: 1 });
        }
        return { id, name: shape?.name ?? null, state_id: shape?.state_id ?? null, state: index.states.get(shape?.state_id ?? -1)?.name ?? null,
          control: controlAt(world, id) ?? null, distance: nearby.get(id) ?? null, neighbors: [...groups.values()] };
      }) };
  }

  audit(position: z.output<typeof mapAuditSchema>) {
    const { node, overlay, index } = this.#context(position);
    const findings = auditMapTopology(node.snapshot, index, position);
    const cursor = position.cursor ?? 0;
    const page = findings.slice(cursor, cursor + position.limit);
    return { node_hash: node.node_hash, substrate_id: overlay.substrate_id, coverage: index.full ? "substrate" : "campaign",
      total: findings.length, counts: counts(findings), next_cursor: cursor + page.length < findings.length ? cursor + page.length : null,
      findings: page.map(finding => ({ ...finding, province_count: finding.province_ids.length,
        province_ids: finding.province_ids.slice(0, 100) })) };
  }

  find(position: z.output<typeof mapPathSchema>) {
    const { node, overlay, index } = this.#context(position);
    return { node_hash: node.node_hash, substrate_id: overlay.substrate_id,
      ...findMapPath(node.snapshot, index, position.from, position.to, position.mode, position.prefer_rail, position.controlled_land_only) };
  }

  infrastructure(position: z.output<typeof mapInfrastructureSchema>) {
    const node = this.at(position);
    const { infrastructure } = this.#overlay(node);
    const month = infrastructureMonth(node.snapshot);
    const matches = (feature: { readonly id: Id; readonly province_ids: readonly number[] }) =>
      (position.id === undefined || feature.id === position.id) &&
      (position.province_id === undefined || feature.province_ids.includes(position.province_id));
    const rivers = position.entity === "facility" || position.facility_kind ? [] :
      Object.values(infrastructure?.rivers ?? {}).filter(matches).map(({ line, ...river }) => ({
        ...river, entity: "river" as const, ...(position.detail && line ? { line } : {}),
      }));
    const facilities = position.entity === "river" ? [] : Object.values(infrastructure?.facilities ?? {})
      .filter(facility => matches(facility) && (!position.facility_kind || position.facility_kind === facility.kind))
      .map(({ revisions, ...facility }) => {
        const short = { ...facility, revisions };
        const active = activeFacilityRevision(short, month) ?? null;
        return {
          ...facility, entity: "facility" as const, active, effective_capacity: facilityCapacity(short, month),
          ...(position.detail ? { revisions } : {}),
        };
      });
    const key = ({ entity, id }: { entity: string; id: Id }) => entity + "/" + id;
    const rows = [...rivers, ...facilities]
      .filter(row => position.cursor === undefined || compareIds(key(row), position.cursor) > 0)
      .sort((a, b) => compareIds(key(a), key(b)));
    const page = rows.slice(0, position.limit);
    return { node_hash: node.node_hash, effective_month: month, rows: page,
      next_cursor: rows.length > page.length ? key(page.at(-1)!) : null };
  }

  get(reference: DraftLookup): MapDraft {
    const row = reference.version === undefined
      ? this.store.row("SELECT * FROM map_drafts WHERE draft_id=? ORDER BY version DESC LIMIT 1", reference.draft_id)
      : this.store.row("SELECT * FROM map_drafts WHERE draft_id=? AND version=?", reference.draft_id, reference.version);
    if (!row) throw new RuntimeError("ERR_SCOPE");
    return savedDraft(row);
  }

  list(branch: Id, limit: number, cursor?: string) {
    this.at({ branch });
    const rows = this.store.rows(`SELECT d.* FROM map_drafts d WHERE branch=? AND (? IS NULL OR draft_id>?) AND version=(
      SELECT MAX(p.version) FROM map_drafts p WHERE p.draft_id=d.draft_id)
      ORDER BY draft_id LIMIT ?`, branch, cursor ?? null, cursor ?? null, limit + 1);
    return { drafts: rows.slice(0, limit).map(row => {
      const draft = savedDraft(row);
      const { change: { operations, ...evidence }, ...info } = draft;
      return { ...info, ...evidence, operations_count: operations.length };
    }), next_cursor: rows.length > limit ? String(rows[limit - 1]!.draft_id) : null };
  }

  save(position: MapPosition, change: MapEditChange, now: string, previous?: MapDraftRef): MapDraft {
    const parsed = mapChangeSchema.safeParse(change);
    if (!parsed.success) throw new RuntimeError("ERR_INVALID_INPUT", parsed.error.issues[0]?.path.join("/"));
    const base = this.at(position);
    this.#overlay(base);
    const old = previous ? this.get(previous) : undefined;
    if (old && (old.branch !== position.branch || old.state !== "draft")) throw new RuntimeError("ERR_STALE_DRAFT");
    if (old) this.store.run("UPDATE map_drafts SET state='superseded' WHERE draft_id=? AND version=?", old.draft_id, old.version);
    const id = old?.draft_id ?? digest(["map-draft", position.branch, newToken()]);
    const version = (old?.version ?? 0) + 1;
    this.store.run("INSERT INTO map_drafts VALUES(?,?,?,?,?,'draft',?)", id, version, position.branch,
      base.node_hash, canonicalizeJson(parsed.data), now);
    return this.get({ draft_id: id, version });
  }

  cancel(reference: MapDraftRef): MapDraft {
    const draft = this.get(reference);
    if (draft.state === "cancelled") return draft;
    if (draft.state !== "draft") throw new RuntimeError("ERR_STALE_DRAFT");
    this.store.run("UPDATE map_drafts SET state='cancelled' WHERE draft_id=? AND version=?", draft.draft_id, draft.version);
    return this.get(reference);
  }

  preview(draft: MapDraft, context: MapApprovalContext): { preview: MapPreview; next?: TimelineNode } {
    const head = this.at({ branch: draft.branch });
    const summary = { draft, node_hash: head.node_hash, void_round: context.plan, committable: false };
    if (draft.state !== "draft" || head.node_hash !== draft.base_node_hash) return { preview: { ...summary,
      blockers: [{ code: "ERR_STALE_DRAFT", op_index: null, message: "草稿已被替代、作废、提交或基点过时",
        suggested_fix: "以当前分支头另存草稿新版本后重新预览。" }] } };
    try {
      const { topology, index } = this.#context({ branch: draft.branch, node_hash: head.node_hash });
      const result = previewMapEdit(head.snapshot, draft.change.operations, index, topology);
      const { snapshot, ...audited } = result;
      const state_hash = digest(snapshot);
      const approval = approvalFor(draft, audited, state_hash, context);
      const next = { branch: draft.branch, parent_node_hash: head.node_hash, sim_date: head.sim_date,
        node_hash: digest([draft.branch, head.node_hash, head.sim_date, state_hash, approval]), state_hash, snapshot };
      return { preview: { ...summary, ...audited, committable: true, blockers: [], digest: approval }, next };
    } catch (error) {
      if (error instanceof MapEditError) return { preview: { ...summary, blockers: [error.blocker],
        ...(error.diff_summary ? { diff_summary: error.diff_summary } : {}) } };
      if (error instanceof RuntimeError && error.code === "ERR_MAP_SUBSTRATE_REQUIRED") return { preview: { ...summary,
        blockers: [{ code: error.code, op_index: null, message: error.message, suggested_fix: "挂载与剧本匹配的底图后重新预览。" }] } };
      throw error;
    }
  }

  committed(reference: MapDraftRef, approval: string) {
    const row = this.store.row("SELECT node_hash,diff_summary_json FROM map_changes WHERE draft_id=? AND version=? AND digest=?",
      reference.draft_id, reference.version, approval);
    return row ? receipt(this.store.lookupNode(String(row.node_hash))!, reference, approval, record(row, "diff_summary_json")) : undefined;
  }

  publish(next: TimelineNode, draft: MapDraft, review: MapPreview, context: MapApprovalContext, now: string) {
    if (!review.digest || !review.diff_summary || !review.resolved_patch || !review.topology_delta) throw new RuntimeError("ERR_STALE_DRAFT");
    this.store.run(`INSERT INTO timeline_nodes(node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,
      bundle_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?)`, next.node_hash, next.branch, next.parent_node_hash, next.snapshot.tick,
      next.sim_date, next.state_hash, canonicalizeJson(next.snapshot), review.digest, now);
    this.store.run("INSERT INTO map_changes VALUES(?,?,?,?,?,?,?,?)", next.node_hash, draft.draft_id, draft.version, review.digest,
      canonicalizeJson(review.resolved_patch), canonicalizeJson(review.topology_delta), canonicalizeJson(review.diff_summary), canonicalizeJson(context));
    const fact = receipt(next, draft, review.digest, review.diff_summary);
    this.store.run("INSERT INTO factual_receipts VALUES(?, 'host', ?)", next.node_hash, canonicalizeJson({ ...fact, kind: "map_change", facts: [] }));
    if (this.store.run("UPDATE branches SET head_hash=?,epoch=epoch+1 WHERE branch=? AND head_hash=? AND epoch=?",
      next.node_hash, next.branch, next.parent_node_hash, context.epoch) !== 1) throw new RuntimeError("ERR_STALE_DRAFT");
    if (this.store.run("UPDATE map_drafts SET state='committed' WHERE draft_id=? AND version=? AND state='draft'",
      draft.draft_id, draft.version) !== 1) throw new RuntimeError("ERR_STALE_DRAFT");
    return fact;
  }

  change(hash: string) {
    const row = this.store.row(`SELECT c.*, d.change_json FROM map_changes c JOIN map_drafts d
      ON d.draft_id=c.draft_id AND d.version=c.version WHERE c.node_hash=?`, hash);
    return row ? decodeChange(row) : undefined;
  }

  export(position: MapPosition & { country_ids?: readonly Id[] | undefined }) {
    const { node, index, overlay, topology } = this.#context(position);
    if (digest(node.snapshot) !== node.state_hash) throw new Error("地图导出快照摘要不一致");
    const selected = Object.entries(overlay.province_controls).filter(([, control]) => !position.country_ids?.length ||
      position.country_ids.includes(control.owner_id) || position.country_ids.includes(control.controller_id));
    const provinceIds = new Set(selected.map(([id]) => Number(id)));
    const covered = new Set(Object.keys(overlay.province_controls).map(Number));
    const markets = new Set(selected.map(([, control]) => control.market_zone_id));
    const regions = Object.values(overlay.stat_regions).flatMap(region => {
      const ids = sortedProvinces(region.province_ids.filter(id => provinceIds.has(id)));
      return ids.length || !position.country_ids?.length ? [[region.id, { ...region, province_ids: ids }] as const] : [];
    });
    const bindings = Object.entries(overlay.transport_link_bindings).filter(([id, binding]) => {
      const link = Object.hasOwn(node.snapshot.transport_links, id) ? node.snapshot.transport_links[id] : undefined;
      return !position.country_ids?.length || (link && (markets.has(link.from_zone_id) || markets.has(link.to_zone_id))) ||
        bindingProvinces(index, binding).some(id => provinceIds.has(id));
    });
    const territory = [...selected].sort(([a], [b]) => Number(a) - Number(b)).map(([key, control]) => {
      const id = Number(key);
      const shape = index.provinces.get(id);
      return { id, name: shape?.name ?? null, state: shape?.state_id ?? null, zone: control.market_zone_id,
        owner_id: control.owner_id, controller_id: control.controller_id, stat_region_id: control.stat_region_id,
        neighbors: (shape?.neighbor_ids ?? []).filter(neighbor => covered.has(neighbor)) };
    });
    const infrastructure = overlay.infrastructure;
    const selectedFacilities = Object.values(infrastructure?.facilities ?? {}).filter(facility =>
      !position.country_ids?.length || facility.province_ids.some(id => provinceIds.has(id)));
    const connectedRivers = new Set(selectedFacilities.map(facility => facility.river_segment_id));
    const selectedRivers = Object.values(infrastructure?.rivers ?? {}).filter(river =>
      !position.country_ids?.length || connectedRivers.has(river.id) || river.province_ids.some(id => provinceIds.has(id)));
    return { substrate_id: overlay.substrate_id, node_hash: node.node_hash, state_hash: node.state_hash, sim_date: node.sim_date,
      province_controls: objectFor(selected), territory, stat_regions: objectFor(regions), transport_link_bindings: objectFor(bindings),
      ...(infrastructure ? { infrastructure: { schema_version: infrastructure.schema_version,
        rivers: objectFor(selectedRivers.map(river => [river.id, river])),
        facilities: objectFor(selectedFacilities.map(facility => [facility.id, facility])),
      } } : {}),
      ...(!position.country_ids?.length && node.snapshot.waterborne ? { waterborne: node.snapshot.waterborne } : {}),
      ...(position.country_ids?.length ? {} : { topology: topology ?? null }) };
  }
}

export function verifyMapChange(opening: TimelineNode["snapshot"], node: TimelineNode, change: NonNullable<ReturnType<MapWorkspace["change"]>>,
  topology: MapTopology | undefined) {
  const replayed = replayMapPatch(opening, change.resolved_patch, topology);
  const state = digest(replayed.snapshot);
  const approval = approvalFor({ ...change, branch: node.branch, base_node_hash: node.parent_node_hash! }, change, state, change.approval_context);
  if (state !== node.state_hash || canonicalizeJson(replayed.snapshot) !== canonicalizeJson(node.snapshot) ||
    approval !== change.digest || digest([node.branch, node.parent_node_hash, node.sim_date, state, approval]) !== node.node_hash ||
    canonicalizeJson(replayed.conservation) !== canonicalizeJson(change.diff_summary.conservation) ||
    canonicalizeJson(replayed.inventory_transfers) !== canonicalizeJson(change.diff_summary.inventory_transfers)) {
    throw new Error("地图变更重放摘要不一致 " + node.node_hash);
  }
  return replayed.snapshot;
}
