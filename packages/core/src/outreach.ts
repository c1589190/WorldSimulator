import type { Id } from "./domain.js";
import type { Election } from "./politics.js";
import type { WorldState } from "./snapshot.js";
import { economicTick, lookup } from "./state.js";
import { politicalRule as require } from "./political-rules.js";
import { currentPositions } from "./political-support.js";

export interface OutreachResource {
  id: Id;
  month: number;
  kind: "hours" | "print" | "volunteer";
  subjects: Id[];
  capacity: number;
  source: string;
  contacts_per_hour?: number;
  provider?: Id;
  /** 经政治草稿登记的名册须将工时和活动绑定到正式意愿。旧名册沿用原规则。 */
  requires_position?: true;
}

export interface OutreachRequest {
  id: Id;
  position?: Id;
  issue: Id;
  election: Id;
  district: Id;
  group: Id;
  list: Id;
  channel: Id;
  crew: Id;
  work_record: Id;
  delivery_record: Id;
  payment_request?: Id;
  service_record?: Id;
  hours: number;
  supplied: number;
  contacts: number;
  unique: number;
  /** 合成名册中的连续区间起点。缺失时无法排除跨批重叠。 */
  offset?: number;
  evidence: string;
  outcome: "delivered" | "failed" | "unverified";
}
export interface Outreach extends OutreachRequest {
  subject: Id;
  month: number;
  applied_hours: number;
  applied_units: number;
  verified_contacts: number;
  verified_unique: number;
  reason: string;
  command: Id;
}

export interface ReachRule {
  version: "reach/v2";
  issue: Id;
  cutoff_month: number;
  responses: { group: Id; list: Id; turnout_bp: number; preference: number }[];
}

export function outreachProblem(world: WorldState, subject: Id, p: OutreachRequest) {
  const support = world.support;
  const month = economicTick(world);
  const election = lookup(world.politics?.elections ?? {}, p.election);
  const group = election?.groups.find(item => item.id === p.group && item.district === p.district);
  const candidates = election?.candidates.filter(candidate => candidate.district === p.district &&
    (election.rule.kind === "plurality" ? candidate.id : candidate.list) === p.list);
  if (!world.economy_month || !group || !election || election.reach?.issue !== p.issue ||
      !candidates?.length) return "活动缺少对应选举、议题、候选人或受众";
  const eligible = group.eligible;
  if (!["failed", "delivered", "unverified"].includes(p.outcome) ||
      ![p.supplied, p.hours, p.contacts, p.unique, p.offset ?? 0].every(Number.isSafeInteger) ||
      p.unique > p.contacts || p.unique + (p.offset ?? 0) > eligible) return "送达计数或去重范围无效";
  const resources = support?.resources ?? [];
  const available = (id: Id) => resources.find(item => item.id === id && item.month === month && item.subjects.includes(subject));
  const channel = available(p.channel);
  const crew = available(p.crew);
  if (!channel || !crew || crew.kind !== "hours" || !["print", "volunteer"].includes(channel.kind) ||
      !channel.source?.trim() || !crew.source?.trim() || ![crew.capacity, channel.capacity, channel.contacts_per_hour]
        .every(n => Number.isSafeInteger(n) && n! > 0)) return "活动缺少可用的组织工时或渠道容量";
  const past = support?.outreach ?? [];
  const position = currentPositions(world).find(r => r.subject === subject && r.issue === p.issue && r.origin !== "opening");
  if (position?.contribute === false) return "主体已拒绝投入该议题资源";
  if (p.position || crew.requires_position || channel.requires_position) {
    if (!position || position.id !== p.position || position.stance !== "support" || !position.contribute ||
        !candidates.some(c => c.actor === position.beneficiary || c.person === position.beneficiary || c.caucus === position.beneficiary ||
          (c.caucus && world.politics?.caucuses[c.caucus]?.party === position.beneficiary))) {
      return "活动须引用本主体对该候选人或政党的有效正式支持和投入意愿";
    }
    if (election.phase !== "announced" || month > election.reach.cutoff_month) return "选举已冻结或超出活动截止月";
  }
  if (past.some(item => item.id === p.id || item.work_record === p.work_record || item.delivery_record === p.delivery_record ||
      (p.service_record && item.service_record === p.service_record) ||
      (p.payment_request && item.payment_request === p.payment_request))) return "工时、交付或付款凭据重复";
  if (channel.kind === "print") {
    const payment = world.op_log.find(op => op.op_type === "PayCommitment" && op.payload.request_id === p.payment_request);
    const prior = p.payment_request && world.period_state && lookup(world.period_state.print_payments, p.payment_request);
    const funding = support?.commitments?.find(c => c.id === (prior || payment?.payload.commitment_id));
    if (!p.payment_request || !p.service_record || (!prior && !(Number(payment?.payload.applied_qty) > 0)) ||
        !funding || funding.issue !== p.issue || funding.recipient !== channel.provider || funding.purpose !== "print" ||
        !channel.subjects.includes(funding.payer) || (p.position && (funding.payer !== subject || funding.position !== p.position))) {
      return "印刷活动缺少匹配的实付和服务回执";
    }
  } else if (p.payment_request || p.service_record) return "志愿活动不能冒用付费凭证";
  return;
}

export function recordOutreach(world: WorldState, subject: Id, command: Id, p: OutreachRequest) {
  const month = economicTick(world);
  const support = world.support!;
  const past = support.outreach ??= [];
  const channel = support.resources!.find(item => item.id === p.channel && item.month === month)!;
  const crew = support.resources!.find(item => item.id === p.crew && item.month === month)!;
  const prior = past.filter(row => row.month === month);
  const remainingHours = crew.capacity - prior.reduce((sum, row) => sum + (row.crew === crew.id ? row.applied_hours : 0), 0);
  const remainingUnits = channel.capacity - prior.reduce((sum, row) => sum + (row.channel === channel.id ? row.applied_units : 0), 0);
  const applied_hours = Math.min(p.hours, Math.max(0, remainingHours));
  const applied_units = Math.min(p.supplied, Math.max(0, remainingUnits));
  const verified_contacts = p.outcome === "delivered" ? Math.min(p.contacts, applied_units, applied_hours * channel.contacts_per_hour!) : 0;
  // 只有人次时不推算人数。凭据超过实做上限时不能把任意子集当作已核实的名册。
  const verified_unique = p.contacts <= verified_contacts ? p.unique : 0;
  const reason = p.outcome !== "delivered" ? p.outcome : verified_contacts < p.contacts ? "capacity_shortfall" :
    p.unique === 0 ? "unique_unknown" : p.offset === undefined ? "overlap_unknown" : "verified";
  const actual = { month, applied_hours, applied_units, verified_contacts, verified_unique, reason };
  past.push({ ...p, subject, command, ...actual });
  return actual;
}

function audience(rows: Outreach[], eligible: number) {
  const intervals = rows.flatMap(r => r.offset === undefined || !r.verified_unique ? [] :
    [{ start: r.offset, end: r.offset + r.verified_unique }]).sort((a, b) => a.start - b.start);
  let end = 0, covered = 0;
  for (const interval of intervals) {
    covered += Math.max(0, interval.end - Math.max(end, interval.start));
    end = Math.max(end, interval.end);
  }
  const unknown = rows.filter(r => r.offset === undefined).map(r => r.verified_unique);
  const lower = Math.min(eligible, Math.max(covered, ...unknown));
  const upper = Math.min(eligible, unknown.reduce((total, n) => total + n, covered));
  return { lower, upper, coverage: eligible > 0 ? lower / eligible : 0 };
}

export function freezeReach(world: WorldState, election: Election) {
  const field = "election/" + election.id;
  const rule = election.reach!;
  require(rule.version === "reach/v2" && Number.isSafeInteger(rule.cutoff_month) && rule.cutoff_month > 0 &&
    rule.cutoff_month <= (world.economy_month ?? 0) && election.seed && !election.ballots.length &&
    !election.archived_awards && !election.signals.some(s => s.spending !== 0), field, "传播版本、截止月或竞选分值无效");
  const rows = (world.support?.outreach ?? []).filter(row =>
    row.issue === rule.issue && row.election === election.id && row.month <= rule.cutoff_month);
  const seen = new Set<string>();
  for (const response of rule.responses) {
    const key = JSON.stringify([response.group, response.list]);
    const group = election.groups.find(item => item.id === response.group);
    require(!seen.has(key) && group && election.candidates.some(c => c.district === group.district &&
      (election.rule.kind === "plurality" ? c.id : c.list) === response.list) &&
      [response.preference, response.turnout_bp].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 100000), field, "响应参数重复或无效");
    seen.add(key);
  }
  const inputs = election.groups.flatMap(group => {
    const candidates = election.candidates.filter(c => c.district === group.district);
    return [...new Set(candidates.map(c => election.rule.kind === "plurality" ? c.id : c.list))].sort().map(list => {
      const records = rows.filter(r => r.group === group.id && r.list === list && r.district === group.district);
      const response = rule.responses.find(r => r.group === group.id && r.list === list);
      const reach = audience(records, group.eligible);
      return { group: group.id, district: group.district, list, ...reach,
        deliveries: records.map(r => r.delivery_record), missing_response: !response,
        turnout_delta: Math.round((response?.turnout_bp ?? 0) * reach.coverage),
        preference_delta: Math.round((response?.preference ?? 0) * reach.coverage) };
    });
  });
  return { ...structuredClone(rule), seed: election.seed, frozen_month: world.economy_month!, inputs };
}
