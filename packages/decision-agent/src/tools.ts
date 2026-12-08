import { z } from "zod";
import { RuntimeMcpError } from "@worldsim/runtime/seat-client";
import type { WebResearchTool } from "./search/service.js";
import { WebResearchError } from "./search/types.js";
import { type SeatWorkspace, WorkspaceError } from "./workspace.js";

export interface OpenAiToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

export interface AgentToolTraceEntry {
  readonly tool: string;
  readonly ok: boolean;
  readonly duration_ms: number;
}

export interface AgentToolErrorEntry {
  readonly tool: string;
  readonly error: string;
}

export interface AgentToolExecution {
  readonly ok: boolean;
  readonly tool: string;
  readonly output: string;
  readonly error?: string | undefined;
}

interface RegisteredTool {
  readonly spec: OpenAiToolDefinition;
  readonly schema: z.ZodType;
  readonly run: (args: unknown, signal?: AbortSignal) => Promise<unknown>;
}

const idSchema = z.string().min(1).max(160);
const hashSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);

function defineTool<S extends z.ZodType>(
  name: string,
  description: string,
  parameters: Readonly<Record<string, unknown>>,
  schema: S,
  run: (args: z.output<S>, signal?: AbortSignal) => Promise<unknown>,
): RegisteredTool {
  return {
    spec: {
      type: "function",
      function: { name, description, parameters },
    },
    schema,
    run: (args, signal) => run(args as z.output<S>, signal),
  };
}

export interface ScopedToolkitHints {
  readonly allowedViews?: readonly string[] | undefined;
  readonly viewEntityIds?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly counterpartySeatIds?: readonly string[] | undefined;
  readonly gmManagedCountries?: readonly string[] | undefined;
}

export class AgentToolkit {
  private readonly registry = new Map<string, RegisteredTool>();
  private readonly maxResultChars: number;
  private readonly scopedHints?: ScopedToolkitHints | undefined;
  private readonly traces: AgentToolTraceEntry[] = [];
  private readonly errorLog: AgentToolErrorEntry[] = [];

  constructor(options: {
    readonly branch: string;
    readonly seatId: string;
    readonly roundId: string;
    readonly simDate?: string | undefined;
    readonly dryRun: boolean;
    readonly mode?: "decision" | "activity" | undefined;
    readonly restrictToActivityPublic?: boolean | undefined;
    readonly callMcp: <T>(name: string, body?: Record<string, unknown>) => Promise<T>;
    readonly workspace?: SeatWorkspace | undefined;
    readonly webResearch?: WebResearchTool | undefined;
    readonly maxResultChars?: number | undefined;
    readonly scopedHints?: ScopedToolkitHints | undefined;
  }) {
    this.maxResultChars = Math.max(1000, options.maxResultChars ?? 12_000);
    this.scopedHints = options.scopedHints;
    const { branch, seatId, roundId, simDate, dryRun, callMcp, workspace, webResearch } = options;
    const mode = options.mode ?? "decision";
    const includeRestrictedQueries = !(mode === "activity" && options.restrictToActivityPublic);

    const register = (tool: RegisteredTool): void => {
      this.registry.set(tool.spec.function.name, tool);
    };

    if (includeRestrictedQueries) {

    register(defineTool(
      "world_query_country_economy",
      "查询本席获准的国家宏观经济、财政报告、银行与生产单位时序详情",
      {
        type: "object",
        additionalProperties: false,
        required: ["country_id"],
        properties: {
          country_id: { type: "string", description: "国家代码，如 DE、GB、FR" },
          limit_ticks: { type: "integer", minimum: 1, maximum: 24, description: "返回最近几期（默认6）" },
          node_hash: { type: "string", description: "可选历史节点 sha256 哈希" },
        },
      },
      z.strictObject({
        country_id: idSchema,
        limit_ticks: z.number().int().min(1).max(24).optional(),
        node_hash: hashSchema.optional(),
      }),
      args => callMcp("query_country_economy", {
        branch,
        country_id: args.country_id,
        limit_ticks: args.limit_ticks ?? 6,
        ...(args.node_hash ? { node_hash: args.node_hash } : {}),
      }),
    ));

    register(defineTool(
      "world_query_market_detail",
      "查询本席获准的指定市场区物价、限价、配给、市场法令、人口与运输线路详情",
      {
        type: "object",
        additionalProperties: false,
        required: ["market_zone_id"],
        properties: {
          market_zone_id: { type: "string", description: "市场区 ID，如 DE-WEST、GB-SOUTH" },
          limit_ticks: { type: "integer", minimum: 1, maximum: 24 },
          node_hash: { type: "string" },
        },
      },
      z.strictObject({
        market_zone_id: idSchema,
        limit_ticks: z.number().int().min(1).max(24).optional(),
        node_hash: hashSchema.optional(),
      }),
      args => callMcp("query_market_detail", {
        branch,
        market_zone_id: args.market_zone_id,
        limit_ticks: args.limit_ticks ?? 6,
        ...(args.node_hash ? { node_hash: args.node_hash } : {}),
      }),
    ));

    register(defineTool(
      "world_query_population",
      "查询本席获准国家的各人口群体规模、就业、现金与民生满足度",
      {
        type: "object",
        additionalProperties: false,
        required: ["country_id"],
        properties: {
          country_id: { type: "string" },
          node_hash: { type: "string" },
        },
      },
      z.strictObject({
        country_id: idSchema,
        node_hash: hashSchema.optional(),
      }),
      args => callMcp("query_population", {
        branch,
        country_id: args.country_id,
        ...(args.node_hash ? { node_hash: args.node_hash } : {}),
      }),
    ));

    register(defineTool(
      "world_query_capacity",
      "查询本席获准的四口径战略产能（装机、原料、库存、可动员调拨）",
      {
        type: "object",
        additionalProperties: false,
        required: ["country_id", "good_id"],
        properties: {
          country_id: { type: "string" },
          good_id: { type: "string", description: "商品 ID，如 steel、coal、grain" },
          node_hash: { type: "string" },
        },
      },
      z.strictObject({
        country_id: idSchema,
        good_id: idSchema,
        node_hash: hashSchema.optional(),
      }),
      args => callMcp("query_capacity", {
        branch,
        country_id: args.country_id,
        good_id: args.good_id,
        ...(args.node_hash ? { node_hash: args.node_hash } : {}),
      }),
    ));

    register(defineTool(
      "world_query_scoped",
      "按冻结视角读取账户、军力、物流、授权指令、情报、SNA 或地图视图",
      {
        type: "object",
        additionalProperties: false,
        required: ["view"],
        properties: {
          view: { type: "string", enum: ["accounts", "forces", "logistics", "mandates", "intel", "sna", "map"] },
          id: { type: "string", description: "可选目标实体 ID" },
        },
      },
      z.strictObject({
        view: z.enum(["accounts", "forces", "logistics", "mandates", "intel", "sna", "map"]),
        id: idSchema.optional(),
      }),
      args => callMcp("seat_query_scoped", {
        view: args.view,
        ...(args.id ? { id: args.id } : {}),
      }),
    ));
    }

    register(defineTool(
      "world_query_politics",
      "查询获准的政治议案、议席表决与职权状态",
      {
        type: "object",
        additionalProperties: false,
        properties: {
          country: { type: "string" },
          node_hash: { type: "string" },
        },
      },
      z.strictObject({
        country: idSchema.optional(),
        node_hash: hashSchema.optional(),
      }),
      args => callMcp("query_politics", {
        branch,
        ...(args.country ? { country: args.country } : {}),
        ...(args.node_hash ? { node_hash: args.node_hash } : {}),
      }),
    ));

    register(defineTool(
      "world_query_government",
      "查询获准的政府内阁机构、职位与任免编制",
      {
        type: "object",
        additionalProperties: false,
        properties: {
          country: { type: "string" },
          node_hash: { type: "string" },
        },
      },
      z.strictObject({
        country: idSchema.optional(),
        node_hash: hashSchema.optional(),
      }),
      args => callMcp("gm_query_government", {
        branch,
        ...(args.country ? { country: args.country } : {}),
        ...(args.node_hash ? { node_hash: args.node_hash } : {}),
      }),
    ));

    if (mode === "decision") {
      register(defineTool(
        "diplomacy_list_offers",
        "查看本席收到的或已发出的正式外交提议与答复状态",
        { type: "object", additionalProperties: false, properties: {} },
        z.strictObject({}),
        () => callMcp("seat_list_offers", {}),
      ));

      register(defineTool(
        "diplomacy_make_offer",
        "向另一国决策席发送正式外交提议或协定草案",
        {
          type: "object",
          additionalProperties: false,
          required: ["request_id", "recipient", "proposal"],
          properties: {
            request_id: { type: "string", description: "本席幂等请求号，如 offer-fr-01" },
            recipient: { type: "string", description: "对方席位 ID，如 government:FR/FR/premier" },
            proposal: { type: "string", description: "具体正式提议内容" },
          },
        },
        z.strictObject({
          request_id: idSchema,
          recipient: idSchema,
          proposal: z.string().trim().min(1).max(8000),
        }),
        async args => {
          if (dryRun) {
            return { dry_run: true, skipped: true, reason: "dryRun 模式下不发送正式外交提议" };
          }
          return callMcp("seat_make_offer", args);
        },
      ));

      register(defineTool(
        "diplomacy_respond_offer",
        "正式接受或拒绝收到的某项外交提议",
        {
          type: "object",
          additionalProperties: false,
          required: ["offer_id", "response"],
          properties: {
            offer_id: { type: "string" },
            response: { type: "string", enum: ["accepted", "rejected"] },
          },
        },
        z.strictObject({
          offer_id: idSchema,
          response: z.enum(["accepted", "rejected"]),
        }),
        async args => {
          if (dryRun) {
            return { dry_run: true, skipped: true, reason: "dryRun 模式下不提交正式外交答复" };
          }
          return callMcp("seat_respond", args);
        },
      ));
    } else {
      register(defineTool(
        "activity_list_feed",
        "读取当前分支历史常规活动轮上的公开表态与发给本席的定向照会",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
        },
        z.strictObject({ limit: z.number().int().min(1).max(100).optional() }),
        args => callMcp("seat_list_activity_feed", {
          branch,
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        }),
      ));
    }

    if (workspace) {
      register(defineTool(
        "workspace_list",
        "列出本席沙盒工作区目录与文件（含 00-charter.md、inbox-archive/、working-notes/、drafts/）",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            dir: { type: "string", description: "相对目录，默认空表示根目录" },
            recursive: { type: "boolean" },
          },
        },
        z.strictObject({
          dir: z.string().max(260).optional(),
          recursive: z.boolean().optional(),
        }),
        async args => workspace.workspaceList(args.dir ?? "", {
          ...(args.recursive !== undefined ? { recursive: args.recursive } : {}),
        }),
      ));

      register(defineTool(
        "workspace_read",
        "读取本席工作区内的宪章、收件档案或工作备注文件内容（可按行号分段读取）",
        {
          type: "object",
          additionalProperties: false,
          required: ["path"],
          properties: {
            path: { type: "string" },
            start_line: { type: "integer", minimum: 1 },
            end_line: { type: "integer", minimum: 1 },
            max_chars: { type: "integer", minimum: 200, maximum: 32000 },
          },
        },
        z.strictObject({
          path: z.string().min(1).max(260),
          start_line: z.number().int().positive().optional(),
          end_line: z.number().int().positive().optional(),
          max_chars: z.number().int().min(200).max(32_000).optional(),
        }),
        async args => workspace.workspaceRead(args.path, {
          ...(args.start_line !== undefined ? { startLine: args.start_line } : {}),
          ...(args.end_line !== undefined ? { endLine: args.end_line } : {}),
          ...(args.max_chars !== undefined ? { maxChars: args.max_chars } : {}),
        }),
      ));

      register(defineTool(
        "workspace_write",
        "写入或更新本席工作备注或草案（仅允许 working-notes/ 与 drafts/ 下的文本/Markdown/JSON/YAML/CSV 文件）",
        {
          type: "object",
          additionalProperties: false,
          required: ["path", "content"],
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
        },
        z.strictObject({
          path: z.string().min(1).max(260),
          content: z.string(),
        }),
        async args => workspace.workspaceWrite(args.path, args.content, { roundId }),
      ));

      register(defineTool(
        "workspace_patch",
        "局部替换工作区文件内的指定文本片段（仅限 working-notes/ 与 drafts/）",
        {
          type: "object",
          additionalProperties: false,
          required: ["path", "old_text", "new_text"],
          properties: {
            path: { type: "string" },
            old_text: { type: "string" },
            new_text: { type: "string" },
            replace_all: { type: "boolean" },
          },
        },
        z.strictObject({
          path: z.string().min(1).max(260),
          old_text: z.string().min(1),
          new_text: z.string(),
          replace_all: z.boolean().optional(),
        }),
        async args => workspace.workspacePatch(args.path, args.old_text, args.new_text, {
          roundId,
          ...(args.replace_all !== undefined ? { replaceAll: args.replace_all } : {}),
        }),
      ));

      register(defineTool(
        "workspace_delete",
        "删除本席 working-notes/ 或 drafts/ 下的过时文档",
        {
          type: "object",
          additionalProperties: false,
          required: ["path"],
          properties: {
            path: { type: "string" },
          },
        },
        z.strictObject({ path: z.string().min(1).max(260) }),
        async args => workspace.workspaceDelete(args.path, { roundId }),
      ));
    }

    if (webResearch) {
      register(defineTool(
        "web_search",
        "检索1936年历史背景与宏观/地缘经济公开资料（带本地缓存与每轮配额限制；严禁查询未来剧透年份）",
        {
          type: "object",
          additionalProperties: false,
          required: ["query"],
          properties: {
            query: { type: "string", description: "检索关键词，不超过128字" },
            count: { type: "integer", minimum: 1, maximum: 15 },
          },
        },
        z.strictObject({
          query: z.string().trim().min(1).max(128),
          count: z.number().int().min(1).max(15).optional(),
        }),
        (args, signal) => webResearch.search(
          { seatId, roundId, ...(simDate !== undefined ? { simDate } : {}) },
          { query: args.query, ...(args.count !== undefined ? { count: args.count } : {}) },
          signal,
        ),
      ));

      register(defineTool(
        "web_fetch",
        "抓取某条公开网页检索结果的正文摘要以核实细节（受内网 SSRF 防护与配额约束）",
        {
          type: "object",
          additionalProperties: false,
          required: ["url"],
          properties: {
            url: { type: "string" },
          },
        },
        z.strictObject({ url: z.string().trim().min(1).max(1000) }),
        (args, signal) => webResearch.fetch(
          { seatId, roundId, ...(simDate !== undefined ? { simDate } : {}) },
          { url: args.url },
          signal,
        ),
      ));
    }
  }

  definitions(): readonly OpenAiToolDefinition[] {
    return [...this.registry.values()].map(entry => entry.spec);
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
    return undefined;
  }

  async execute(name: string, rawArgs: string, signal?: AbortSignal): Promise<AgentToolExecution> {
    const start = Date.now();
    const tool = this.registry.get(name);
    if (!tool) {
      const error = `未知或未启用的工具: ${name}`;
      this.errorLog.push({ tool: name, error });
      this.traces.push({ tool: name, ok: false, duration_ms: Date.now() - start });
      return { ok: false, tool: name, output: JSON.stringify({ ok: false, error }), error };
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
      const error = `参数校验失败: ${validated.error.issues.map(i => i.message).join("; ")}`.slice(0, 300);
      this.errorLog.push({ tool: name, error });
      this.traces.push({ tool: name, ok: false, duration_ms: Date.now() - start });
      return { ok: false, tool: name, output: JSON.stringify({ ok: false, error }), error };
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
      const hint = err instanceof RuntimeMcpError && err.code === "ERR_SCOPE"
        ? this.scopeErrorHint(name, validated.data)
        : undefined;
      this.errorLog.push({ tool: name, error });
      this.traces.push({ tool: name, ok: false, duration_ms: Date.now() - start });
      return {
        ok: false,
        tool: name,
        output: JSON.stringify({ ok: false, error, ...(hint ? { hint } : {}) }),
        error,
      };
    }
  }
}
