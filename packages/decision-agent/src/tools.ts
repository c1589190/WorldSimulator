import { type RegisteredTool, type ScopedToolkitHints, type AgentToolTraceEntry, type AgentToolErrorEntry, type ToolOptions, type OpenAiToolDefinition, type AgentToolExecution } from "./tools/registry.js";
import { type SeatCapabilities } from "@worldsim/runtime";
import { registerMail } from "./tools/mail.js";
import { registerDecision } from "./tools/decision.js";
import { registerFreight } from "./tools/freight.js";
import { registerWorld } from "./tools/world.js";
import { registerOffers } from "./tools/offers.js";
import { registerWorkspace } from "./tools/workspace.js";
import { registerResearch } from "./tools/research.js";
import { WorkspaceError } from "./workspace.js";
import { WebResearchError } from "./search/types.js";
import { RuntimeMcpError } from "@worldsim/runtime/seat-client";

export class AgentToolkit {
  private readonly registry = new Map<string, RegisteredTool>();
  private readonly maxResultChars: number;
  private readonly scopedHints?: ScopedToolkitHints | undefined;
  private capabilities?: SeatCapabilities;
  private readonly traces: AgentToolTraceEntry[] = [];
  private readonly errorLog: AgentToolErrorEntry[] = [];

  constructor(options: ToolOptions) {
    this.maxResultChars = Math.max(1000, options.maxResultChars ?? 12_000);
    this.scopedHints = options.scopedHints;
    const register = (tool: RegisteredTool): void => {
      this.registry.set(tool.spec.function.name, tool);
    };
    registerMail(options, register);
    registerDecision(options, register, () => this.refreshCapabilities(options.callMcp));
    registerFreight(options, register);
    registerWorld(options, register);
    registerOffers(options, register);
    registerWorkspace(options, register);
    registerResearch(options, register);
  }

  async refreshCapabilities(call: <T>(name: string, body?: Record<string, unknown>) => Promise<T>): Promise<SeatCapabilities> {
    this.capabilities = await call<SeatCapabilities>("seat_query_capabilities");
    return this.capabilities;
  }

  definitions(): readonly OpenAiToolDefinition[] {
    const capability = this.capabilities;
    const specs = [...this.registry.values()].map(entry => entry.spec);
    if (!capability) return specs;
    const blocked = [
      ...(!capability.organization ? ["world_query_directives"] : []),
      ...(!capability.government ? ["world_query_government"] : []),
      ...(!capability.politics ? ["world_query_politics", "world_political_inbox", "world_submit_political"] : []),
      ...(!capability.budget_proposal ? ["world_propose_budget_bill"] : []),
      ...(!capability.trade_agreements ? ["world_sign_trade_agreement", "world_propose_trade_agreement","world_sign_document","world_list_documents"] : []),
      ...(!capability.views.includes("capacity") ? ["world_query_capacity"] : []),
      ...(!capability.views.includes("sna") ? ["world_query_population"] : []),
      ...(!capability.views.includes("forces") ? ["world_query_formations"] : []),
      ...(!capability.economy ? ["world_query_country_economy", "world_query_market_detail"] : []),
      ...(!capability.transport ? ["world_query_transport"] : []),
      ...(!(capability.transport_network ?? capability.views.includes("logistics")) ? ["world_query_waterborne_freight",
        "world_query_transport_map", "world_query_supply_map", "world_estimate_transport"] : []),
      ...(!capability.views.some(view => view !== "capacity") ? ["world_query_scoped"] : []),
      ...(!capability.preflight ? ["world_preflight_decision"] : []),
      ...(!capability.receipt_nodes.length ? ["world_get_receipt", "world_carry_items"] : []),
      ...(!capability.activity ? ["world_activity_public"] : []),
      ...(!capability.offers ? ["diplomacy_list_offers"] : []),
      ...(!capability.formal_contacts.length ? ["diplomacy_make_offer"] : []),
      ...(!capability.offers || capability.window?.phase !== "decision" ? ["diplomacy_respond_offer"] : []),
    ];
    return specs.filter(spec => !blocked.includes(spec.function.name)).map(spec => {
      if (spec.function.name !== "world_send_letter" || !capability.contacts?.length) return spec;
      // Show only the current seat's disclosed contacts. The live authorizations can change before sending.
      const contacts = JSON.stringify(capability.contacts.slice(0, 32));
      return { ...spec, function: { ...spec.function, description:
        `${spec.function.description}。recipient 使用完整席位编号。当前联系人示例 ${contacts}。变动后用 world_letter_status 刷新。` } };
    });
  }

  errors(): readonly AgentToolErrorEntry[] {
    return this.errorLog;
  }

  trace(): readonly AgentToolTraceEntry[] {
    return this.traces;
  }

  private scopeErrorHint(tool: string, args: unknown): string | undefined {
    const obj = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined;
    if (tool === "world_query_scoped") {
      const view = typeof obj?.view === "string" ? obj.view : undefined;
      const allowed = this.scopedHints?.allowedViews;
      if (view && allowed && !allowed.includes(view)) {
        return `视图 "${view}" 不在本席获准视图列表 [${allowed.join(", ")}] 内。`;
      }
      const entityIds = view ? this.scopedHints?.viewEntityIds?.[view] : undefined;
      if (view === "map" && obj?.id !== undefined) {
        return "map 视图不支持传入 id 参数，请省略 id 直接调用。";
      }
      const idPreview = entityIds && entityIds.length > 0
        ? ` 当前视图已知合法 ID 示例: [${entityIds.slice(0, 25).join(", ")}]${entityIds.length > 25 ? ` (共${entityIds.length}项)` : ""}`
        : "";
      return `请检查 view 是否在 [${allowed?.join(", ") ?? "accounts,forces,logistics,mandates,intel,sna,map"}] 内，或省略 id 直接查询全部条目。${idPreview}`;
    }
    if (tool === "diplomacy_make_offer") {
      const peers = this.scopedHints?.counterpartySeatIds;
      const gmCountries = this.scopedHints?.gmManagedCountries;
      const peerNote = peers && peers.length > 0
        ? `本轮可发盘的活跃决策席位仅限: [${peers.join(", ")}]。`
        : "仅可向本轮处于开放受理状态的活跃决策席位发送正式提议。";
      const gmNote = gmCountries && gmCountries.length > 0
        ? `以下国家由 GM 代管、无独立外交席位: [${gmCountries.join(", ")}]，对其外交通告请在决策单条款中直接提交 GM。`
        : "";
      return `${peerNote}${gmNote}`;
    }
    if (tool === "world_send_letter") {
      return "用 world_letter_status 核对发信窗口与可联络席位。回复时核对原信编号与发件席。";
    }
    if (tool === "world_ask_gm") {
      return "可省略 message_id。引用实发简报或回执时使用该通知的编号。席间信件请在问题正文说明。";
    }
    if (tool === "world_get_receipt") {
      return "用 world_capabilities 的 receipt_nodes 选择本席已收到的回执节点。";
    }
    if (tool.startsWith("world_query_")) {
      const historic = obj?.node_hash === undefined ? "" : "查询当前资料时省略 node_hash。";
      return `仅可读取实发简报及其允许的国家、市场区或机构。${historic}有公开活动简报时先用该简报中的资料。`;
    }
    return undefined;
  }

  async execute(name: string, rawArgs: string, signal?: AbortSignal): Promise<AgentToolExecution> {
    const start = Date.now();
    const tool = this.registry.get(name);
    if (!tool) {
      const error = `未知或未启用的工具: ${name}`;
      const hint = "请从当前提供的工具列表选择，查询席位能力可用 world_capabilities。";
      this.errorLog.push({ tool: name, error });
      this.traces.push({ tool: name, ok: false, duration_ms: Date.now() - start });
      return { ok: false, tool: name, output: JSON.stringify({ ok: false, error, hint }), error };
    }

    let parsedArgs: unknown;
    try {
      parsedArgs = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch {
      const error = "工具参数不是合法 JSON 对象";
      this.errorLog.push({ tool: name, error });
      this.traces.push({ tool: name, ok: false, duration_ms: Date.now() - start });
      return { ok: false, tool: name, output: JSON.stringify({ ok: false, error }), error };
    }

    const validated = tool.schema.safeParse(parsedArgs);
    if (!validated.success) {
      const issues = validated.error.issues.map(issue => ({ field: issue.path.map(String).join("."), message: issue.message }));
      const error = `参数校验失败: ${issues.map(i => i.field ? `${i.field}：${i.message}` : i.message).join("，")}`.slice(0, 300);
      const hint = issues.some(issue => issue.field === "node_hash")
        ? "请使用实发资料中的完整节点哈希。查当前获准资料时省略 node_hash。"
        : undefined;
      this.errorLog.push({ tool: name, error });
      this.traces.push({ tool: name, ok: false, duration_ms: Date.now() - start });
      return { ok: false, tool: name, output: JSON.stringify({ ok: false, error, fields: issues.map(issue => issue.field),
        ...(hint ? { hint } : {}) }), error };
    }

    try {
      const result = await tool.run(validated.data, signal);
      let output = JSON.stringify({ ok: true, result });
      if (output.length > this.maxResultChars) {
        output = JSON.stringify({
          ok: true,
          truncated: true,
          original_chars: output.length,
          preview: output.slice(0, this.maxResultChars - 120),
        });
      }
      this.traces.push({ tool: name, ok: true, duration_ms: Date.now() - start });
      return { ok: true, tool: name, output };
    } catch (err) {
      const error =
        err instanceof WorkspaceError || err instanceof WebResearchError || err instanceof RuntimeMcpError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message.slice(0, 300)
            : "工具执行失败";
      const code = err instanceof RuntimeMcpError ? err.code : undefined;
      const hint = code === "ERR_SCOPE" ? this.scopeErrorHint(name, validated.data) :
        code === "ERR_TRANSPORT_DISCONNECT" ? "运行时连接中断，可重试。写请求请沿用原请求编号。" : undefined;
      this.errorLog.push({ tool: name, error });
      this.traces.push({ tool: name, ok: false, duration_ms: Date.now() - start });
      return {
        ok: false,
        tool: name,
        output: JSON.stringify({ ok: false, error, ...(code ? { code } : {}), ...(hint ? { hint } : {}) }),
        error,
      };
    }
  }
}
export { type OpenAiToolDefinition, type AgentToolTraceEntry, type AgentToolErrorEntry, type AgentToolExecution, findDeliveredBriefing, type ScopedToolkitHints } from "./tools/registry.js";
