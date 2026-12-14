import type { Actor, Amounts, Id, Mandate } from "./domain.js";
import type { WorldCommand } from "./commands.js";
import { householdRiskSurplus, payableObligations } from "./dynamic-capital.js";
import { changeDeposit, freeCash, freeDeposit, spendableMoney } from "./finance.js";
import { moneyEntry, type Journal } from "./ledger.js";
import { currencyScale, sameCurrency } from "./monetary.js";
import { currentPositions } from "./political-support.js";
import { canonicalizeJson, type WorldState, type JsonObject } from "./snapshot.js";
import { addAmount, amount, economicTick, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON } from "./state.js";

export interface CommitmentTerms {
  issue: Id;
  purpose: Id;
  recipient: Id;
  currency: Id;
  until_month: number;
  revocable: boolean;
}
export interface DrawRequest {
  request_id: Id;
  commitment_id: Id;
  purpose: Id;
  recipient: Id;
  currency: Id;
  qty: number;
}
export interface ReserveRequest extends CommitmentTerms, DrawRequest { position: Id }

export interface Commitment extends CommitmentTerms {
  id: Id;
  payer: Id;
  mandate: Id;
  position: Id;
  opening_command: Id;
  agent: Id;
  month: number;
  requested: number;
  approved: number;
  reserved: number;
  paid: number;
  released: number;
  remaining: number;
  /** 以原币最小单位逐来源登记，null 指本账户现金。 */
  sources: { pool: Id | null; units: number }[];
  scale: number;
  closed?: "paid" | "withdrawn" | "expired";
}

type Operation = Extract<WorldCommand, { op_type: "ReserveCommitment" | "PayCommitment" | "ReleaseCommitment" }>;
function commitmentCurrency(world: WorldState, actor: Actor) {
  return actor.currency ?? world.market_zones[actor.market_zone_id]?.currency;
}
function scaleFor(world: WorldState, currency: Id) {
  return currencyScale(world, currency) ?? 1;
}
function floorUnits(value: number, scale: number) {
  return Math.max(0, Math.floor(value * scale + 1e-9));
}
function precise(qty: number, scale: number) {
  const units = Math.round(qty * scale);
  return Number.isSafeInteger(units) && units >= 0 && Math.abs(qty - units / scale) <= QUANTITY_EPSILON;
}

/** 仅为新增承诺计算保护额，普通消费使用已扣除占用的余额。 */
export function commitmentBudget(world: WorldState, payer: Actor) {
  if (payer.actor_type === "pop") return householdRiskSurplus(world, payer).surplus;
  if (payer.actor_type !== "organization") return 0;
  const buffer = payer.tax_cash_buffer ?? 0;
  return Math.max(0, spendableMoney(payer, world) - buffer - payableObligations(world, payer));
}

export function commitmentAccounts(world: WorldState, grant: Mandate) {
  const terms = grant.commitment_terms;
  const payer = lookup(world.actors, grant.target_ref);
  const recipient = terms && lookup(world.actors, terms.recipient);
  if (!terms || !payer || !recipient || payer === recipient || grant.principal_id !== payer.id ||
      !["organization", "pop"].includes(payer.actor_type) || !["organization", "pop"].includes(recipient.actor_type) ||
      commitmentCurrency(world, payer) !== terms.currency || commitmentCurrency(world, recipient) !== terms.currency ||
      !sameCurrency(world, payer, recipient)) return;
  return { terms, payer, recipient };
}

export function commitmentProblem(world: WorldState, command: Operation, grant: Mandate, original?: number) {
  const p = command.payload;
  const accounts = commitmentAccounts(world, grant);
  const month = economicTick(world);
  const scale = scaleFor(world, p.currency);
  if (world.economy_month === undefined || !accounts || accounts.terms.purpose !== p.purpose ||
      accounts.recipient.id !== p.recipient || accounts.terms.currency !== p.currency) return "出资账户、受款方、用途或原币与委托不符";
  if (grant.commitment_from_month !== undefined && month < grant.commitment_from_month) return "不得提前使用尚未签发的出资授权";
  const { terms, payer } = accounts;
  if ((original !== undefined && !precise(original, scale)) || !precise(p.qty, scale) || p.qty <= 0 || !Number.isFinite(grant.params.maximum) || p.qty > grant.params.maximum!) {
    return "申请须符合原币最小单位且不得超过批准上限";
  }
  if (world.period_state?.requests.includes(p.request_id) || world.op_log.some(op => op.payload.request_id === p.request_id &&
      ["ReserveCommitment", "PayCommitment", "ReleaseCommitment"].includes(op.op_type))) return "重复办理编号";
  const existing = world.support?.commitments ?? [];
  const prior = existing.find(row => row.id === p.commitment_id);
  if (command.op_type === "ReserveCommitment") {
    const request = command.payload;
    if (prior || existing.some(row => row.mandate === grant.id)) return "该承诺或授权已办理预留";
    if (request.issue !== terms.issue || request.until_month !== terms.until_month || request.revocable !== terms.revocable ||
        !Number.isSafeInteger(request.until_month) || request.until_month <= month) return "承诺期限、议题或撤回条款不符";
    const position = currentPositions(world).find(row => row.id === request.position);
    if (!position || position.origin === "opening" || position.stance !== "support" || position.contribute === false || position.subject !== payer.id ||
        position.issue !== request.issue) return "缺少该主体在本议题上的有效正式支持记录";
  } else if (!prior || prior.mandate !== grant.id || prior.payer !== payer.id || prior.scale !== scale ||
    prior.purpose !== p.purpose || prior.currency !== p.currency || prior.recipient !== p.recipient ||
    prior.issue !== terms.issue || prior.until_month !== terms.until_month || prior.revocable !== terms.revocable ||
    prior.closed || prior.until_month <= month || p.qty > prior.remaining + QUANTITY_EPSILON ||
    (command.op_type === "ReleaseCommitment" && !prior.revocable)) return "承诺失效、对象不符、不可撤回或超过剩余额度";
  return;
}

function held(rows: readonly Commitment[]) {
  const result = new Map<Id, { cash: number; deposits: Amounts }>();
  for (const row of rows) {
    if (row.remaining <= 0) continue;
    const totals = result.get(row.payer) ?? { cash: 0, deposits: {} };
    for (const part of row.sources) {
      if (!part.units) continue;
      if (part.pool === null) totals.cash += part.units / row.scale;
      else addAmount(totals.deposits, part.pool, part.units / row.scale);
    }
    result.set(row.payer, totals);
  }
  return result;
}

function sync(world: WorldState, payer: Actor) {
  const totals = held(world.support?.commitments ?? []).get(payer.id);
  if (totals) payer.earmarked = totals;
  else delete payer.earmarked;
}

export function auditCommitments(world: WorldState) {
  const rows = world.support?.commitments ?? [];
  if (!rows.length && !Object.values(world.actors).some(actor => actor.earmarked)) return;
  const ids = new Set<string>();
  const totals = held(rows);
  for (const row of rows) {
    if (ids.has(row.id) || !Object.hasOwn(world.actors, row.payer) || !Object.hasOwn(world.actors, row.recipient) ||
        row.scale !== scaleFor(world, row.currency) ||
        ![row.requested, row.approved, row.reserved, row.paid, row.released, row.remaining].every(qty => precise(qty, row.scale)) ||
        !(row.reserved <= row.approved && row.approved <= row.requested) || !!row.closed !== (row.remaining === 0) ||
        new Set(row.sources.map(part => part.pool)).size !== row.sources.length ||
        row.sources.some(part => !Number.isSafeInteger(part.units) || part.units < 0) ||
        row.sources.reduce((sum, part) => sum + part.units, 0) !== Math.round(row.remaining * row.scale) ||
        Math.round(row.reserved * row.scale) !== Math.round(row.paid * row.scale) + Math.round(row.released * row.scale) +
          Math.round(row.remaining * row.scale)) throw new Error("承诺核销不平 " + row.id);
    ids.add(row.id);
  }
  for (const actor of Object.values(world.actors)) {
    if (canonicalizeJson(actor.earmarked ?? null) !== canonicalizeJson(totals.get(actor.id) ?? null)) {
      throw new Error("账户占用与承诺不符 " + actor.id);
    }
  }
}

function draw(world: WorldState, row: Commitment, qty: number, release: boolean, journal?: Journal, ref?: Id) {
  const payer = world.actors[row.payer]!;
  const recipient = world.actors[row.recipient]!;
  let used = 0;
  for (const part of row.sources) {
    let units = Math.min(Math.round(qty * row.scale) - used, part.units);
    if (!units) continue;
    if (!release) {
      const pool = part.pool === null ? undefined : lookup(world.actors, part.pool);
      if (part.pool !== null && (pool?.actor_type !== "credit_pool" || pool.liquidity_suspended)) continue;
      const balance = part.pool === null ? payer.cash : amount(payer.deposits, part.pool);
      // 存款减记后，其他承诺的份额仍受保护，不能挪用另一来源的资金补足。
      const locked = part.pool === null ? payer.earmarked!.cash : amount(payer.earmarked!.deposits, part.pool);
      units = Math.min(units, floorUnits(balance - locked + part.units / row.scale, row.scale));
      if (!units) continue;
      const value = units / row.scale;
      if (pool?.actor_type === "credit_pool") {
        changeDeposit(pool, payer, -value);
        changeDeposit(pool, recipient, value);
      } else {
        payer.cash -= value;
        recipient.cash += value;
      }
    }
    part.units -= units;
    used += units;
  }
  const actual = used / row.scale;
  row.remaining = (Math.round(row.remaining * row.scale) - used) / row.scale;
  if (release) row.released = (Math.round(row.released * row.scale) + used) / row.scale;
  else {
    row.paid = (Math.round(row.paid * row.scale) + used) / row.scale;
    moneyEntry(journal, "transfer", row.payer, row.recipient, actual, ref, -actual, actual, row.currency, used);
  }
  if (!row.remaining) row.closed = release ? "withdrawn" : "paid";
  sync(world, payer);
  return actual;
}

export function settleCommitment(world: WorldState, command: Operation, journal: Journal, details: JsonObject,
  original?: number) {
  const payer = world.actors[command.authority_claim.target_id]!;
  const month = economicTick(world);
  const entries = (world.support!.commitments ??= []);
  const p = command.payload;
  let row: Commitment;
  let actual: number;
  if (command.op_type === "ReserveCommitment") {
    const request = command.payload;
    const scale = scaleFor(world, p.currency);
    const sources: Commitment["sources"] = [];
    let units = Math.min(Math.round(p.qty * scale), floorUnits(commitmentBudget(world, payer), scale));
    for (const pool of [null, ...orderedKeys(payer.deposits)]) {
      if (units <= 0) break;
      const bank = pool === null ? undefined : world.actors[pool];
      if (pool !== null && (bank?.actor_type !== "credit_pool" || bank.liquidity_suspended)) continue;
      const available = pool === null ? freeCash(payer) : freeDeposit(payer, pool);
      const take = Math.min(units, floorUnits(available, scale));
      if (take > 0) sources.push({ pool, units: take });
      units -= take;
    }
    actual = sources.reduce((sum, part) => sum + part.units, 0) / scale;
    if (!actual) {
      details.reason = "insufficient_disposable_funds";
      return 0;
    }
    row = { id: request.commitment_id, payer: payer.id, position: request.position,
      mandate: command.authority_claim.mandate_id!, currency: request.currency, purpose: request.purpose,
      recipient: request.recipient, issue: request.issue, until_month: request.until_month, revocable: request.revocable,
      opening_command: command.cmd_id, agent: command.authority_claim.actor_id, month, requested: original ?? request.qty, approved: request.qty,
      reserved: actual, paid: 0, released: 0, remaining: actual, sources, scale };
    entries.push(row);
    sync(world, payer);
  } else {
    row = entries.find(entry => entry.id === p.commitment_id)!;
    actual = draw(world, row, p.qty, command.op_type === "ReleaseCommitment", journal, command.cmd_id);
  }
  Object.assign(details, { month, payer: payer.id, reserved: row.reserved, paid: row.paid, released: row.released,
    remaining: row.remaining, opening_command: row.opening_command,
    ...(actual + QUANTITY_EPSILON < p.qty && { reason: command.op_type === "ReserveCommitment"
      ? "insufficient_disposable_funds" : "restricted_source" }) });
  return actual;
}

export function expireCommitments(world: WorldState) {
  const month = economicTick(world);
  for (const row of world.support?.commitments ?? []) {
    if (row.closed || month < row.until_month) continue;
    const released = draw(world, row, row.remaining, true);
    row.closed = "expired";
    world.op_log.push({ op_id: "expiry/" + row.opening_command, op_type: "ExpireCommitment", tick: world.tick,
      actor_id: row.payer, mandate_id: row.mandate, summary: "承诺到期释放未用余额",
      payload: { month, currency: row.currency, commitment_id: row.id, applied_qty: released, opening_command: row.opening_command } });
  }
}
