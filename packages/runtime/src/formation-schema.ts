import { z } from "zod";

const id = z.string().min(1).max(160);
const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const source = z.string().trim().min(1).max(4000);
const position = { branch: id.default("main"), node_hash: hash.optional(), country_id: id.optional() };

export const formationQuerySchema = z.strictObject({ ...position, force_id: id.optional(),
  detail: z.boolean().optional().describe("填 false 只读目录与单位总量"),
  offset: z.number().int().nonnegative().optional().describe("从零计数。查指定单位明细时按节点分页，否则按单位分页"),
  limit: z.number().int().positive().max(200).optional().describe("每页条数。分页仅裁剪明细，目录和差异仍按查询范围汇总"),
  province_id: z.number().int().positive().optional(), compare_node_hash: hash.optional() });
export const formationExportSchema = z.strictObject({ ...position, force_ids: z.array(id).min(1).max(128).optional() });

// 递归子树由内核的原生导入器统一校验，避免在工具发现时展开无限层级。
const document = (role: "actual" | "ideal") => z.strictObject({
  format: z.literal("orbat-native-v1"), role: z.literal(role), documentId: id, date: z.string().nullable().optional(),
  root: z.record(z.string(), z.unknown()).describe("节点含 nodeId、name、personnel、equipment、children。直属人数与 items[].quantity 填 {status,value,source}，known 或 estimated 需要来源，unknown 的值留空。完整库存填 {coverage:'complete',evidence:{status:'known',source},items:[{itemId,quantity}]}。子节点结构相同。"),
});
const entry = z.strictObject({
  force_id: id, equipment_map: z.record(id, id).describe("来源 itemId 到已登记实物品类编号的映射"),
  actual: document("actual"), ideal: document("ideal").nullable().optional().describe("模板可缺报。省略保留已有模板，显式 null 解除引用"),
});
const move = z.strictObject({ force_id: id, role: z.enum(["actual", "ideal"]), node_id: id, parent_id: id });
export const formationChangeSchema = z.strictObject({
  branch: id.default("main"), base_node_hash: hash, source, reason: source,
  entries: z.array(entry).max(128).default([]).describe("按单位整份导入或编辑。来自 gm_export_formations 的 entries 可直接复用"),
  moves: z.array(move).max(2048).default([]).describe("导入后按顺序调整父级，不更改直属账。仅调整层级时可省略 entries"),
});
export const formationCommitSchema = formationChangeSchema.extend({ digest: hash });
export type FormationChange = z.output<typeof formationChangeSchema>;
export type FormationExportQuery = z.output<typeof formationExportSchema>;
