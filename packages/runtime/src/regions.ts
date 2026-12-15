import { z } from "zod";
import { canonicalizeJson, supportReview, type CanonicalWorldSnapshot } from "@worldsim/core";
import type { CampaignStore } from "./store.js";
import type { DecisionSubmission, TimelineNode, TurnBundle } from "./contracts.js";
import type { CampaignSettings, DecisionSeat, VisibilityScope } from "./contracts.js";
import { RuntimeError } from "./visibility.js";

const id = z.string().min(1).max(160).refine(s => s.trim() === s && !["__proto__", "constructor", "prototype"].includes(s));
const text = z.string().trim().min(1).max(2000);
const ids = z.array(id).refine(a => new Set(a).size === a.length);
const slot = z.strictObject({
  seat_id: id, role: text, rank: z.enum(["standing", "reserve"]),
  wake: z.literal("before_activity"), trigger: text, offline_behavior: z.enum(["hold","caretaker","defer"]),
});
const task = z.strictObject({
  id, subject: id, issue: id, source: text, eligible: ids, mandate_ids: ids,
  independent: z.boolean().optional(), pending: ids.optional(),
});
export const regionalRosterSchema = z.array(z.strictObject({
  id, name: text, country: id, areas: ids, slots: z.array(slot), tasks: z.array(task),
})).min(1);
export type RegionalRoster = z.output<typeof regionalRosterSchema>;
export type RegionalTask = RegionalRoster[number]["tasks"][number];

function valid(test: unknown, message: string): asserts test {
  if (!test) throw new RuntimeError("ERR_INVALID_INPUT", message);
}

/** 只登记席位。未审定前没有地方账户访问权或收单权。 */
export function registerRegions(config: CampaignSettings, world: CanonicalWorldSnapshot): CampaignSettings {
  if (config.regions === undefined) return config;
  const parsed = regionalRosterSchema.safeParse(config.regions);
  valid(parsed.success, "大区名册缺少代表、委托范围、唤醒时点或无人应答安排");
  const regions = parsed.data;
  const seats: DecisionSeat[] = [...config.seats];
  const scopes: VisibilityScope[] = [...config.scopes];
  const regionsSeen = new Set<string>(), areas = new Set<string>(), tasks = new Set<string>();
  const responsibilities = new Set<string>();
  const grants = new Map<string,string>();
  for (const r of regions) {
    valid(!regionsSeen.has(r.id) && r.areas.length,
      "大区重复或地域为空");
    regionsSeen.add(r.id);
    for (const area of r.areas) {
      const key = JSON.stringify([r.country, area]);
      const jurisdiction = world.politics?.jurisdictions[area];
      valid(!areas.has(key) && (jurisdiction ? jurisdiction.country === r.country : world.nodes[area]?.country_id === r.country || !!world.overlay?.stat_regions[area]?.province_ids.some(tile=>world.overlay?.province_controls[tile]?.controller_id===r.country)),
        "省州或地区节点重复、越境或不存在 " + area);
      areas.add(key);
    }
    for (const s of r.slots) {
      valid(!s.seat_id.startsWith("actor:") && !s.seat_id.startsWith("government:") &&
        !seats.some(x => x.seat_id === s.seat_id) && (!r.tasks.length || r.tasks.some(t => t.eligible.includes(s.seat_id))),
        "重名、占用法定席位或无代表范围 " + s.seat_id);
      seats.push({ seat_id: s.seat_id, tier: 1, actor_ids: [], mandate_ids: [], offline_behavior: s.offline_behavior });
      scopes.push({ seat_id: s.seat_id, scope_id: s.seat_id, owned_actor_ids: [], intel_channels: [],
        allowed_query_views: ["accounts","mandates"] });
    }
    for (const t of r.tasks) {
      const key = JSON.stringify([t.subject,t.issue]);
      valid(!tasks.has(t.id) && !responsibilities.has(key) && world.actors[t.subject]?.country_id === r.country &&
        t.eligible.length && t.eligible.every(seat => r.slots.some(s => s.seat_id === seat)), "事项重复或主体、可选代表无效 " + t.id);
      tasks.add(t.id);
      responsibilities.add(key);
      for (const grantId of t.mandate_ids) {
        const g = world.mandates[grantId];
        valid(g && g.principal_id === t.subject && Object.hasOwn(world.actors, g.agent_id) &&
          (!g.commitment_terms || g.commitment_terms.issue === t.issue) &&
          (!grants.has(grantId) || (g.action === "record_support" && grants.get(grantId) === t.subject)),
          "委托不存在、与所代表主体不符或范围重复 " + grantId);
        grants.set(grantId,t.subject);
      }
    }
  }
  return { ...config, seats, scopes, regions };
}

export function regionalIds(config: CampaignSettings) {
  return new Set(config.regions?.flatMap(r => r.slots.map(s => s.seat_id)));
}

const custody = z.strictObject({ choice: z.enum(["hold","defer","refer"]), evidence: ids });
export const regionalPlanSchema = z.strictObject({
  branch: id, turn: z.int().positive(), base_node_hash: id, enabled: z.boolean(), reason: text,
  assignments: z.array(z.strictObject({
    task: id, seat_id: id.nullable(), reason: text, custody: custody.optional(), pending: ids.optional(),
    resolved: z.array(z.strictObject({ ref: id, evidence: text })).optional(),
  })),
});
export type RegionalRequest = z.output<typeof regionalPlanSchema>;
export interface RegionalNotice {
  task: string;
  subject: string;
  issue: string;
  source: string;
  independent: boolean;
  pending: string[];
  mandate_ids: string[];
}
export interface RegionalPlan {
  request: RegionalRequest;
  approved_at: string;
  effective_date: string;
  active: string[];
  assignments: (RegionalNotice & {
    region: string; previous: string | null; seat_id: string | null; reason: string;
    action: "continue" | "wake" | "transfer" | "sleep" | "custody";
    custody?: z.output<typeof custody>;
  })[];
}

// 主持可见的材料不能自动进入代管方的证据集合。单一主体实际收到的报告可以复用。
function regionalMaterials(store: CampaignStore, head: TimelineNode) {
  const known = new Map<string, { id: string; text: string }[]>();
  const reports = store.rows(`WITH RECURSIVE ancestors(hash) AS (
      SELECT ? UNION ALL SELECT n.parent_hash FROM ancestors a JOIN timeline_nodes n ON n.node_hash=a.hash
      WHERE n.parent_hash IS NOT NULL
    ) SELECT d.seat,d.payload_json,m.message_id,p.plan_json
    FROM delivery_drafts d JOIN deliveries m ON d.draft_id=m.draft_id AND d.version=m.version
    JOIN ancestors a ON d.base_hash=a.hash JOIN regional_plans p ON p.result_hash=a.hash
    WHERE d.branch=? AND d.kind='narrative' AND d.state='delivered' ORDER BY m.rowid`, head.node_hash, head.branch);
  for (const row of reports) {
    const plan: RegionalPlan = JSON.parse(String(row.plan_json));
    const assigned = plan.assignments.filter(a => a.seat_id === row.seat);
    const subject = assigned[0]?.subject;
    if (!subject || !assigned.every(a => a.subject === subject)) continue;
    const payload = JSON.parse(String(row.payload_json));
    if (!payload.narrative) continue;
    const items = known.get(subject) ?? [];
    items.push({ id: String(row.message_id), text: payload.narrative.text_markdown });
    known.set(subject, items);
  }
  return known;
}

export function regionalStatus(store: CampaignStore, head: TimelineNode) {
  const config = store.settings();
  if (!config.regions) return;
  const prior = store.priorRegion(head.node_hash);
  const current = store.currentRegion(head.branch,head.node_hash);
  const followups = supportReview(head.snapshot).pending;
  const known = regionalMaterials(store, head);
  const tasks = config.regions.flatMap(r => r.tasks.map(t => {
    const previous = prior?.assignments.find(a => a.task === t.id);
    const pending = [...new Set([...(previous?.pending ?? t.pending ?? []), ...followups.flatMap(p =>
      p.subject === t.subject && p.issue === t.issue ? [p.commitment ?? p.position ?? p.delivery ?? p.reason] : [])])];
    return { ...t, region: r.id, previous: previous?.seat_id ?? null, pending,
      materials: [{ id: "opening/" + t.id, text: t.source }, ...known.get(t.subject) ?? []] };
  }));
  return { branch: head.branch, base_node_hash: head.node_hash, turn: head.snapshot.tick+1, regions: config.regions,
    tasks, current, enabled: current?.request.enabled ?? prior?.request.enabled ?? true };
}

export function decideRegions(store: CampaignStore, head: TimelineNode, request: RegionalRequest, now: string): RegionalPlan {
  const parsed = regionalPlanSchema.safeParse(request);
  valid(parsed.success,"大区选席格式无效");
  const input = parsed.data;
  const state = regionalStatus(store,head);
  if (!state || input.branch !== state.branch || input.turn !== state.turn || input.base_node_hash !== head.node_hash) {
    throw new RuntimeError("ERR_STALE_DRAFT","请核对大区选席分支和基点");
  }
  if (state.current) {
    if (canonicalizeJson(state.current.request) === canonicalizeJson(input)) return state.current;
    throw new RuntimeError("ERR_STALE_DRAFT","已确认的名单不可覆盖");
  }
  if (store.row(`SELECT 1 FROM activity_rounds WHERE branch=? AND base_hash=? UNION ALL
    SELECT 1 FROM round_preparations WHERE branch=? AND base_hash=? AND state!='void'`,head.branch,head.node_hash,head.branch,head.node_hash)) {
    throw new RuntimeError("ERR_WORKFLOW","应在活动开始前选席");
  }
  valid(input.assignments.length === state.tasks.length,"必须逐项指定代表或代管");
  const assignments: RegionalPlan["assignments"] = state.tasks.map(t => {
    const row = input.assignments.find(a => a.task === t.id);
    valid(row,"遗漏或重复事项 " + t.id);
    const seat = row.seat_id;
    if (seat !== null) {
      if (!input.enabled || !t.eligible.includes(seat) || row.custody) throw new RuntimeError("ERR_SCOPE","超出代表范围 " + t.id);
    } else {
      if (!row.custody?.evidence.length || row.custody.evidence.some(ref => !t.materials.some(m => m.id === ref))) {
        throw new RuntimeError("ERR_SCOPE","代演只能引用主体知晓的材料");
      }
    }
    const resolved = new Set(row.resolved?.map(r => r.ref));
    valid([...resolved].every(ref => t.pending.includes(ref)),"结案必须引用已存在的待办");
    const pending = new Set([...t.pending.filter(ref => !resolved.has(ref)), ...row.pending ?? []]);
    // Independent consent stays open until the host records a procedural outcome.
    const consent = "independent/" + t.id;
    if (t.independent && pending.size && !resolved.has(consent)) pending.add(consent);
    return { task: t.id, subject: t.subject, issue: t.issue, region: t.region, source: t.source,
      previous: t.previous, seat_id: seat, independent: !!t.independent, mandate_ids: t.mandate_ids, pending: [...pending],
      action: seat === null ? t.previous ? "sleep" : "custody" : !t.previous ? "wake" : t.previous === seat ? "continue" : "transfer",
      reason: row.reason, ...(row.custody && { custody: row.custody }) };
  });
  const active = [...new Set(assignments.flatMap(a => a.seat_id ? [a.seat_id] : []))].sort();
  return { request: input, approved_at: now, effective_date: head.sim_date, active, assignments };
}

export function regionalNotice(plan: RegionalPlan | null, seat: string): RegionalNotice[] {
  return (plan?.assignments ?? []).filter(a => a.seat_id === seat)
    .map(({task,subject,issue,source,independent,pending,mandate_ids})=>({task,subject,issue,source,independent,pending,mandate_ids}));
}

export function projectRegions(settings: CampaignSettings, at: TimelineNode, plan: RegionalPlan | null): CampaignSettings {
  if (!plan) return settings;
  const seats = [...settings.seats], scopes = [...settings.scopes];
  for (const seat of plan.active) {
    const tasks = regionalNotice(plan,seat);
    const scope = scopes.findIndex(s => s.seat_id === seat);
    const index = seats.findIndex(s => s.seat_id === seat);
    if (scope < 0 || index < 0) throw new RuntimeError("ERR_SCOPE");
    const mandate_ids = [...new Set(tasks.flatMap(t => t.mandate_ids.filter(id =>
      at.snapshot.mandates[id]?.principal_id === t.subject)))];
    const owned_actor_ids = [...new Set(tasks.map(t => t.subject))];
    const actor_ids = [...new Set(mandate_ids.map(id => at.snapshot.mandates[id]!.agent_id))];
    seats[index] = { ...seats[index]!, actor_ids, mandate_ids };
    scopes[scope] = { ...scopes[scope]!, owned_actor_ids };
  }
  return { ...settings, seats, scopes };
}

export function validateRegionalDecision(plan: RegionalPlan, decision: DecisionSubmission) {
  const tasks = regionalNotice(plan, decision.seat_id);
  const used = new Set<string>();
  for (const item of decision.items) {
    const c = item.structured;
    if (!c) continue;
    const matches = tasks.filter(t => c.mandate_id && t.mandate_ids.includes(c.mandate_id) &&
      (!("issue" in c.payload) || c.payload.issue === t.issue));
    if (matches.length !== 1) throw new RuntimeError("ERR_SCOPE","未获该事项的有效委托");
    const key = JSON.stringify([matches[0]!.task,c.op_type, "request_id" in c.payload ? c.payload.request_id :
      "delivery_record" in c.payload ? c.payload.delivery_record : null]);
    if (used.has(key)) throw new RuntimeError("ERR_WORKFLOW","同一事项不能重复办理");
    used.add(key);
  }
}

export function validateRegionalBundle(plan: RegionalPlan, bundle: TurnBundle, decisions: readonly DecisionSubmission[]) {
  for (const command of bundle.commands) {
    const { seat_id: seat, mandate_id: grant } = command.authority_claim;
    const assigned = plan.assignments.some(a => grant && a.mandate_ids.includes(grant));
    if (!assigned && (!seat || !plan.active.includes(seat))) continue;
    if (!seat || !plan.active.includes(seat) || !assigned) throw new RuntimeError("ERR_SCOPE","不能代签其他主体的事项");
    const ruling = bundle.rulings.find(r => r.ruling_id === command.source_ruling_id);
    const original = decisions.find(d => d.seat_id === seat)?.items.find(i => i.item_id === ruling?.source_ref)?.structured;
    if (!original || original.mandate_id !== grant || original.target_id !== command.authority_claim.target_id ||
        original.op_type !== command.op_type || ruling?.command_ids.length !== 1 ||
        canonicalizeJson(original.payload) !== canonicalizeJson(ruling.outcome === "approved_capped" ?
          { ...command.payload, qty: ruling.requested_qty } : command.payload)) {
      throw new RuntimeError("ERR_SCOPE","地方执行命令须与当期正式原单一致");
    }
  }
}
