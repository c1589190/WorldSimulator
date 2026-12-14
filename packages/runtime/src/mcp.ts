import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { invokeOperation, operations, type Role } from "./operations.js";
import type { CampaignRuntime } from "./service.js";
import { ErrorProjector, RuntimeError } from "./visibility.js";

type Credentials = { readonly role: Role; readonly token: string } | { readonly role: "seat" };

export function createMcpServer(runtime: CampaignRuntime, credentials: Credentials): McpServer {
  const server = new McpServer({ name: "worldsimulator", version: "0.1.0" }, { maxToolInputElements: 100_000 });
  for (const [name, operation] of Object.entries(operations)) {
    if (!operation.roles.includes(credentials.role)) continue;
    const schema = "token" in credentials ? operation.schema : operation.schema.extend({ seat_token: z.string().min(1) });
    server.registerTool(name, { description: operation.description, inputSchema: schema,
      annotations: { readOnlyHint: operation.readOnly } }, async (args, extra) => {
      try {
        const { seat_token, ...input } = args;
        const token = "token" in credentials ? credentials.token : String(seat_token);
        if (runtime.credentialRole(token) !== credentials.role) throw new Error("角色无效");
        const result = await invokeOperation(runtime, token, name, input, { signal: extra?.signal });
        if (name === "gm_map_image" && result && typeof result === "object" &&
            "png_base64" in result && typeof result.png_base64 === "string") {
          const { png_base64,...detail } = result;
          return { content:[{ type:"text",text:JSON.stringify(detail) },
            { type:"image",mimeType:"image/png",data:png_base64 }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        const projected = credentials.role === "host" && error instanceof RuntimeError ? error : ErrorProjector.project(error);
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ code: projected.code, message: projected.message }) }] };
      }
    });
  }
  return server;
}
