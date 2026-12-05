import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalizeJson, canonicalStateHash, compareIds } from "../dist/index.js";

function openingSnapshot() {
  return {
    schema_version: 1,
    tick: 4,
    nodes: {},
    market_zones: {},
    transport_links: {
      "rail-1": {
        id: "rail-1", from_zone_id: "zone-a", to_zone_id: "zone-b", carrier_org_id: "carrier",
        customs_org_id: null, phys_capacity: 100, unit_freight_cost: 1, unit_tariff: 0,
        transit_delay: 1, last_flow: {},
        in_transit: [{
          batch_id: "batch-4", carrier_id: "carrier", shipper_id: "exporter", owner_id: "owner",
          consignee_id: "buyer", payer_id: "buyer", good_id: "coal", qty: 8.98,
          origin_zone: "zone-a", target_zone: "zone-b", eta_tick: 5, status: "stranded",
        }],
      },
    },
    commodities: {},
    funds: {},
    recipes: {},
    actors: {},
    units: {},
    projects: {},
    expansion_orders: {},
    school_reservoirs: {},
    military_forces: {},
    mandates: {},
    claims: {},
    overlay: null,
    op_log: [],
    conservation_reports: [],
    sam_snapshots: [],
    sna_unit_logs: [],
    sna_actor_logs: [],
    l1_breakdown_logs: [],
  };
}

test("规范 JSON 按字典序保留字符串键，对 -0 归一化并保留数组次序", () => {
  const value = { z: [-0, "河湾", true], "2": 2, "10": 10, a: { y: 2, x: 1 } };
  assert.equal(canonicalizeJson(value), '{"10":10,"2":2,"a":{"x":1,"y":2},"z":[0,"河湾",true]}');
  assert.deepEqual(["席位-B", "席位-A", "席位-10", "席位-2"].sort(compareIds),
    ["席位-10", "席位-2", "席位-A", "席位-B"]);
});

test("在途货权在规范快照往返后完整保留，重排映射键不改变哈希", async () => {
  const original = openingSnapshot();
  const encoded = canonicalizeJson(original);
  const decoded = JSON.parse(encoded);
  const reordered = Object.fromEntries(Object.entries(decoded).reverse());
  const rail = reordered.transport_links["rail-1"];
  reordered.transport_links["rail-1"] = Object.fromEntries(Object.entries(rail).reverse());
  assert.equal(rail.in_transit[0].owner_id, "owner");
  assert.equal(rail.in_transit[0].status, "stranded");
  assert.equal(canonicalizeJson(reordered), encoded);
  const expected = "sha256:" + createHash("sha256").update(encoded).digest("hex");
  assert.equal(await canonicalStateHash(original), expected);
  assert.equal(await canonicalStateHash(reordered), expected);
  rail.in_transit[0].qty = 0;
  assert.notEqual(await canonicalStateHash(decoded), expected);
});

test("拒绝 JSON 无法无损表达的数值和对象", () => {
  for (const value of [NaN, Infinity, undefined, new Map(), new Date(), [,,], { get cash() { return 3; } }]) {
    assert.throws(() => canonicalizeJson({ accounts: value }), { name: "TypeError", message: /accounts/ });
  }
  const cycle = {};
  cycle.self = cycle;
  assert.throws(() => canonicalizeJson(cycle), /循环引用/);
});
