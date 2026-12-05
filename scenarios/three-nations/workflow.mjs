import { openReviewedFixture } from "../reviewed-fixture.mjs";
import { canonicalStateHash, copyWorld, simulateTurn } from "@worldsim/core";
import { loadThreeNations, threeNationsTurn } from "./scenario.mjs";

export const seats = {
  war: "A-war", finance: "A-finance", railway: "B-railway", exporter: "C-export",
};

export const pilotAuthority = {
  cash: "PILOT-A-BUDGET", stock: "PILOT-A-FUEL-STOCK", ore: "PILOT-B-ORE", revoke: "PILOT-B-PASSAGE", fuel: "PILOT-C-FUEL",
};

const skillVersions = ["gm-turn-adjudication@0.2.0", "gm-economy-audit@0.1.0", "gm-military-operations@0.2.0",
  "gm-politics-diplomacy@0.1.0", "decision-seat-play@0.1.0"];
const deadline = "2036-01-01T12:00:00.000Z";

function seat(seat_id, actor_ids, mandate_ids) {
  return { seat_id, tier: 2, actor_ids, mandate_ids };
}

function scope(seat_id, owned_actor_ids, intel_channels = []) {
  return { seat_id, scope_id: "view/" + seat_id, owned_actor_ids, intel_channels,
    allowed_query_views: ["accounts", "forces", "logistics", "mandates", "intel", "sna", "map", "capacity"] };
}

function openingSettings(world) {
  const stateA = "ORG-A-STATE";
  const stateB = "ORG-B-STATE";
  const stateC = "ORG-C-STATE";
  const grant = (id, principal_id, agent_id, action, target_ref) => {
    world.mandates[id] = { id, principal_id, agent_id, action, target_ref, active: true, starts_at_tick: 5,
      ends_before_tick: null, priority: 20, fee_rate: 0, params: {} };
  };
  grant(pilotAuthority.cash, stateA, stateA, "transfer_money", stateA);
  grant(pilotAuthority.stock, stateA, stateA, "transfer_inventory", stateA);
  grant(pilotAuthority.ore, stateB, "ORG-B3-MINE", "transfer_inventory", "ORG-B3-MINE");
  grant(pilotAuthority.revoke, stateB, stateB, "manage_mandate", "M-PASS-L-B3-A1-XRAIL");
  grant(pilotAuthority.fuel, stateC, "ORG-C2-OIL", "transfer_inventory", "ORG-C2-OIL");
  return {
    spectators_enabled: true,
    seats: [
      seat(seats.war, [stateA, "ORG-A4-FARMER"], [pilotAuthority.cash, pilotAuthority.stock, "M-A-SWITCH"]),
      seat(seats.finance, [stateA], [pilotAuthority.cash, pilotAuthority.stock]),
      seat(seats.railway, ["ORG-B3-MINE", stateB], [pilotAuthority.ore, pilotAuthority.revoke]),
      seat(seats.exporter, ["ORG-C2-OIL"], [pilotAuthority.fuel]),
    ],
    scopes: [
      scope(seats.war, [stateA, "ORG-A4-FARMER"], [
        { channel_id: "ore-passage", target_scope: { kind: "passage", link_id: "L-B3-A1-XRAIL" }, delay_turns: 1,
          noise_model: "exact", source: "跨境铁路通告", confidence: 0.9 },
        { channel_id: "fuel-band", target_scope: { kind: "inventory", actor_id: "ORG-C2-OIL", good_id: "fuel" }, delay_turns: 1,
          noise_model: "bounded_band", band_width: 50, source: "贸易统计", confidence: 0.7 },
      ]),
      scope(seats.finance, [stateA, "ORG-A1-STEEL"]),
      scope(seats.railway, ["ORG-B3-MINE", stateB]),
      scope(seats.exporter, ["ORG-C2-OIL"]),
    ],
  };
}

export function makePilotBundle(input, id, rulings, commands, gm_mode = "llm") {
  return { ...input.anchor, bundle_id: id, rules_version: "three-nations-pilot@0.1.0", loaded_skills: skillVersions,
    gm_mode, frozen_submission_hashes: input.submissions.map(submission => submission.content_hash), rulings, commands };
}

export function seatOrder(anchor, seat_id, items = []) {
  return { ...anchor, seat_id, submission_id: "decision/" + anchor.turn, submission_status: items.length ? "submitted" : "abstained",
    items };
}

export async function preparePilot(runtime) {
  const raw = await loadThreeNations();
  const opening = copyWorld(raw);
  const settings = openingSettings(opening);
  const host = runtime.initialize(settings, opening, "1936-01-01");
  const credentials = Object.fromEntries(settings.seats.map(({ seat_id }) => [seat_id,
    runtime.bindSeat(host, "main", seat_id, "human/" + seat_id, "human").active_session_token]));
  let baseline = raw;
  let head = runtime.worldView(host, "main");
  for (let tick = 1; tick <= 4; tick++) {
    baseline = (await simulateTurn(baseline, threeNationsTurn(baseline))).snapshot;
    const { authority: registers, commands, ...rules } = threeNationsTurn(head.snapshot);
    const round = openReviewedFixture(runtime, host, "main", deadline);
    for (const [id, event] of Object.entries(registers.scenario_events)) runtime.registerScenarioEvent(host, "main", id, event);
    for (const [id, token] of Object.entries(credentials)) runtime.submit(token, seatOrder(round, id));
    runtime.freeze(host, "main");
    const input = runtime.adjudicationInput(host, "main");
    const rulings = commands.map(cmd => ({
      ruling_id: cmd.source_ruling_id, source_type: "scenario_event", source_ref: cmd.source_ruling_id,
      outcome: "approved", authority_basis: "三国基准剧本事件", evidence: "原始基准外部命令",
      command_ids: [cmd.cmd_id],
    }));
    const preview = await runtime.previewTurn(host, makePilotBundle(input, "baseline/" + tick, rulings, commands), rules);
    if (preview.kind !== "valid") throw new Error("三国基准还原失败 " + JSON.stringify(preview));
    head = runtime.commitTurn(host, "main", preview.bundle_digest);
  }
  const normalized = copyWorld(head.snapshot);
  for (const id of Object.values(pilotAuthority)) delete normalized.mandates[id];
  const baselineHash = await canonicalStateHash(baseline);
  if (await canonicalStateHash(normalized) !== baselineHash) throw new Error("试桌经济基点与三国基准不一致");
  return { host, seats: credentials, baseline_hash: baselineHash, node_hash: head.node_hash, deadline };
}
