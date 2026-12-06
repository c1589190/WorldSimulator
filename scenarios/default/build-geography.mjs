import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const write = process.argv.includes("--write");

const substrate = JSON.parse(readFileSync(join(root, "local_maps/compiled/europe/substrate.json"), "utf8"));
const currentGeo = JSON.parse(readFileSync(join(here, "geography.json"), "utf8"));

const provincesById = new Map(substrate.provinces.map(p => [p.id, p]));
const statesById = new Map(substrate.states.map(s => [s.id, s]));
const regionsById = new Map(substrate.strategic_regions.map(r => [r.id, r]));

// Preserve all existing 7-country province assignments verbatim.
const assigned = new Map();
for (const tile of currentGeo.territory) {
  if (!assigned.has(tile.id) && !["IT", "SU", "PL", "CS", "ES", "AT", "HU", "RO", "SE"].includes(tile.zone.slice(0, 2))) {
    assigned.set(tile.id, tile.zone);
  }
}
const preservedCount = assigned.size;

const zoneRules = [
  // Italy (IT)
  { zone: "IT-NORTH", regions: [16] },
  { zone: "IT-CENTRAL", regions: [25, 19] },
  { zone: "IT-SOUTH", regions: [17, 18] },
  // USSR (SU: European USSR + Transcaucasia)
  {
    zone: "SU-CENTER",
    regions: [
      29, 108, 109, 110, 111, 113, 114, 115,
      130, 131, 132, 133, 134, 135, 136,
      140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155,
      212, 213, 214, 215, 216, 217, 218,
    ],
  },
  { zone: "SU-UKRAINE", regions: [78, 79, 97, 98, 99, 100, 101, 106, 107] },
  { zone: "SU-DONBAS", regions: [104, 105, 137, 138, 139] },
  {
    zone: "SU-CAUCASUS",
    regions: [63, 129],
    partial: [{ region: 47, excludeStates: new Set([933, 1001, 971, 2256, 953, 925]) }],
  },
  // Poland (PL)
  {
    zone: "PL-CENTRAL",
    regions: [10, 42, 43, 44, 96],
    partial: [{ region: 95, includeStates: new Set([267, 546, 2341, 264, 1979]) }],
  },
  {
    zone: "PL-SOUTH",
    regions: [41, 94],
    partial: [{ region: 11, includeStates: new Set([481, 467, 2329, 2262, 509, 1119, 2932, 1975]) }],
  },
  // Czechoslovakia (CS)
  { zone: "CS-BOHEMIA", regions: [8] },
  { zone: "CS-SLOVAKIA", regions: [21] },
  // Spain (ES)
  { zone: "ES-CENTRAL", regions: [81, 84, 85, 86] },
  {
    zone: "ES-NORTH",
    regions: [82, 83],
    partial: [{ region: 80, excludeStates: new Set([1619]) }],
  },
  // Austria (AT), Hungary (HU), Romania (RO), Sweden (SE)
  { zone: "AT-DANUBE", regions: [7] },
  { zone: "HU-DANUBE", regions: [52] },
  { zone: "RO-SOUTH", regions: [14, 15] },
  { zone: "RO-TRANSYLVANIA", regions: [12] },
  { zone: "SE-SOUTH", regions: [123, 124] },
  { zone: "SE-NORTH", regions: [119] },
];

for (const rule of zoneRules) {
  for (const regId of rule.regions) {
    const reg = regionsById.get(regId);
    assert.ok(reg, `未知战略区 ${regId}`);
    for (const pid of reg.province_ids) {
      const p = provincesById.get(pid);
      if (!p || p.kind !== "land" || assigned.has(pid)) continue;
      assigned.set(pid, rule.zone);
    }
  }
  for (const part of rule.partial ?? []) {
    const reg = regionsById.get(part.region);
    assert.ok(reg, `未知局部战略区 ${part.region}`);
    for (const pid of reg.province_ids) {
      const p = provincesById.get(pid);
      if (!p || p.kind !== "land" || assigned.has(pid)) continue;
      if (part.includeStates && !part.includeStates.has(p.state_id)) continue;
      if (part.excludeStates && part.excludeStates.has(p.state_id)) continue;
      assigned.set(pid, rule.zone);
    }
  }
}

const requiredAnchors = {
  "IT-NORTH": [14270, 20022],
  "IT-CENTRAL": [20009],
  "IT-SOUTH": [20008],
  "SU-CENTER": [18646, 9985],
  "SU-UKRAINE": [2025],
  "SU-DONBAS": [1709],
  "SU-CAUCASUS": [18947],
  "PL-CENTRAL": [11800, 10920],
  "PL-SOUTH": [5322],
  "CS-BOHEMIA": [20056],
  "CS-SLOVAKIA": [20070],
  "ES-CENTRAL": [15120],
  "ES-NORTH": [14960],
  "AT-DANUBE": [20848],
  "HU-DANUBE": [18280],
  "RO-SOUTH": [5837, 14572],
  "RO-TRANSYLVANIA": [5349],
  "SE-SOUTH": [19542, 19531],
  "SE-NORTH": [78],
};

for (const [zone, ids] of Object.entries(requiredAnchors)) {
  for (const id of ids) {
    assert.equal(assigned.get(id), zone, `锚点 ${id} 应归属 ${zone}，实际为 ${assigned.get(id)}`);
  }
}

const includedIds = new Set(assigned.keys());
const territory = [...assigned.entries()]
  .sort((a, b) => a[0] - b[0])
  .map(([id, zone]) => {
    const p = provincesById.get(id);
    assert.ok(p && p.kind === "land", `省份 ${id} 非陆地省份`);
    const state = statesById.get(p.state_id);
    const neighbors = (p.neighbor_ids ?? []).filter(nid => includedIds.has(nid)).sort((a, b) => a - b);
    return {
      id,
      zone,
      state: p.state_id,
      name: state?.name ?? `State ${p.state_id}`,
      neighbors,
    };
  });

const coveredCountries = ["GB", "US", "FR", "DE", "BE", "NL", "LU", "IT", "SU", "PL", "CS", "ES", "AT", "HU", "RO", "SE"];
const byCountry = Object.fromEntries(coveredCountries.map(c => [c, 0]));
for (const tile of territory) {
  const c = tile.zone.slice(0, 2);
  byCountry[c] = (byCountry[c] ?? 0) + 1;
}

const output = {
  substrate_id: currentGeo.substrate_id,
  source: "1936 欧洲十六国本土及核心区领土底册（保留原 7 国 3,013 省并扩展 意/苏/波/捷/西/奥/匈/罗/瑞 9 国，按欧洲底板重算邻接关系）",
  map_land_provinces_total: currentGeo.map_land_provinces_total,
  covered_countries: coveredCountries,
  territory,
};

if (write) {
  writeFileSync(join(here, "geography.json"), JSON.stringify(output, null, 2) + "\n", "utf8");
}

console.log(JSON.stringify({
  wrote: write,
  preserved_original: preservedCount,
  total_provinces: territory.length,
  countries: byCountry,
}, null, 2));
