import { readFile } from "node:fs/promises";

const opening = new URL("./opening.json", import.meta.url);
const blockade = ["M-PASS-L-B3-A1-XRAIL", "M-PASS-L-B1-A1-XRAIL", "M-PASS-L-C2-A3-XSEA", "M-PASS-L-C1-A2-XSEA"];
const disaster = ["NODE-B2", "NODE-B4"];

export async function loadThreeNations() {
  return JSON.parse(await readFile(opening, "utf8"));
}

export function threeNationsTurn(world, { release = true, revokePassage = true, adaptive = true, shocks = true } = {}) {
  const tick = world.tick + 1;
  const commands = [];
  const scenarioEvents = {};
  const author = "scenario/three-nations";
  function event(label, op, target, payload, options = {}) {
    const ref = `THREE/${tick}/${label}`;
    const grant = options.mandate ? world.mandates[options.mandate] : null;
    if (options.mandate && !grant) throw new Error(`剧本事件缺少授权 ${options.mandate}`);
    const principal = grant?.principal_id ?? author;
    const actor = grant?.agent_id ?? author;
    const stage = options.stage ?? "pre_stage1";
    scenarioEvents[ref] = {
      actor_id: actor, operator_id: author, principal_id: principal, op_type: op,
      target_id: target, effective_tick: tick, payload,
    };
    commands.push({
      cmd_id: ref, source_ruling_id: ref, source_type: "scenario_event", apply_phase: stage,
      quantity_policy: options.quantity ?? "strict", op_type: op, payload,
      authority_claim: {
        seat_id: null, operator_id: author, principal_id: principal, actor_id: actor,
        mandate_id: grant?.id ?? null, target_id: target, effective_tick: tick,
      },
    });
  }

  if (shocks && (tick === 3 || tick === 4)) {
    for (const node of disaster) event(`climate/${node}`, "AdjustClimate", node,
      { climate_factor: tick === 3 ? 0.22 : 1 });
  }
  if (shocks && tick === 3 && release) {
    event("reserve/B1", "ReleaseReserve", "ORG-B-STATE",
      { recipient: "ORG-B-STATE", good: "grain", qty: 65 }, { mandate: "M-B1-RESERVE-REL", quantity: "best_effort" });
    event("reserve/B4", "ReleaseReserve", "ORG-B-STATE",
      { recipient: "ORG-B4-GRANARY", good: "grain", qty: 45 },
      { mandate: "M-B1-RESERVE-REL", quantity: "best_effort", stage: "stage4_logistics" });
  }
  if (shocks && tick === 4 && !world.claims["CLM-B2-FIX-RENT"].active) {
    const tenant = world.actors["POP-B2-TENANT-FIX"];
    const total = tenant.youth + tenant.elderly_disabled + Object.values(tenant.working_age_by_tier).reduce((sum, qty) => sum + qty, 0);
    if (total > 0) {
      event("split/B2", "SplitPop", tenant.id, { child_id: "POP-B2-DISPOSSESSED", qty: total / 2 }, { quantity: "best_effort" });
      const eligible = tenant.elderly_disabled + tenant.youth + Object.values(tenant.alloc_idle_domestic).reduce((sum, qty) => sum + qty, 0);
      if (eligible > 0) event("hiring/B2", "SetLaborBinding", "U-B2-EST", {
        id: "post-lease/B2", pop_id: "POP-B2-DISPOSSESSED", skill_tier: "T0",
        requested_workers: 8, priority: 2, wage_per_hour: 0.2, is_guaranteed: false,
      });
    }
  }
  if (shocks && revokePassage && (tick === 5 || tick === 9)) {
    for (const mandate of blockade) event(`passage/${mandate}`, "SetMandateActive", mandate, { active: tick === 9 });
  }
  if (shocks && tick === 7) {
    event("retool/A4", "SwitchRecipe", "U-A4-MECH", { recipe: "R-INFANTRY-ARMS" }, { mandate: "M-A-SWITCH", quantity: "best_effort" });
    for (const candidate of Object.values(world.actors).sort((a, b) => a.id < b.id ? -1 : 1)) {
      if (candidate.actor_type === "pop" && candidate.country_id === "A") {
        event(`participation/${candidate.id}`, "SetParticipation", candidate.id, { rate: 0.94 });
      }
    }
    for (const [country, tier, branch, qty] of [
      ["A", "T0", "infantry", 40], ["A", "T1", "infantry", 20], ["A", "T2", "airforce", 8], ["B", "T0", "infantry", 40],
    ]) {
      event(`recruit/${country}/${tier}`, "Recruit", country, { owner: `ORG-${country}-STATE`, branch, tier, qty },
        { mandate: `M-${country}-CONSCRIPT`, quantity: "best_effort" });
    }
  }
  if (shocks && tick === 9) {
    const forces = Object.values(world.military_forces).sort((a, b) => a.id < b.id ? -1 : 1);
    for (const [country, killed, disabled, pension] of [["A", 6, 4, 0.35], ["B", 9, 5, 0.25]]) {
      const target = forces.find(force => force.country_id === country && force.headcount > 5);
      if (target) event(`casualties/${country}`, "RecordCasualties", target.id,
        { killed, disabled, pension_per_disabled: pension }, { stage: "post_stage6", quantity: "best_effort" });
    }
  }

  let policies;
  if (adaptive) {
    const reserves = ["M-A1-RESERVE-REL", "M-B1-RESERVE-REL"].map(mandate_id => ({
      mandate_id, good_id: "grain", share: 0.30, maximum_release: 35, trigger_satisfaction: 0.78, trigger_price_ratio: 2.2,
    }));
    const expansion = Object.values(world.mandates).filter(mandate => mandate.id.startsWith("M-CAPEX-")).flatMap(mandate => {
      const unit = world.units[mandate.target_ref];
      const id = unit?.bound_fund_ids[0];
      if (!id) return [];
      return [{
        mandate_id: mandate.id, fund_id: id, payout_actor_id: `ORG-${unit.country_id}-STATE`,
        material_per_capacity: { steel: 1.5, machinery_parts: 0.8 }, cash_per_capacity: 4, build_ticks: 2,
        minimum_utilization: 0.92, maximum_inventory_cycles: 1.5, minimum_margin_ratio: 0.25,
        growth_fraction: 0.08, maximum_capacity: 2,
      }];
    });
    policies = { reserves, expansion, distress_credit: true };
  }
  return {
    commands, authority: { seats: {}, scenario_events: scenarioEvents }, demographics: true,
    ...(policies ? { policies } : {}),
  };
}
