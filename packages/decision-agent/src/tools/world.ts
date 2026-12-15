import { type ToolOptions, type RegisteredTool, defineTool, nodeHashParameter, idSchema, optionalNodeHash, optionalId } from "./registry.js";
import { z } from "zod";

function registerWorld(options: ToolOptions, register: (tool: RegisteredTool) => void) {
    const { branch, callMcp } = options;
    const mode = options.mode ?? "decision";
    const includeRestrictedQueries = !(mode === "activity" && options.restrictToActivityPublic);
    if (includeRestrictedQueries && options.hasDeliveredBriefing !== false) {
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
          node_hash: nodeHashParameter,
        },
      },
      z.strictObject({
        country_id: idSchema,
        limit_ticks: z.number().int().min(1).max(24).optional(),
        node_hash: optionalNodeHash,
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
          node_hash: nodeHashParameter,
        },
      },
      z.strictObject({
        market_zone_id: idSchema,
        limit_ticks: z.number().int().min(1).max(24).optional(),
        node_hash: optionalNodeHash,
      }),
      args => callMcp("query_market_detail", {
        branch,
        market_zone_id: args.market_zone_id,
        limit_ticks: args.limit_ticks ?? 6,
        ...(args.node_hash ? { node_hash: args.node_hash } : {}),
      }),
    ));

    register(defineTool(
      "world_query_directives",
      "查本轮实发的兼任职务、可发命令和公务。orders 可直接作为一条 directive。回复或报告按记录的 respond_as 或 react_as 填行动身份。",
      { type: "object", additionalProperties: false, properties: { directive_id: { type: "string" } } },
      z.strictObject({ directive_id: optionalId }),
      args => callMcp("query_directives", { branch, ...args }),
    ));

    register(defineTool(
      "world_query_formations",
      "查询本席实收单位表。指定 force_id 后按层级展示直属人数、通用物资和下属汇总。用 next_offset 分页。",
      { type: "object", additionalProperties: false, properties: {
        force_id: { type: "string" }, node_hash: nodeHashParameter,
        offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 20 },
      } },
      z.strictObject({ force_id: optionalId, node_hash: optionalNodeHash,
        offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(20).optional() }),
      args => callMcp("query_formations", { branch, ...args, detail: Boolean(args.force_id), limit: args.limit ?? 10 }),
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
          node_hash: nodeHashParameter,
        },
      },
      z.strictObject({
        country_id: idSchema,
        node_hash: optionalNodeHash,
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
          node_hash: nodeHashParameter,
        },
      },
      z.strictObject({
        country_id: idSchema,
        good_id: idSchema,
        node_hash: optionalNodeHash,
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
        id: optionalId,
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
          node_hash: nodeHashParameter,
        },
      },
      z.strictObject({
        country: optionalId,
        node_hash: optionalNodeHash,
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
          node_hash: nodeHashParameter,
        },
      },
      z.strictObject({
        country: optionalId,
        node_hash: optionalNodeHash,
      }),
      args => callMcp("gm_query_government", {
        branch,
        ...(args.country ? { country: args.country } : {}),
        ...(args.node_hash ? { node_hash: args.node_hash } : {}),
      }),
    ));

}

export { registerWorld };
