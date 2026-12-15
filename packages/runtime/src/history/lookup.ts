import type { TimelineNode } from "../contracts.js";
import type { CampaignStore } from "../store.js";
import { RuntimeError } from "../visibility.js";
import { instant, time, type RecordInput } from "./schema.js";
import { advance } from "./advance.js";
import { district } from "./territory.js";

// 从最近已发布节点起，只执行下一段内截至查询时刻已生效的输入。无写入、无通知。
export async function historyAt(store: CampaignStore, head: TimelineNode, at: string, tile: number) {
  const target = time(instant.parse(at));
  const end = (node: TimelineNode) => node.snapshot.chronology?.at ?? time(node.sim_date);
  if (target > end(head)) throw new RuntimeError("ERR_INVALID_INPUT", "不能预读未来");
  let base = head,
    next: TimelineNode | undefined;
  while (end(base) > target) {
    next = base;
    const prior = base.parent_node_hash && store.lookupNode(base.parent_node_hash);
    if (!prior) throw new RuntimeError("ERR_SCOPE", "该时点早于可查档案");
    base = prior;
  }
  let world = base.snapshot;
  if (next) {
    const row = store.row("SELECT replay_input_json FROM timeline_nodes WHERE node_hash=?", next.node_hash);
    const input: RecordInput | undefined =
      row?.replay_input_json && JSON.parse(String(row.replay_input_json)).history;
    if (input) {
      const plan = { ...input.plan, until: at, events: input.plan.events.filter((e) => time(e.at) <= target) };
      const map = store.mapTopology(base.node_hash, store.settings().topology);
      world = (await advance(world, { ...input, plan }, map)).world;
    }
  }
  const cell = world.overlay?.province_controls[tile];
  const region = cell?.stat_region_id;
  const chronology = world.chronology;
  return {
    at,
    tile,
    base: base.node_hash,
    controller: cell?.controller_id ?? null,
    ...(region && world.overlay?.stat_regions[region]?.capital && { district: district(world, region) }),
    claims: chronology?.claims.filter((c) => c.tile === tile).map((c) => c.country) ?? [],
    relations: chronology?.relations ?? [],
    pending: chronology?.pending ?? [],
    extinct: chronology?.extinct ?? [],
  };
}
