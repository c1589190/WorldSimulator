import { type ToolOptions, type RegisteredTool, defineTool, idSchema } from "./registry.js";
import { z } from "zod";

function registerOffers(options: ToolOptions, register: (tool: RegisteredTool) => void) {
    const { branch, dryRun, callMcp } = options;
    const mode = options.mode ?? "decision";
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

}

export { registerOffers };
