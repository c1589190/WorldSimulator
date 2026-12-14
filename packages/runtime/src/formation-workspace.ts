import { canonicalizeJson, compareIds, copyWorld, formationTotals, inspectMilitaryFormation, recheckDirectives, validateOpening,
  type CanonicalWorldSnapshot, type FormationNode, type Id } from "@worldsim/core";
import type { TimelineNode } from "./contracts.js";
import { changedFormations } from "./formation-projection.js";
import type { FormationChange, FormationExportQuery } from "./formation-schema.js";
import { digest, type CampaignStore } from "./store.js";
import { RuntimeError } from "./visibility.js";

type Tree = NonNullable<CanonicalWorldSnapshot["military_forces"][string]["formation"]>["actual"];

export interface NativeFormationNode {
  nodeId: string;
  name: string;
  type: string | null;
  echelon: string | null;
  personnel: FormationNode["personnel"];
  equipment: {
    coverage: FormationNode["equipment_coverage"];
    evidence: (NonNullable<FormationNode["equipment_evidence"]> & { status: "known" }) | null;
    items: { itemId: string | null; name: string | null; quantity: FormationNode["personnel"] }[];
  };
  children: NativeFormationNode[];
}

function nativeDocument(tree: Tree, role: "actual" | "ideal", mapping: Map<string, string>) {
  const nodes = new Map<string, NativeFormationNode>();
  for (const id of Object.keys(tree.nodes).sort(compareIds)) {
    const node = tree.nodes[id]!;
    const items = node.equipment.map(item => {
      if (item.commodity_id !== null) mapping.set(item.source_item_id ?? item.name!, item.commodity_id);
      return { itemId: item.source_item_id, name: item.name, quantity: item.quantity };
    });
    nodes.set(id, {
      nodeId: id, name: node.name, type: node.type, echelon: node.echelon, personnel: node.personnel, children: [],
      equipment: { coverage: node.equipment_coverage, items, evidence: node.equipment_evidence
        ? { status: "known", ...node.equipment_evidence } : null },
    });
  }
  for (const [id, node] of nodes) {
    const parent = tree.nodes[id]!.parent_id;
    if (parent !== null) nodes.get(parent)!.children.push(node);
  }
  return { format: "orbat-native-v1" as const, role, documentId: tree.document_id, date: tree.date, root: nodes.get(tree.root_id)! };
}

export function exportFormations(node: TimelineNode, query: FormationExportQuery) {
  const requested = query.force_ids && new Set(query.force_ids);
  const unattached: string[] = [];
  const selected = Object.values(node.snapshot.military_forces).filter(force => (!requested || requested.has(force.id)) &&
    (!query.country_id || query.country_id === force.country_id)).sort((a, b) => compareIds(a.id, b.id));
  if (requested && (requested.size !== query.force_ids?.length || requested.size !== selected.length)) throw new RuntimeError("ERR_INVALID_INPUT");
  const entries = selected.flatMap(({ id, formation }) => {
    if (!formation) { unattached.push(id); return []; }
    const mapping = new Map<Id, Id>();
    const actual = nativeDocument(formation.actual, "actual", mapping);
    const ideal = formation.ideal && nativeDocument(formation.ideal, "ideal", mapping);
    return [{ force_id: id, actual, ideal, equipment_map: Object.fromEntries(mapping) }];
  });
  return { base_node_hash: node.node_hash, entries, unattached };
}

export type FormationExport = ReturnType<typeof exportFormations>;

export interface FormationIssue {
  force_id: string;
  code: string;
  blocking: boolean;
  document_id?: string;
  node_id?: string;
  field?: string;
  message?: string;
  expected?: number;
  actual?: number;
}

export function evaluateFormations(snapshot: CanonicalWorldSnapshot, change: FormationChange, date: string) {
  const world = copyWorld(snapshot);
  const issues: FormationIssue[] = [];
  const touched = new Set<string>();
  const fail = (force_id: string, code: string, message: string) => issues.push({ force_id, code, blocking: true, message });
  const find = (id: string) => Object.hasOwn(world.military_forces, id) ? world.military_forces[id] : undefined;
  if (!change.entries.length && !change.moves.length) fail("", "empty_batch", "请导入实编或调整已有层级");
  for (const entry of change.entries) {
    const id = entry.force_id;
    if (touched.has(id)) { fail(id, "duplicate_force", "同一批次只能导入一份该单位的实编"); continue; }
    const force = find(id);
    if (!force) { fail(id, "unknown_force", "请先登记单位汇总账"); continue; }
    touched.add(id);
    try {
      const { actual, ideal, issues: findings, blocked } = inspectMilitaryFormation(world, entry);
      for (const issue of findings) {
        const blocking = blocked && issue.code !== "unmapped_field" &&
          (issue.document_id === undefined || issue.document_id === actual.document_id);
        issues.push({ force_id: id, ...issue, blocking });
      }
      if (blocked) continue;
      const existing = force.formation;
      if (existing && existing.actual.document_id !== actual.document_id) {
        fail(id, "document_mismatch", "编辑须保持已挂接的实编文档编号");
        continue;
      }
      force.formation = { actual, ideal: entry.ideal === undefined ? existing?.ideal ?? null : ideal, import_digest: "" };
    } catch (error) {
      fail(id, "invalid_document", error instanceof Error ? error.message : "节点或数量格式无效");
    }
  }
  for (const { force_id, role, node_id, parent_id } of change.moves) {
    const tree = find(force_id)?.formation?.[role];
    if (!tree || !Object.hasOwn(tree.nodes, node_id) || !Object.hasOwn(tree.nodes, parent_id) || node_id === tree.root_id) {
      fail(force_id, "invalid_parent", "请指定同一文档中的非根节点和有效上级");
      continue;
    }
    touched.add(force_id);
    tree.nodes[node_id]!.parent_id = parent_id;
  }
  const templates = new Map<string, string>();
  const actualIds = new Set(Object.values(world.military_forces).flatMap(f => f.formation ? [f.formation.actual.document_id] : []));
  for (const force of Object.values(world.military_forces)) {
    const formation = force.formation;
    if (!formation) continue;
    const { actual, ideal } = formation;
    if (ideal) {
      const hash = digest(ideal);
      if (actualIds.has(ideal.document_id) || (templates.has(ideal.document_id) && templates.get(ideal.document_id) !== hash)) {
        fail(force.id, "template_conflict", "同编号模板内容必须一致，且不得占用实编编号");
      }
      templates.set(ideal.document_id, hash);
    }
    if (!touched.has(force.id)) continue;
    try {
      formationTotals(actual);
      if (ideal) formationTotals(ideal);
      const imported = snapshot.military_forces[force.id]!.formation;
      const fingerprint = digest({ actual, ideal });
      formation.import_digest = imported && fingerprint === digest({ actual: imported.actual, ideal: imported.ideal })
        ? imported.import_digest : fingerprint;
    } catch (error) {
      fail(force.id, "invalid_tree", error instanceof Error ? error.message : "编制树有环或孤立节点");
    }
  }
  if (!issues.some(item => item.blocking)) {
    try { validateOpening(world); recheckDirectives(world, date); }
    catch (error) { fail("", "invalid_ledger", error instanceof Error ? error.message : "汇总账校验失败"); }
  }
  return { issues, ids: [...touched].sort(compareIds), snapshot: issues.some(item => item.blocking) ? null : world };
}

export function reviewFormations(base: TimelineNode, change: FormationChange, context: unknown) {
  if (base.node_hash !== change.base_node_hash) throw new RuntimeError("ERR_STALE_DRAFT");
  const { issues, ids, snapshot } = evaluateFormations(base.snapshot, change, base.sim_date);
  const differences = snapshot ? changedFormations(base.snapshot, snapshot, ids) : [];
  const state_hash = snapshot ? digest(snapshot) : null;
  const approval = snapshot ? digest(["formation", change, state_hash, context]) : null;
  const preview = { committable: snapshot !== null, base_node_hash: base.node_hash, digest: approval,
    state_hash, issues, differences, unchanged: snapshot !== null && state_hash === base.state_hash };
  return { preview, snapshot };
}

export type FormationPreview = ReturnType<typeof reviewFormations>["preview"];

export function previousFormationReceipt(store: CampaignStore, change: FormationChange, approval: string) {
  const found = store.row(`SELECT a.amendment_json, r.receipt_json FROM timeline_nodes n
    JOIN preparation_amendments a USING(node_hash) JOIN factual_receipts r USING(node_hash)
    WHERE n.branch=? AND n.bundle_digest=? AND r.audience='host'`, change.branch, approval);
  if (!found) return;
  if (found.amendment_json !== canonicalizeJson({ kind: "formation", change })) throw new RuntimeError("ERR_STALE_DRAFT");
  const { node_hash, branch, state_hash, digest, unchanged } = JSON.parse(String(found.receipt_json)) as FormationReceipt;
  return { node_hash, branch, state_hash, digest, unchanged };
}

export interface FormationReceipt {
  node_hash: string;
  state_hash: string;
  branch: string;
  digest: string;
  unchanged: boolean;
}

export function publishFormations(store: CampaignStore, base: TimelineNode, change: FormationChange,
  approval: string, review: ReturnType<typeof reviewFormations>, now: string): FormationReceipt {
  const { snapshot, preview } = review;
  if (!snapshot || !preview.state_hash || approval !== preview.digest) throw new RuntimeError("ERR_STALE_DRAFT");
  const { branch } = change;
  const { state_hash, unchanged } = preview;
  const node_hash = unchanged ? base.node_hash : digest([branch, base.node_hash, base.sim_date, state_hash, approval]);
  const receipt = { node_hash, branch, state_hash, digest: approval, unchanged };
  if (unchanged) return receipt;
  store.run(`INSERT INTO timeline_nodes(node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,
    bundle_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?)`, node_hash, branch, base.node_hash, snapshot.tick,
  base.sim_date, state_hash, canonicalizeJson(snapshot), approval, now);
  store.run("INSERT INTO preparation_amendments VALUES(?,?)", node_hash, canonicalizeJson({ kind: "formation", change }));
  store.run("INSERT INTO factual_receipts VALUES(?, 'host', ?)", node_hash, canonicalizeJson({ ...receipt, kind: "formation_change", facts: [] }));
  if (store.run("UPDATE branches SET head_hash=? WHERE branch=? AND head_hash=?", node_hash, branch, base.node_hash) !== 1) {
    throw new RuntimeError("ERR_STALE_DRAFT");
  }
  return receipt;
}
