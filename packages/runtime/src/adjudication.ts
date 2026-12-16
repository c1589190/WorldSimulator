import { canonicalizeJson, orderWorldCommands, type Id, type WorldCommand } from "@worldsim/core";
import type { AdjudicationRuling, BriefingPacket, ConditionalClause, FormalOffer, FrozenSubmission, TurnBundle } from "./contracts.js";
import { RuntimeError } from "./visibility.js";
import { matterSchema, pendingLetter, suggestDecisionIntent, classificationSchema, decisionEffectiveMonth, decisionSubstep, policyHold, budgetTermConflict } from "./decision-intent.js";
import { dispositionSchema, skillUseSchema } from "./adjudication-schema.js";
import { receivedOutreach, receivedPosition } from "./support-briefing.js";

const supportActions = new Set(["RecordSupport", "RecordOutreach", "ReserveCommitment", "PayCommitment", "ReleaseCommitment"]);

type FormalReply = Pick<FormalOffer, "offer_id" | "sender" | "recipient" | "response">;

function splitTarget(value: string, accepted: readonly string[]): [string, string | undefined] {
  const slash = value.lastIndexOf("/");
  const suffix = value.slice(slash + 1);
  if (slash >= 0 && accepted.includes(suffix)) return [value.slice(0, slash), suffix];
  return [value, undefined];
}

function supports(value: unknown, test: string | undefined): boolean {
  switch (test) {
    case "closed": return value === false || value === "none";
    case "open": return value === true || value === "present";
    case "present": return value === "present" || typeof value === "number" && value > 0 ||
      typeof value === "object" && value !== null && "lower" in value && typeof value.lower === "number" && value.lower > 0;
    case "none": return value === "none" || value === 0;
    default: return value === true || value === "present" || typeof value === "number" && value > 0;
  }
}

const stageIndex = { pre_stage1: 1, stage4_logistics: 2, post_stage6: 3 } as const;
const cutoffIndex = { on_freeze: 0, pre_stage1: 1, post_stage4: 2 } as const;

function requestedQuantity(command: WorldCommand): number {
  if ("qty" in command.payload && typeof command.payload.qty === "number") return command.payload.qty;
  return command.op_type === "RecordCasualties" ? command.payload.killed + command.payload.disabled : 1;
}

export function resolveCondition(
  clause: ConditionalClause, seat: Id, packet: BriefingPacket, replies: readonly FormalReply[], events: readonly WorldCommand[],
  evaluationMonth = 1,
): NonNullable<AdjudicationRuling["condition_resolution"]> {
  let evidence: string | null = null;
  let matches = false;
  let actualBranch: string | null = null;
  if (clause.trigger_basis === "known_intel") {
    const [id, test] = splitTarget(clause.condition_target, ["closed", "open", "present", "none"]);
    const observed = packet.intel.find(entry => entry.channel_id === id);
    if (observed) {
      evidence = `${packet.briefing_id}/${observed.channel_id}`;
      matches = supports(observed.value, test);
    }
  } else if (clause.trigger_basis === "formal_response") {
    const [id, desired] = splitTarget(clause.condition_target, ["accepted", "rejected"]);
    const reply = replies.find(item => item.offer_id === id && (item.sender === seat || item.recipient === seat));
    if (reply?.response) {
      evidence = reply.offer_id;
      matches = reply.response === (desired ?? "accepted");
      if (!matches) actualBranch = reply.response;
    }
  } else {
    // 只可读取已登记、在判断点之前必然执行的独立外部事件。席位意向之间互锁时按未决处理。
    const event = clause.eval_point !== "on_freeze" && events.find(candidate => candidate.source_type === "scenario_event" &&
      candidate.source_ruling_id === clause.condition_target &&
      candidate.quantity_policy === "strict" && !candidate.requires_commands?.length &&
      requestedQuantity(candidate) > 1e-9 &&
      ((candidate.economic_substep ?? 1) < evaluationMonth ||
        ((candidate.economic_substep ?? 1) === evaluationMonth && stageIndex[candidate.apply_phase] <= cutoffIndex[clause.eval_point])));
    if (event) {
      evidence = event.cmd_id;
      matches = true;
    }
  }
  return {
    evaluated_at: clause.eval_point, evidence_ref: evidence,
    chosen_branch: matches ? "triggered" : actualBranch ?? clause.default_if_unresolved,
  };
}

function exactKeys(value: object, keys: readonly string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
}

function validId(id: unknown): id is string { return typeof id === "string" && id.trim().length > 0; }

export function matterRecipients(context: import('@worldsim/core').CommandContext) {
  const seats=Object.entries(context.seats);
  return Object.fromEntries(seats.map(([id,source])=>[id,seats.flatMap(([other,target])=>
    other!==id && target.actor_ids.some(actor=>source.actor_ids.includes(actor)) ? [other] : [])]));
}

export function validateBundle(
  bundle: TurnBundle, submissions: readonly FrozenSubmission[], briefings: readonly BriefingPacket[],
  replies: readonly FormalReply[], registeredEventIds: ReadonlySet<Id>,
  recipients: Readonly<Record<Id,readonly Id[]>> = {},
): Map<Id, Id> {
  exactKeys(bundle, ["bundle_id", "branch", "turn", "base_node_hash", "round_id", "frozen_submission_hashes", "loaded_skills", "rules_version",
    "gm_mode", "rulings", "commands", "skill_uses"]);
  if (bundle.skill_uses !== undefined && !skillUseSchema.array().safeParse(bundle.skill_uses).success) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  if (!validId(bundle.bundle_id) || !validId(bundle.rules_version) || !["human", "llm", "hybrid"].includes(bundle.gm_mode) ||
    !Array.isArray(bundle.loaded_skills) || bundle.loaded_skills.some(skill => !validId(skill)) ||
    !Array.isArray(bundle.rulings) || !Array.isArray(bundle.commands) ||
    !Array.isArray(bundle.frozen_submission_hashes)) throw new RuntimeError("ERR_INVALID_INPUT");
  if (canonicalizeJson([...bundle.frozen_submission_hashes].sort()) !==
    canonicalizeJson(submissions.map(item => item.content_hash).sort())) throw new RuntimeError("ERR_STALE_ROUND");

  const items = submissions.flatMap(item => item.decision.items.map(intent => ({ intent, seat: item.decision.seat_id })));
  for (const command of bundle.commands) {
    exactKeys(command, ["cmd_id", "source_ruling_id", "source_type", "apply_phase", "economic_substep", "requires_commands", "authority_claim",
      "quantity_policy", "op_type", "payload"]);
    exactKeys(command.authority_claim, ["seat_id", "operator_id", "principal_id", "actor_id", "mandate_id", "target_id", "effective_tick"]);
    if (!validId(command.cmd_id) || !command.payload || typeof command.payload !== "object" ||
      (command.requires_commands !== undefined && (!Array.isArray(command.requires_commands) ||
        command.requires_commands.some((id: unknown) => !validId(id))))) throw new RuntimeError("ERR_INVALID_INPUT");
  }
  const commands = new Map(bundle.commands.map(command => [command.cmd_id, command]));
  if (commands.size !== bundle.commands.length) throw new RuntimeError("ERR_INVALID_INPUT");
  // 内核先按依赖排序，再按自然月、阶段执行。只有同月同阶段才比较执行序号。
  const ordered = bundle.commands.some(command => command.requires_commands?.length) ? orderWorldCommands(bundle.commands) : bundle.commands;
  const positions = new Map(ordered.map((command, index) => [command.cmd_id, index]));
  const ruled = new Set<Id>();
  const coveredItems = new Set<typeof items[number]>();
  const assigned = new Set<Id>();
  const auditOwners = new Map<Id, Id>();

  for (const ruling of bundle.rulings) {
    exactKeys(ruling, ["ruling_id", "source_type", "source_ref", "source_seat_id", "outcome", "authority_basis", "evidence",
      "command_ids", "condition_resolution", "friction_effect", "quantity_cap", "rng_record", "requested_qty",
      "quantity_unit", "intent", "disposition", "matters"]);
    if (ruling.matters !== undefined && (ruling.source_type !== 'seat_item' || !Array.isArray(ruling.matters) ||
        !ruling.matters.length || ruling.matters.length > 20 || ruling.matters.some((m: unknown)=>!matterSchema.safeParse(m).success))) {
      throw new RuntimeError('ERR_INVALID_INPUT');
    }
    if ((ruling.intent !== undefined && !classificationSchema.safeParse(ruling.intent).success) ||
      (ruling.disposition !== undefined && !dispositionSchema.safeParse(ruling.disposition).success) ||
      (ruling.requested_qty !== undefined && (!Number.isFinite(ruling.requested_qty) || ruling.requested_qty <= 0)) ||
      (ruling.quantity_unit !== undefined && (!validId(ruling.quantity_unit) || ruling.quantity_unit.length > 160))) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    if (!validId(ruling.ruling_id) || !validId(ruling.source_ref) || ruled.has(ruling.ruling_id) ||
      !validId(ruling.authority_basis) || !validId(ruling.evidence) || !Array.isArray(ruling.command_ids) ||
      !["seat_item", "scenario_event", "gm_override"].includes(ruling.source_type) ||
      !["approved", "approved_capped", "rejected_unauthorized", "deferred", "political_friction"].includes(ruling.outcome)) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    if (ruling.rng_record && (!validId(ruling.rng_record.rule_version) || !validId(ruling.rng_record.seed) ||
      !validId(ruling.rng_record.roll_result))) throw new RuntimeError("ERR_INVALID_INPUT");
    ruled.add(ruling.ruling_id);
    const candidates = ruling.source_type === "seat_item" ? items.filter(item => item.intent.item_id === ruling.source_ref &&
      (ruling.source_seat_id === undefined || item.seat === ruling.source_seat_id)) : [];
    const intent = candidates.length === 1 ? candidates[0] : undefined;
    if (ruling.matters && intent) {
      const prior = submissions.find(s=>s.decision.seat_id===intent.seat)?.prior_matters
        ?.find(source=>source.item_id===intent.intent.item_id);
      const allowed = new Set(prior?.matters.map(m=>m.matter_id));
      const replies = new Map(prior?.notices?.map(n=>[n.message_id,n.source_seat]));
      for (const matter of ruling.matters) {
        if (matter.assignment?.reply_to) {
          const {reply_to,seat_id}=matter.assignment;
          if (replies.get(reply_to)!==seat_id || !replies.delete(reply_to)) throw new RuntimeError('ERR_SCOPE');
        }
        if (matter.assignment && (ruling.source_seat_id!==intent.seat || (matter.state==='closed' && !matter.assignment.reply_to) ||
            !['approved','approved_capped','deferred'].includes(ruling.outcome) ||
            !Object.hasOwn(recipients,intent.seat) || !recipients[intent.seat]?.includes(matter.assignment.seat_id))) {
          throw new RuntimeError('ERR_SCOPE');
        }
        if (matter.matter_id && !allowed.delete(matter.matter_id)) throw new RuntimeError('ERR_SCOPE');
      }
    }
    if (ruling.source_type === "seat_item" && !intent ||
      ruling.source_type !== "seat_item" && ruling.source_seat_id !== undefined ||
      ruling.source_type === "scenario_event" && (!registeredEventIds.has(ruling.source_ref) || ruling.source_ref !== ruling.ruling_id)) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    if (intent) {
      if (coveredItems.has(intent)) throw new RuntimeError("ERR_INVALID_INPUT");
      if (intent.intent.sent_letter_id && ruling.command_ids.length) throw new RuntimeError("ERR_WORKFLOW", "已发照会不能附加执行命令");
      if (pendingLetter(intent.intent) && (ruling.command_ids.length || ruling.outcome.startsWith("approved"))) {
        throw new RuntimeError("ERR_WORKFLOW", "拟发照会尚无本人投递凭据，请保留待办");
      }
      coveredItems.add(intent);
    }
    if (intent?.intent.conditional) {
      const packet = briefings.find(item => item.seat_id === intent.seat);
      const clause = intent.intent.conditional;
      if (!packet) throw new RuntimeError("ERR_SCOPE");
      // 未指定月份的条件取决策当月。后续转译或删去失败命令不能改变原单的判断点。
      const effective = decisionEffectiveMonth(intent.intent) ?? packet.sim_date.slice(0, 7);
      const month = decisionSubstep(effective, packet, bundle.rules_version);
      const resolved = resolveCondition(clause, intent.seat, packet, replies, ordered, month ?? 0);
      if (canonicalizeJson(resolved) !== canonicalizeJson(ruling.condition_resolution ?? null) ||
        resolved.chosen_branch !== "triggered" && ruling.command_ids.length > 0) throw new RuntimeError("ERR_WORKFLOW");
      if (clause.eval_point === "post_stage4" && ruling.command_ids.some((id: Id) => commands.get(id)?.apply_phase !== "post_stage6")) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      if (clause.trigger_basis === "objective_event" && clause.eval_point === "pre_stage1" && resolved.evidence_ref) {
        const event = commands.get(resolved.evidence_ref)!;
        const eventIndex = positions.get(event.cmd_id)!;
        if (ruling.command_ids.some((id: Id) => {
          const action = commands.get(id);
          return action?.apply_phase === "pre_stage1" && (action.economic_substep ?? 1) === (event.economic_substep ?? 1)
            && positions.get(id)! <= eventIndex;
        })) throw new RuntimeError("ERR_INVALID_INPUT");
      }
    } else if (ruling.condition_resolution) throw new RuntimeError("ERR_INVALID_INPUT");
    validateRulingQuantity(ruling);
    let quantity = 0;
    for (const id of ruling.command_ids) {
      const command = commands.get(id);
      if (!command || assigned.has(id) || command.source_ruling_id !== ruling.ruling_id ||
        command.source_type !== ruling.source_type ||
        (intent && command.authority_claim.seat_id !== intent.seat)) throw new RuntimeError("ERR_INVALID_INPUT");
      // 即使没有开启额外审签，也不能将出资原单换成普通转账，或给口头表态补写授权。
      const original = intent?.intent.structured;
      if (intent && policyHold(intent.intent))
        throw new RuntimeError("ERR_WORKFLOW","原单指明维持或不调整该政策，不能附带改写数值的命令");
      if (intent && command.op_type === "UpdateBudgetLine") {
        const conflict = budgetTermConflict(intent.intent,command.payload);
        if (conflict) throw new RuntimeError("ERR_WORKFLOW",conflict);
      }
      if (supportActions.has(command.op_type) || (original && supportActions.has(original.op_type))) {
        if (command.op_type === "RecordSupport" && command.payload.responds_to &&
            !receivedPosition(briefings.find(item => item.seat_id === intent?.seat), command.payload, command.authority_claim.target_id)) {
          throw new RuntimeError("ERR_WORKFLOW", "答复只能引用本席实收的其他主体正式立场");
        }
        if (intent && command.op_type === "RecordOutreach" && command.payload.position &&
            !receivedOutreach(briefings.find(item => item.seat_id === intent.seat), command.authority_claim.target_id,
              command.payload, ordered.filter(c => c.authority_claim.seat_id === intent.seat))) {
          throw new RuntimeError("ERR_WORKFLOW", "活动只能引用本席实收的名册、凭据或本轮原单");
        }
        const capped = ruling.outcome === "approved_capped";
        const p = command.payload;
        if (ruling.command_ids.length !== 1 || (!capped && ruling.outcome !== "approved") ||
          (capped && (!("qty" in p) || p.qty !== ruling.quantity_cap || !(ruling.requested_qty! > p.qty) ||
            !("currency" in p) || p.currency !== ruling.quantity_unit))) throw new RuntimeError("ERR_INVALID_INPUT");
        if (intent && (!original || original.op_type !== command.op_type ||
          original.target_id !== command.authority_claim.target_id || original.mandate_id !== command.authority_claim.mandate_id ||
          suggestDecisionIntent(intent.intent).kind !== "execute" ||
          (intent.intent.intent && intent.intent.intent.kind !== "execute") ||
          canonicalizeJson(original.payload) !== canonicalizeJson(capped ? { ...p, qty: ruling.requested_qty } : p))) {
          throw new RuntimeError("ERR_WORKFLOW", "登记、出资和送达只能按正式原单办理");
        }
      }
      assigned.add(id);
      quantity += requestedQuantity(command);
      if (intent) auditOwners.set(id, intent.seat);
      if (ruling.outcome === "political_friction") {
        const friction = ruling.friction_effect;
        if (!friction || command.op_type !== "RecordPoliticalFriction" ||
          command.payload.effect !== friction.effect || command.payload.ends_before_tick !== friction.ends_before_tick ||
          command.authority_claim.target_id !== friction.target) throw new RuntimeError("ERR_INVALID_INPUT");
      }
    }
    if (ruling.quantity_cap !== undefined && quantity > ruling.quantity_cap + 1e-9) throw new RuntimeError("ERR_INVALID_INPUT");
  }
  if (assigned.size !== commands.size || coveredItems.size !== items.length) throw new RuntimeError("ERR_INVALID_INPUT");
  for (const ruling of bundle.rulings) {
    const source = ruling.source_type === "seat_item" ? items.find(item =>
      (ruling.source_seat_id === undefined || item.seat === ruling.source_seat_id) && item.intent.item_id === ruling.source_ref) : undefined;
    const month = source && decisionEffectiveMonth(source.intent);
    if (source?.intent.execution === "atomic" &&
      (ruling.command_ids.length > 1 || ruling.command_ids.some((id: Id) => commands.get(id)?.quantity_policy !== "strict"))) {
      throw new RuntimeError("ERR_WORKFLOW");
    }
    const packet = source && briefings.find(item => item.seat_id === source.seat);
    const expected = source?.intent.depends_on?.map(id => bundle.rulings.find(item => item.source_type === "seat_item" &&
      (item.source_seat_id === source.seat || (item.source_seat_id === undefined &&
        items.filter(candidate => candidate.intent.item_id === id).length === 1)) && item.source_ref === id)?.command_ids ?? []) ?? [];
    const dependencies = [...new Set(expected.flat())].sort();
    for (const id of ruling.command_ids) {
      const command = commands.get(id)!;
      if (expected.some(ids => !ids.length) ||
        canonicalizeJson([...(command.requires_commands ?? [])].sort()) !== canonicalizeJson(dependencies)) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      if (month && packet) {
        if ((command.economic_substep ?? 1) !== decisionSubstep(month, packet, bundle.rules_version)) {
          throw new RuntimeError("ERR_WORKFLOW");
        }
      }
    }
  }
  return auditOwners;
}

function validateRulingQuantity(ruling: AdjudicationRuling): void {
  if ((ruling.outcome === "deferred" || ruling.outcome === "rejected_unauthorized") && ruling.command_ids.length) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  if (ruling.outcome === "political_friction"
    ? !ruling.friction_effect || ruling.command_ids.length === 0 : ruling.friction_effect !== undefined) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  if (ruling.outcome === "approved_capped" && ruling.quantity_cap === undefined ||
    ruling.quantity_cap !== undefined && (!Number.isFinite(ruling.quantity_cap) || ruling.quantity_cap < 0)) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
}
