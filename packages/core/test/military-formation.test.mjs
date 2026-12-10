import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalizeJson, formationTotals, importMilitaryFormation, newWorld, simulateTurn } from "../dist/index.js";
import { actor, commodity, mandate, node, pop, zone } from "./fixtures.mjs";

const known = value => ({ value, status: "known", source: "fixture:returns", confidence: 1 });
const kit = qty => ({ itemId: "field-kit", quantity: known(qty) });
const inventory = (...items) => ({ coverage: "complete", items, evidence: { status: "known", source: "fixture:store" } });

function opening() {
  const world = newWorld();
  world.market_zones.A = zone("A");
  world.nodes.A = node("A", "A");
  world.commodities.kit = commodity("kit");
  world.actors.office = actor("office", "A", { inventory: { kit: 4 } });
  world.actors.cohort = pop("cohort", "A", { T0: 16 });
  world.actors.cohort.alloc_military.T0 = 6;
  world.actors.cohort.alloc_idle_domestic.T0 = 10;
  world.military_forces.unit = {
    id: "unit", name: "编制用例", country_id: "A", owner_org_id: "office", branch: "land", pop_id: "cohort",
    skill_tier: "T0", headcount: 6, equipment_stock: { kit: 3 }, province_id: null,
  };
  return world;
}

function document() {
  return {
    format: "orbat-native-v1", documentId: "fixture-actual", date: "1936-01-01", role: "actual",
    root: { nodeId: "root", name: "机关", personnel: known(2), equipment: inventory(kit(1)),
      children: [
        { nodeId: "zero", name: "撤编分队", personnel: known(0), equipment: inventory(kit(0)) },
        { nodeId: "team", name: "分队", personnel: known(4), equipment: inventory(kit(2)) },
      ] },
  };
}

const optionsFor = actual => ({ force_id: "unit", actual, equipment_map: { "field-kit": "kit" } });

test("原生编制导入以直属库存和人数对账，已挂接文档可幂等重试", async () => {
  const world = opening();
  const actual = document();
  const ideal = { format: "orbat-native-v1", documentId: "fixture-ideal", role: "ideal",
    root: { nodeId: "root", name: "模板", personnel: { status: "unknown" } } };
  const savedWorld = canonicalizeJson(world);
  const savedDocument = canonicalizeJson(actual);
  const options = { ...optionsFor(actual), ideal };
  const result = await importMilitaryFormation(world, options);
  assert.equal(result.status, "imported");
  assert.deepEqual(result.issues.map(({ document_id, code }) => [document_id, code]), [
    ["fixture-ideal", "unknown_quantity"], ["fixture-ideal", "incomplete_inventory"],
  ]);
  const force = result.snapshot.military_forces.unit;
  assert.equal(force.formation.actual.nodes.root.personnel.value, 2);
  assert.equal(force.formation.actual.nodes.zero.personnel.value, 0);
  assert.equal(force.formation.ideal.nodes.root.personnel.value, null);
  assert.equal(formationTotals(force.formation.actual).personnel, 6);
  assert.equal(formationTotals(force.formation.actual, "team").personnel, 4);
  assert.deepEqual(force.equipment_stock, { kit: 3 });
  assert.deepEqual(result.snapshot.actors.office.inventory, { kit: 4 });
  assert.equal(canonicalizeJson(actual), savedDocument);
  assert.equal(canonicalizeJson(world), savedWorld);
  const repeat = await importMilitaryFormation(result.snapshot, options);
  assert.equal(repeat.status, "unchanged");
  assert.deepEqual(repeat.snapshot, result.snapshot);

  const other = { ...force, id: "other" };
  delete other.formation;
  result.snapshot.military_forces.other = other;
  result.snapshot.actors.cohort.alloc_military.T0 = 12;
  const duplicate = await importMilitaryFormation(result.snapshot, { ...options, force_id: "other" });
  assert.equal(duplicate.status, "blocked");
  assert.ok(duplicate.issues.some(issue => issue.code === "duplicate_attachment"));
});

test("旧版缺报照实报告，账差、未知实数、重复节点和环阻断挂接", async () => {
  const world = opening();
  const actual = document();
  actual.root.children[1].personnel = { status: "legacy-ambiguous", value: null, source: "fixture:ambiguous" };
  actual.root.children[1].equipment.items[0].itemId = "unmapped";
  actual.root.extensions = { reservedData: { version: 1, data: {} } };
  const blocked = await importMilitaryFormation(world, optionsFor(actual));
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.issues.map(issue => issue.code).sort(), [
    "equipment_mismatch", "personnel_mismatch", "unknown_quantity", "unmapped_equipment", "unmapped_field",
  ]);
  assert.equal(world.military_forces.unit.formation, undefined);
  world.actors.cohort.alloc_military.T0 = 5;
  const badLedger = await importMilitaryFormation(world, optionsFor(document()));
  assert.equal(badLedger.status, "blocked");
  assert.deepEqual(badLedger.issues.map(issue => issue.code), ["personnel_ledger_mismatch"]);

  const cyclic = document();
  cyclic.root.children.push(cyclic.root);
  await assert.rejects(importMilitaryFormation(world, optionsFor(cyclic)), /重复挂载或形成循环/);
  const repeated = document();
  repeated.root.children.push({ ...repeated.root.children[0] });
  await assert.rejects(importMilitaryFormation(world, optionsFor(repeated)), /重复挂载或形成循环/);
});

test("已导入编制沿现行退役入口同步更新，后续回合校验人数和库存账", async () => {
  const world = opening();
  world.mandates.demob = mandate("demob", "unit", "demobilize", "office", { principal_id: "office" });
  const options = optionsFor(document());
  const imported = await importMilitaryFormation(world, options);
  assert.equal(imported.status, "imported");
  const advance = await simulateTurn(imported.snapshot, {
    authority: { seats: {}, host_operator_ids: ["gm"] },
    commands: [{ cmd_id: "demob", source_ruling_id: "test", source_type: "gm_override", op_type: "Demobilize",
      apply_phase: "pre_stage1", quantity_policy: "strict", payload: { qty: 3 },
      authority_claim: { seat_id: null, operator_id: "gm", principal_id: "office", actor_id: "office",
        mandate_id: "demob", target_id: "unit", effective_tick: 1 } }],
  });
  const force = advance.snapshot.military_forces.unit;
  assert.equal(force.headcount, 3);
  assert.equal(formationTotals(force.formation.actual).personnel, 3);
  assert.equal(advance.snapshot.actors.cohort.alloc_military.T0, 3);
  assert.equal(advance.conservation.flow_err, 0);
  assert.equal((await importMilitaryFormation(advance.snapshot, options)).status, "unchanged");
  await simulateTurn(advance.snapshot);
  const broken = structuredClone(advance.snapshot);
  broken.military_forces.unit.headcount = 4;
  await assert.rejects(simulateTurn(broken), /编制明细与汇总账不符/);
});
