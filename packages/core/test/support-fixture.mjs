import { newWorld } from "../dist/index.js";
import { actor, zone, node, mandate } from "./fixtures.mjs";
export function opening() {
  const w = newWorld();
  w.market_zones.home = zone("home");
  w.nodes.home = node("home", "home");
  for (const id of ["firm", "union", "press", "other"]) w.actors[id] = actor(id, "home", { cash: id === "firm" ? 120 : 0 });
  w.mandates.position = mandate("position", "firm", "record_support", "firm", { principal_id: "firm" });
  w.support = { positions: [{ ...stance("estimate"), subject: "firm", origin: "opening", month: 0, visibility: "host" }] };
  return w;
}
export const stance = (id, issue = "investment", choice = "support") => ({
  id, issue, beneficiary: "union", stance: choice, evidence: "record/" + id, visibility: "subject", review_month: 2, until_month: 5,
});
export function order(cmd_id, op_type, payload, mandate_id = "position", extras = {}) {
  return { cmd_id, source_ruling_id: cmd_id, source_type: "seat_item", op_type, payload, apply_phase: "pre_stage1",
    quantity_policy: "strict", authority_claim: { seat_id: "delegate", operator_id: "representative", principal_id: "firm",
      actor_id: "firm", mandate_id, target_id: "firm", effective_tick: 1 }, ...extras };
}
export const opts = { economy_version: "dynamic-market-v2", months: 1, start_date: "1936-01-01",
  authority: { host_operator_ids: ["host"], seats: { delegate: { operator_id: "representative", actor_ids: ["firm"] } } } };

export const terms = { recipient: "press", purpose: "print", issue: "investment", currency: "b", until_month: 3, revocable: true };
export function funded() {
  const w = opening();
  w.mandates.fund = mandate("fund", "firm", "political_commitment", "firm", { principal_id: "firm",
    commitment_terms: { ...terms }, params: { maximum: 100 } });
  return w;
}
export const statement = () => order("announce", "RecordSupport", stance("yes"));
export const reserve = (qty = 100) => order("reserve", "ReserveCommitment", {
  ...terms, commitment_id: "print-a", request_id: "reserve-1", position: "yes", qty,
}, "fund");
export const draw = (qty = 60, action = "PayCommitment", id = "first") => order(id, action, {
  commitment_id: "print-a", request_id: id, qty, recipient: "press", purpose: "print", currency: "b",
}, "fund");
