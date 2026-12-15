import { type ToolOptions, type RegisteredTool, defineTool } from "./registry.js";
import { z } from "zod";

function registerWorkspace(options: ToolOptions, register: (tool: RegisteredTool) => void) {
    const { roundId, workspace } = options;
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

}

export { registerWorkspace };
