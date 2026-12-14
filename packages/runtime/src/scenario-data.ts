import { z } from "zod";
import { canonicalizeJson } from "@worldsim/core";
import { fiscalSchema, industrySchema } from "./scenario-economy.js";

const id = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,47}$/u)
  .refine(v => !Object.hasOwn(Object.prototype,v) && v !== "prototype", "编号与保留字段冲突");
const code = z.string().regex(/^[A-Z][A-Z0-9]{0,7}$/u);
const name = z.string().trim().min(1).max(160);
const words = z.string().trim().min(1).max(2000);
const province = z.int().positive();
const ids = z.array(province).min(1).max(30000);
const rate = z.number().positive().max(1e10);
const amount = z.number().nonnegative().max(1e13);
const evidence = z.strictObject({ source: words, status: z.enum(["verified","estimated","unknown"]) });
const meta = { id, evidence:evidence.optional() };
export const selectionBox = z.tuple([z.number(),z.number(),z.number(),z.number()]).refine(([l,t,r,b]) => l < r && t < b,
  "范围需为 [左,上,右,下] 且有正面积");
const areas=z.array(selectionBox).min(1).max(64);
const selector = { province_ids:ids.optional(), state_ids:ids.optional(),
  areas:areas.optional().describe("用地块标注点选择陆地，多框取并集。左上边界计入，右下边界不计入"),
  exclude_areas:areas.optional(), exclude_states:ids.optional(), exclude_provinces:ids.optional() };
export const landSelection=z.strictObject(selector);
const country = z.strictObject({
  ...meta, id:code, name, currency:id, exchange_rate:rate.describe("每单位本币折合共同记账单位"),
  system:z.enum(["executive","parliament","council"]).describe("行政首长、议会或委员会批准制"),
  chamber_size:z.int().min(1).max(2000).optional(), fiscal:fiscalSchema.optional(),
});
const zone = z.strictObject({
  ...meta, name, country:code, ...selector, anchor:province.optional(),
  population:z.int().nonnegative().max(2_000_000_000).optional().describe("总人口，单位为人。空缺时只能存草稿"),
  industries:z.array(industrySchema).max(128).optional().describe("月产量清单，明确无产业时可填空数组"),
});
const district = z.strictObject({ ...meta, name, country:code, ...selector });
const control = z.strictObject({ ...meta, ...selector, owner:code.optional(), controller:code.optional() });
const link = z.strictObject({ ...meta, from:id, to:id, capacity:rate, freight:amount,
  tariff:amount.default(0), delay:z.int().min(0).max(120).default(0),
  path:z.array(province).min(2).max(10000).optional().describe("连续地块链，缺省在已分区陆地上寻路"),
  mode:z.enum(["land","rail","mixed","maritime"]).default("land") });
const office = z.strictObject({
  ...meta, country:code, title:name, person:name, person_id:id.optional(),
  mode:z.enum(["ai_agent","rule"]).default("ai_agent"),
  objective:words.optional(), model:z.string().regex(/^[\w./:@-]{1,120}$/u).optional(),
  authority:z.array(z.enum(["fiscal","trade","treaty_payment"])).max(3).default([]).describe("分别授予财政调节、条约签署、国库条约付款权。缺省无"),
  approval_weight:z.int().min(1).max(2000).optional().describe("人事审批表决权重。首长制仅一人一票，集体制总数不得超过席额"),
  proposer:z.boolean().default(false).describe("允许向本国议事机关提出人事变更"),
  until:z.iso.date().optional(),
});
const party = z.strictObject({ ...meta, country:code, name, seats:z.int().min(0).max(2000) });
const agreement = z.strictObject({ ...meta, countries:z.tuple([code,code]), corridors:z.array(id).min(1).max(64),
  from_month:z.int().positive(), through_month:z.int().positive() });
const gap = z.strictObject({ ...meta, subject:words, assumption:words });
const collection = {
  countries:z.array(country).max(256), zones:z.array(zone).max(1024), districts:z.array(district).max(8192),
  controls:z.array(control).max(8192), links:z.array(link).max(8192), offices:z.array(office).max(2048),
  parties:z.array(party).max(2048), agreements:z.array(agreement).max(512), gaps:z.array(gap).max(4096),
};
export const tables = Object.keys(collection) as (keyof typeof collection)[];
export const tableName = z.enum(tables);
const metaSchema = z.strictObject({ title:name, date:z.iso.date(), map:id, months_per_turn:z.union([z.literal(1),z.literal(2),z.literal(3)]).default(1) });
export const scenarioSchema = z.strictObject({ scenario:metaSchema, substrate_id:z.string(),
  ...collection });
export const scenarioChange = z.strictObject({
  base_version:z.int().nonnegative(), scenario:metaSchema.optional().describe("首次必填，以后变更标题、期长或日期时完整填写"),
  evidence, upsert:z.strictObject(collection).partial().optional().describe("按表内编号整条替换，未列出的记录不变"),
  remove:z.array(z.strictObject({ table:tableName,id })).max(2000).optional(),
  restore_version:z.int().positive().optional().describe("单独使用，复制旧版并生成新版本"),
});
export type ScenarioData = z.output<typeof scenarioSchema>;
export type ScenarioChange = z.output<typeof scenarioChange>;
export type ScenarioTable = keyof typeof collection;

export function unique<T>(values: readonly T[], field: string) {
  const seen = new Set<T>();
  for (const v of values) {
    if (seen.has(v)) throw new Error(field + " 重复 " + String(v));
    seen.add(v);
  }
  return seen;
}

export function checkSources(raw:string) {
  if (/(?:sk-[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9_-]{16,}|:\/\/[^\s/]+:[^\s/]+@|(?:api[_-]?key|access[_-]?token|authorization|password)\s*[=:]\s*\S+)/iu.test(raw))
    throw new Error("剧本中存在疑似凭证，请移除连接信息");
}

export function checkScenarioData(input: unknown) {
  const parsed = scenarioSchema.parse(input);
  const raw = canonicalizeJson(parsed);
  if (raw.length > 8_000_000) throw new Error("剧本资料过大，请精简来源文字或改用州选择器");
  checkSources(raw);
  for (const table of tables) {
    unique(parsed[table].map(r => r.id),table);
    for (const row of parsed[table]) if (!row.evidence) throw new Error(table + "/" + row.id + " 缺少依据");
  }
  return parsed;
}

export function editScenario(current: ScenarioData | undefined, patch: ScenarioChange, substrateId: string) {
  const scenario = patch.scenario ?? current?.scenario;
  if (!scenario) throw new Error("首次建局请指定 scenario.title、date、map");
  if (current && current.substrate_id !== substrateId) throw new Error("不能在已有资料上更换底图，请另开工作区");
  const changes: { table:ScenarioTable; id:string; action:string }[] = [];
  const result: Record<string, unknown> = { scenario, substrate_id: substrateId };
  for (const table of tables) {
    const base = new Map<string,ScenarioData[ScenarioTable][number]>((current?.[table] ?? []).map(o => [o.id,o]));
    const added = patch.upsert?.[table] ?? [];
    const removed = (patch.remove ?? []).filter(row => row.table === table);
    unique([...added,...removed].map(r => r.id),table);
    for (const { id } of removed) {
      if (!base.delete(id)) throw new Error("待删除的记录不存在 " + table + "/" + id);
      changes.push({ table,id,action:"delete" });
    }
    for (const input of added) {
      const row = { ...input, evidence:input.evidence ?? patch.evidence };
      const before = base.get(row.id);
      if (!before || canonicalizeJson(row) !== canonicalizeJson(before))
        changes.push({ table,id:row.id,action: before ? "replace" : "insert" });
      base.set(row.id,row);
    }
    result[table] = [...base.values()].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  if (current && !changes.length && canonicalizeJson(current.scenario) === canonicalizeJson(scenario))
    throw new Error("内容与当前版本一致，无需重复提交");
  return { data: checkScenarioData(result), changes };
}
