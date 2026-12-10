import assert from "node:assert/strict";
import { test } from "node:test";
import { auditMapTopology, canonicalizeJson, createMapIndex, findMapPath, mergeMapTopology, previewMapEdit, replayMapPatch } from "@worldsim/core";
import { readBaseline } from "../../../scenarios/default/baseline.mjs";
import { mapFixture, shape, substrateOf } from "./map-fixture.mjs";

const selected = (...province_ids) => ({ kind: "provinces", province_ids });
const catches = (code, op_index) => ({ blocker }) => blocker.code === code && blocker.op_index === op_index;
const reassign = (which, entity_policy) => ({ kind: "reassign_zone", selector: selected(which), market_zone_id: "A-East", entity_policy });

test("default 德国样本的历史缺陷已修复，重现后审计仍能识别", async () => {
  const { world, settings } = await readBaseline();
  // 保留重点样本的底图邻接，其余省份使用剧本的邻接表。
  const sample = substrateOf([shape(3541, [7846, 17127, 17171, 19906], 252),
    shape(20793, [3577, 13586, 13599, 13620, 13750, 20799, 20823, 20852], 1788),
    shape(5559, [2151, 4395, 7241, 11848], 393)],
  [{ id: 252, name: "Königsberg", province_ids: [3541, 7846] }]);
  const index = createMapIndex(settings.topology, sample);
  const check = snapshot => auditMapTopology(snapshot, index, { country_ids: ["DE"] });
  const repairedFindings = [
    row => row.kind === "enclosed_holes" && row.key === "3541" && row.ratio === 1,
    row => row.kind === "disconnected_zones" && row.key === "DE-SOUTH/20793",
    row => row.kind === "split_states" && row.state_id === 252 && row.severity === "warning",
    row => row.kind === "link_path_integrity" && row.key === "DE-NORTH->DE-WEST/noncontiguous_chain",
  ];
  const current = check(world);
  for (const matches of repairedFindings) assert.equal(current.some(matches), false);
  assert.ok(current.some(row => row.kind === "border_protrusions" && row.key === "5559"));

  // 在测试快照中重现修订前的空洞、孤岛和端点跳接。
  for (const id of [3541, 13586, 13620]) {
    const region = world.overlay.stat_regions[world.overlay.province_controls[id].stat_region_id];
    region.province_ids = region.province_ids.filter(province => province !== id);
    delete world.overlay.province_controls[id];
  }
  const route = world.overlay.transport_link_bindings["DE-NORTH->DE-WEST"];
  route.province_chain = [route.province_chain[0], route.province_chain.at(-1)];
  const recreated = check(world);
  for (const matches of repairedFindings) assert.ok(recreated.some(matches));
});

test("海路连续且拓扑增量双向，预览使用实控判定，归档补丁脱离完整底图可重放", () => {
  const { world, topology, substrate } = mapFixture();
  const index = createMapIndex(topology, substrate);
  const opening = canonicalizeJson(world);
  const survey = findMapPath(world, index, { province_id: 1 }, { province_id: 2 }, "land");
  assert.deepEqual(survey.province_chain, [1, 4, 3, 2]);
  assert.deepEqual(survey.unassigned_land_ids, [4]);
  assert.deepEqual(findMapPath(world, index, { province_id: 1 }, { province_id: 2 }, "land", false, true), {
    reachable: false, reason: "no_connected_path",
  });
  const maritime = findMapPath(world, index, { province_id: 1 }, { province_id: 2 }, "maritime");
  assert.deepEqual(maritime.province_chain, [1, 10, 3, 2]);
  assert.deepEqual(maritime.controller_ids, ["A", "B", "C"]);
  const deadEnd = createMapIndex(topology, substrateOf([
    shape(1, [2, 10]), shape(2, [1]), shape(10, [1], null, "sea"),
  ]));
  assert.deepEqual(findMapPath(world, deadEnd, { province_id: 1 }, { province_id: 2 }, "maritime"), {
    reachable: false, reason: "no_connected_path",
  });
  const result = previewMapEdit(world, [{ kind: "bind_transport_link", link_id: "route",
    auto_route: { mode: "maritime", from: { province_id: 1 }, to: { province_id: 2 } } }], index, topology);
  assert.deepEqual(result.diff_summary.passages, [{ link_id: "route", before: { passable: true, blocker: null },
    after: { passable: false, blocker: { reason: "province", province_id: 3 } } }]);
  const effective = mergeMapTopology(topology, result.topology_delta);
  assert.deepEqual(effective.provinces.find(row => row.id === 10), { id: 10, kind: "sea", neighbor_ids: [1, 3] });
  assert.ok(effective.provinces.find(row => row.id === 1).neighbor_ids.includes(10));
  assert.ok(effective.provinces.find(row => row.id === 3).neighbor_ids.includes(10));
  const restored = replayMapPatch(world, result.resolved_patch, effective);
  assert.equal(canonicalizeJson(restored.snapshot), canonicalizeJson(result.snapshot));
  assert.equal(canonicalizeJson(world), opening);
  assert.deepEqual(result.diff_summary.inventory_transfers, []);
});

test("锚点保护、库存迁移、统计区双向引用和合并都保持账表完整", () => {
  const { world, topology, substrate } = mapFixture();
  const index = createMapIndex(topology, substrate);
  assert.throws(() => previewMapEdit(world, [{ kind: "unassign_provinces", selector: selected(1) }], index, topology),
    catches("ERR_MAP_ENTITY_ANCHORED", 0));
  assert.throws(() => previewMapEdit(world, [reassign(1)], index, topology), catches("ERR_MAP_ENTITY_ANCHORED", 0));
  assert.throws(() => previewMapEdit(world, [{ kind: "assign_provinces", selector: selected(10), owner_id: "A",
    market_zone_id: "A-West" }], index, topology), catches("ERR_MAP_WATER_PROVINCE", 0));
  assert.throws(() => previewMapEdit(world, [{ kind: "assign_provinces", selector: { kind: "states", state_ids: [1],
    include_unassigned: true }, max_provinces: 1, owner_id: "A", market_zone_id: "A-West" }], index, topology),
  catches("ERR_MAP_CAP_EXCEEDED", 0));
  assert.throws(() => previewMapEdit(world, [{ kind: "merge_market_zones", source_zone_id: "A-West", target_zone_id: "B" }], index, topology),
    catches("ERR_MAP_ZONE_COUNTRY_MISMATCH", 0));
  const edits = [
    { kind: "upsert_market_zone", market_zone_id: "A-New", country_id: "A", currency: "b", name: "新区", prices: { steel: 1 } },
    { kind: "assign_provinces", selector: selected(4), owner_id: "A", market_zone_id: "A-New" },
    { kind: "upsert_stat_region", stat_region_id: "stats", name: "统计区", evidence_level: "verified", source: "测试依据", selector: selected(1, 4) },
    { kind: "merge_market_zones", source_zone_id: "A-West", target_zone_id: "A-East" },
    { kind: "bind_transport_link", link_id: "route", province_chain: [1, 4, 3, 2], railway_ids: ["main-rail"] },
  ];
  const result = previewMapEdit(world, edits, index, topology);
  const { snapshot, diff_summary } = result;
  assert.deepEqual(snapshot.overlay.stat_regions.stats.province_ids, [1, 4]);
  assert.equal(snapshot.overlay.province_controls[4].stat_region_id, "stats");
  assert.equal(snapshot.market_zones["A-West"], undefined);
  assert.equal(snapshot.actors.carrier.market_zone_id, "A-East");
  assert.equal(snapshot.units.steel.market_zone_id, "A-East");
  assert.equal(snapshot.transport_links.route.from_zone_id, "A-East");
  assert.deepEqual(snapshot.overlay.transport_link_bindings.route.province_chain, [1, 4, 3, 2], "只使用铁路绑定的区段");
  assert.equal(snapshot.actors.carrier.cash, 50);
  assert.equal(diff_summary.inventory_transfers.reduce((sum, row) => sum + row.qty, 0), 6);
  assert.ok(Object.entries(diff_summary.conservation).every(([id, value]) => id === "tick" || value === 0));
  const cleaned = previewMapEdit(snapshot, [{ kind: "delete_stat_region", stat_region_id: "stats" }],
    index, mergeMapTopology(topology, result.topology_delta));
  assert.equal(cleaned.snapshot.overlay.province_controls[4].stat_region_id, null);
});

test("声明重定位与重新绑定后才可撤销原锚点归属", () => {
  const { world, substrate, topology } = mapFixture();
  const index = createMapIndex(topology, substrate);
  const result = previewMapEdit(world, [
    { kind: "assign_provinces", selector: selected(4), owner_id: "A", market_zone_id: "A-West" },
    { kind: "unassign_provinces", selector: selected(1), anchor_guard: "relocate" },
    { kind: "relocate_anchor", entity_type: "node", entity_id: "A-West", province_id: 4 },
    { kind: "bind_transport_link", link_id: "route", province_chain: [4, 3, 2] },
  ], index, topology);
  assert.equal(result.snapshot.nodes["A-West"].province_id, 4);
  assert.equal(result.snapshot.overlay.province_controls[1], undefined);
  assert.deepEqual(result.snapshot.overlay.transport_link_bindings.route.province_chain, [4, 3, 2]);
});
