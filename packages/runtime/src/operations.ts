import { governmentChangeSchema, governmentStepSchema } from "./government-schema.js";
import { politicalInputSchema } from "./political-schema.js";
import type { GovernmentChange, PoliticalInput } from "@worldsim/core";
import { decisionIntentSchema } from "./decision-intent.js";
import { z } from "zod";
import type { ScenarioEvent, TurnBundle, TurnRules } from "./contracts.js";
import type { CampaignRuntime } from "./service.js";
import { RuntimeError } from "./visibility.js";
import { mapAuditSchema, mapChangeSchema, mapCommitSchema, mapDraftRefSchema, mapPathSchema, mapPositionSchema,
  mapRegionSchema, mapSummarySchema } from "./map-schema.js";

const id = z.string().min(1).max(160);
const branch = id.default("main");
const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const anchor = { branch, base_node_hash: hash, turn: z.number().int().nonnegative(), round_id: id.optional() };
const record = z.record(z.string(), z.unknown());
const decision = decisionIntentSchema.extend({
  ...anchor, seat_id: id, submission_id: id,
  political_identity: z.strictObject({ office: id, appointment: id, person: id, case_id: id.optional() }).optional(),
  model_source: z.strictObject({ requested_model: id, reported_model: id.optional(), request_id: id.optional(),
    message_ids: z.array(id).max(100).optional(), memory_version: id.optional(), prompt_version: id.optional() }).optional(),
});
const bundle = z.strictObject({
  ...anchor, bundle_id: id, rules_version: id, gm_mode: z.enum(["human", "llm", "hybrid"]),
  frozen_submission_hashes: z.array(hash), loaded_skills: z.array(z.string()),
  rulings: z.array(record), commands: z.array(record),
});

export type Role = "host" | "seat" | "spectator";

export interface OperationContext {
  readonly signal?: AbortSignal | undefined;
}

interface Operation {
  readonly roles: readonly Role[];
  readonly description: string;
  readonly readOnly: boolean;
  readonly schema: z.ZodObject;
  readonly invoke: (runtime: CampaignRuntime, token: string, input: unknown, context?: OperationContext) => unknown;
}

function operation<S extends z.ZodObject>(
  roles: readonly Role[], description: string, readOnly: boolean, schema: S,
  handle: (runtime: CampaignRuntime, token: string, input: z.output<S>, context?: OperationContext) => unknown,
): Operation {
  return {
    roles, description, readOnly, schema,
    invoke(runtime, token, input, context) {
      const args = schema.safeParse(input);
      if (!args.success) throw new RuntimeError("ERR_INVALID_INPUT");
      return handle(runtime, token, args.data, context);
    },
  };
}

const gm = ["host"] as const;
const seat = ["seat"] as const;
const full = ["host", "spectator"] as const;
const all = ["host", "seat", "spectator"] as const;
const atBranch = z.strictObject({ branch });
const atlasPosition = z.strictObject({ branch, node_hash: hash.optional() });
const economyPosition = atlasPosition.extend({ limit_ticks: z.number().int().min(1).max(120).optional() });
const atNode = z.strictObject({ node_hash: hash });
const noArgs = z.strictObject({});
const atRound = z.strictObject({ round_id: id });
const draftVersion = z.strictObject({ draft_id: id, version: z.number().int().positive(), digest: hash });
const draftSelection = z.strictObject({ versions: z.array(draftVersion).min(1).max(100) });
const inventoryAmendment = z.strictObject({ kind: z.literal("inventory"), actor_id: id, good_id: id,
  before: z.number().nonnegative(), after: z.number().nonnegative(), source: z.string().min(1).max(8000), reason: z.string().min(1).max(8000) });

const amendment = z.discriminatedUnion("kind", [inventoryAmendment, z.strictObject({
  kind: z.literal("exchange_rate"), currency: id, before: z.number().positive().nullable(), after: z.number().positive(),
  effective_date: z.iso.date(), source: z.string().trim().min(1).max(8000), reason: z.string().trim().min(1).max(8000),
}), z.strictObject({ kind: z.literal("dynamic_economy"), source: z.string().trim().min(1).max(8000),
  reason: z.string().trim().min(1).max(8000), industries: z.array(z.strictObject({ actor_id: id, industry_id: id })),
  construction: z.array(z.strictObject({ unit_id: id, terms: z.strictObject({ contractor: id,
    material_per_capacity: z.record(id, z.number().nonnegative()), cost_per_capacity: z.number().positive(),
    months: z.number().int().positive(), scale_fraction: z.number().positive().max(1),
    maintenance_per_capacity: z.number().nonnegative(), term_months: z.number().int().positive(),
    work_per_capacity: z.number().positive().optional(), construction_wage: z.number().positive().optional(),
    dividend_fraction: z.number().nonnegative().max(1).optional(),
  }) })).optional(),
  portfolio_transfers: z.array(z.strictObject({ account_id: id, owner_id: id })).optional(),
}), z.strictObject({ kind: z.literal("industry_spinout"), source: z.string().trim().min(1).max(8000),
  reason: z.string().trim().min(1).max(8000), pool_id: id, enterprise_id: id,
  unit_ids: z.array(id).min(1), cash: z.number().nonnegative(), inventory: z.record(id, z.number().nonnegative()),
})]);

const govPosition = z.strictObject({ branch, country: id.optional(), node_hash: hash.optional(), date: z.iso.date().optional() });
const govRef = z.strictObject({ draft_id: id, version: z.number().int().positive() });

export const operations: Readonly<Record<string, Operation>> = {
  round_status: operation(all, "读取当前分支和收单状态", true, atBranch, (r, t, a) => r.roundStatus(t, a.branch)),
  query_map: operation(all, "读取当前凭证获准的地图叠层、市场、通道和军力", true, atBranch, (r, t, a) => r.mapView(t, a.branch)),
  gm_map_summary: operation(gm, "汇总节点上的国家、市场区和地图缺陷", true, mapSummarySchema, (r, t, a) => r.mapSummary(t, a)),
  gm_query_map_region: operation(gm, "用国家、市场区、州、边界框或边境距离分页查询陆地省份", true, mapRegionSchema,
    (r, t, a) => r.queryMapRegion(t, a)),
  gm_audit_map_topology: operation(gm, "分页审计地图拓扑与锚定缺陷，返回可复用的地图操作", true, mapAuditSchema,
    (r, t, a) => r.auditMap(t, a)),
  gm_find_map_path: operation(gm, "查询连续陆路、铁路、海路或混合路径", true, mapPathSchema, (r, t, a) => r.findMapPath(t, a)),
  gm_save_map_draft: operation(gm, "保存或另存带依据的地图草稿", false, mapPositionSchema.extend(mapChangeSchema.shape)
    .extend({ previous: mapDraftRefSchema.optional() }),
    (r, t, { reason, evidence, operations: edits, previous, ...position }) => r.saveMapDraft(t, position, { reason, evidence, operations: edits }, previous)),
  gm_list_map_drafts: operation(gm, "分页列出本分支地图草稿的最新版本", true,
    atBranch.extend({ limit: z.number().int().min(1).max(100).default(30), cursor: id.optional() }),
    (r, t, a) => r.mapDrafts(t, a.branch, a.limit, a.cursor)),
  gm_get_map_draft: operation(gm, "读取当前或指定历史版本的地图草稿", true, mapDraftRefSchema.partial({ version: true }),
    (r, t, a) => r.mapDraft(t, a)),
  gm_cancel_map_draft: operation(gm, "作废当前未提交的地图草稿版本", false, mapDraftRefSchema, (r, t, a) => r.cancelMapDraft(t, a)),
  gm_preview_map_change: operation(gm, "试算地图草稿并返回拓扑差异、通行变化和审签摘要", true, mapDraftRefSchema,
    (r, t, a) => r.previewMapChange(t, a)),
  gm_commit_map_change: operation(gm, "按预览摘要原子提交地图修改并返回可核验回执", false, mapCommitSchema,
    (r, t, a) => r.commitMapChange(t, a, a.digest)),
  gm_export_map_overlay: operation(gm, "按节点确定性导出地图叠层与重算邻接底册", true,
    mapPositionSchema.extend({ country_ids: z.array(id).max(100).optional() }), (r, t, a) => r.exportMapOverlay(t, a)),
  query_atlas_timeline: operation(all, "读取可浏览的分支与节点", true, atBranch, (r, t, a) => r.atlasTimeline(t, a.branch)),
  query_atlas: operation(all, "按节点读取获准的地图与决策席", true, atlasPosition, (r, t, a) => r.atlasView(t, a.branch, a.node_hash)),
  query_ledger: operation(all, "读取本视角的 SNA 账表和可查询产能目录", true, atlasPosition,
    (r, t, a) => r.ledgerView(t, a.branch, a.node_hash)),
  query_country_economy: operation(all, "读取获准的国家经济、生产单位与历史指标", true,
    economyPosition.extend({ country_id: id }), (r, t, a) => r.countryEconomyView(t, a.branch, a.country_id, a.node_hash, a.limit_ticks)),
  query_market_detail: operation(all, "读取获准的市场区物价、主体、通道与历史报价", true,
    economyPosition.extend({ market_zone_id: id }), (r, t, a) => r.marketDetailView(t, a.branch, a.market_zone_id, a.node_hash, a.limit_ticks)),
  query_population: operation(all, "按节点查看人口分组与季度经济状态", true, atlasPosition.extend({ country_id: id }),
    (r, t, a) => r.populationView(t, a.branch, a.country_id, a.node_hash)),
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
  query_politics: operation(all, "读取节点上的议会、选举与职权，席位仅可读取实收材料", true, govPosition,
    (r, t, a) => r.queryPolitics(t, a)),
  gm_stage_political_agenda: operation(gm, "为获准决策人生成议事通知草稿", false,
    atBranch.extend({ matter: id, actors: z.array(id).min(1).max(128) }),
    (r, t, a) => r.stagePoliticalAgenda(t, a.branch, a.matter, a.actors)),
  gm_list_political_requests: operation(gm, "核对议事原单与受理状态", true, atBranch.extend({ matter: id }),
    (r, t, a) => r.politicalRequests(t, a.branch, a.matter)),
  gm_save_political_intake: operation(gm, "将选中的议事原单保存为待审政治节点", false,
    atBranch.extend({ matter: id, records: z.array(id).min(1).max(2048), previous: govRef.optional() }),
    (r, t, a) => r.savePoliticalIntake(t, a.branch, a.matter, a.records, a.previous)),
  seat_political_inbox: operation(seat, "读取本席已获准的多身份政治待办", true, noArgs,
    (r, t) => r.seatPoliticalInbox(t)),
  seat_submit_political: operation(seat, "按实收议事通知和委托提交结构化动作", false,
    z.strictObject({ message_id: hash, request_id: id, grant: id, input: politicalInputSchema }),
    (r, t, a) => r.submitPolitical(t, { ...a, input: a.input as PoliticalInput })),
  gm_query_government: operation(all, "按世界节点读取获准的政府编制", true, govPosition, (r, t, a) => r.queryGovernment(t, a)),
  gm_search_government_nodes: operation(all, "查找获准的政府机构、职位、人物和政治事项", true, govPosition.extend({ query: z.string().max(160) }),
    (r, t, a) => r.searchGovernmentNodes(t, a, a.query)),
  gm_query_political_case: operation(gm, "查看政治事项的程序、证据和生效状态", true,
    govPosition.extend({ case_id: id }), (r, t, a) => r.politicalCase(t, a, a.case_id)),
  gm_list_government_drafts: operation(gm, "列出本分支的政府变更草稿", true, atBranch, (r, t, a) => r.governmentDrafts(t, a.branch)),
  gm_get_government_draft: operation(gm, "查政府变更草稿的当前或旧版本", true,
    govRef.partial({ version: true }), (r, t, a) => r.governmentDraft(t, a)),
  gm_save_government_draft: operation(gm, "保存政府变更草稿及其版本", false,
    govPosition.extend({ change: governmentChangeSchema, previous: govRef.optional() }),
    (r, t, a) => r.saveGovernmentDraft(t, a, a.change as unknown as GovernmentChange, a.previous)),
  gm_record_procedure_step: operation(gm, "将政治程序步骤写入待审签草稿", false,
    atBranch.extend({ node_hash: hash.optional(), country: id, date: z.iso.date(),
      reason: governmentChangeSchema.shape.reason, evidence: governmentChangeSchema.shape.evidence,
      step: governmentStepSchema, previous: govRef.optional() }),
    (r, t, a) => r.saveGovernmentDraft(t, a, { country: a.country, date: a.date, mode: "procedure",
      reason: a.reason, evidence: a.evidence, operations: [a.step] }, a.previous)),
  gm_cancel_government_draft: operation(gm, "取消一份政府变更草稿", false, govRef, (r, t, a) => r.cancelGovernmentDraft(t, a)),
  gm_preview_government_change: operation(gm, "预览政府改组的结构、授权、原单与通知影响", true, govRef,
    (r, t, a) => r.previewGovernmentChange(t, a)),
  gm_commit_government_change: operation(gm, "按预览摘要审签政府节点", false, govRef.extend({ digest: hash }),
    (r, t, a) => r.commitGovernmentChange(t, a, a.digest)),
  gm_get_preparation: operation(gm, "查看当前整备方案", true, atBranch, (r, t, a) => r.preparation(t, a.branch)),
  gm_prepare_round: operation(gm, "整备期初并生成分席草稿", false, atBranch.extend({ seat_ids: z.array(id).optional(),
    base_node_hash: hash.optional() }), (r, t, a) => r.prepareRound(t, a.branch, a.seat_ids, a.base_node_hash)),
  gm_lock_round_base: operation(gm, "锁定已整备的期初", false, atRound, (r, t, a) => r.lockRoundBase(t, a.round_id)),
  gm_cancel_round_plan: operation(gm, "作废受理方案并起草已发简报的纠正", false, atRound, (r, t, a) => {
    r.cancelRoundPlan(t, a.round_id);
    return { round_id: a.round_id };
  }),
  gm_preview_preparation_amendment: operation(gm, "预览期初库存、汇率或月度经济迁移", true,
    atRound.extend({ change: amendment }), (r, t, a) => r.previewPreparationAmendment(t, a.round_id, a.change)),
  gm_commit_preparation_amendment: operation(gm, "审签期初库存、汇率或月度经济迁移", false,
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
    z.strictObject({ branch, close_deferred: z.boolean().optional(), close_absent: z.boolean().optional() }),
    (r, t, a) => r.freeze(t, a.branch, a.close_deferred, a.close_absent)),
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
  gm_open_activity_round: operation(gm, "开启本分支每回合常规活动轮并向启用席位发放公开简报", false,
    z.strictObject({
      branch,
      deadline: z.iso.datetime(),
      seat_ids: z.array(id).min(1).max(200).optional(),
      include_political_actors: z.boolean().optional(),
      auto_deliver: z.boolean().optional(),
    }),
    (r, t, a) => r.openActivityRound(t, a.branch, a)),
  gm_close_activity_round: operation(gm, "结束当前常规活动轮、收集动议并将公开表态与定向往来投递给相关席位", false,
    z.strictObject({
      branch,
      activity_round_id: id.optional(),
      relay_to_inboxes: z.boolean().optional(),
    }),
    (r, t, a) => r.closeActivityRound(t, a.branch, a)),
  gm_list_activity_rounds: operation(gm, "列出本分支常规活动轮历史", true, atBranch,
    (r, t, a) => r.listActivityRounds(t, a.branch)),
  seat_activity_status: operation(seat, "读取当前分支常规活动轮状态与公开活动简报", true, atBranch,
    (r, t, a) => r.seatActivityStatus(t, a.branch)),
  seat_submit_activity: operation(seat, "提交本席常规活动轮动作或声明保持观望", false,
    z.strictObject({
      activity: z.strictObject({
        activity_round_id: id,
        branch,
        base_node_hash: hash,
        turn: z.number().int().positive(),
        seat_id: id,
        submission_id: id,
        activity_status: z.enum(["active", "quiet"]),
        items: z.array(z.strictObject({
          item_id: id,
          kind: z.enum(["public_statement", "policy_initiative", "coalition_outreach", "local_petition", "diplomatic_note", "internal_prep"]),
          title: z.string().trim().min(1).max(200),
          detail: z.string().trim().min(1).max(4000),
          target_seat_id: id.optional(),
          visibility: z.enum(["public", "direct", "gm_only"]),
        })).max(12),
        summary: z.string().max(1000).optional(),
        model_source: z.strictObject({
          requested_model: id,
          reported_model: id.optional(),
          request_id: id.optional(),
          message_ids: z.array(id).max(100).optional(),
          memory_version: id.optional(),
          prompt_version: id.optional(),
        }).optional(),
      }),
    }),
    (r, t, a) => r.submitActivity(t, a.activity as Parameters<CampaignRuntime["submitActivity"]>[1])),
  seat_list_activity_feed: operation(seat, "读取本分支祖先节点上公开与发给本席的常规活动历史", true,
    atBranch.extend({ limit: z.number().int().min(1).max(100).optional() }),
    (r, t, a) => r.seatActivityFeed(t, a.branch, a.limit)),
  gm_wait_for_round: operation(gm, "阻塞等待当前决策轮完成：全员提交、回合冻结、达到截止时间或等待超时即立即返回", true,
    atBranch.extend({
      round_id: id.optional(),
      timeout_ms: z.number().int().min(0).max(3_600_000).optional(),
      poll_interval_ms: z.number().int().min(25).max(10_000).optional(),
    }),
    (r, t, a, ctx) => r.waitForRound(t, a.branch, { ...a, signal: ctx?.signal })),
  gm_wait_for_activity_round: operation(gm, "阻塞等待当前常规活动轮完成：全员提交、活动轮关闭、达到截止时间或等待超时即立即返回", true,
    atBranch.extend({
      activity_round_id: id.optional(),
      timeout_ms: z.number().int().min(0).max(3_600_000).optional(),
      poll_interval_ms: z.number().int().min(25).max(10_000).optional(),
    }),
    (r, t, a, ctx) => r.waitForActivityRound(t, a.branch, { ...a, signal: ctx?.signal })),
};

export function invokeOperation(
  runtime: CampaignRuntime, token: string, name: string, input: unknown, context?: OperationContext,
): unknown {
  const role = runtime.credentialRole(token);
  const op = Object.hasOwn(operations, name) ? operations[name] : undefined;
  if (!op?.roles.includes(role)) throw new RuntimeError("ERR_SCOPE");
  return op.invoke(runtime, token, input, context);
}
