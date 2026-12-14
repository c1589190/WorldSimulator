import type { Id } from "./domain.js";
import type { WorldCommand } from "./commands.js";
import { canonicalizeJson, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { economicTick, lookup } from "./state.js";
import { politicalRule } from "./political-rules.js";

export interface PositionRequest {
  id: Id;
  issue: Id;
  beneficiary: Id;
  stance: "support" | "oppose" | "decline" | "withdraw" | "neutral";
  evidence: string;
  visibility: "host" | "subject" | "public";
  review_month: number;
  until_month: number;
  previous?: Id;
  /** 主体另行表明是否愿意投入本议题的经费和工时。未表明不能显示为拒绝。 */
  contribute?: boolean;
  /** 已实收的其他主体的正式立场。只标明答复关系。 */
  responds_to?: Id;
}

export interface EstimateReview {
  review_id: string;
  action: "maintain" | "strengthen" | "weaken" | "redirect" | "withdraw" | "defer";
  evidence: string;
  revisit_month?: number;
  beneficiary?: Id;
}

export interface SupportPosition extends PositionRequest {
  strength?: number;
  cash_trigger?: number;
  subject: Id;
  origin: "opening" | "custodian" | "decision";
  month: number;
  operator?: Id;
  agent?: Id;
  mandate?: Id;
  ruling?: Id;
  seat?: Id;
}

export interface SupportReviewDecision {
  review_id: string;
  action: "confirm" | "defer" | "close";
  revisit_month?: number;
  evidence: string;
}

export interface PoliticalSupport {
  review_decisions?: SupportReviewDecision[];
  positions: SupportPosition[];
  resources?: import("./outreach.js").OutreachResource[];
  outreach?: import("./outreach.js").Outreach[];
  commitments?: import("./commitments.js").Commitment[];
}

export interface SupportSetup {
  estimates?: (Omit<PositionRequest, "previous" | "contribute" | "responds_to"> &
    Pick<SupportPosition, "subject" | "strength" | "cash_trigger">)[];
  resources?: Omit<import("./outreach.js").OutreachResource, "requires_position">[];
}

export function currentPositions(world: CanonicalWorldSnapshot) {
  const rows = world.support?.positions ?? [];
  const replaced = new Set(rows.map(row => row.previous));
  return rows.filter(row => !replaced.has(row.id) && row.until_month > economicTick(world));
}

function known(world: CanonicalWorldSnapshot, id: Id) {
  return Object.hasOwn(world.actors, id) || Object.hasOwn(world.politics?.actors ?? {}, id) ||
    Object.hasOwn(world.politics?.caucuses ?? {}, id) ||
    Object.values(world.government?.countries ?? {}).some(country => Object.hasOwn(country.people, id));
}

/** 主持只能登记开局判断和未来容量。正式意愿、支付和响应分别走有权原单。 */
export function configureSupport(world: WorldState, country: Id, setup: SupportSetup) {
  const month = world.economy_month;
  politicalRule(month !== undefined && (setup.estimates?.length || setup.resources?.length),
    "support", "政治支持资料须有自然月和至少一条记录");
  const local = (id: Id) => {
    const subject = lookup(world.actors, id);
    return subject?.country_id === country && (subject.actor_type === "organization" || subject.actor_type === "pop");
  };
  const support = world.support ??= { positions: [] };
  for (const row of setup.estimates ?? []) {
    politicalRule(month === 0 && local(row.subject) && known(world, row.beneficiary) &&
      ["support", "oppose", "neutral"].includes(row.stance) &&
      !support.positions.some(item => item.id === row.id || (item.origin === "opening" &&
        item.subject === row.subject && item.issue === row.issue)) &&
      !("contribute" in row || "responds_to" in row || "previous" in row || "mandate" in row),
    "support/positions/" + row.id, "开局估计须针对本国已登记账户和有效对象，同一议题只能估计一次");
    support.positions.push({ ...row, origin: "opening", month });
  }
  for (const row of setup.resources ?? []) {
    politicalRule(row.month > month && row.subjects.every(local) && new Set(row.subjects).size === row.subjects.length &&
      !support.resources?.some(item => item.id === row.id && item.month === row.month) &&
      (row.kind !== "print" || (row.provider && lookup(world.actors, row.provider)?.actor_type === "organization")),
    "support/resources/" + row.id, "容量须属于本国账户及未来月份，印刷须有承印方，同月名册不得重复");
    (support.resources ??= []).push({ ...row, requires_position: true });
  }
  try { validateSupport(world); }
  catch (error) { politicalRule(false, "support", error instanceof Error ? error.message : "政治支持资料无效"); }
}

export function positionProblem(world: CanonicalWorldSnapshot, subject: Id, request: PositionRequest) {
  const month = economicTick(world);
  if (!known(world, subject) || !known(world, request.beneficiary)) return "缺少支持主体或对象";
  if (!["support", "oppose", "decline", "withdraw", "neutral"].includes(request.stance) ||
      !["public", "subject", "host"].includes(request.visibility) || !request.issue?.trim() || !request.evidence?.trim() ||
      !Number.isSafeInteger(request.review_month) || !Number.isSafeInteger(request.until_month) ||
      request.review_month < month || request.until_month <= month || request.review_month > request.until_month) {
    return "立场、证据、复查月或有效期无效";
  }
  if (world.support?.positions.some(row => row.id === request.id)) return "立场凭据重复";
  if (request.contribute && request.stance !== "support") return "只有正式支持可以同时声明愿意投入资源";
  if (request.responds_to) {
    const source = currentPositions(world).find(row => row.id === request.responds_to);
    if (!source || source.origin === "opening" || source.subject === subject ||
        source.issue !== request.issue || source.beneficiary !== request.beneficiary) {
      return "答复须引用同议题、同对象、其他主体的有效正式立场";
    }
  }
  const rows = world.support?.positions ?? [];
  const prior = rows.filter(row => row.subject === subject && row.issue === request.issue && row.origin !== "opening").at(-1);
  if (prior?.id !== request.previous || (!prior && request.stance === "withdraw")) return "请引用本主体该议题的最近决定";
  return;
}

export function recordPosition(world: WorldState, command: Extract<WorldCommand, { op_type: "RecordSupport" }>) {
  const claim = command.authority_claim;
  const row: SupportPosition = { ...command.payload, subject: claim.target_id, month: economicTick(world),
    operator: claim.operator_id, agent: claim.actor_id, mandate: claim.mandate_id!, ruling: command.source_ruling_id,
    ...(claim.seat_id ? { seat: claim.seat_id } : {}), origin: claim.seat_id ? "decision" : "custodian" };
  (world.support ??= { positions: [] }).positions.push(row);
  return { subject: row.subject, month: row.month, origin: row.origin };
}

export function positionReview(world: CanonicalWorldSnapshot) {
  const rows = world.support?.positions ?? [];
  const replaced = new Set(rows.map(row => row.previous));
  const month = economicTick(world);
  return rows.flatMap(row => {
    if (replaced.has(row.id) || row.stance === "withdraw") return [];
    const grant = row.mandate ? lookup(world.mandates, row.mandate) : undefined;
    const changed = row.mandate && (!grant?.active || grant.target_ref !== row.subject ||
      grant.agent_id !== row.agent || grant.action !== "record_support" ||
      (grant.ends_before_tick !== null && grant.ends_before_tick <= world.tick + 1));
    const reason = changed ? "authority_changed" : month >= row.until_month ? "expired" :
      month >= row.review_month ? "review_due" : undefined;
    return reason ? [{ subject: row.subject, issue: row.issue, position: row.id, reason, month }] : [];
  });
}

export interface SupportFollowup {
  subject: Id;
  issue: Id;
  month: number;
  reason: string;
  position?: Id;
  commitment?: Id;
  delivery?: Id;
}

export function supportReview(world: CanonicalWorldSnapshot) {
  const month = economicTick(world);
  const pending: SupportFollowup[] = positionReview(world);
  const commitments = world.support?.commitments ?? [];
  const outreach = world.support?.outreach ?? [];
  for (const row of commitments) {
    const grant = lookup(world.mandates, row.mandate);
    const changed = !grant?.active || grant.target_ref !== row.payer || grant.principal_id !== row.payer ||
      grant.agent_id !== row.agent || grant.action !== "political_commitment" ||
      (grant.ends_before_tick !== null && grant.ends_before_tick <= world.tick + 1);
    const reason = row.closed === "expired" ? "expired_balance" : row.closed ? undefined :
      changed ? "authority_changed" : row.reserved < row.approved ? "underfunded" :
        row.paid ? "partly_paid" : "payment_pending";
    if (reason) pending.push({ subject: row.payer, issue: row.issue, commitment: row.id, reason, month });
  }
  for (const row of outreach) if (row.reason !== "verified") {
    pending.push({ subject: row.subject, issue: row.issue, delivery: row.delivery_record, reason: row.reason, month });
  }
  const handled = new Map(world.support?.review_decisions?.map(d => [d.review_id, d]));
  const items = new Map<string, SupportFollowup & { review_id: string }>();
  for (const row of pending) {
    const funding = row.commitment && commitments.find(c => c.id === row.commitment);
    const position = row.position && world.support?.positions.find(p => p.id === row.position);
    const mandate = funding ? funding.mandate : position ? position.mandate : undefined;
    const grant = mandate && lookup(world.mandates, mandate);
    const id = JSON.stringify([row.subject, row.issue, row.position, row.commitment, row.delivery, row.reason,
      grant ? canonicalizeJson(grant) : null, position ? position.evidence : null,
      funding ? [funding.paid, funding.released, funding.remaining] : null]);
    const decision = position && position.origin === "opening" && row.reason === "review_due" ? undefined : handled.get(id);
    if (decision && (decision.revisit_month === undefined || decision.revisit_month > month)) continue;
    items.set(id, { ...row, review_id: id });
  }
  return { positions: currentPositions(world), commitments, outreach, pending: [...items.values()] };
}

/** 结清的是提醒，不能由此解冻、付款或替代主体签字。 */
export function resolveSupportReviews(world: WorldState, decisions: readonly SupportReviewDecision[]) {
  const { positions, pending: reminders } = supportReview(world);
  const estimates = new Set(positions.filter(p => p.origin === "opening").map(p => p.id));
  const pending = new Set(reminders.filter(item => item.reason !== "review_due" ||
    !item.position || !estimates.has(item.position)).map(item => item.review_id));
  const handled = new Map(world.support?.review_decisions?.map(item => [item.review_id, item]));
  for (const d of decisions) {
    if (!pending.delete(d.review_id) || !["confirm", "defer", "close"].includes(d.action) ||
        typeof d.evidence !== "string" || !d.evidence.trim() ||
        (d.action === "defer" ? !Number.isSafeInteger(d.revisit_month) || d.revisit_month! <= economicTick(world)
          : d.revisit_month !== undefined)) throw new Error("复查依据过期、重复或复议月份无效");
    handled.set(d.review_id, { ...d });
  }
  if (world.support && handled.size) world.support.review_decisions = [...handled.values()];
}

/** 依据被替换后抛弃原提醒的处理标记，避免复职或再度失权时误用旧确认。 */
export function pruneSupportReviews(world: WorldState) {
  const support = world.support;
  if (!support?.review_decisions?.length) return;
  const { review_decisions, ...basis } = support;
  const active = new Set(supportReview({ ...world, support: basis }).pending.map(row => row.review_id));
  const retained = review_decisions.filter(item => active.has(item.review_id));
  if (retained.length) support.review_decisions = retained;
  else delete support.review_decisions;
}

/** 对开局估计作期末复核。没有代理权，不能改变主体的正式决定或支用资金。 */
export function reviewEstimates(base: CanonicalWorldSnapshot, world: WorldState, decisions: readonly EstimateReview[]) {
  const month = economicTick(world);
  for (const row of world.support?.positions ?? []) {
    if (row.origin !== "opening" || row.stance === "withdraw" || !row.cash_trigger ||
        row.review_month <= month || row.until_month <= month) continue;
    const before = base.actors[row.subject]?.cash;
    const after = world.actors[row.subject]?.cash;
    if (before !== undefined && after !== undefined &&
        Math.abs(after - before) >= Math.max(1, Math.abs(before)) * row.cash_trigger) row.review_month = month;
  }
  const pending = new Map(supportReview(world).pending.map(p => [p.review_id, p]));
  for (const d of decisions) {
    const item = pending.get(d.review_id);
    const row = item && world.support?.positions.find(p => p.id === item.position);
    if (!item || !row || row.origin !== "opening" || item.reason !== "review_due" ||
        !["maintain","strengthen","weaken","redirect","withdraw","defer"].includes(d.action) ||
        typeof d.evidence !== "string" || !d.evidence.trim() || d.evidence.length > 2000 ||
        (d.action === "redirect" ? !d.beneficiary || d.beneficiary === row.beneficiary || !known(world,d.beneficiary) :
          d.beneficiary !== undefined)) throw new Error("支持估计复核对象、版本或依据无效");
    pending.delete(d.review_id);
    if (d.action === "withdraw") {
      row.stance = "withdraw";
      row.review_month = row.until_month;
    } else {
      if (!Number.isSafeInteger(d.revisit_month) || d.revisit_month! <= month || d.revisit_month! > row.until_month)
        throw new Error("须指定有效期内的下次支持复查月");
      row.review_month = d.revisit_month!;
      if (d.action === "redirect") row.beneficiary = d.beneficiary!;
      if (d.action === "strengthen" || d.action === "weaken") {
        row.strength = Math.max(1, Math.min(5, (row.strength ?? 3) + (d.action === "strengthen" ? 1 : -1)));
      }
    }
    if (d.action !== "defer") row.evidence = d.evidence;
  }
}

export function validateSupport(world: WorldState) {
  if (!world.support) return;
  const ids = new Set<Id>();
  for (const row of world.support.positions) {
    if ((row.contribute !== undefined && (typeof row.contribute !== "boolean" || row.origin === "opening" ||
        (row.contribute && row.stance !== "support"))) ||
        (row.responds_to !== undefined && (row.origin === "opening" || !ids.has(row.responds_to))) ||
        (row.strength !== undefined && (!Number.isInteger(row.strength) || row.strength < 1 || row.strength > 5)) ||
        (row.cash_trigger !== undefined && (!Number.isFinite(row.cash_trigger) || row.cash_trigger <= 0)) ||
        !row.id || ids.has(row.id) || !row.issue || !row.evidence?.trim() ||
        !known(world, row.subject) || !known(world, row.beneficiary) ||
        !["opening", "custodian", "decision"].includes(row.origin) ||
        !["support", "oppose", "neutral", "decline", "withdraw"].includes(row.stance) ||
        !["public", "subject", "host"].includes(row.visibility) ||
        ![row.month, row.review_month, row.until_month].every(Number.isSafeInteger) ||
        row.month < 0 || row.month > economicTick(world) || row.month > row.review_month ||
        row.review_month > row.until_month || row.month >= row.until_month ||
        (row.previous && !ids.has(row.previous))) throw new Error("支持记录的主体、期间或依据无效 " + row.id);
    ids.add(row.id);
  }
  const resources = new Set<string>();
  for (const item of world.support.resources ?? []) {
    const key = JSON.stringify([item.month, item.id]);
    if (resources.has(key) || !item.id || !item.source?.trim() || !item.subjects.length ||
        !["hours","print","volunteer"].includes(item.kind) || !item.subjects.every(subject => known(world, subject)) ||
        ![item.month, item.capacity].every(n => Number.isSafeInteger(n) && n > 0) ||
        (item.kind === "print" && (!item.provider || !known(world, item.provider))) ||
        (item.kind !== "hours" && !(Number.isSafeInteger(item.contacts_per_hour) && item.contacts_per_hour! > 0))) {
      throw new Error("组织工时或渠道容量无效或重复 " + item.id);
    }
    resources.add(key);
  }
}
