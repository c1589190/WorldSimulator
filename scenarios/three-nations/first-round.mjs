import { canonicalizeJson } from "@worldsim/core";
import { makePilotBundle, pilotAuthority, seatOrder, seats } from "./workflow.mjs";

const war = seats.war;
const finance = seats.finance;
const railway = seats.railway;
const exporter = seats.exporter;
const state = "ORG-A-STATE";
const farmer = "ORG-A4-FARMER";
const steel = "ORG-A1-STEEL";

const plans = [
  { seat: war, id: "cash-war", order: "拨付期初国库余额的 70% 给 A4 农机厂", grant: pilotAuthority.cash,
    op: "TransferMoney", phase: "pre_stage1", payload: world => ({ recipient: farmer, qty: world.actors[state].cash * 0.7 }) },
  { seat: finance, id: "cash-finance", order: "拨付期初国库余额的 50% 给 A1 钢厂", grant: pilotAuthority.cash,
    op: "TransferMoney", phase: "pre_stage1", payload: world => ({ recipient: steel, qty: world.actors[state].cash * 0.5 }) },
  { seat: war, id: "convert", order: "启动 A4 步兵装备转产", grant: "M-A-SWITCH", op: "SwitchRecipe",
    phase: "pre_stage1", payload: () => ({ recipe: "R-INFANTRY-ARMS" }) },
  { seat: war, id: "stock-war", order: "向 A4 农机厂调拨 16 吨航油", grant: pilotAuthority.stock, op: "TransferInventory",
    phase: "stage4_logistics", payload: () => ({ recipient: farmer, good: "fuel", qty: 16 }) },
  { seat: finance, id: "stock-finance", order: "向 A1 钢厂调拨 16 吨航油", grant: pilotAuthority.stock, op: "TransferInventory",
    phase: "stage4_logistics", payload: () => ({ recipient: steel, good: "fuel", qty: 16 }) },
  { seat: railway, id: "ore", order: "向 A1 钢厂发运 22 吨铁矿", grant: pilotAuthority.ore, op: "TransferInventory",
    phase: "stage4_logistics", payload: () => ({ recipient: steel, good: "iron_ore", qty: 22 }) },
  { seat: exporter, id: "fuel", order: "向 A3 发运 12 吨航油", grant: pilotAuthority.fuel, op: "TransferInventory",
    phase: "stage4_logistics", payload: () => ({ recipient: "ORG-A3-MINE", good: "fuel", qty: 12 }) },
  { seat: railway, id: "revoke", order: "本季发车后撤销 B3 往 A1 的铁路通行权", grant: pilotAuthority.revoke,
    op: "SetMandateActive", phase: "post_stage6", payload: () => ({ active: false }) },
];

export const priorities = [war, finance];

export function firstRoundOrder(anchor, seat) {
  const items = plans.filter(plan => plan.seat === seat).map(plan => ({ item_id: plan.id, raw_order: plan.order }));
  if (items.length === 0) throw new Error("试桌席位无效");
  return seatOrder(anchor, seat, items);
}

export function submitFirstRoundExamples(runtime, credentials) {
  for (const [seat, token] of Object.entries(credentials)) {
    const { branch, turn, base_node_hash, round_id } = runtime.getBriefing(token);
    if (turn !== 5) throw new Error("四席示例单用于从 T4 开始的首轮");
    runtime.submit(token, firstRoundOrder({ branch, turn, base_node_hash, round_id }, seat));
  }
}

export function firstRoundBundle(world, input, priority) {
  if (!priorities.includes(priority)) throw new Error("首轮优先级需选 A-war 或 A-finance");
  if (world.tick !== 4 || input.anchor.turn !== 5 || input.submissions.length !== Object.keys(seats).length ||
    input.submissions.some(({ decision }) =>
      canonicalizeJson(firstRoundOrder(input.anchor, decision.seat_id)) !== canonicalizeJson(decision))) {
    throw new Error("冻结收件与四席示例单不一致，请按实际收件裁决");
  }
  const orderedPlans = [...plans];
  if (priority === finance) {
    [orderedPlans[0], orderedPlans[1]] = [orderedPlans[1], orderedPlans[0]];
    [orderedPlans[3], orderedPlans[4]] = [orderedPlans[4], orderedPlans[3]];
  }
  const commands = [];
  const rulings = [];
  for (const plan of orderedPlans) {
    const mandate = world.mandates[plan.grant];
    const competing = plan.grant === pilotAuthority.stock || plan.grant === pilotAuthority.cash;
    const rulingId = "rule/" + plan.id;
    const commandId = "exec/" + plan.id;
    const quantityPolicy = competing && plan.seat !== priority ? "best_effort" : "strict";
    commands.push({
      cmd_id: commandId, source_ruling_id: rulingId, source_type: "seat_item",
      op_type: plan.op, apply_phase: plan.phase, payload: plan.payload(world), quantity_policy: quantityPolicy,
      authority_claim: { seat_id: plan.seat, operator_id: "human/" + plan.seat, principal_id: mandate.principal_id,
        actor_id: mandate.agent_id, mandate_id: plan.grant, target_id: mandate.target_ref, effective_tick: input.anchor.turn },
    });
    rulings.push({
      ruling_id: rulingId, source_type: "seat_item", source_ref: plan.id, source_seat_id: plan.seat,
      outcome: "approved", authority_basis: plan.grant, command_ids: [commandId],
      evidence: competing ? "按主持人选定的优先顺序扣减同一账户，顺位在后时尽力执行" : "冻结原令及当期有效授权",
    });
  }
  return makePilotBundle(input, "review/T5/" + priority, rulings, commands);
}
