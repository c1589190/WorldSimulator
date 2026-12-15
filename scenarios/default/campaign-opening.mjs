import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { activeAppointment, formationTotals, canonicalizeJson, validateOpening } from "@worldsim/core";
import { createHash } from "node:crypto";
import { readBaseline } from "./baseline.mjs";
import { personOpening } from "./decision-people.mjs";
import { crisis, prepareOpening } from "./trial-opening.mjs";
import evidence from "./evidence.json" with { type: "json" };

// 仅作合成名册编号，不推断史实番号、装备、战斗力或历史位置。
function roster(force) {
  const { actual } = force.formation;
  const service = actual.nodes.service;
  const count = Math.max(1, Math.ceil(service.personnel.value / 1000));
  const total = service.personnel.value;
  service.personnel.value = 0;
  const add = (id, parent_id, echelon, value) => {
    actual.nodes[id] = {
      ...service,
      id,
      parent_id,
      name: "估算" + echelon + " " + id,
      echelon,
      personnel: { ...service.personnel, value, source: "开局人员总账均分，非史实番号" },
    };
  };
  for (let i = 0; i < count; i++) {
    const division = "D" + (1 + Math.floor(i / 12));
    const regiment = "R" + (1 + Math.floor(i / 3));
    if (!actual.nodes[division]) add(division, "service", "师", 0);
    if (!actual.nodes[regiment]) add(regiment, division, "团", 0);
    add("B" + (i + 1), regiment, "营", Math.floor(((i + 1) * total) / count) - Math.floor((i * total) / count));
  }
  for (const row of Object.values(actual.nodes)) {
    row.equipment_coverage = "unknown";
    row.equipment_evidence = null;
  }
  const ideal = structuredClone(actual);
  ideal.document_id = "ideal/" + force.id;
  for (const row of Object.values(ideal.nodes)) {
    row.personnel = { value: null, status: "unknown", source: "缺编制表", confidence: null };
  }
  const import_digest = "sha256:" + createHash("sha256").update(canonicalizeJson({ actual, ideal })).digest("hex");
  force.formation = { actual, ideal, import_digest, personnel_only: true };
  assert.equal(formationTotals(actual).personnel, force.headcount);
}
export async function campaign(countries = Object.keys(evidence.countries)) {
  const opening = personOpening(await readBaseline());
  const { world: w, settings, date } = opening;
  const { province_controls: controls, stat_regions: states } = w.overlay;
  const provinces = new Map(settings.topology.provinces.map((p) => [p.id, p]));
  const covered = new Set(),
    coverage = [];
  for (const cc of countries) {
    const g = w.government.countries[cc];
    const offices = Object.values(g.nodes).filter((n) => n.access && !n.access.representation);
    assert.equal(offices.length, 1);
    const office = offices[0],
      term = activeAppointment(g, office.id, date);
    assert.ok(g.people[term.person].name && term.kind === "incumbent" && office.access.mandate_ids.length);
    office.access.mode = "ai_agent";
    const regions = Object.values(states).filter((r) => r.id.startsWith(cc + "/"));
    const tiles = regions.flatMap((r) => r.province_ids);
    const pop = evidence.countries[cc].population.value;
    let cumulative = 0,
      allocated = 0;
    for (const r of regions) {
      const ids = new Set(r.province_ids);
      const degree = (id) => provinces.get(id).neighbor_ids.filter((n) => ids.has(n)).length;
      r.capital = [...ids].sort((a, b) => degree(b) - degree(a) || a - b)[0];
      r.capital_basis = "估计。州内邻格最多，同数取编号最小。州人口按地块数估算";
      for (const id of ids) {
        assert.equal(controls[id].stat_region_id, r.id);
        assert.equal(controls[id].controller_id, cc);
        assert.ok(!covered.has(id));
        covered.add(id);
      }
      cumulative += ids.size;
      const next = Math.round((pop * cumulative) / tiles.length);
      r.aggregates = { 开局人口估计: { total: next - allocated, exceptions: {} } };
      allocated = next;
    }
    assert.equal(allocated, pop);
    const forces = Object.values(w.military_forces).filter((f) => f.country_id === cc);
    forces.forEach(roster);
    const personnel = forces.reduce((n, f) => n + f.headcount, 0);
    assert.equal(personnel, evidence.countries[cc].defense.personnel.value);
    coverage.push({
      cc,
      tiles: tiles.length,
      capitals: regions.length,
      pop,
      forces: forces.length,
      personnel,
      markets: Object.values(w.market_zones).filter((z) => z.country_id === cc).length,
      office: office.id,
      political: Object.values(g.nodes).filter((n) => n.access?.representation).length,
    });
  }
  if (countries.length === Object.keys(evidence.countries).length)
    assert.equal(covered.size, Object.keys(controls).length);
  validateOpening(w);
  return { opening, coverage };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { opening, coverage } = await campaign(process.argv[3]?.split(","));
  console.table(coverage);
  console.log(await prepareOpening(opening, process.argv[2], [crisis]));
}
