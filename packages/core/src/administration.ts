import { activeAppointment, requireRule } from "./government-rules.js";
import { actorCurrency, quantizeMoney, sameCurrency } from "./monetary.js";
import type { WorldState } from "./snapshot.js";
import type { BudgetLine } from "./state-economy.js";
import { lookup, QUANTITY_EPSILON } from "./state.js";

export interface WorksApplication {
  id: string;
  office: string;
  subject: string;
  amount: number;
  amount_per_hour: number;
  learning?: { training:string; hours_to_standard:number; start_fraction:number };
}
export function validLearning(rule: WorksApplication) {
  const spec = rule.learning;
  return spec === undefined || (typeof spec.training === "string" && Boolean(spec.training.trim()) &&
    !Object.hasOwn(Object.prototype,spec.training) && Number.isSafeInteger(spec.hours_to_standard) &&
    spec.hours_to_standard > 0 && spec.start_fraction > 0 && spec.start_fraction <= 1);
}
export interface WorkBalance {
  country: string;
  treasury: string;
  contractor: string;
  office: string;
  subject: string;
  amount: number;
  pending: number;
  payable: number;
}

/** 仅对有独立申请依据的现金工程款核销。工时按人和岗位共享，资金仍只由国库支出。 */
export function releaseWorks(world: WorldState, country: string, treasury: string,
  line: Extract<BudgetLine, {kind: "public_works"}>, date: string, used: Map<string, number>) {
  const rule = line.application!;
  const gov = lookup(world.government?.countries ?? {}, country);
  const payer = lookup(world.actors, treasury), recipient = lookup(world.actors, line.contractor_id);
  requireRule(gov && payer && recipient && recipient !== payer && sameCurrency(world, payer, recipient) &&
    !line.good_id && !line.wage_transfer_pop_id && !["__proto__", "constructor", "prototype"].includes(rule.id) &&
    rule.id && rule.office && rule.subject && Number.isFinite(rule.amount) && rule.amount > 0 &&
    Number.isFinite(rule.amount_per_hour) && rule.amount_per_hour > 0 && validLearning(rule),
    "administration", "工程申请主体、金额、原币、工时定额或培训参数无效");
  const ledger = world.administration ??= {};
  const row = ledger[rule.id] ??= { country, treasury, contractor: line.contractor_id, office: rule.office,
    subject: rule.subject, amount: rule.amount, pending: rule.amount, payable: 0 };
  requireRule(row.country === country && row.treasury === treasury && row.contractor === line.contractor_id &&
    row.office === rule.office && row.subject === rule.subject && row.amount === rule.amount,
    "administration", "不得借同号申请替换当事人或金额");
  if (row.pending <= QUANTITY_EPSILON && row.payable <= QUANTITY_EPSILON) {
    return { cap: 0, settle() {} };
  }
  const office = lookup(gov.nodes, rule.office);
  const term = activeAppointment(gov, rule.office, date);
  const person = term?.person;
  const profile = person ? lookup(gov.personnel?.profiles ?? {}, person) : undefined;
  const power = Object.values(gov.powers).some(p => p.node === rule.office && p.role === "execute" && p.subject === rule.subject &&
    (!p.from || p.from <= date) && (!p.until || date < p.until) &&
    (!p.jurisdiction?.length || p.jurisdiction.includes(country)));
  const authorized = power && office?.operational && office.lawful && (!office.retired || office.retired > date) &&
    person && (!profile || profile.status === "available") &&
    (term.kind === "incumbent" || (term.kind === "acting" && term.powers?.includes("execute")));
  const officeKey = JSON.stringify([country, rule.office]), personKey = JSON.stringify([country, person, "person"]);
  const hours = term?.hours ?? profile?.monthly_hours ?? 0;
  const personHours = profile?.monthly_hours ?? hours;
  const load = gov.office_load?.[world.economy_month ?? world.tick];
  const available = authorized ? Math.max(0, Math.min(
    hours - (load?.offices[rule.office] ?? 0) - (used.get(officeKey) ?? 0),
    personHours - (load?.people[person] ?? 0) - (used.get(personKey) ?? 0))) : 0;
  const learning = rule.learning;
  const practiced = learning ? profile?.practice?.[learning.training] ?? 0 : 0;
  const prior = profile && learning && profile.training === learning.training ? profile.prior_months * profile.monthly_hours : 0;
  // 无培训定额的旧申请沿用原速率。同专业履历可以跨任期保留，空等或未实际办理不增长。
  const efficiency = !learning ? 1 : !profile ? 0 : learning.start_fraction +
    (1 - learning.start_fraction) * Math.min(1,(prior + practiced) / learning.hours_to_standard);
  const rate = rule.amount_per_hour * efficiency;
  const amount = Math.min(row.pending, rate * available);
  const approved = quantizeMoney(world, actorCurrency(world, payer), amount, "floor").qty;
  const spent = rate > 0 ? approved / rate : 0;
  if (learning && profile && spent > 0) {
    (profile.practice ??= {})[learning.training] = practiced + spent;
  }
  used.set(officeKey, (used.get(officeKey) ?? 0) + spent);
  used.set(personKey, (used.get(personKey) ?? 0) + spent);
  row.pending = Math.max(0, row.pending - approved);
  row.payable += approved;
  const cap = authorized ? Math.min(line.monthly_cap, row.payable) : 0;
  return { cap, settle(paid: number) {
    requireRule(paid >= 0 && paid <= cap + QUANTITY_EPSILON, "administration", "实付超出放行额");
    row.payable = Math.max(0, row.payable - paid);
    const reason = !person ? "vacant" : !authorized ? "authority" : efficiency === 0 && row.pending > 0 ?
      "unknown_training" : paid + QUANTITY_EPSILON < cap ? "funds" :
      row.pending > QUANTITY_EPSILON ? "capacity" : row.payable > QUANTITY_EPSILON ? "budget" : "complete";
    world.op_log.push({ op_id: "WORK/" + rule.id + "/" + world.economy_month, tick: world.tick,
      actor_id: treasury, mandate_id: null, op_type: "ProcessWorks", summary: reason,
      payload: { application: rule.id, month: world.economy_month!, office: rule.office, hours: spent,
        ...(learning && { efficiency, training:learning.training, prior_hours:prior + practiced, available, person:person ?? null }),
        approved, paid, pending: row.pending, payable: row.payable } });
  } };
}
