import { decisionIntentSchema } from "./decision-intent.js";
import { z } from "zod";
import type { ScenarioEvent, TurnBundle, TurnRules } from "./contracts.js";
import type { CampaignRuntime } from "./service.js";
import { RuntimeError } from "./visibility.js";

const id = z.string().min(1).max(160);
const branch = id.default("main");
const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const anchor = { branch, base_node_hash: hash, turn: z.number().int().nonnegative(), round_id: id.optional() };
const record = z.record(z.string(), z.unknown());
const decision = decisionIntentSchema.extend({
  ...anchor, seat_id: id, submission_id: id,
  model_source: z.strictObject({ requested_model: id, reported_model: id.optional(), request_id: id.optional(),
    message_ids: z.array(id).max(100).optional(), memory_version: id.optional(), prompt_version: id.optional() }).optional(),
});
const bundle = z.strictObject({
  ...anchor, bundle_id: id, rules_version: id, gm_mode: z.enum(["human", "llm", "hybrid"]),
  frozen_submission_hashes: z.array(hash), loaded_skills: z.array(z.string()),
  rulings: z.array(record), commands: z.array(record),
});

export type Role = "host" | "seat" | "spectator";

interface Operation {
  readonly roles: readonly Role[];
  readonly description: string;
  readonly readOnly: boolean;
  readonly schema: z.ZodObject;
  readonly invoke: (runtime: CampaignRuntime, token: string, input: unknown) => unknown;
}

function operation<S extends z.ZodObject>(
  roles: readonly Role[], description: string, readOnly: boolean, schema: S,
  handle: (runtime: CampaignRuntime, token: string, input: z.output<S>) => unknown,
): Operation {
  return {
    roles, description, readOnly, schema,
    invoke(runtime, token, input) {
      const args = schema.safeParse(input);
      if (!args.success) throw new RuntimeError("ERR_INVALID_INPUT");
      return handle(runtime, token, args.data);
    },
  };
}

const gm = ["host"] as const;
const seat = ["seat"] as const;
const full = ["host", "spectator"] as const;
const all = ["host", "seat", "spectator"] as const;
const atBranch = z.strictObject({ branch });
const atlasPosition = z.strictObject({ branch, node_hash: hash.optional() });
const atNode = z.strictObject({ node_hash: hash });
const noArgs = z.strictObject({});
const atRound = z.strictObject({ round_id: id });
const draftVersion = z.strictObject({ draft_id: id, version: z.number().int().positive(), digest: hash });
const draftSelection = z.strictObject({ versions: z.array(draftVersion).min(1).max(100) });
const amendment = z.strictObject({ kind: z.literal("inventory"), actor_id: id, good_id: id,
  before: z.number().nonnegative(), after: z.number().nonnegative(), source: z.string().min(1).max(8000), reason: z.string().min(1).max(8000) });

export const operations: Readonly<Record<string, Operation>> = {
  round_status: operation(all, "读取当前分支和收单状态", true, atBranch, (r, t, a) => r.roundStatus(t, a.branch)),
  query_map: operation(all, "读取当前凭证获准的地图叠层、市场、通道和军力", true, atBranch, (r, t, a) => r.mapView(t, a.branch)),
  query_atlas_timeline: operation(all, "读取可浏览的分支与节点", true, atBranch, (r, t, a) => r.atlasTimeline(t, a.branch)),
  query_atlas: operation(all, "按节点读取获准的地图与决策席", true, atlasPosition, (r, t, a) => r.atlasView(t, a.branch, a.node_hash)),
  query_ledger: operation(all, "读取本视角的 SNA 账表和可查询产能目录", true, atlasPosition,
    (r, t, a) => r.ledgerView(t, a.branch, a.node_hash)),
  query_capacity: operation(all, "读取获准的四口径产能统计", true, atlasPosition.extend({ country_id: id, good_id: id }),
    (r, t, a) => r.capacityView(t, a.branch, a.country_id, a.good_id, a.node_hash)),
  export_seat_archive: operation(["host", "seat"], "导出本分支的获准席位简报、事实回执和战报原文", true,
    z.strictObject({ branch, seat_id: id }), (r, t, a) => r.exportSeatArchive(t, a.branch, a.seat_id)),
  query_world_slice: operation(full, "读取当前分支权威快照", true, atBranch, (r, t, a) => r.worldView(t, a.branch)),
  bind_seat: operation(gm, "换绑决策席并颁发新会话令牌", false, z.strictObject({
    branch, seat_id: id, operator_id: id, operator_type: z.enum(["human", "ai_agent", "caretaker"]),
  }), (r, t, a) => r.bindSeat(t, a.branch, a.seat_id, a.operator_id, a.operator_type)),
  grant_spectator: operation(gm, "颁发只读旁观令牌", false, noArgs, (r, t) => ({ token: r.grantSpectator(t) })),
  open_round: operation(gm, "旧开轮入口，提示升级到整备与确认投递", false,
    z.strictObject({ branch, deadline: z.iso.datetime() }), (r, t, a) => r.openRound(t, a.branch, a.deadline)),
  gm_restrict_seat_views: operation(gm, "收紧席位的结构化查询授权", false, z.strictObject({
    seat_id: id, allowed: z.array(z.enum(["accounts", "forces", "logistics", "mandates", "intel", "sna", "map", "capacity"])),
  }), (r, t, a) => { r.restrictSeatViews(t, a.seat_id, a.allowed); return { seat_id: a.seat_id }; }),
  gm_get_preparation: operation(gm, "查看当前整备方案", true, atBranch, (r, t, a) => r.preparation(t, a.branch)),
  gm_prepare_round: operation(gm, "整备期初并生成分席草稿", false, atBranch.extend({ seat_ids: z.array(id).optional(),
    base_node_hash: hash.optional() }), (r, t, a) => r.prepareRound(t, a.branch, a.seat_ids, a.base_node_hash)),
  gm_lock_round_base: operation(gm, "锁定已整备的期初", false, atRound, (r, t, a) => r.lockRoundBase(t, a.round_id)),
  gm_cancel_round_plan: operation(gm, "作废受理方案并起草已发简报的纠正", false, atRound, (r, t, a) => {
    r.cancelRoundPlan(t, a.round_id);
    return { round_id: a.round_id };
  }),
  gm_preview_preparation_amendment: operation(gm, "预览期初库存更正", true,
    atRound.extend({ change: amendment }), (r, t, a) => r.previewPreparationAmendment(t, a.round_id, a.change)),
  gm_commit_preparation_amendment: operation(gm, "审签期初库存更正", false,
    atRound.extend({ change: amendment, digest: hash }), (r, t, a) => r.commitPreparationAmendment(t, a.round_id, a.change, a.digest)),
  gm_list_delivery_drafts: operation(gm, "查看草稿和审签版本", true, atBranch, (r, t, a) => r.deliveryDrafts(t, a.branch)),
  gm_list_deliveries: operation(gm, "查看实际投递与读件", true, atBranch, (r, t, a) => r.deliveries(t, a.branch)),
  gm_regenerate_round_drafts: operation(gm, "重新按当前期初与权限生成简报", false, atRound,
    (r, t, a) => r.regenerateRoundDrafts(t, a.round_id)),
  gm_revise_delivery_draft: operation(gm, "修改 GM 说明并保留原草稿版本", false,
    z.strictObject({ version: draftVersion, note: z.string().max(16000) }), (r, t, a) => r.reviseDelivery(t, a.version, a.note)),
  gm_cancel_delivery_draft: operation(gm, "取消指定待发版本", false, draftVersion, (r, t, a) => r.cancelDelivery(t, a)),
  gm_approve_delivery: operation(gm, "确认明确列出的草稿版本", false, draftSelection, (r, t, a) => r.approveDeliveries(t, a.versions)),
  gm_deliver: operation(gm, "将已确认版本正式发送到决策人收件箱", false, draftSelection, (r, t, a) => r.deliver(t, a.versions)),
  gm_open_intake: operation(gm, "核对投递后开放受理并设置截止", false,
    atRound.extend({ deadline: z.iso.datetime() }), (r, t, a) => r.openIntake(t, a.round_id, a.deadline)),
  freeze_round: operation(gm, "冻结截止收件与各席提交摘要", false,
    z.strictObject({ branch, close_deferred: z.boolean().optional() }), (r, t, a) => r.freeze(t, a.branch, a.close_deferred)),
  get_frozen_submissions: operation(gm, "读取冻结提交、真实发放简报及裁定证据", true, atBranch,
    (r, t, a) => r.adjudicationInput(t, a.branch)),
  register_scenario_event: operation(gm, "在冻结前登记独立剧本事件", false,
    z.strictObject({ branch, event_id: id, event: record }), (r, t, a) => {
      r.registerScenarioEvent(t, a.branch, a.event_id, a.event as unknown as ScenarioEvent);
      return { event_id: a.event_id };
    }),
  simulate_turn: operation(gm, "以冻结基点隔离试跑并取得发布摘要", false,
    z.strictObject({ bundle, rules: record.optional() }),
    (r, t, a) => r.previewTurn(t, a.bundle as unknown as TurnBundle, a.rules as TurnRules | undefined)),
  commit_turn: operation(gm, "按已验证的提交摘要原子发布", false, z.strictObject({ branch, bundle_digest: hash }),
    (r, t, a) => r.commitTurn(t, a.branch, a.bundle_digest)),
  read_chronicle: operation(gm, "从本地存档读取原始决策、裁决、事实和战报版本", true, atNode,
    (r, t, a) => r.chronicle(t, a.node_hash)),
  read_preview_failure: operation(gm, "读取已封存的试跑故障及复现输入", true,
    z.strictObject({ failure_id: z.number().int().positive() }), (r, t, a) => r.previewFailure(t, a.failure_id)),
  verify_replay: operation(gm, "仅用冻结的外部输入重放当前祖先链并校验账表", true, atBranch,
    (r, t, a) => r.replay(t, a.branch)),
  render_reports: operation(gm, "将已结算节点的主持或分席战报文本存为新版本", false,
    z.strictObject({ node_hash: hash, seat_id: id.optional(), text_markdown: z.string().min(1) }),
    (r, t, a) => r.saveNarrative(t, a.node_hash, a.text_markdown, a.seat_id)),
  undo_turn: operation(gm, "撤回分支头，使原单锚点失效，并起草纠正通知", false, atBranch, (r, t, a) => r.undoTurn(t, a.branch)),
  fork_branch: operation(gm, "从历史节点建立独立分支", false, z.strictObject({ branch: id, from_node: hash }),
    (r, t, a) => r.forkBranch(t, a.branch, a.from_node)),
  list_timeline: operation(gm, "列出主持可用于分叉的历史节点", true, noArgs, (r, t) => r.timeline(t)),
  seat_get_briefing: operation(seat, "领取本席已归档的实发简报", true, noArgs, (r, t) => r.getBriefing(t)),
  seat_context: operation(seat, "获取独立的决策上下文标识", true, noArgs, (r, t) => r.seatContext(t)),
  seat_list_messages: operation(seat, "领取本席正式收件增量", true, z.strictObject({ after: z.number().int().nonnegative().optional() }),
    (r, t, a) => r.seatMessages(t, a.after)),
  seat_get_message: operation(seat, "查看本人的一份实发原文", true, z.strictObject({ message_id: id }),
    (r, t, a) => r.seatMessage(t, a.message_id)),
  seat_mark_message_read: operation(seat, "确认读件", false, z.strictObject({ message_id: id }),
    (r, t, a) => r.seatMessage(t, a.message_id, true)),
  seat_query_scoped: operation(seat, "在本席冻结视角内查账", true, z.strictObject({
    view: z.enum(["accounts", "forces", "logistics", "mandates", "intel", "sna", "map"]),
    id: id.optional(),
  }), (r, t, a) => r.queryView(t, a.view, a.id)),
  seat_get_submission: operation(seat, "核对本参与者的已提交原单", true, atRound, (r, t, a) => r.ownSubmission(t, a.round_id)),
  seat_submit_decision: operation(seat, "提交一份绑定简报锚点的决策单", false, z.strictObject({ decision }),
    (r, t, a) => ({ content_hash: r.submit(t, a.decision as Parameters<CampaignRuntime["submit"]>[1]) })),
  seat_list_offers: operation(seat, "读取本席参与的正式提议与答复", true, noArgs, (r, t) => r.getOffers(t)),
  seat_make_offer: operation(seat, "向指定席位发送正式提议", false,
    z.strictObject({ request_id: id, recipient: id, proposal: z.string().min(1).max(8000) }),
    (r, t, a) => r.offer(t, a.request_id, a.recipient, a.proposal)),
  seat_respond: operation(seat, "以正式答复接受或拒绝指定提议", false,
    z.strictObject({ offer_id: id, response: z.enum(["accepted", "rejected"]) }), (r, t, a) => r.respond(t, a.offer_id, a.response)),
  seat_get_history: operation(seat, "读取当前分支祖先节点上本席的简报原文", true, noArgs, (r, t) => r.history(t)),
  seat_get_receipt: operation(seat, "读取祖先节点绑定的本席确定性事实回执", true, atNode,
    (r, t, a) => r.readReceipt(t, a.node_hash)),
  seat_get_narrative: operation(seat, "读取祖先节点上本席的指定战报版本", true,
    z.strictObject({ node_hash: hash, version: z.number().int().positive() }), (r, t, a) => r.readNarrative(t, a.node_hash, a.version)),
};

export function invokeOperation(runtime: CampaignRuntime, token: string, name: string, input: unknown): unknown {
  const role = runtime.credentialRole(token);
  const op = Object.hasOwn(operations, name) ? operations[name] : undefined;
  if (!op?.roles.includes(role)) throw new RuntimeError("ERR_SCOPE");
  return op.invoke(runtime, token, input);
}
