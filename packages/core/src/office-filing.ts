import type { Government } from "./government.js";
import { activeAppointment, requireRule } from "./government-rules.js";
import type { ImplementationTask, PoliticalAction, PoliticalMatter, TaskMaterial, TaskResponse } from "./politics.js";
import { canonicalizeJson, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { economicTick, lookup } from "./state.js";

type ReadGov = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];
type Paperwork = Exclude<ImplementationTask,{stage:"together"}>;
type ReadMatter = NonNullable<CanonicalWorldSnapshot["politics"]>["matters"][string];
type ReadTask = Exclude<NonNullable<ReadMatter["implementation"]>["tasks"][number],{stage:"together"}>;

export function filingOffice(gov:ReadGov,office:string,date:string) {
  const node = lookup(gov.nodes,office);
  const term = activeAppointment(gov,office,date);
  if (!node?.lawful || !node.operational || (node.retired && node.retired <= date) ||
      !term?.person || !(term.kind === "incumbent" || (term.kind === "acting" && term.powers?.includes("execute")))) return;
  const profile = lookup(gov.personnel?.profiles ?? {},term.person);
  if (profile && profile.status !== "available") return;
  return { appointment:term.id, person:term.person, office,
    hours:term.hours ?? profile?.monthly_hours ?? 0, available:profile?.monthly_hours ?? term.hours ?? 0 };
}

export function eligibleFiling(matter: ReadMatter, task: ReadTask, office:string, month:number,appointment?:string) {
  if (!task.filing || matter.phase === "rejected" || (task.stage === "after") !== Boolean(matter.implemented_by) ||
      ![task.office,...(task.filing.cosigners ?? [])].includes(office)) return false;
  const prior = matter.filings?.find(f => f.task === task.id)?.responses.find(r => r.office === office);
  return !prior || appointment !== prior.appointment || prior.choice !== "defer" || month >= prior.revisit_month!;
}

export function filingMaterial(world:CanonicalWorldSnapshot,country:string,task:ReadTask):TaskMaterial {
  const budget = world.state_economy?.[country]?.budget;
  const result:TaskMaterial = { requirement:task.requirement };
  if (task.stage === "before" && task.payroll) {
    const payroll = task.payroll;
    const line = budget?.lines[payroll.line];
    requireRule(budget?.budget_id === payroll.budget && line?.kind === "public_works" && line.wage_transfer_pop_id,
      "task/"+task.id,"没有对应的工资预算行");
    result.payroll = {budget:budget.budget_id,line:payroll.line,
      wage_ceiling:line.monthly_cap * (line.wage_share ?? 0),required:payroll.amount};
  }
  if (task.filing?.applications?.length) {
    result.applications = task.filing.applications.map(id => {
      const item = budget?.lines.find(l => l.kind === "public_works" && l.application?.id === id);
      const balance = lookup(world.administration ?? {},id);
      requireRule(item?.kind === "public_works" && item.application && (!balance || balance.country === country),
        "task/"+task.id,"经办清单缺少本国申请 "+id);
      return {id,pending:balance?.pending ?? item.application.amount,payable:balance?.payable ?? 0};
    });
  }
  return result;
}

export function validateFiling(world:WorldState,gov:Government,task:Paperwork) {
  const rule = task.filing!;
  const offices = [task.office,...(rule.cosigners ?? [])];
  const records = rule.applications ?? [];
  requireRule(Number.isSafeInteger(rule.hours) && rule.hours > 0 && new Set(offices).size === offices.length &&
    offices.length <= 16 && offices.every(id => lookup(gov.nodes,id)?.kind === "office") &&
    records.length <= 64 && new Set(records).size === records.length, "task/"+task.id,"经办岗、联署人或工时无效");
  filingMaterial(world,gov.country,task);
}

function complete(gov:ReadGov,task:ReadTask,date:string,responses:readonly TaskResponse[]) {
  const signed = new Set<string>();
  for (const office of [task.office,...(task.filing?.cosigners ?? [])]) {
    const official = filingOffice(gov,office,date);
    if (!official || signed.has(official.person) ||
      !responses.some(r => r.office === office && r.choice === "file" && !r.returned && r.appointment === official.appointment)) return false;
    signed.add(official.person);
  }
  return true;
}

export function checkFiling(world:WorldState,gov:Government,matter:PoliticalMatter,task:Paperwork,date:string) {
  const row = matter.filings?.find(f => f.task === task.id);
  requireRule(row && canonicalizeJson(row.material) === canonicalizeJson(filingMaterial(world,gov.country,task))
    && complete(gov,task,date,row.responses),
    "matter/"+matter.id+"/"+task.id,"经办材料未齐或相关任期已失效");
}

/** 经办人只对实收材料表态，是否满足执行日的实际支付条件另由执行程序检查。 */
export function handleTask(world:WorldState,country:string,date:string,matter:PoliticalMatter,
    action:Extract<PoliticalAction,{kind:"handle_task"}>,month=economicTick(world)+1) {
  const task = matter.implementation?.tasks.find(t => t.id === action.task);
  const gov = world.government?.countries[country];
  const r = action.response, field = "matter/"+matter.id+"/"+action.task;
  requireRule(gov && task && task.stage !== "together" && task.filing && action.revision === matter.revision &&
    eligibleFiling(matter,task,r.office,month,r.appointment) && r.date === date && r.source.trim() &&
    ["file","decline","defer"].includes(r.choice) && (r.choice === "defer" ?
      Number.isSafeInteger(r.revisit_month) && r.revisit_month! > month : r.revisit_month === undefined),
    field,"经办阶段、来源、回复或复办月份无效");
  const who = filingOffice(gov,r.office,date);
  requireRule(who && who.appointment === r.appointment,field,"请按当前经办任期办理");
  const material = filingMaterial(world,country,task);
  requireRule(canonicalizeJson(action.material) === canonicalizeJson(material),field,"经办材料已变，须重新签收");
  let record = matter.filings?.find(f => f.task === task.id);
  if (!record) {
    record = {task:task.id,material,responses:[]};
    (matter.filings ??= []).push(record);
  }
  if (canonicalizeJson(record.material) !== canonicalizeJson(material)) {
    record.material = material;
    record.responses = [];
  }
  const prior = record.responses.find(v => v.office === r.office);
  requireRule(!prior || prior.source !== r.source,field,"同一原单已办理");
  requireRule(r.returned === undefined || r.choice === "file" && !!r.returned.trim(),field,"退件须保留原签办及理由");
  if (r.choice === "file" && !r.returned) {
    requireRule(!material.payroll || material.payroll.wage_ceiling >= material.payroll.required,field,"工资排期高于预算上限");
    requireRule(!prior || prior.appointment !== who.appointment || prior.choice !== "file" || prior.returned !== undefined,field,"本任期已办理同一份材料");
    const {people,offices} = (gov.office_load ??= {})[month] ??= {offices:{},people:{}};
    const hours = task.filing.hours;
    const after = (lookup(people,who.person) ?? 0) + hours, assigned = (lookup(offices,r.office) ?? 0) + hours;
    requireRule(after <= who.available && assigned <= who.hours,field,"经办人或岗位当月工时不足");
    people[who.person] = after;
    offices[r.office] = assigned;
  }
  record.responses = [...record.responses.filter(v => v.office !== r.office),structuredClone(r)];
  matter.certificates = (matter.certificates ?? []).filter(c => c.task !== task.id);
  if (complete(gov,task,date,record.responses)) {
    const primary = record.responses.find(v => v.office === task.office)!;
    matter.certificates.push({task:task.id,appointment:primary.appointment,source:primary.source,date});
  }
}
