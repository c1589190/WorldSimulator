import {
  canonicalizeJson,
  applyGovernmentChange,
  applyOpeningAmendment,
  mergeMapTopology,
  simulateTurn,
  type OpeningAmendment,
} from "@worldsim/core";
import { type CampaignStore, digest, type Row } from "./store.js";
import { type MapWorkspace, verifyMapChange } from "./map-workspace.js";
import type { FormationChange } from "./formation-schema.js";
import { evaluateFormations } from "./formation-workspace.js";
import { settlementBase, type SettlementInput } from "./allocation-history.js";
import { advance } from "./history/advance.js";
import type { RecordInput } from "./history/schema.js";
import { matchesArchivedResult } from "./node-archive.js";
function json<T>(row: Row, key: string): T {
  return JSON.parse(String(row[key])) as T;
}

export async function replayTimeline(store: CampaignStore, maps: MapWorkspace, key: string) {
  const { stages, baseTopology } = store.transaction(() => {
    const stages = store
      .ancestors(key)
      .reverse()
      .map((node) => ({
        node,
        archived: store.row(
          "SELECT replay_input_json,preview_json FROM timeline_nodes WHERE node_hash=?",
          node.node_hash,
        )!,
        amendment: store.row("SELECT amendment_json FROM preparation_amendments WHERE node_hash=?", node.node_hash),
        government: store.row(
          `SELECT d.change_json,p.period_start FROM government_changes c JOIN government_drafts d
          ON d.draft_id=c.draft_id AND d.version=c.version LEFT JOIN node_periods p ON p.node_hash=c.node_hash WHERE c.node_hash=?`,
          node.node_hash,
        ),
        map: maps.change(node.node_hash),
      }));
    return { stages, baseTopology: store.settings().topology };
  });
  const opening = stages[0]!.node;
  let snapshot = opening.snapshot;
  let topology = baseTopology;
  const mapDeltas: NonNullable<(typeof stages)[number]["map"]>["topology_delta"][] = [];
  if (digest(snapshot) !== opening.state_hash) throw new Error("期初快照摘要不一致");
  const result = [{ node_hash: opening.node_hash, state_hash: opening.state_hash }];
  for (const { node, archived, amendment, government, map } of stages.slice(1)) {
    if (map) {
      if (map.topology_delta.provinces.length || map.topology_delta.railways.length) {
        topology = mergeMapTopology(topology, map.topology_delta);
        mapDeltas.push(map.topology_delta);
      }
      snapshot = verifyMapChange(snapshot, node, map, topology);
      result.push({ node_hash: node.node_hash, state_hash: node.state_hash });
      continue;
    }
    if (amendment || government) {
      if (government)
        snapshot = applyGovernmentChange(
          snapshot,
          json(government, "change_json"),
          government.period_start ? String(government.period_start) : null,
        );
      else {
        const record = json<OpeningAmendment | { kind: "formation"; change: FormationChange }>(
          amendment!,
          "amendment_json",
        );
        if (record.kind === "formation") {
          const result = evaluateFormations(snapshot, record.change, node.sim_date);
          if (
            !result.snapshot ||
            record.change.base_node_hash !== node.parent_node_hash ||
            record.change.branch !== node.branch
          ) {
            throw new Error("编制修订重放失败 " + node.node_hash);
          }
          snapshot = result.snapshot;
        } else snapshot = applyOpeningAmendment(snapshot, record);
      }
      if (digest(snapshot) !== node.state_hash || canonicalizeJson(snapshot) !== canonicalizeJson(node.snapshot)) {
        throw new Error("期初修订重放摘要不一致 " + node.node_hash);
      }
      result.push({ node_hash: node.node_hash, state_hash: node.state_hash });
      continue;
    }
    const trace = json<{ history?: RecordInput }>(archived, "replay_input_json").history;
    if (trace) {
      const t = await advance(snapshot, trace, topology);
      if (
        t.summary.state !== node.state_hash ||
        canonicalizeJson(t.archive) !== archived.preview_json ||
        digest(node.snapshot) !== node.state_hash
      )
        throw new Error("事件重放不符");
      snapshot = t.world;
      result.push({ node_hash: node.node_hash, state_hash: node.state_hash });
      continue;
    }
    const input = json<SettlementInput>(archived, "replay_input_json");
    if (
      mapDeltas.length &&
      canonicalizeJson(input.substrate ?? null) !==
        canonicalizeJson(
          mapDeltas.reduce((value, delta) => mergeMapTopology(value, delta), input.substrate) ?? null,
        )
    ) {
      throw new Error("回合归档缺少祖先地图拓扑 " + node.node_hash);
    }
    // 未声明版本的旧档沿用原有口径，不能用今日规则重写历史节点。
    const replayed = await simulateTurn(settlementBase(snapshot, input), {
      allocation_version: 1,
      pool_accounting_version: 1,
      sovereign_accounting_version: 1,
      fiscal_terms_version: 1,
      ...input,
    });
    if (
      replayed.state_hash !== node.state_hash ||
      !matchesArchivedResult(replayed, String(archived.preview_json)) ||
      canonicalizeJson(replayed.snapshot) !== canonicalizeJson(node.snapshot)
    )
      throw new Error("离线重放与节点不一致 " + node.node_hash);
    snapshot = replayed.snapshot;
    result.push({ node_hash: node.node_hash, state_hash: replayed.state_hash });
  }
  return result;
}
