import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileHoi4Map } from "../dist/index.js";

const fixture = fileURLToPath(new URL("./fixtures/mini", import.meta.url));

function copyFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "worldsim-map-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(fixture, root, { recursive: true });
  return root;
}

test("导入完整夹具、保留特殊邻接和本地化，并输出不可变底板", () => {
  const { substrate, report } = compileHoi4Map(fixture);
  assert.equal(report.provinces, 24);
  assert.equal(report.states, 6);
  assert.equal(report.strategic_regions, 2);
  assert.equal(report.railways, 3);
  assert.equal(report.supply_nodes, 3);
  assert.equal(substrate.special_adjacencies[0].through, 21);
  assert.equal(substrate.provinces[7].name, "河口");
  assert.deepEqual(substrate.provinces[7].heightmap_range, [140, 140]);
  assert.equal(substrate.provinces[7].state_id, 3);
  assert.equal(substrate.provinces[7].strategic_region_id, 1);
  assert.ok(Object.isFrozen(substrate.provinces[7].rings[0]));
  assert.ok(!JSON.stringify(substrate).includes("owner"));
  assert.deepEqual(compileHoi4Map(fixture).substrate, substrate);
});

test("共用弧段保留每个省的面积、湖泊孔洞及不连通的组成部分", () => {
  const { substrate } = compileHoi4Map(fixture);
  const usage = new Map();
  for (const province of substrate.provinces) {
    let doubleArea = 0;
    const ringAreas = [];
    for (const ring of province.rings) {
      const points = [];
      for (const ref of ring) {
        const arc = substrate.arcs[Math.abs(ref) - 1];
        const signs = usage.get(Math.abs(ref)) ?? [];
        signs.push(Math.sign(ref));
        usage.set(Math.abs(ref), signs);
        const arcPoints = [];
        for (let i = 0; i < arc.length; i += 2) arcPoints.push([arc[i], arc[i + 1]]);
        if (ref < 0) arcPoints.reverse();
        if (points.length) assert.deepEqual(points.at(-1), arcPoints[0]);
        points.push(...arcPoints);
      }
      assert.deepEqual(points[0], points.at(-1));
      let ringArea = 0;
      for (let i = 1; i < points.length; i++) {
        const [x1, y1] = points[i - 1];
        const [x2, y2] = points[i];
        ringArea += x1 * y2 - x2 * y1;
      }
      doubleArea += ringArea;
      ringAreas.push(ringArea);
    }
    assert.equal(doubleArea, 2 * province.pixel_area);
    if (province.id === 16) assert.ok(ringAreas.some(area => area < 0));
    if (province.id === 24) assert.ok(ringAreas.filter(area => area > 0).length >= 2);
  }
  assert.ok([...usage.values()].some(signs => signs.length === 2));
  assert.ok([...usage.values()].every(signs => signs.length === 1 || signs[0] === -signs[1]));
});

for (const [name, file, contents, diagnostic] of [
  ["铁路穿海", "railways.txt", "1 2 13 19\n", /railways\.txt:1.*非陆地.*19/],
  ["铁路省号悬空", "railways.txt", "1 2 13 999\n", /railways\.txt:1.*不存在.*999/],
  ["铁路路径断裂", "railways.txt", "1 2 1 18\n", /railways\.txt:1.*不连续.*1 → 18/],
  ["特殊邻接阻塞省悬空", "adjacencies.csv", "13;18;sea;999\n", /adjacencies\.csv:1.*999/],
  ["补给节点悬空", "supply_nodes.txt", "1 999\n", /supply_nodes\.txt:1.*陆地/],
]) {
  test(`硬校验拦截${name}`, t => {
    const root = copyFixture(t);
    writeFileSync(join(root, "map", file), contents);
    assert.throws(() => compileHoi4Map(root), diagnostic);
  });
}

test("硬校验定位位图中的未定义颜色", t => {
  const root = copyFixture(t);
  const path = join(root, "map/provinces.bmp");
  const bitmap = readFileSync(path);
  const offset = bitmap.readUInt32LE(10);
  bitmap.fill(255, offset, offset + 3);
  writeFileSync(path, bitmap);
  assert.throws(() => compileHoi4Map(root), /\(0, 119\).*#ffffff/);
});
