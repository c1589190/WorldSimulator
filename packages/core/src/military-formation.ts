import type { Amounts, Id, MilitaryForce } from "./domain.js";
import { compareIds, hashCanonicalJson, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { addAmount, amount, copyWorld, finiteQuantity, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON } from "./state.js";

interface FormationQuantity {
  value: number | null;
  status: "known" | "estimated" | "unknown" | "legacy-ambiguous";
  source: string | null;
  confidence: number | null;
}

interface FormationEquipment {
  source_item_id: Id | null;
  name: string | null;
  commodity_id: Id | null;
  quantity: FormationQuantity;
}

interface InventoryEvidence {
  source: string;
  confidence: number | null;
  date: string | null;
}

export interface FormationNode {
  id: Id;
  parent_id: Id | null;
  name: string;
  type: string | null;
  echelon: string | null;
  personnel: FormationQuantity;
  equipment_coverage: "complete" | "partial" | "unknown";
  equipment_evidence: InventoryEvidence | null;
  equipment: FormationEquipment[];
}

export interface FormationTree {
  document_id: Id;
  date: string | null;
  root_id: Id;
  nodes: Record<Id, FormationNode>;
}

export interface MilitaryFormation {
  personnel_only?: true;
  import_digest: string;
  actual: FormationTree;
  ideal: FormationTree | null;
}

export interface FormationImportOptions {
  force_id: Id;
  actual: unknown;
  ideal?: unknown;
  equipment_map: Readonly<Record<Id, Id>>;
}

interface ImportIssue {
  code: "unknown_quantity" | "incomplete_inventory" | "unmapped_equipment" | "unmapped_field" |
    "duplicate_attachment" | "force_already_detailed" | "personnel_mismatch" | "equipment_mismatch" | "personnel_ledger_mismatch";
  document_id?: Id;
  node_id?: Id;
  field?: string;
  expected?: number;
  actual?: number;
}

export type FormationImportResult =
  | { status: "imported" | "unchanged"; issues: ImportIssue[]; snapshot: WorldState }
  | { status: "blocked"; issues: ImportIssue[] };

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`编制字段须为对象 ${field}`);
  return value as Record<string, unknown>;
}

function stringField(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`编制字段须为非空字符串 ${field}`);
  return value;
}

function optionalText(value: unknown, field: string): string | null {
  return value == null ? null : stringField(value, field);
}

function list(value: unknown, field: string): unknown[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError(`编制字段须为数组 ${field}`);
  return value;
}

function confidenceField(input: unknown): number | null {
  const confidence = input ?? null;
  if (confidence !== null && (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
    throw new TypeError("编制证据置信度须在 0 到 1 之间");
  }
  return confidence;
}

function quantity(input: unknown): FormationQuantity {
  const row = input == null ? { status: "unknown" } : record(input, "quantity");
  const status = row.status;
  if (status !== "known" && status !== "estimated" && status !== "unknown" && status !== "legacy-ambiguous") {
    throw new TypeError("无效的编制数量证据状态");
  }
  const value = row.value ?? null;
  if (status === "known" || status === "estimated") {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError("实报编制数量须为非负整数");
  } else if (value !== null) throw new TypeError("未知编制数量须留空");
  const source = status === "unknown" ? optionalText(row.source, "source") : stringField(row.source, "source");
  return { value: value as number | null, status, source, confidence: confidenceField(row.confidence) };
}

function compileTree(input: unknown, role: "actual" | "ideal", options: FormationImportOptions,
  world: CanonicalWorldSnapshot, issues: ImportIssue[]): FormationTree {
  const document = record(input, role);
  if (document.format !== "orbat-native-v1" || document.role !== role) throw new TypeError(`编制格式或角色无效 ${role}`);
  const document_id = stringField(document.documentId, "documentId");
  const date = optionalText(document.date, "date");
  const root = record(document.root, "root");
  const nodes = new Map<Id, FormationNode>();
  const pending = [{ row: root, parent_id: null as Id | null }];
  while (pending.length) {
    const { row, parent_id } = pending.pop()!;
    const id = stringField(row.nodeId, "nodeId");
    if (nodes.has(id)) throw new Error(`编制节点重复挂载或形成循环 ${document_id}/${id}`);
    const issue = (code: ImportIssue["code"], field: string) => issues.push({ code, document_id, node_id: id, field });
    const personnel = quantity(row.personnel);
    if (personnel.value === null) issue("unknown_quantity", "personnel");
    const inventory = row.equipment == null ? { coverage: "unknown" } : record(row.equipment, "equipment");
    const coverage = inventory.coverage;
    if (coverage !== "complete" && coverage !== "partial" && coverage !== "unknown") throw new TypeError("无效的编制装备覆盖范围");
    if (coverage !== "complete") issue("incomplete_inventory", "equipment");
    const evidence = inventory.evidence == null ? null : record(inventory.evidence, "equipment.evidence");
    if (coverage === "complete" && evidence?.status !== "known") throw new TypeError("完整装备清单需要确认的来源");
    const equipment_evidence = evidence?.status === "known" ? {
      source: stringField(evidence.source, "equipment.evidence.source"),
      confidence: confidenceField(evidence.confidence),
      date: optionalText(evidence.date, "equipment.evidence.date"),
    } : null;
    const equipmentIds = new Set<Id>();
    const equipment = list(inventory.items, "equipment.items").map(item => {
      const entry = record(item, "equipment.item");
      const source_item_id = optionalText(entry.itemId, "itemId");
      const name = optionalText(entry.name, "equipment.name");
      const key = source_item_id ?? stringField(name, "equipment.name");
      if (equipmentIds.has(key)) throw new Error(`直属装备记录重复 ${document_id}/${id}/${key}`);
      equipmentIds.add(key);
      const mapped = lookup(options.equipment_map, key);
      const commodity_id = mapped && lookup(world.commodities, mapped)?.kind === "flow" ? mapped : null;
      if (commodity_id === null) issue("unmapped_equipment", key);
      const count = quantity(entry.quantity);
      if (count.value === null) issue("unknown_quantity", key);
      return { source_item_id, name, commodity_id, quantity: count };
    });
    if (coverage === "unknown" && equipment.length) throw new TypeError("未知覆盖的装备清单不能含有装备行");
    for (const extension of Object.keys(record(row.extensions ?? {}, "extensions")).sort(compareIds)) {
      issue("unmapped_field", "extensions." + extension);
    }
    if (row.marchSpeed != null) issue("unmapped_field", "marchSpeed");
    const name = stringField(row.name, "name");
    const type = optionalText(row.type, "type");
    const echelon = optionalText(row.echelon, "echelon");
    equipment.sort((left, right) => compareIds(left.source_item_id ?? left.name!, right.source_item_id ?? right.name!));
    nodes.set(id, { id, parent_id, name, type, echelon, personnel, equipment_coverage: coverage, equipment_evidence, equipment });
    for (const child of [...list(row.children, "children")].reverse()) {
      pending.push({ row: record(child, "child"), parent_id: id });
    }
  }
  return { document_id, date, root_id: stringField(root.nodeId, "root.nodeId"), nodes: Object.fromEntries(nodes) };
}

type SnapshotForce = CanonicalWorldSnapshot["military_forces"][Id];
type SnapshotTree = NonNullable<SnapshotForce["formation"]>["actual"];

export interface FormationTotals {
  personnel: number;
  personnel_complete: boolean;
  equipment: Amounts;
  equipment_complete: boolean;
}

/** 先遍历再由叶到根累加。直属账只读取一次，缺报保留已知小计与完整性。 */
export function formationSubtotals(tree: SnapshotTree, nodeId = tree.root_id): Map<Id, FormationTotals> {
  const children = new Map<Id, Id[]>();
  for (const node of orderedValues(tree.nodes)) {
    if (node.parent_id === null) continue;
    const siblings = children.get(node.parent_id) ?? [];
    siblings.push(node.id);
    children.set(node.parent_id, siblings);
  }
  const result = new Map<Id, FormationTotals>();
  const pending = [nodeId];
  while (pending.length) {
    const id = pending.pop()!;
    const node = lookup(tree.nodes, id);
    if (!node || node.id !== id || result.has(id)) throw new Error(`编制引用缺失或重复 ${tree.document_id}/${id}`);
    const value = node.personnel.value;
    const totals: FormationTotals = { personnel: value ?? 0, personnel_complete: value !== null,
      equipment: {}, equipment_complete: node.equipment_coverage === "complete" };
    finiteQuantity(totals.personnel, id + "/personnel");
    for (const item of node.equipment) {
      const { commodity_id, quantity } = item;
      if (commodity_id !== null && quantity.value !== null) {
        finiteQuantity(quantity.value, id + "/" + commodity_id);
        addAmount(totals.equipment, commodity_id, quantity.value);
      } else totals.equipment_complete = false;
    }
    result.set(id, totals);
    for (const child of [...(children.get(id) ?? [])].reverse()) pending.push(child);
  }
  if (nodeId === tree.root_id && (tree.nodes[nodeId]?.parent_id !== null || result.size !== Object.keys(tree.nodes).length)) {
    throw new Error(`编制包含未连到根的节点 ${tree.document_id}`);
  }
  for (const [id, row] of [...result].reverse()) {
    finiteQuantity(row.personnel, tree.document_id + "/personnel");
    for (const good of orderedKeys(row.equipment)) finiteQuantity(row.equipment[good]!, tree.document_id + "/" + good);
    if (id === nodeId) continue;
    const parent = result.get(tree.nodes[id]!.parent_id!)!;
    parent.personnel += row.personnel;
    parent.personnel_complete &&= row.personnel_complete;
    parent.equipment_complete &&= row.equipment_complete;
    for (const [good, count] of Object.entries(row.equipment)) addAmount(parent.equipment, good, count);
  }
  return result;
}

export function formationTotals(tree: SnapshotTree, nodeId = tree.root_id) {
  return formationSubtotals(tree, nodeId).get(nodeId)!;
}

function stockDifferences(expected: Readonly<Amounts>, actual: Readonly<Amounts>): Id[] {
  return [...new Set([...orderedKeys(expected), ...orderedKeys(actual)])].sort(compareIds)
    .filter(id => amount(expected, id) !== amount(actual, id));
}

/** 供旧版单份导入和工作台批次复用。同一单位可另行比对已挂接文档。 */
export function inspectMilitaryFormation(snapshot: CanonicalWorldSnapshot, options: FormationImportOptions) {
  const force = lookup(snapshot.military_forces, options.force_id);
  if (!force) throw new Error(`未登记汇总编制 ${options.force_id}`);
  const issues: ImportIssue[] = [];
  const actual = compileTree(options.actual, "actual", options, snapshot, issues);
  const ideal = options.ideal == null ? null : compileTree(options.ideal, "ideal", options, snapshot, issues);
  const totals = formationTotals(actual);
  let blocked = !totals.personnel_complete || !totals.equipment_complete;
  if (totals.personnel !== force.headcount) {
    issues.push({ code: "personnel_mismatch", expected: force.headcount, actual: totals.personnel });
    blocked = true;
  }
  for (const id of stockDifferences(force.equipment_stock, totals.equipment)) {
    issues.push({ code: "equipment_mismatch", field: id, expected: amount(force.equipment_stock, id), actual: amount(totals.equipment, id) });
    blocked = true;
  }
  const pop = lookup(snapshot.actors, force.pop_id);
  const booked = orderedValues(snapshot.military_forces).filter(row => row.pop_id === force.pop_id && row.skill_tier === force.skill_tier)
    .reduce((sum, row) => sum + row.headcount, 0);
  if (pop?.actor_type !== "pop" || Math.abs(pop.alloc_military[force.skill_tier] - booked) > QUANTITY_EPSILON ||
    booked > pop.working_age_by_tier[force.skill_tier]) {
    issues.push({ code: "personnel_ledger_mismatch", field: force.pop_id, expected: booked,
      ...(pop?.actor_type === "pop" ? { actual: pop.alloc_military[force.skill_tier] } : {}) });
    blocked = true;
  }
  if (orderedValues(snapshot.military_forces).some(row => row.id !== force.id && row.formation?.actual.document_id === actual.document_id)) {
    issues.push({ code: "duplicate_attachment", document_id: actual.document_id });
    blocked = true;
  }
  return { actual, ideal, issues, blocked, totals };
}

/** 仅在军役与装备账吻合时返回可保存的期初副本。源快照始终保持原样。 */
export async function importMilitaryFormation(snapshot: CanonicalWorldSnapshot, options: FormationImportOptions): Promise<FormationImportResult> {
  const { actual, ideal, issues, blocked, totals } = inspectMilitaryFormation(snapshot, options);
  const force = snapshot.military_forces[options.force_id]!;
  const import_digest = await hashCanonicalJson({ actual, ideal });
  if (force.formation?.import_digest === import_digest) {
    return { status: "unchanged", issues: issues.filter(item => item.document_id !== undefined), snapshot: copyWorld(snapshot) };
  }
  if (force.formation) return { status: "blocked", issues: [...issues, { code: "force_already_detailed" }] };
  if (blocked) return { status: "blocked", issues };

  const world = copyWorld(snapshot);
  const imported = world.military_forces[force.id]!;
  imported.formation = { actual, ideal, import_digest };
  imported.headcount = totals.personnel;
  imported.equipment_stock = totals.equipment;
  return { status: "imported", issues, snapshot: world };
}

export function validateMilitaryFormations(world: CanonicalWorldSnapshot): void {
  const documents = new Set<Id>();
  for (const force of orderedValues(world.military_forces)) {
    const formation = force.formation;
    if (!formation) continue;
    const id = formation.actual.document_id;
    if (documents.has(id)) throw new Error(`实编文档重复挂载 ${id}`);
    documents.add(id);
    const totals = formationTotals(formation.actual);
    const personnelOnly = formation.personnel_only && !Object.keys(force.equipment_stock).length &&
      Object.values(formation.actual.nodes).every(row => row.equipment_coverage === "unknown" && !row.equipment.length);
    if (!totals.personnel_complete || (formation.personnel_only ? !personnelOnly : !totals.equipment_complete) || !Number.isFinite(totals.personnel) ||
      Math.abs(totals.personnel - force.headcount) > QUANTITY_EPSILON ||
      stockDifferences(force.equipment_stock, totals.equipment).length) {
      throw new Error(`编制明细与汇总账不符 ${force.id}`);
    }
    if (formation.ideal) formationTotals(formation.ideal);
  }
}

export function adjustForcePersonnel(force: MilitaryForce, delta: number): void {
  const tree = force.formation?.actual;
  if (tree) {
    const root = tree.nodes[tree.root_id]!;
    const nodes = delta >= 0 ? [root] : [root, ...orderedValues(tree.nodes).filter(node => node.id !== root.id)];
    let remaining = Math.abs(delta);
    for (const node of nodes) {
      const value = node.personnel.value!;
      const change = delta >= 0 ? remaining : -Math.min(remaining, value);
      if (change === 0) continue;
      node.personnel = { value: value + change, status: "known", source: "simulation", confidence: null };
      remaining -= Math.abs(change);
      if (remaining <= 0) break;
    }
    force.headcount = formationTotals(tree).personnel;
  } else {
    force.headcount += delta;
  }
}
