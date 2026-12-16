import { DependencyError, dependencyOrder, type CanonicalWorldSnapshot, type Id } from "@worldsim/core";
import type { CampaignSettings, DecisionSubmission, QueryView, WorkbenchMeasurements } from "./contracts.js";
import { classificationSchema } from "./decision-intent.js";
import { decisionCommandSchema } from "./decision-preflight.js";
import { RuntimeError } from "./visibility.js";

const views: readonly QueryView[] = [
  "accounts",
  "forces",
  "logistics",
  "mandates",
  "intel",
  "sna",
  "map",
  "capacity",
];
const idPattern = /^[^\s\u0000-\u001f]{1,160}$/u;

function requireId(id: unknown): asserts id is Id {
  if (typeof id !== "string" || !idPattern.test(id)) throw new RuntimeError("ERR_INVALID_INPUT");
}

function uniqueIds(ids: readonly unknown[]): void {
  for (const id of ids) requireId(id);
  if (new Set(ids).size !== ids.length) throw new RuntimeError("ERR_INVALID_INPUT");
}

function validateMeasurements(measurements?: WorkbenchMeasurements) {
  if (measurements === undefined) return;
  if (!measurements || typeof measurements !== "object" || Array.isArray(measurements))
    throw new RuntimeError("ERR_INVALID_INPUT");
  const { good_units, account_currency, transport_load_unit } = measurements;
  if (good_units !== undefined && (!good_units || typeof good_units !== "object" || Array.isArray(good_units))) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  for (const unit of [account_currency, transport_load_unit, ...Object.values(good_units ?? {})]) {
    if (unit === undefined) continue;
    if (typeof unit !== "string" || !unit.trim() || unit.length > 60) throw new RuntimeError("ERR_INVALID_INPUT");
  }
}

function validateSettings(settings: CampaignSettings, world: CanonicalWorldSnapshot): void {
  if (settings.identity_policy !== undefined && settings.identity_policy !== "person")
    throw new RuntimeError("ERR_INVALID_INPUT");
  validateMeasurements(settings.measurements);
  if (settings.economy_rules_version !== undefined) {
    requireId(settings.economy_rules_version);
    if (
      (settings.economy_rules_version === "fixed-v1" && (settings.months_per_turn ?? 3) !== 3) ||
      (world.economy_month !== undefined && settings.economy_rules_version !== "dynamic-market-v2")
    ) {
      throw new RuntimeError("ERR_INVALID_INPUT", "经济规则与月度经济设置冲突");
    }
  }
  if (settings.months_per_turn !== undefined && ![1, 2, 3].includes(settings.months_per_turn)) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  uniqueIds(settings.seats.map((seat) => seat.seat_id));
  uniqueIds(settings.scopes.map((scope) => scope.scope_id));
  uniqueIds(settings.scopes.map((scope) => scope.seat_id));
  if (typeof settings.spectators_enabled !== "boolean" || settings.seats.length !== settings.scopes.length) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  for (const seat of settings.seats) {
    uniqueIds(seat.actor_ids);
    uniqueIds(seat.mandate_ids);
    if (
      ![0, 1, 2].includes(seat.tier) ||
      (seat.offline_behavior !== undefined && !["hold", "caretaker", "defer"].includes(seat.offline_behavior))
    )
      throw new RuntimeError("ERR_INVALID_INPUT");
    for (const actor of seat.actor_ids) {
      if (!Object.hasOwn(world.actors, actor)) throw new RuntimeError("ERR_INVALID_INPUT");
    }
    for (const id of seat.mandate_ids) {
      if (!Object.hasOwn(world.mandates, id) || !seat.actor_ids.includes(world.mandates[id]!.agent_id)) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
    }
    const scope = settings.scopes.find((item) => item.seat_id === seat.seat_id);
    if (!scope) throw new RuntimeError("ERR_INVALID_INPUT");
    uniqueIds(scope.owned_actor_ids);
    uniqueIds(scope.intel_channels.map((channel) => channel.channel_id));
    uniqueIds(scope.allowed_query_views);
    if (
      scope.allowed_query_views.some((view) => !views.includes(view)) ||
      scope.owned_actor_ids.some((id) => !Object.hasOwn(world.actors, id)) ||
      scope.visible_province_ids?.some((id) => !Number.isSafeInteger(id) || id < 0)
    )
      throw new RuntimeError("ERR_INVALID_INPUT");
    for (const channel of scope.intel_channels) {
      if (
        !Number.isSafeInteger(channel.delay_turns) ||
        channel.delay_turns < 0 ||
        !channel.source.trim() ||
        !Number.isFinite(channel.confidence) ||
        channel.confidence < 0 ||
        channel.confidence > 1 ||
        !["exact", "bounded_band", "qualitative"].includes(channel.noise_model) ||
        (channel.noise_model === "bounded_band" &&
          (channel.target_scope.kind === "passage" ||
            !Number.isFinite(channel.band_width) ||
            channel.band_width! <= 0))
      )
        throw new RuntimeError("ERR_INVALID_INPUT");
      const target = channel.target_scope;
      if (target.kind === "inventory") {
        if (!Object.hasOwn(world.actors, target.actor_id) || !Object.hasOwn(world.commodities, target.good_id)) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
      } else if (
        !Object.hasOwn(world.transport_links, target.link_id) ||
        (target.kind !== "passage" &&
          (target.kind !== "traffic" || !Object.hasOwn(world.commodities, target.good_id)))
      ) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
    }
  }
}

function validateDecision(decision: DecisionSubmission): void {
  if (!decision || typeof decision !== "object") throw new RuntimeError("ERR_INVALID_INPUT");
  requireId(decision.seat_id);
  requireId(decision.submission_id);
  requireId(decision.branch);
  if (
    !Array.isArray(decision.items) ||
    decision.items.length > 200 ||
    !Number.isSafeInteger(decision.turn) ||
    typeof decision.base_node_hash !== "string" ||
    (decision.submission_status !== "submitted" && decision.submission_status !== "abstained") ||
    (decision.submission_status === "abstained") !== (decision.items.length === 0) ||
    (decision.rationale !== undefined &&
      (typeof decision.rationale !== "string" || decision.rationale.length > 8000)) ||
    Object.keys(decision).some(
      (key) =>
        ![
          "seat_id",
          "submission_id",
          "branch",
          "turn",
          "base_node_hash",
          "submission_status",
          "items",
          "rationale",
          "model_source",
          "round_id",
          "political_identity",
        ].includes(key),
    )
  )
    throw new RuntimeError("ERR_INVALID_INPUT");
  const model = decision.model_source;
  if (model !== undefined) {
    if (
      !model ||
      typeof model !== "object" ||
      Object.keys(model).some(
        (key) =>
          ![
            "requested_model",
            "reported_model",
            "request_id",
            "message_ids",
            "memory_version",
            "prompt_version",
            "skill_uses",
          ].includes(key),
      )
    ) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    requireId(model.requested_model);
    if (model.reported_model !== undefined) requireId(model.reported_model);
    if (model.request_id !== undefined) requireId(model.request_id);
    if (model.message_ids !== undefined) uniqueIds(model.message_ids);
    if (model.memory_version !== undefined) requireId(model.memory_version);
    if (model.prompt_version !== undefined) requireId(model.prompt_version);
  }
  uniqueIds(decision.items.map((item) => item?.item_id));
  for (const item of decision.items) {
    if (
      (item.references !== undefined && (!Array.isArray(item.references) || item.references.length > 20 ||
        new Set(item.references).size !== item.references.length || item.references.some((ref: unknown) => typeof ref !== 'string' || !idPattern.test(ref)))) ||
      typeof item.raw_order !== "string" ||
      !item.raw_order.trim() ||
      item.raw_order.length > 8000 ||
      (item.mode_hint !== undefined && !["strict", "best_effort"].includes(item.mode_hint)) ||
      Object.keys(item).some(
        (key) =>
          ![
            "item_id",
            "raw_order",
            "references",
            "mode_hint",
            "conditional",
            "structured",
            "effective_month",
            "depends_on",
            "execution",
            "carried_from",
            "intent",
            "directive",
            "pending_letter",
            "sent_letter_id",
          ].includes(key),
      ) ||
      (item.pending_letter !== undefined && (item.pending_letter !== true || item.sent_letter_id !== undefined ||
        item.structured || item.directive || item.conditional || item.execution || item.depends_on)) ||
      (item.sent_letter_id !== undefined &&
        (typeof item.sent_letter_id !== "string" ||
          !/^sha256:[0-9a-f]{64}$/u.test(item.sent_letter_id) ||
          item.directive ||
          item.conditional ||
          item.structured ||
          item.effective_month ||
          item.depends_on ||
          item.execution ||
          (item.intent &&
            (item.intent.kind !== "stance" ||
              (item.intent.target_id && item.intent.target_id !== item.sent_letter_id))))) ||
      (item.directive !== undefined && !item.directive) ||
      (item.intent !== undefined && !classificationSchema.safeParse(item.intent).success) ||
      (item.execution !== undefined && item.execution !== "independent" && item.execution !== "atomic") ||
      (item.structured !== undefined && !decisionCommandSchema.safeParse(item.structured).success) ||
      (item.effective_month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/u.test(item.effective_month)) ||
      (item.depends_on !== undefined &&
        (!Array.isArray(item.depends_on) ||
          !item.depends_on.length ||
          item.depends_on.length > 20 ||
          new Set(item.depends_on).size !== item.depends_on.length ||
          item.depends_on.some((id: Id) => !idPattern.test(id))))
    ) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    if (item.conditional === undefined) continue;
    const condition = item.conditional;
    if (
      !condition ||
      typeof condition !== "object" ||
      !["known_intel", "formal_response", "objective_event"].includes(condition.trigger_basis) ||
      !["on_freeze", "pre_stage1", "post_stage4"].includes(condition.eval_point) ||
      ["triggered", "accepted", "rejected"].includes(condition.default_if_unresolved) ||
      Object.keys(condition).some(
        (key) => !["trigger_basis", "condition_target", "eval_point", "default_if_unresolved"].includes(key),
      )
    ) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    requireId(condition.condition_target);
    requireId(condition.default_if_unresolved);
  }
  try {
    dependencyOrder(
      decision.items,
      (item) => item.item_id,
      (item) => item.depends_on,
    );
  } catch (error) {
    if (error instanceof DependencyError) throw new RuntimeError("ERR_INVALID_INPUT", error.message);
    throw error;
  }
}

export { idPattern, validateMeasurements, requireId, uniqueIds, validateSettings, validateDecision };
