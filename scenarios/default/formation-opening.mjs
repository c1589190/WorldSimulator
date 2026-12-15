import { createHash } from "node:crypto";
import { canonicalizeJson } from "@worldsim/core";

// 总量沿用证据表。区级摊分和直属分组均为游戏假设，不改动原征集地人口和家庭账户。
export function openFormations(world, country, zones, mandates) {
  const original = world.military_forces[country.id + "/service"];
  let remaining = original.headcount;
  const source = "1936 剧本按人口份额估算。物资只统计已登记通用库存，未推算历史装备。";
  for (const [i, zone] of zones.entries()) {
    const id = i ? original.id + "/" + zone.id : original.id;
    const headcount = i === zones.length - 1 ? remaining : Math.round(original.headcount * zone.people);
    remaining -= headcount;
    const name = zone.name + " · 区域编组";
    const row = (key, label, value) => ({
      id: key,
      parent_id: key === "root" ? null : "root",
      name: label,
      type: "personnel",
      echelon: null,
      personnel: { value, status: "estimated", source, confidence: null },
      equipment_coverage: "complete",
      equipment_evidence: { source, date: "1936-01-01", confidence: null },
      equipment: [],
    });
    const staff = Math.floor(headcount / 10);
    const actual = {
      document_id: "opening/" + id,
      date: "1936-01-01",
      root_id: "root",
      nodes: {
        root: row("root", name, 0),
        staff: row("staff", "直属人员", staff),
        service: row("service", "所属人员", headcount - staff),
      },
    };
    const import_digest =
      "sha256:" +
      createHash("sha256")
        .update(canonicalizeJson({ actual, ideal: null }))
        .digest("hex");
    world.military_forces[id] = {
      ...original,
      id,
      name,
      headcount,
      province_id: zone.anchor,
      formation: { actual, ideal: null, import_digest },
    };
    const grant = "service/move/" + id;
    world.mandates[grant] = {
      id: grant,
      principal_id: original.owner_org_id,
      agent_id: original.owner_org_id,
      target_ref: id,
      action: "move_force",
      active: true,
      starts_at_tick: 0,
      ends_before_tick: null,
      priority: 10,
      fee_rate: 0,
      params: {},
    };
    mandates.push(grant);
  }
}
