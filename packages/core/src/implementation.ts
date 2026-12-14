import { spendableMoney } from "./finance.js";
import { activeAppointment, requireRule } from "./government-rules.js";
import type { Government, GovernmentCase } from "./government.js";
import type { PoliticalMatter, PoliticalAction } from "./politics.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { economicTick, lookup } from "./state.js";
import { checkFiling, validateFiling } from "./office-filing.js";

/** 仅从本节点计算未结义务。后续复核不倒推撤销已生效的任命。 */
export function implementationFollowups(world: CanonicalWorldSnapshot) {
  const month = economicTick(world);
  return Object.values(world.politics?.matters ?? {}).flatMap(matter =>
    !matter.implemented_by ? [] : (matter.implementation?.tasks ?? []).flatMap(task =>
      task.stage !== "after" || matter.certificates?.some(c => c.task === task.id) ? [] :
        [{ matter: matter.id, revision: matter.revision, task: task.id, office: task.office,
          requirement: task.requirement, due_month: task.due_month, due: month >= task.due_month }]));
}

export function validatePlan(world: WorldState, country: string, matter: PoliticalMatter) {
  const plan = matter.implementation;
  if (!plan) return;
  const gov = world.government?.countries[country];
  const field = "matter/" + matter.id;
  requireRule(gov && matter.kind === "bill" && lookup(gov.procedures, plan.procedure) &&
    plan.tasks.length && plan.tasks.length <= 64 && new Set(plan.tasks.map(t => t.id)).size === plan.tasks.length,
    field, "须绑定已有行政程序，任务需有唯一编号");
  for (const other of Object.values(world.politics!.matters)) {
    if (other.id !== matter.id && other.implementation?.procedure === plan.procedure && !other.implemented_by &&
        other.phase !== "rejected" && world.politics!.jurisdictions[other.jurisdiction]?.country === country)
      requireRule(false, field, "同一程序已有待执行方案");
  }
  for (const task of plan.tasks) {
    if (task.stage !== "together" && task.filing) validateFiling(world,gov,task);
    requireRule(task.id && lookup(gov.nodes, task.office) &&
      (task.stage === "together" ? lookup(gov.people, task.person) && Number.isSafeInteger(task.hours) && task.hours > 0 :
        task.requirement?.trim() && (task.stage === "before" ||
          (task.stage === "after" && Number.isSafeInteger(task.due_month) && task.due_month > economicTick(world)))),
    field, "任务须指定合法经办岗、人员与工时或材料及期限");
    if (task.stage === "before" && task.payroll) {
      const { budget, line, amount } = task.payroll;
      const b = world.state_economy?.[country]?.budget;
      requireRule(b && b.budget_id === budget && Number.isSafeInteger(line) && b.lines[line]?.kind === "public_works" &&
        Number.isFinite(amount) && amount > 0, field, "工程工资条件缺少预算行或金额无效");
    }
  }
}

export function certifyTask(world: WorldState, country: string, date: string, source: string, matter: PoliticalMatter,
  action: Extract<PoliticalAction, { kind: "certify_task" }>) {
  const gov = world.government?.countries[country];
  const task = matter.implementation?.tasks.find(t => t.id === action.task);
  const field = "matter/" + matter.id + "/" + action.task;
  requireRule(gov && task && task.stage !== "together" && !task.filing && matter.revision === action.revision &&
    matter.phase !== "rejected" && (task.stage === "after") === Boolean(matter.implemented_by),
    field, "任务、版本或办理阶段不符");
  const term = activeAppointment(gov, task.office, date);
  const node = gov.nodes[task.office];
  requireRule(node?.lawful && node.operational && term?.person && term.id === action.appointment && source.trim(),
    field, "须由有效经办任期提供已核验凭据");
  matter.certificates = [...(matter.certificates ?? []).filter(c => c.task !== task.id),
    { task: task.id, appointment: term.id, date, source }];
}

export function boundMatter(world: WorldState, country: string, procedure: string) {
  return Object.values(world.politics?.matters ?? {}).find(m => m.implementation?.procedure === procedure &&
    world.politics!.jurisdictions[m.jurisdiction]?.country === country && m.phase !== "rejected" && !m.implemented_by);
}

export function checkImplementation(world: WorldState, gov: Government, record: GovernmentCase, date: string, after: boolean) {
  const binding = record.mandate_matter;
  const matter = boundMatter(world, gov.country, record.procedure.id);
  if (!binding && !matter) return;
  requireRule(matter?.implementation && binding && binding.id === matter.id && binding.revision === matter.revision &&
    matter.phase === "enacted", "case/" + record.id, "须经同版议案批准并重新核对程序");
  for (const task of matter.implementation.tasks) {
    const field = "matter/" + matter.id + "/" + task.id;
    const term = activeAppointment(gov, task.office, date);
    if (!after && task.stage === "before") {
      if (task.filing) checkFiling(world,gov,matter,task,date);
      const proof = matter.certificates?.find(c => c.task === task.id);
      requireRule(proof && proof.date <= date && term?.id === proof.appointment && gov.nodes[task.office]?.operational &&
        gov.nodes[task.office]?.lawful, field, "缺少当前经办任期凭据：" + task.requirement);
      if (task.payroll) {
        const b = world.state_economy?.[gov.country]?.budget;
        const line = b?.lines[task.payroll.line];
        const payer = b && world.actors[b.treasury_id];
        requireRule(b?.budget_id === task.payroll.budget && line?.kind === "public_works" && line.wage_transfer_pop_id &&
          line.monthly_cap * (line.wage_share ?? 0) >= task.payroll.amount && payer &&
          spendableMoney(payer, world) >= task.payroll.amount, field, "工程工资预算或可用资金不足");
      }
    }
    if (after && task.stage === "together") {
      requireRule(term?.person === task.person && term.from === date && term.hours === task.hours &&
        gov.nodes[task.office]?.lawful && gov.nodes[task.office]?.operational, field, "同步任职或工时不符");
    }
  }
  if (after) matter.implemented_by = record.id;
}
