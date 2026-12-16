import {eventSchema,historyPlan,instant} from "./history/schema.js";
import { directiveQuery } from "./directive-schema.js";
import { formationQuerySchema, formationExportSchema, formationChangeSchema, formationCommitSchema } from "./formation-schema.js";
import { regionalPlanSchema } from "./regions.js";
import { imageQuery } from "./scenario-atlas.js";
import { governmentChangeSchema, governmentStepSchema } from "./government-schema.js";
import { politicalInputSchema, voteRuleSchema } from "./political-schema.js";
import type { GovernmentChange, PoliticalInput } from "@worldsim/core";
import { checklistSchema, configureSchema, confirmationSchema, modelSourceSchema, reviewSchema, routeSchema, skillUseSchema } from "./adjudication-schema.js";
import { message as assistanceMessage, conversation, confirmation } from './decision/assistance.js';
import { orderList, orderItems, decisionIntentSchema, officeWorkSchema } from "./decision-intent.js";
import { preflightInputSchema } from "./decision-preflight.js";
import { agreementTermsSchema } from "./trade-agreement-schema.js";
import { z } from "zod";
import type { ScenarioEvent, TurnBundle, TurnRules } from "./contracts.js";
import type { CampaignRuntime } from "./service.js";
import { digest } from './store.js';
import { RuntimeError } from "./visibility.js";
import { freightSections } from "./freight-view.js";
import { receiptSections } from "./receipt-page.js";
import { transportModes, transportPurposes, transportRanges, transportSections } from "./transport-view.js";
import { mapAuditSchema, mapChangeSchema, mapCommitSchema, mapDraftRefSchema, mapInfrastructureSchema, mapPathSchema, mapPositionSchema,
  mapRegionSchema, mapSummarySchema } from "./map-schema.js";

const id = z.string().min(1).max(160);
const branch = id.default("main");
const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const anchor = { branch, base_node_hash: hash, turn: z.number().int().nonnegative(), round_id: id.optional() };
const record = z.record(z.string(), z.unknown());
const decision = decisionIntentSchema.extend({
  ...anchor, seat_id: id, submission_id: id,
  political_identity: z.strictObject({ office: id, appointment: id, person: id, case_id: id.optional() }).optional(),
  model_source: modelSourceSchema.optional(),
});
const bundle = z.strictObject({
  ...anchor, bundle_id: id, rules_version: id, gm_mode: z.enum(["human", "llm", "hybrid"]),
  frozen_submission_hashes: z.array(hash), loaded_skills: z.array(z.string()),
  rulings: z.array(record), commands: z.array(record), skill_uses: z.array(skillUseSchema).optional(),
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
const deliveryOptions = draftSelection.extend({ receipt_only: z.boolean().optional() });
function withoutPayload<T extends { readonly payload: unknown }>({ payload: _payload, ...receipt }: T) {
  return receipt;
}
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
  gm_list_documents: operation(gm,"查询各版原文、有效签名及待签方",true,atBranch,(r,t,a)=>r.documents(t,a.branch)),
  seat_list_documents: operation(seat,"查询本国参与的待审协议与缺签方",true,noArgs,(r,t)=>r.seatDocuments(t)),
  seat_read_events: operation(seat,"读取本国已送达的事件通知",true,noArgs,(r,t)=>r.seatEvents(t)),
  sign_history: operation(seat,"本人签署完整协议版本",false,eventSchema,(r,t,a)=>r.signHistory(t,a)),
  gm_preview_history: operation(gm,"按时刻预览事件与到期结算，base 为分支头摘要",true,historyPlan,(r,t,a)=>r.previewHistory(t,a)),
  gm_commit_history: operation(gm,"按预览摘要提交事件并保存当前时刻",false,historyPlan.extend({digest:hash}),(r,t,{digest,...a})=>r.commitHistory(t,a,digest)),
  gm_execution_log: operation(gm,"按试算摘要或游标查每项裁定与命令回执状态。preview 仅试算，commit 为已发布。",true,
    z.strictObject({after:z.int().nonnegative().default(0),limit:z.int().min(1).max(200).default(50),bundle_digest:hash.optional()}),
    (r,t,a)=>r.executionLog(t,a.after,a.limit,a.bundle_digest)),
  gm_operation_log: operation(gm,"按序号查询脱敏操作日志，包含预览、发布、授权失败、输入摘要和节点引用",true,
    z.strictObject({after:z.int().nonnegative().default(0),limit:z.int().min(1).max(200).default(50)}),
    (r,t,a)=>r.operationLog(t,a.after,a.limit)),
  gm_history_at: operation(gm,"查指定时刻地块实控、州首府归集、行政主张、有效关系与待付款",true,z.strictObject({branch,at:instant,tile:z.int().positive()}),(r,t,a)=>r.historyAt(t,a.branch,a.at,a.tile)),
  gm_read_history: operation(gm,"按时刻和获知方查询事件",true,z.strictObject({branch,at:instant,country:id.optional()}),(r,t,a)=>r.readHistory(t,a.branch,a.at,a.country)),
  round_status: operation(all, "读取当前分支和收单状态", true, atBranch, (r, t, a) => r.roundStatus(t, a.branch)),
  query_map: operation(all, "读取当前凭证获准的地图叠层、市场、通道和军力", true, atBranch, (r, t, a) => r.mapView(t, a.branch)),
  gm_map_summary: operation(gm, "汇总节点上的国家、市场区和地图缺陷", true, mapSummarySchema, (r, t, a) => r.mapSummary(t, a)),
  gm_map_image: operation(gm, "按分支或祖先节点绘制实控、归属、州或区域 PNG，须挂载同一底图", true,
    imageQuery.omit({ map:true }).extend({branch,node_hash:hash.optional()}), (r,t,a) => r.mapImage(t,a)),
  gm_query_map_region: operation(gm, "用国家、市场区、州、边界框或边境距离分页查询陆地省份", true, mapRegionSchema,
    (r, t, a) => r.queryMapRegion(t, a)),
  gm_audit_map_topology: operation(gm, "分页审计地图拓扑与锚定缺陷，返回可复用的地图操作", true, mapAuditSchema,
    (r, t, a) => r.auditMap(t, a)),
  gm_find_map_path: operation(gm, "查询连续陆路、铁路、海路或混合路径", true, mapPathSchema, (r, t, a) => r.findMapPath(t, a)),
  gm_query_map_infrastructure: operation(gm, "按节点分页查河段、设施、生效工况及关联货运通道", true,
    mapInfrastructureSchema, (r, t, a) => r.queryMapInfrastructure(t, a)),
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
  query_waterborne_freight: operation(all, "按节点、分类、港口或编号读取获准的水运概要和明细", true, atlasPosition.extend({
    section: z.enum(freightSections).optional(), id: id.optional(), port_id: id.optional(), detail: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(), cursor: id.optional(),
  }), (r, t, a) => r.freightView(t, a)),
  query_transport: operation(all, "按时点、方式、用途及市场范围查询陆水通道、设施、货批和部队补给", true, atlasPosition.extend({
    section: z.enum(transportSections).optional(), mode: z.enum(transportModes).optional(),
    purpose: z.enum(transportPurposes).optional(), range: z.enum(transportRanges).optional(), id: id.optional(),
    market_id: id.optional(), facility_id: id.optional(), detail: z.boolean().optional(), search: z.string().max(120).optional(),
    limit: z.number().int().min(1).max(100).optional(), cursor: hash.optional(),
  }), (r, t, a) => r.transportView(t, a)),
  query_transport_map: operation(all, "读取获准的市场连通图，可选市场区查看进出、区内和有据过境通路", true,
    atlasPosition.extend({ market_id: id.optional() }), (r, t, a) => r.transportMap(t, a)),
  query_supply_map: operation(all, "按国家、货种、窗口查询已授权的补给覆盖和已结算履约", true,
    atlasPosition.extend({ country_id: id.optional(), district_id: id.optional(), good_id: id.optional(),
      month: z.number().int().min(1).optional(), settled_month: z.number().int().nonnegative().optional() }),
    (r, t, a) => r.supplyMap(t, a)),
  estimate_transport: operation(all, "按已公布班期及获准通行情报估查线路", true, atlasPosition.extend({ corridor_id: id }),
    (r, t, a) => r.estimateTransport(t, a.branch, a.corridor_id, a.node_hash)),
  gm_set_transport_read: operation(gm, "设置席位的运输查询账户与指定资源窗口共享调度读权", false, atBranch.extend({
    seat_id: id, owned_actor_ids: z.array(id).max(400),
    transport_dispatch: z.array(z.strictObject({ resource: z.enum(["corridor", "facility", "voyage", "berth"]), resource_id: id,
      from_month: z.number().int().nonnegative(), through_month: z.number().int().nonnegative() })).max(400),
  }), (r, t, a) => r.setTransportRead(t, a.branch, a.seat_id, a)),
  query_ledger: operation(all, "读取本视角的 SNA 账表和可查询产能目录", true, atlasPosition,
    (r, t, a) => r.ledgerView(t, a.branch, a.node_hash)),
  query_country_economy: operation(all, "读取获准的国家经济、生产单位与历史指标", true,
    economyPosition.extend({ country_id: id }), (r, t, a) => r.countryEconomyView(t, a.branch, a.country_id, a.node_hash, a.limit_ticks)),
  query_market_detail: operation(all, "读取获准的市场区物价、主体、通道与历史报价", true,
    economyPosition.extend({ market_zone_id: id }), (r, t, a) => r.marketDetailView(t, a.branch, a.market_zone_id, a.node_hash, a.limit_ticks)),
  query_directives: operation(["host", "seat"], "查组织命令、请求和谈判。席位以实发简报的 actors、contacts、orders 填原单 directive，用 records 的 respond_as、react_as 独立回应。主持可按国家、节点和原单事项查依据与送达。", true,
    directiveQuery, (r, t, a) => r.queryDirectives(t, a)),
  query_formations: operation(all, "查获准单位、人员与物资目录、直属及逐级汇总。可按驻地反查，用 compare_node_hash 对照另一节点", true,
    formationQuerySchema, (r, t, a) => r.queryFormations(t, a)),
  gm_export_formations: operation(gm, "按国家或单位批量导出原生编制、模板与目录映射，未挂接单位单列", true,
    formationExportSchema, (r, t, a) => r.exportFormations(t, a)),
  gm_preview_formation_change: operation(gm, "在轮次间或锁定前批量预览原生编制导入、编辑和转隶，返回差异、阻断项和审签摘要", true,
    formationChangeSchema, (r, t, a) => r.previewFormationChange(t, a)),
  gm_commit_formation_change: operation(gm, "按预览的完整原输入和 digest 原子写入编制，重试返回原回执", false,
    formationCommitSchema, (r, t, { digest, ...change }) => r.commitFormationChange(t, change, digest)),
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
  query_politics: operation(all, "读取节点上的议会、选举与职权。主持可另查政治支持来源、资源、履约和响应，席位仅可读取实收材料", true, govPosition,
    (r, t, a) => r.queryPolitics(t, a)),
  gm_confirm_regional_plan: operation(gm, "活动前按主体和事项核准本回合地方代表、交接与代管", false, regionalPlanSchema,
    (r,t,a) => r.confirmRegionalPlan(t,a)),
  gm_configure_adjudication: operation(gm, "提交或确认本分支的政治审签席位、代管人与规程", false, configureSchema,
    (r, t, a) => r.configureAdjudication(t, a)),
  gm_adjudication_skills: operation(gm,"领取分支已确认的规程正文、版本和摘要。续跑须沿用本版。",true,atBranch,
    (r,t,a)=>r.adjudicationSkills(t,a.branch)),
  gm_adjudication_status: operation(gm, "查看办理来源、议程、待办、规程记录与当前试算差异", true, atBranch,
    (r, t, a) => r.adjudicationStatus(t, a.branch)),
  gm_route_cases: operation(gm,"同一分支原子分流。items 逐案填批次开始前的版本。先 link 到旧案再 open 或 defer，旧案版本自动计入同批合并。",false,
    atBranch.extend({items:z.array(routeSchema.omit({branch:true})).min(1).max(100)}),(r,t,a)=>r.routeCases(t,a.branch,a.items)),
  gm_route_case: operation(gm, "按案件版本立案、合案、转询、暂缓、驳回或仅记录意见", false, routeSchema,
    (r, t, a) => r.routeCase(t, a)),
  gm_prepare_checklist: operation(gm, "调阅本轮初裁或试算复核材料及选用的规程正文", false, checklistSchema,
    (r, t, a) => r.prepareChecklist(t, a)),
  gm_confirm_checklist: operation(gm, "登记本次主持查阅的精确版本和确认标识", false, confirmationSchema,
    (r, t, a) => r.confirmChecklist(t, a)),
  gm_review_turn: operation(gm, "针对试算摘要明确批准、退回重算或保留待审并说明理由", false, reviewSchema,
    (r, t, a) => r.reviewTurn(t, a)),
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
    z.strictObject({ message_id: hash, request_id: id, grant: id, input: politicalInputSchema, model_source: modelSourceSchema.optional() }),
    (r, t, a) => r.submitPolitical(t, { ...a, input: a.input as PoliticalInput } as Parameters<CampaignRuntime["submitPolitical"]>[1])),
  gm_query_seat_identities: operation(gm, "核对在任人物、代表范围、执行权源、操作者和待登记席号", true,
    atBranch, (r, t, a) => r.querySeatIdentities(t, a.branch)),
  gm_query_government: operation(all, "按世界节点读取获准的政府编制", true, govPosition, (r, t, a) => r.queryGovernment(t, a)),
  gm_query_office_work: operation(gm,"按国查询本人办理和会签任务、已收原单、缺件、待恢复及已核验结果",true,
    atBranch.extend({country:id}), (r,t,a) => r.officeWork(t,a.branch,a.country)),
  gm_save_office_work: operation(gm,"从已关闭活动轮按实收原单的 source 批量保存经办草稿，使用政府预览和提交工具审签",false,
    atBranch.extend({country:id,sources:z.array(hash).min(1).max(512),previous:govRef.optional(),
      return_reason:z.string().trim().min(1).max(2000).optional().describe("仅退回签办件时填写，保留本人原意，说明待补条件")}),
    (r,t,a)=>r.saveOfficeWork(t,a.branch,a.country,a.sources,a.previous,a.return_reason)),
  gm_query_personnel: operation(gm, "按历史节点核对岗位、人力、任期和指定议题的人物证据", true,
    govPosition.extend({ country: id, person: id.optional(), issue: id.optional() }), (r,t,a) => r.queryPersonnel(t,a)),
  gm_search_government_nodes: operation(all, "查找获准的政府机构、职位、人物和政治事项", true, govPosition.extend({ query: z.string().max(160) }),
    (r, t, a) => r.searchGovernmentNodes(t, a, a.query)),
  gm_query_matter: operation(gm,"按议案编号核对原案、程序、签收与当前有效委托。可按国家、节点或日期限定。",true,
    govPosition.extend({matter:id}),(r,t,a)=>r.queryMatter(t,a,a.matter)),
  gm_query_political_case: operation(gm, "查看政治事项的程序、证据和生效状态", true,
    govPosition.extend({ case_id: id }), (r, t, a) => r.politicalCase(t, a, a.case_id)),
  gm_list_government_drafts: operation(gm, "列出本分支的政府变更草稿", true, atBranch, (r, t, a) => r.governmentDrafts(t, a.branch)),
  gm_get_government_draft: operation(gm, "查政府变更草稿的当前或旧版本", true,
    govRef.partial({ version: true }), (r, t, a) => r.governmentDraft(t, a)),
  gm_save_government_draft: operation(gm, "保存政府或政治变更。political 中用 configure.support 登记开局估计 estimates 与未来工时和渠道 resources", false,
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
  gm_commit_government_change: operation(gm, "按预览摘要审签政府节点。receipt_only=true 只取节点和日期摘要。", false,
    govRef.extend({ digest: hash,receipt_only:z.boolean().optional() }), (r,t,{receipt_only,digest,...ref})=>{
      const result=r.commitGovernmentChange(t,ref,digest);
      const {node_hash,parent_node_hash,state_hash,branch,sim_date}=result;
      return receipt_only ? {node_hash,parent_node_hash,state_hash,branch,sim_date} : result;
    }),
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
  gm_list_delivery_drafts: operation(gm, "查看草稿和审签版本。pending_only 只列待审和待发件，可指定席位。", true,
    atBranch.extend({pending_only:z.boolean().optional(),seat_id:id.optional()}),
    (r,t,a)=>r.deliveryDrafts(t,a.branch).filter(row=>(!a.pending_only || row.state==="draft" || row.state==="approved")
      && (!a.seat_id || a.seat_id===row.seat_id))),
  gm_list_deliveries: operation(gm, "查看实际投递与读件", true, atBranch, (r, t, a) => r.deliveries(t, a.branch)),
  gm_regenerate_round_drafts: operation(gm, "重新按当前期初与权限生成简报", false, atRound,
    (r, t, a) => r.regenerateRoundDrafts(t, a.round_id)),
  gm_revise_delivery_draft: operation(gm, "修改 GM 说明并保留原草稿版本", false,
    z.strictObject({ version: draftVersion, note: z.string().max(16000), receipt_only: z.boolean().optional() }), (r, t, a) => {
      const row = r.reviseDelivery(t, a.version, a.note);
      return a.receipt_only ? withoutPayload(row) : row;
    }),
  gm_cancel_delivery_draft: operation(gm, "取消指定待发版本", false, draftVersion, (r, t, a) => r.cancelDelivery(t, a)),
  gm_publish_deliveries: operation(gm, "一次确认并投递列出的邀请、活动、简报或回执，失效项单列",
    false, draftSelection.extend({ branch }), (r, t, a) => r.publishDeliveries(t, a.branch, a.versions)),
  gm_approve_delivery: operation(gm, "确认明确列出的草稿版本。receipt_only 可省略重复正文。", false, deliveryOptions, (r, t, a) => {
    const rows = r.approveDeliveries(t, a.versions);
    return a.receipt_only ? rows.map(withoutPayload) : rows;
  }),
  gm_deliver: operation(gm, "将已确认版本正式发送到决策人收件箱。receipt_only 可省略重复正文。", false, deliveryOptions, (r, t, a) => {
    const rows = r.deliver(t, a.versions);
    return a.receipt_only ? rows.map(withoutPayload) : rows;
  }),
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
  gm_query_trial: operation(gm,"按当前试算的 bundle_digest 分页核对实际收付款及指定账户期末现金。指定付款国库时附各月预算执行。可按付款人、收款人或凭据前缀过滤流水。",true,
    atBranch.extend({bundle_digest:hash,payer:id.optional(),payee:id.optional(),reference_prefix:id.optional(),
      offset:z.int().nonnegative().default(0),limit:z.int().min(1).max(100).default(25)}),(r,t,a)=>r.trialLedger(t,a)),
  simulate_turn: operation(gm, "以冻结基点隔离试跑并取得发布摘要。receipt_only=true 省略世界快照，明细按 gm_query_trial 查询。", false,
    z.strictObject({ bundle, rules: record.optional(),receipt_only:z.boolean().optional() }),
    async (r,t,a)=>{
      const result=await r.previewTurn(t,a.bundle as unknown as TurnBundle,a.rules as TurnRules|undefined);
      if(!a.receipt_only || result.kind!=="valid") return result;
      const {preview:{state_hash,preview_digest,conservation,months,receipts},...rest}=result;
      return {...rest,preview:{state_hash,preview_digest,conservation,months,receipts}};
    }),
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
  seat_query_capabilities: operation(seat, "查看依照实发资料与权限计算的可用查询、节点和联系对象", true, noArgs,
    (r, t) => r.seatCapabilities(t)),
  seat_query_public_activity: operation(seat, "按本席实发活动简报查看公开机构、行情、宏观概况和班期", true,
    atBranch.extend({ market_id: id.optional(), market_only: z.boolean().optional() }), (r, t, a) => r.seatPublicActivity(t, a.branch, a.market_id, a.market_only)),
  seat_preflight_decision: operation(seat, "按行动简报检查结构化条款的字段、单位与已公布授权", true, preflightInputSchema,
    (r, t, a) => r.preflightDecision(t, a.base_node_hash, a.command)),
  seat_context: operation(seat, "获取独立的决策上下文标识", true, noArgs, (r, t) => r.seatContext(t)),
  seat_list_messages: operation(seat, "领取本席正式收件增量", true, z.strictObject({ after: z.number().int().nonnegative().optional() }),
    (r, t, a) => r.seatMessages(t, a.after)),
  seat_get_message: operation(seat, "查看本人的一份实发原文", true, z.strictObject({ message_id: id }),
    (r, t, a) => r.seatMessage(t, a.message_id)),
  seat_mark_message_read: operation(seat, "确认读件", false, z.strictObject({ message_id: id }),
    (r, t, a) => r.seatMessage(t, a.message_id, true)),
  seat_letter_status: operation(seat, "查看本席可联络对象和当前通信阶段", true, noArgs, (r, t) => r.seatLetterStatus(t)),
  seat_list_letters: operation(seat, "按序取件，可筛选尚未处理的席间信件", true, z.strictObject({
    after: z.number().int().nonnegative().optional(), pending: z.boolean().optional(),
  }), (r, t, a) => r.seatLetters(t, a.after, a.pending)),
  seat_read_letter: operation(seat, "读取信件并标记已读", false, z.strictObject({ message_id: id }), (r, t, a) => r.readSeatLetter(t, a.message_id)),
  seat_handle_letter: operation(seat, "确认已处理信件且无需回复", false, z.strictObject({ message_id: id }),
    (r, t, a) => r.readSeatLetter(t, a.message_id, true)),
  seat_send_letter: operation(seat, "投递席间信件，reply_to 指向本席收到的原信并完成其待办", false, z.strictObject({
    request_id: id, phase_id: id, recipient: id, text: z.string().trim().min(1).max(8000), reply_to: id.optional(),
  }), (r, t, a) => r.sendSeatLetter(t, a)),
  seat_wait_letters: operation(seat, "在当前阶段等待序号之后的待处理信件", true, z.strictObject({
    phase_id: id, after: z.number().int().nonnegative(), timeout_ms: z.number().int().min(0).max(15000),
  }), (r, t, a, context) => r.waitForOwnLetters(t, { ...a, signal: context?.signal })),
  gm_wait_seat_letters: operation(gm, "等待当前阶段尚待处理的席间新信，返回收件席与序号", true, atBranch.extend({
    phase_id: id, after: z.number().int().nonnegative().default(0), after_answer: z.number().int().nonnegative().optional(),
    timeout_ms: z.number().int().min(0).max(60_000).optional(),
  }), (r, t, a, context) => r.waitForSeatLetters(t, a.branch, { ...a, signal: context?.signal })),
  gm_wait_host_events: operation(gm, "等待本次推演的新提问与阶段进度，使用返回游标继续等待", true, atBranch.extend({
    run_id: id, timeout_ms: z.number().int().min(0).max(3_600_000).optional(),
    cursor: z.strictObject({ campaign: hash, branch, run_id: id, question_after: z.number().int().nonnegative(),
      history_through: z.number().int().nonnegative(), history_answers_through: z.number().int().nonnegative(), events: z.array(id).max(4096) }).optional(),
  }), (r, t, a, context) => r.waitForHostEvents(t, a.branch, { ...a, signal: context?.signal })),
  gm_announce_mail_cutoff: operation(gm, "公告不可延长的通信收尾截止", false, atBranch.extend({
    phase_id: id, tail_ms: z.number().int().min(0).max(300_000),
  }), (r, t, a) => r.announceMailCutoff(t, a.branch, a.phase_id, a.tail_ms)),
  gm_open_political_mail: operation(gm, "为当前已审发议题开启正式通信", false,
    atBranch.extend({ matter: id, deadline: z.iso.datetime() }), (r,t,a) => r.openPoliticalMail(t,a.branch,a.matter,a.deadline)),
  gm_close_political_mail: operation(gm, "结束议事通信", false, atBranch.extend({ phase_id: id }),
    (r,t,a) => r.closePoliticalMail(t,a.branch,a.phase_id)),
  seat_consultation_context: operation(seat, "读取本参与者的近期活动、往来与主持材料", true, noArgs,
    (r,t) => r.consultationContext(t)),
  seat_confirm_answers: operation(seat, "记录成功模型请求所含的答复序号", false,
    z.strictObject({ phase_id: id, sequences: z.array(z.number().int().positive()).min(1).max(128) }),
    (r,t,a) => r.confirmAnswers(t,a.phase_id,a.sequences)),
  seat_wait_gm: operation(seat, "在当前通信窗口等待自己问题的新答复", true,
    z.strictObject({ phase_id: id, question_id: id, after: z.number().int().nonnegative().default(0),
      timeout_ms: z.number().int().min(0).max(60000) }),
    (r,t,a,ctx) => r.waitForGmAnswer(t,{ ...a, signal: ctx?.signal })),
  seat_ask_gm: operation(seat, "向主持私密提问", false, z.strictObject({
    request_id: id, phase_id: id, category: z.enum(["rules", "tool", "briefing", "inquiry", "budget"]),
    text: z.string().trim().min(1).max(8000), message_id: id.optional(),
    budget: z.strictObject({ title: z.string().trim().min(1).max(160), monthly_ceiling: z.number().positive() }).optional(),
  }), (r, t, a) => r.askGm(t, a)),
  seat_list_gm_questions: operation(seat, "读取当前参与者的提问与答复", true, z.strictObject({
    after: z.number().int().nonnegative().optional(), phase_id: id.optional(),
  }), (r, t, a) => r.seatQuestions(t, a.after, a.phase_id)),
  seat_model_inbox: operation(seat, "一次读取未处理席间信件和本阶段新主持答复", true, z.strictObject({
    phase_id: id, after: z.number().int().nonnegative(),
  }), (r, t, a) => r.seatModelInbox(t, a.phase_id, a.after)),
  gm_list_questions: operation(gm, "列出当前分支的席位问答", true, atBranch, (r, t, a) => r.gmQuestions(t, a.branch)),
  seat_propose_trade_agreement: operation(seat, "提出双边过境、清算、援助、贷款、制裁或改约。须双方签署、主持审签，国库付款另验授权", false, z.strictObject({
    request_id: id, recipient: id, terms: agreementTermsSchema,
  }), (r, t, a) => r.proposeTradeAgreement(t, a.request_id, a.recipient, a.terms)),
  seat_sign_trade_agreement: operation(seat, "以本席适用的条约权签署确切条款", false, z.strictObject({
    agreement_id: id,
  }), (r, t, a) => r.signTradeAgreement(t, a.agreement_id)),
  list_trade_agreements: operation(all, "查已公开的协议和履约结果。获准当事席另见本方草案与秘密条款，主持可查审签依据", true, atlasPosition,
    (r, t, a) => r.tradeAgreements(t, a.branch, a.node_hash)),
  gm_approve_trade_agreement: operation(gm, "冻结前复核双签、任职、付款授权、通道与改约依据，批准并列入月度履约", false, z.strictObject({
    agreement_id: id,
  }), (r, t, a) => r.approveTradeAgreement(t, a.agreement_id)),
  gm_stage_budget_proposal: operation(gm, "由席位预算提案建立议事草稿并指定适用表决程序", false, z.strictObject({
    question_id: id, matter_id: id, jurisdiction: id, deadline: z.iso.date(),
    steps: z.array(voteRuleSchema).min(1).max(32), signers: z.array(id).max(128),
  }), (r, t, { question_id, ...agenda }) => r.stageBudgetProposal(t, question_id, agenda as Parameters<CampaignRuntime["stageBudgetProposal"]>[2])),
  gm_resolve_question: operation(gm, "答复、转正式投递或延后席位提问", false, z.strictObject({
    question_id: id, request_id: id, disposition: z.enum(["answered", "forwarded", "deferred"]),
    text: z.string().trim().min(1).max(8000), draft_id: id.optional(),
    source: z.strictObject({ kind: z.enum(["record", "interview", "report", "estimate"]),
      origin: z.string().trim().min(1).max(500), date: z.iso.date(), revisit: z.iso.date().optional() }).optional(),
  }), (r, t, { question_id, ...resolution }) => r.resolveGmQuestion(t, question_id, resolution)),
  seat_query_scoped: operation(seat, "在本席冻结视角内查账", true, z.strictObject({
    view: z.enum(["accounts", "forces", "logistics", "mandates", "intel", "sna", "map"]),
    id: id.optional(),
  }), (r, t, a) => r.queryView(t, a.view, a.id)),
  gm_pending_review: operation(gm, '恢复协商轮当前待审试算的命令、裁定与回执', true, atBranch, (r,t,a)=>r.pendingReview(t,a.branch)),
  gm_read_assistance: operation(gm, '按当前任职者查看本轮指定事项的原文、译文和待补记录', true,
    conversation.extend({branch,seat_id:id}), (r,t,{branch,seat_id,...scope})=>r.grantAssistant(t,branch,seat_id,scope).history()),
  gm_intake_progress: operation(gm, '查看各席协商进度、异常和待签署摘要', true, atBranch, (r,t,a)=>r.intakeProgress(t,a.branch)),
  gm_require_intake_review: operation(gm, '启用当前轮次发布前审签', false, atBranch.extend({round_id:id}),
    (r,t,a)=>r.requireIntakeReview(t,a.branch,a.round_id)),
  gm_approve_trial: operation(gm, '签署当前试算并保留裁定理由', false,
    atBranch.extend({bundle_digest:hash,reason:z.string().trim().min(1).max(2000)}), (r,t,a)=>r.approveTrial(t,a.branch,a.bundle_digest,a.reason)),
  gm_review_intake: operation(gm, "按席位查看当前原单和版本摘要", true, atBranch, (r,t,a) => r.intakeReview(t,a.branch)),
  gm_return_submission: operation(gm, "冻结前按版本退回本人澄清，保留原单", false, atBranch.extend({round_id:id,seat_id:id,content_hash:hash,reason:z.string().trim().min(1).max(2000)}),
    (r,t,a) => r.returnSubmission(t,a.branch,a.round_id,a.seat_id,a.content_hash,a.reason)),
  seat_ask_ga: operation(seat, '向 GM 组 GA 发送原文，仅供协商，不送审', false,
    assistanceMessage, (r,t,a)=>r.askAssistant(t,a)),
  seat_ga_history: operation(seat, '查看本人当前事项的协商记录与候选预检', true,
    conversation, (r,t,a)=>r.assistanceHistory(t,a)),
  seat_confirm_ga: operation(seat, '明确确认当前候选并送审，choice 为从零开始的候选序号', false,
    confirmation, (r,t,a)=>r.confirmAssistance(t,a)),
  seat_check_references: operation(seat, '按当轮实发材料核对引用，返回不可核实的下标', true,
    z.strictObject({round_id:id,refs:z.array(id).max(4000)}), (r,t,a)=>r.checkReferences(t,a.round_id,a.refs)),
  seat_withdraw_submission: operation(seat,'本人撤回未冻结的指定版本，保留原单和原因',false,
    atRound.extend({content_hash:hash,reason:z.string().trim().min(1).max(1990)}),
    (r,t,a)=>r.withdrawSubmission(t,a.round_id,a.content_hash,a.reason)),
  seat_returned_submissions: operation(seat, "查看本轮本人退回记录，用新编号重新提交", true, atRound, (r,t,a) => r.returnedSubmissions(t,a.round_id)),
  seat_get_submission: operation(seat, "核对本参与者的已提交原单", true, atRound, (r, t, a) => r.ownSubmission(t, a.round_id)),
  seat_submit_decision: operation(seat, "提交本轮工单 orders，每项只需 content，可用 references 引用本人实收文件或待办。空数组明确弃权。兼容旧 decision。", false,
    z.strictObject({ decision:decision.optional(), orders:orderList.optional(), briefing_id:id.optional() }),
    (r,t,a) => {
      if (a.decision && !a.orders && !a.briefing_id) return {content_hash:r.submit(t,a.decision as Parameters<CampaignRuntime['submit']>[1])};
      if (!a.orders || a.decision) throw new RuntimeError('ERR_INVALID_INPUT');
      const packet = r.getBriefing(t);
      if (!packet.round_id || a.briefing_id && packet.briefing_id !== a.briefing_id) throw new RuntimeError('ERR_STALE_ROUND');
      const previous = r.returnedSubmissions(t,packet.round_id).at(-1);
      const order = orderItems(a.orders);
      return {content_hash:r.submit(t,{...order,branch:packet.branch,turn:packet.turn,round_id:packet.round_id,
        seat_id:packet.seat_id,base_node_hash:packet.base_node_hash,submission_id:digest([packet.briefing_id,previous?.content_hash ?? null,order]),
        ...(packet.political_identity && {political_identity:packet.political_identity})})};
    }),
  seat_list_offers: operation(seat, "读取本席参与的正式提议与答复", true, noArgs, (r, t) => r.getOffers(t)),
  seat_make_offer: operation(seat, "向指定席位发送正式提议", false,
    z.strictObject({ request_id: id, recipient: id, proposal: z.string().min(1).max(8000) }),
    (r, t, a) => r.offer(t, a.request_id, a.recipient, a.proposal)),
  seat_respond: operation(seat, "以正式答复接受或拒绝指定提议", false,
    z.strictObject({ offer_id: id, response: z.enum(["accepted", "rejected"]) }), (r, t, a) => r.respond(t, a.offer_id, a.response)),
  seat_get_history: operation(seat, "读取当前分支祖先节点上本席的简报原文", true, noArgs, (r, t) => r.history(t)),
  seat_get_receipt: operation(seat, "读取祖先节点绑定的本席确定性事实回执", true, atNode,
    (r, t, a) => r.readReceipt(t, a.node_hash)),
  seat_query_receipt: operation(seat, "按项目、批次、续页读取本席有效实发的结算证据", true, atNode.extend({
    section: z.enum(receiptSections).optional(), item_id: id.optional(), batch_id: id.optional(),
    cursor: id.optional(), limit: z.number().int().min(1).max(100).optional(),
  }), (r, t, { node_hash, ...query }) => r.modelReceiptPage(t, node_hash, query)),
  seat_model_history: operation(seat, "获取本席有效实发的模型历史索引、回执小结及续办事项", true, z.strictObject({
    reference: z.boolean().optional(), include_facts: z.boolean().optional(),
  }), (r, t, a) => r.modelHistory(t, a.reference, a.include_facts)),
  seat_model_document: operation(seat, "查阅本席有效实发的说明、战报或活动记录", true, z.strictObject({
    message_id: id,
  }), (r, t, a) => r.modelDocument(t, a.message_id)),
  seat_carry_items: operation(seat, "读取已实发、可在后续月份重新确认的原单条款", true, noArgs, (r, t) => r.seatCarryItems(t)),
  seat_get_narrative: operation(seat, "读取祖先节点上本席的指定战报版本", true,
    z.strictObject({ node_hash: hash, version: z.number().int().positive() }), (r, t, a) => r.readNarrative(t, a.node_hash, a.version)),
  gm_open_activity_round: operation(gm, "开启本分支每回合常规活动轮并向启用席位发放公开简报", false,
    z.strictObject({
      branch,
      deadline: z.iso.datetime(),
      seat_ids: z.array(id).min(1).max(200).optional(),
      include_political_actors: z.boolean().optional(),
      notes: z.record(id,z.string().max(16000)).optional(),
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
          kind: z.enum(["public_statement", "policy_initiative", "coalition_outreach", "local_petition", "diplomatic_note", "internal_prep","office_work"]),
          office_work:officeWorkSchema.optional(),
          title: z.string().trim().min(1).max(200),
          detail: z.string().trim().min(1).max(4000),
          target_seat_id: id.optional(),
          visibility: z.enum(["public", "direct", "gm_only"]),
        })).max(12),
        summary: z.string().max(1000).optional(),
        model_source: modelSourceSchema.optional(),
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
  if (!op) throw new RuntimeError("ERR_SCOPE");
  const run=()=>{
    if(!op.roles.includes(role))throw new RuntimeError("ERR_SCOPE");
    return op.invoke(runtime,token,input,context);
  };
  const fullAudit = !op.readOnly || name.startsWith("gm_preview_") || name === "simulate_turn" || name === "verify_replay";
  return runtime.auditOperation(token, name, input, run, fullAudit ? "all" : "failures");
}
