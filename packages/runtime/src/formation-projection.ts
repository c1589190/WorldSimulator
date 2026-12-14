import { canonicalizeJson, compareIds, formationSubtotals, type CanonicalWorldSnapshot, type Id } from "@worldsim/core";
import type { BriefingPacket, TimelineNode, VisibilityScope } from "./contracts.js";
import { RuntimeError } from "./visibility.js";

export interface FormationQuery {
  readonly branch: Id;
  readonly node_hash?: string | undefined;
  readonly compare_node_hash?: string | undefined;
  readonly force_id?: Id | undefined;
  readonly country_id?: Id | undefined;
  readonly province_id?: number | undefined;
  readonly detail?: boolean | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

interface Access {
  node: TimelineNode;
  role: "host" | "seat" | "spectator";
  packet?: BriefingPacket;
  scope?: VisibilityScope;
}

type Force = CanonicalWorldSnapshot["military_forces"][string];
type Tree = NonNullable<Force["formation"]>["actual"];
type Count = Tree["nodes"][string]["personnel"];

function treeView(tree: Tree, evidence: boolean) {
  const disclose = (count: Count) => evidence ? count : { ...count, source: null, confidence: null };
  const depths = new Map<Id, number>();
  const rows = [...formationSubtotals(tree)].map(([id, totals]) => {
    const node = tree.nodes[id]!;
    const depth = node.parent_id === null ? 0 : depths.get(node.parent_id)! + 1;
    depths.set(id, depth);
    return { id, name: node.name, parent_id: node.parent_id, type: node.type, echelon: node.echelon,
      depth, personnel: disclose(node.personnel), equipment_coverage: node.equipment_coverage,
      equipment_evidence: evidence ? node.equipment_evidence : null,
      equipment: node.equipment.map(item => ({ commodity_id: item.commodity_id, quantity: disclose(item.quantity),
        source_item_id: evidence ? item.source_item_id : null, name: evidence ? item.name : null })), totals };
  });
  return { document_id: evidence ? tree.document_id : null, date: tree.date, root_id: tree.root_id, rows };
}

function unitView(force: Force, role: Access["role"], detail = true) {
  const details = role !== "spectator" && detail ? force.formation : undefined;
  return {
    id: force.id, name: force.name, country_id: force.country_id, branch: force.branch, province_id: force.province_id,
    headcount: force.headcount, equipment_stock: force.equipment_stock,
    ...(role !== "spectator" && { node_count: Object.keys(force.formation?.actual.nodes ?? {}).length }),
    actual: details ? treeView(details.actual, role === "host") : null,
    ideal: role === "host" && details?.ideal ? treeView(details.ideal, true) : null,
  };
}
export type FormationUnitView = ReturnType<typeof unitView>;
type UnitRow = NonNullable<FormationUnitView["actual"]>["rows"][number];

export interface FormationDifference {
  force_id: string;
  role: "unit" | "actual" | "ideal";
  node_id: string | null;
  field: string;
  before: unknown;
  after: unknown;
}

/** 两端先各自投影。只比较直属记录，避免将下级改动沿整条祖先链反复列出。 */
function differences(previous: FormationUnitView[], current: FormationUnitView[]): FormationDifference[] {
  const output: FormationDifference[] = [];
  for (const unit of current) {
    const old = previous.find(row => row.id === unit.id);
    if (!old) continue;
    function compare(role: FormationDifference["role"], node_id: string | null, field: string, before: unknown, after: unknown) {
      if (canonicalizeJson(before) !== canonicalizeJson(after)) {
        output.push({ force_id: unit.id, role, node_id, field, before, after });
      }
    }
    for (const key of ["name", "headcount", "equipment_stock", "province_id", "country_id", "branch"] as const) {
      compare("unit", null, key, old[key], unit[key]);
    }
    for (const role of ["actual", "ideal"] as const) {
      const left = old[role], right = unit[role];
      compare(role, null, "document_id", left?.document_id ?? null, right?.document_id ?? null);
      compare(role, null, "date", left?.date ?? null, right?.date ?? null);
      const index = (rows: UnitRow[] = []) => new Map(rows.map(row => [row.id, row]));
      const from = index(left?.rows), to = index(right?.rows);
      for (const id of [...new Set([...from.keys(), ...to.keys()])].sort(compareIds)) {
        const before = from.get(id), after = to.get(id);
        if (!before || !after) {
          compare(role, id, "node", before ?? null, after ?? null);
          continue;
        }
        for (const key of ["parent_id", "name", "type", "echelon", "personnel", "equipment", "equipment_coverage", "equipment_evidence"] as const) {
          compare(role, id, key, before[key], after[key]);
        }
      }
    }
  }
  return output;
}

export function changedFormations(before: CanonicalWorldSnapshot, after: CanonicalWorldSnapshot, ids: string[]) {
  const units = (world: CanonicalWorldSnapshot) => ids.map(id => unitView(world.military_forces[id]!, "host"));
  return differences(units(before), units(after));
}

function candidates(access: Access, query: FormationQuery) {
  const { node, role, scope, packet } = access;
  const issued = new Set(packet?.views.forces?.map(row => row.id));
  const owners = new Set(scope?.owned_actor_ids);
  return Object.values(node.snapshot.military_forces).filter(force => {
    if (role === "spectator" && force.province_id === null) return false;
    if (role === "seat" && (!scope?.allowed_query_views.includes("forces") || !owners.has(force.owner_org_id) ||
      !issued.has(force.id))) return false;
    return (query.country_id === undefined || query.country_id === force.country_id) &&
      (query.force_id === undefined || query.force_id === force.id) &&
      (query.province_id === undefined || query.province_id === force.province_id);
  }).sort((a, b) => compareIds(a.id, b.id));
}

export function formationView(access: Access, query: FormationQuery, goodUnits: Readonly<Record<Id, string>> = {}, prior?: Access) {
  const { node, role } = access;
  const selected = candidates(access, query);
  if (query.force_id && !selected.length) throw new RuntimeError("ERR_SCOPE");
  const world = node.snapshot;
  const units = selected.map(force => unitView(force, role, query.detail));
  const staff = new Map<string, { pop_id: string; skill_tier: string; name: string; headcount: number }>();
  const stock = new Map<string, number>();
  for (const force of selected) {
    if (role === "host") {
      const key = JSON.stringify([force.pop_id, force.skill_tier]);
      const row = staff.get(key) ?? { pop_id: force.pop_id, skill_tier: force.skill_tier,
        name: world.actors[force.pop_id]?.name ?? force.pop_id, headcount: 0 };
      row.headcount += force.headcount;
      staff.set(key, row);
    }
    for (const [good, number] of Object.entries(force.equipment_stock)) stock.set(good, (stock.get(good) ?? 0) + number);
  }
  const goods = Object.values(world.commodities).filter(good => good.kind === "flow" && (role === "host" || stock.has(good.id)))
    .sort((a, b) => compareIds(a.id, b.id)).map(good => ({ id: good.id, name: good.name,
      unit: goodUnits[good.id] ?? null, stock: stock.get(good.id) ?? 0 }));
  const visible = new Set(selected.map(force => force.id));
  const earlier = prior && candidates(prior, { branch: query.branch, force_id: query.force_id })
    .filter(force => visible.has(force.id)).map(force => unitView(force, prior.role, query.detail));
  if (query.force_id && earlier && !earlier.length) throw new RuntimeError("ERR_SCOPE");
  const changes = earlier ? differences(earlier, units) : [];
  const pageRows = Boolean(query.force_id && query.detail !== false && role !== "spectator");
  const total = pageRows ? Math.max(units[0]?.actual?.rows.length ?? 0, units[0]?.ideal?.rows.length ?? 0) : units.length;
  const offset = query.offset ?? 0, end = Math.min(total, offset + (query.limit ?? total));
  if (pageRows) {
    for (const tree of [units[0]?.actual, units[0]?.ideal]) if (tree) tree.rows = tree.rows.slice(offset, end);
  }
  return {
    audience: role, node_hash: node.node_hash, sim_date: node.sim_date,
    units: pageRows ? units : units.slice(offset, end), personnel: [...staff.values()], goods,
    page: { scope: pageRows ? "nodes" : "units", offset, total, next_offset: end < total ? end : null },
    compare_node_hash: prior?.node.node_hash ?? null, differences: changes,
  };
}

export type FormationView = ReturnType<typeof formationView>;
