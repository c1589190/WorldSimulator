import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const [substrate, legacy] = process.argv.slice(2);
if (!substrate || !legacy) throw new Error("用法 node geography-import.mjs <substrate.json> <旧版 runtime/scenario-1936>");
const read = async file => JSON.parse(await readFile(file, "utf8"));
const bytes = await readFile(substrate);
const map = JSON.parse(bytes);
const provinces = new Map(map.provinces.map(item => [item.id, item]));
const states = new Map(map.states.map(item => [item.id, item.name]));
const assignments = await read(join(legacy, "dsh-research/work-all-countries/commands-all.json"));
const legacyWorld = join(legacy, "germany-ready/case/world");
const metadata = await read(join(legacyWorld, "world.json"));
const snapshot = await read(join(legacyWorld, metadata.checkpoints["de-pl-1936-1"]));
const countryChunks = await Promise.all(snapshot.chunks.country.map(file => read(join(legacyWorld, file))));
const germanProvinces = countryChunks.flat(2).flatMap(chunk =>
  Object.entries(chunk.territories).filter(([, record]) => record.owner?.countryId === "GER").map(([id]) => Number(id)));

const domesticOnly = (country, tile) => {
  const [x, y] = tile.label_point;
  if (country === "GB") return tile.continent === 1 && x < 1400 && y < 1650;
  return country === "US" || tile.continent === 1;
};
function market(country, tile) {
  const [x, y] = tile.label_point;
  if (country === "GB") {
    if (y < 1283 || x < 960) return "GB-NORTH";
    return y < 1440 || (x < 1115 && y < 1508) ? "GB-INDUSTRY" : "GB-SOUTH";
  }
  if (country === "FR") {
    if (y < 1728 && (x > 1450 || y < 1598)) return "FR-INDUSTRY";
    return y < 1800 ? "FR-NORTH" : "FR-SOUTH";
  }
  if (country === "DE") {
    if (x < 1738 && y > 1440) return "DE-WEST";
    return y > 1600 ? "DE-SOUTH" : "DE-NORTH";
  }
  return "US-EAST";
}
const territory = [];
function record(country, id) {
  const tile = provinces.get(id);
  assert.ok(tile, "底板缺少省份 " + id);
  if (tile.kind !== "land") return;
  if (domesticOnly(country, tile)) territory.push({ id, zone: market(country, tile),
    state: tile.state_id, name: states.get(tile.state_id), neighbors: tile.neighbor_ids });
}
for (const row of assignments) {
  const country = { ENG: "GB", USA: "US", FRA: "FR" }[row.assignment?.countryId];
  if (row.op === "setTerritory" && row.field === "owner" && country) {
    for (const id of row.provinceIds) record(country, Number(id));
  }
}
for (const id of germanProvinces) record("DE", id);
territory.sort((a, b) => a.id - b.id);
const imported = new Set(territory.map(tile => tile.id));
assert.equal(imported.size, territory.length, "领土重复");
for (const tile of territory) tile.neighbors = tile.neighbors.filter(id => imported.has(id));
const result = { substrate_id: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
  source: "旧版 WorldSimulator 1936 领土核对，德国来自 de-pl-1936-1；本土筛选及市场区为剧本划分",
  territory };
process.stdout.write(JSON.stringify(result, null, 2) + "\n");
