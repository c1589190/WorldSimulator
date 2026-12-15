import { type ToolOptions, type RegisteredTool, defineTool } from "./registry.js";
import { z } from "zod";

function registerResearch(options: ToolOptions, register: (tool: RegisteredTool) => void) {
    const { seatId, roundId, simDate, webResearch } = options;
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

export { registerResearch };
