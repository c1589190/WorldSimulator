import { type ToolOptions, type RegisteredTool, defineTool, nodeHashParameter, optionalId, optionalNodeHash, idSchema } from "./registry.js";
import { transportSections, transportModes, transportPurposes, transportRanges } from "@worldsim/runtime";
import { z } from "zod";

function registerFreight(options: ToolOptions, register: (tool: RegisteredTool) => void) {
    const { branch, callMcp } = options;
    const mode = options.mode ?? "decision";
    const includeRestrictedQueries = !(mode === "activity" && options.restrictToActivityPublic);
    if (includeRestrictedQueries) {

    const freightSections = ["services", "routes", "ports", "vessels", "voyages", "batches", "intel"] as const;
    register(defineTool(
      "world_query_transport",
      "查询已投递的陆水通道、市场区内成交、设施、己方货批及部队补给，可组合筛选方式、用途和市场区范围。",
      { type: "object", additionalProperties: false, properties: {
        section: { type: "string", enum: transportSections }, mode: { type: "string", enum: transportModes },
        purpose: { type: "string", enum: transportPurposes }, range: { type: "string", enum: transportRanges },
        id: { type: "string" }, market_id: { type: "string" }, facility_id: { type: "string" }, search: { type: "string" },
        detail: { type: "boolean" }, node_hash: nodeHashParameter, cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      } },
      z.strictObject({ section: z.enum(transportSections).optional(), mode: z.enum(transportModes).optional(),
        purpose: z.enum(transportPurposes).optional(), range: z.enum(transportRanges).optional(),
        id: optionalId, market_id: optionalId, facility_id: optionalId, search: z.string().max(120).optional(),
        detail: z.boolean().optional(), node_hash: optionalNodeHash, cursor: optionalNodeHash,
        limit: z.number().int().min(1).max(30).optional() }),
      args => callMcp("query_transport", { branch, ...args, limit: args.limit ?? 10 }),
    ));
    register(defineTool(
      "world_query_waterborne_freight",
      "读取已发放视角的水运服务与报价、己方货批和船期、港口证据及外部情报。先查概要，需对账时按类别和编号查明细。",
      { type: "object", additionalProperties: false, properties: {
        section: { type: "string", enum: freightSections }, id: { type: "string" }, port_id: { type: "string" },
        detail: { type: "boolean" }, node_hash: nodeHashParameter, cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      } },
      z.strictObject({ section: z.enum(freightSections).optional(), id: optionalId, port_id: optionalId,
        detail: z.boolean().optional(), node_hash: optionalNodeHash, cursor: optionalId,
        limit: z.number().int().min(1).max(30).optional() }),
      args => callMcp("query_waterborne_freight", { branch, ...args, limit: args.limit ?? 10 }),
    ));
    register(defineTool("world_estimate_transport", "依据已公布的班期和已获准的通行情报查询线路估计",
      { type: "object", additionalProperties: false, required: ["corridor_id"], properties: {
        corridor_id: { type: "string" }, node_hash: nodeHashParameter,
      } }, z.strictObject({ corridor_id: idSchema, node_hash: optionalNodeHash }),
      args => callMcp("estimate_transport", { branch, ...args })));
    register(defineTool("world_query_transport_map", "查看获准的市场区连通图，指定市场区可查进出、区内及过境通路。",
      { type: "object", additionalProperties: false, properties: { market_id: { type: "string" }, node_hash: nodeHashParameter } },
      z.strictObject({ market_id: optionalId, node_hash: optionalNodeHash }),
      args => callMcp("query_transport_map", { branch, ...args })));
    register(defineTool("world_query_supply_map", "查看获准的国家补给图、指定窗口潜在覆盖及已结算履约。",
      { type: "object", additionalProperties: false, properties: {
        country_id: { type: "string" }, district_id: { type: "string" }, good_id: { type: "string" }, node_hash: nodeHashParameter,
        month: { type: "integer", minimum: 1 }, settled_month: { type: "integer", minimum: 0 },
      } }, z.strictObject({ country_id: optionalId, district_id: optionalId, good_id: optionalId,
        node_hash: optionalNodeHash, month: z.number().int().min(1).optional(), settled_month: z.number().int().nonnegative().optional() }),
      args => callMcp("query_supply_map", { branch, ...args })));
    }

}

export { registerFreight };
