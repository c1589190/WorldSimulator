import { currentPositions, spendableMoney, supportReview, type CanonicalWorldSnapshot, type PoliticalSupport, type WorldCommand } from "@worldsim/core";
import type { BriefingPacket } from "./contracts.js";
import type { StructuredDecisionCommand } from "./decision-preflight.js";

type Review = ReturnType<typeof supportReview>;
export interface Notice {
  positions: Pick<Review["positions"][number], "id" | "subject" | "issue" | "stance" | "origin" | "contribute" | "responds_to" | "beneficiary" | "until_month">[];
  commitments: Omit<Review["commitments"][number], "sources" | "scale" | "opening_command" | "position" | "agent">[];
  pending: Omit<Review["pending"][number], "review_id">[];
  print_payments?: { payment_request: string; commitment: string; position: string }[];
  resources?: (Omit<NonNullable<PoliticalSupport["resources"]>[number], "subjects" | "source"> & { subject: string })[];
}

/** 主持按节点查阅。只从已发布账户和委托生成，不给节点添加第二份余额。 */
export function supportAccounts(world: CanonicalWorldSnapshot) {
  const support = world.support!;
  const subjects = new Set([...support.positions.map(p => p.subject), ...(support.resources ?? []).flatMap(r => r.subjects),
    ...(support.commitments ?? []).map(c => c.payer), ...(support.outreach ?? []).map(o => o.subject)]);
  const grants = Object.values(world.mandates).filter(m => ["record_support", "political_commitment", "record_outreach"].includes(m.action));
  for (const grant of grants) subjects.add(grant.target_ref);
  const current = currentPositions(world);
  return [...subjects].sort().flatMap(subject => {
    const actor = world.actors[subject];
    if (!actor) return [];
    return [{ subject, country: actor.country_id, name: actor.name, type: actor.actor_type === "organization" ? actor.org_kind : actor.actor_type,
      currency: actor.currency ?? world.market_zones[actor.market_zone_id]?.currency, spendable: spendableMoney(actor,world),
      current: current.filter(p => p.subject === subject).map(p => p.id),
      mandates: grants.filter(m => m.target_ref === subject) }];
  });
}

/** 零预留不产生在途承诺。主持从本期回执查差额，独立节点不携带历史失败。 */
export function supportShortfalls(operations: CanonicalWorldSnapshot["op_log"], tick: number) {
  return operations.flatMap(({ tick: at, op_type, op_id, payload: row }) =>
    at === tick && (op_type === "ReserveCommitment" || op_type === "PayCommitment") &&
    Number(row.applied_qty) < Number(row.approved_qty)
      ? [{ command: op_id, subject: String(row.target_id), commitment: String(row.commitment_id),
        operation: op_type, approved: Number(row.approved_qty), applied: Number(row.applied_qty),
        currency: String(row.currency), reason: String(row.reason) }] : []);
}

export function receivedPosition(packet: BriefingPacket | undefined,
  request: { responds_to?: string | undefined; issue: string; beneficiary: string }, subject: string) {
  return !request.responds_to || packet?.support?.positions.some(row => row.id === request.responds_to &&
    (row.origin === "decision" || row.origin === "custodian") && row.subject !== subject &&
    row.issue === request.issue && row.beneficiary === request.beneficiary);
}

/** 新名册的凭据须在简报中实收，或由同席同主体的本轮原单产生。执行时仍要核对实付与核销。 */
export function receivedOutreach(packet: BriefingPacket | undefined, subject: string,
  request: Extract<StructuredDecisionCommand, {op_type:"RecordOutreach"}>["payload"],
  own: readonly (WorldCommand | StructuredDecisionCommand)[]) {
  if (!request.position) return true; // 旧原单无此字段。新名册由内核强制检查。
  const report = packet?.support;
  const pool = report?.resources?.filter(row => row.subject === subject) ?? [];
  if (!pool.some(row => row.id === request.channel && row.kind !== "hours" &&
      pool.some(r => r.month === row.month && r.kind === "hours" && r.id === request.crew))) return false;
  const local = own.filter(c => ("authority_claim" in c ? c.authority_claim.target_id : c.target_id) === subject);
  return (report?.positions.some(p => p.id === request.position && p.subject === subject && p.contribute) ||
      local.some(c => c.op_type === "RecordSupport" && c.payload.id === request.position && c.payload.contribute)) &&
    (!request.payment_request || report?.print_payments?.some(p =>
      p.payment_request === request.payment_request && p.position === request.position) ||
      local.some(c => c.op_type === "PayCommitment" && c.payload.request_id === request.payment_request));
}

/** 历史材料只按当前仍可见的主体、委托和原实发编号收窄。 */
export function supportBriefing(world: CanonicalWorldSnapshot, views: BriefingPacket["views"], months: number, issued?: Notice): Notice | undefined {
  if (!world.support) return;
  const report = supportReview(world);
  const grants = new Set(views.mandates?.map(row => row.id));
  const accounts = new Set(views.accounts?.map(row => row.id));
  const visible = report.positions.filter(row =>
    (row.visibility === "public" || (row.visibility === "subject" && accounts.has(row.subject))) &&
    (!issued || issued.positions.some(original => original.id === row.id)));
  const ids = new Set(visible.map(row => row.id));
  // 公开答复不能把收件人无权查阅的原决定编号一并公开。
  const positions = visible.map(({ id, subject, issue, stance, origin, contribute, beneficiary, until_month, responds_to }) => ({
    id, subject, issue, stance, origin, beneficiary, until_month, ...(contribute !== undefined && { contribute }),
    ...(responds_to && ids.has(responds_to) && { responds_to }),
  }));
  const commitments = report.commitments.filter(row => accounts.has(row.payer) && grants.has(row.mandate) &&
    (!issued || issued.commitments.some(original => original.id === row.id)))
    .map(({ sources, scale, opening_command, agent, position, ...row }) => row);
  // 内部复查编号编码了完整证据和委托，不能放进席位简报。
  const pending = report.pending.filter(row => accounts.has(row.subject) &&
    ((row.position && ids.has(row.position)) || commitments.some(c => c.id === row.commitment)))
    .map(({ review_id, ...notice }) => notice);
  const organizers = new Set((views.mandates ?? []).flatMap(({ value }) => {
    const grant = value as { action: string; target: string; principal_id: string };
    return grant.action === "record_outreach" && grant.principal_id === grant.target && accounts.has(grant.target) ? [grant.target] : [];
  }));
  const start = world.economy_month ?? world.tick * 3;
  const resources = (world.support.resources ?? []).flatMap(({ subjects, source, ...row }) =>
    row.month <= start || row.month > start + months ? [] : subjects.flatMap(subject =>
      organizers.has(subject) && (!issued || issued.resources?.some(r =>
        r.id === row.id && r.month === row.month && r.subject === subject)) ? [{ ...row, subject }] : []));
  // 只随获准的承诺和活动资料发送尚未核销的印刷凭据。交接后无需查老库或前任私信。
  const payments = new Map(Object.entries(world.period_state?.print_payments ?? {}));
  if (!world.period_state) for (const { op_type, payload } of world.op_log) {
    if (op_type === "PayCommitment" && Number(payload.applied_qty) > 0 && typeof payload.request_id === "string" &&
        typeof payload.commitment_id === "string") payments.set(payload.request_id,payload.commitment_id);
  }
  for (const row of report.outreach) if (row.payment_request) payments.delete(row.payment_request);
  const print_payments = [...payments].flatMap(([payment_request,commitment]) => {
    const row = report.commitments.find(c => c.id === commitment && c.purpose === "print");
    return row && organizers.has(row.payer) && commitments.some(c => c.id === commitment) &&
      ids.has(row.position) && (!issued || issued.print_payments?.some(p => p.payment_request === payment_request))
      ? [{payment_request,commitment,position:row.position}] : [];
  });
  if (positions.length || commitments.length || resources.length) {
    return { positions, commitments, pending, ...(resources.length && { resources }),
      ...(print_payments.length && { print_payments }) };
  }
}
