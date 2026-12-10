import { applyPoliticalActions } from "./political-reform.js";
import type { Government, GovernmentAppointment, GovernmentCase, GovernmentChange, GovernmentEffect, GovernmentNode,
  GovernmentOperation, GovernmentPower, GovernmentProcedureStep, GovernmentRegister, GovernmentVote, PoliticalRole } from "./government.js";
import { canonicalizeJson, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import type { CountryEconomicRegime } from "./state-economy.js";
import { copyWorld, lookup, orderedValues } from "./state.js";

type ReadGovernment = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];
type ReadAppointment = ReadGovernment["appointments"][string];
type ReadCase = ReadGovernment["cases"][string];

export class GovernmentError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = "GovernmentError";
  }
}

function requireRule(condition: unknown, field: string, message: string): asserts condition {
  if (!condition) throw new GovernmentError(field, message);
}

function emptyGovernment(country: string): Government {
  return { country, legacy_seats: [], nodes: {}, people: {}, appointments: {}, relations: {},
    powers: {}, procedures: {}, cases: {}, successions: [], mandate_sources: {} };
}

export function isPoliticalDate(date: string): boolean {
  const parsed = new Date(date);
  return /^\d{4}-\d{2}-\d{2}$/u.test(date) && !Number.isNaN(+parsed) && parsed.toISOString().slice(0, 10) === date;
}

export function activeAppointment(government: ReadGovernment, office: string, date: string): ReadAppointment | undefined {
  return Object.values(government.appointments).find(item => item.office === office &&
    item.from <= date && (item.until === undefined || date < item.until));
}

export function politicalCaseStatus(record: ReadCase, date: string): "pending" | "rejected" | "passed" | "applied" | "expired" | "handover" {
  if (record.applied) return "applied";
  if (record.records.some(step => step.outcome === "rejected")) return "rejected";
  if (record.records.length === record.procedure.steps.length) return "passed";
  if (record.handover) return "handover";
  if (record.procedure.deadline_days !== undefined && date > calendarDate(record.opened, record.procedure.deadline_days)) return "expired";
  return "pending";
}

function calendarDate(date: string, days = 0, months = 0): string {
  const value = new Date(date);
  const day = value.getUTCDate();
  value.setUTCMonth(value.getUTCMonth() + months, 1);
  const end = new Date(value);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  value.setUTCDate(Math.min(day, end.getUTCDate()) + days);
  return value.toISOString().slice(0, 10);
}

function hasPower(government: Government, node: string, role: PoliticalRole, subject: string, date: string, jurisdiction: string[]): boolean {
  return Object.values(government.powers).some(item => item.node === node && item.role === role && item.subject === subject &&
    (!item.from || item.from <= date) && (!item.until || date < item.until) &&
    (!item.jurisdiction?.length || item.jurisdiction.includes(government.country) || jurisdiction.every(id => item.jurisdiction!.includes(id))));
}

function requireHolder(government: Government, office: string, person: string, role: PoliticalRole, date: string): void {
  const holder = activeAppointment(government, office, date);
  requireRule(holder?.person === person && lookup(government.nodes, office)?.operational &&
    (holder.kind === "incumbent" || (holder.kind === "acting" && holder.powers?.includes(role))),
  `office/${office}`, "该人物没有当前职务或不具备所需代理权限");
}

function isActiveNode(government: Government, id: string): GovernmentNode | undefined {
  const node = lookup(government.nodes, id);
  return node && !node.retired ? node : undefined;
}

function eligibleOffices(government: Government, body: string, role: PoliticalRole, record: GovernmentCase, date: string): Map<string, number> {
  const actor = isActiveNode(government, body);
  requireRule(actor?.operational, `node/${body}`, "该机关或职位当前没有履职资格");
  const members = Object.values(government.relations).filter(relation => relation.type === "member" && relation.to === body);
  const configured = actor.kind === "office" ? [[body, 1] as const] : members.map(item => [item.from, item.weight ?? 1] as const);
  const jurisdiction = record.jurisdiction ?? [government.country];
  const subject = record.procedure.subject;
  const bodyAuthorized = hasPower(government, body, role, subject, date, jurisdiction);
  return new Map(configured.filter(([id]) => isActiveNode(government, id)?.operational &&
    (bodyAuthorized || hasPower(government, id, role, subject, date, jurisdiction))));
}

function decideStep(government: Government, record: GovernmentCase, step: GovernmentProcedureStep,
  input: Extract<GovernmentOperation, { kind: "record_step" }>, date: string) {
  const priorDate = record.records.at(-1)?.date ?? record.opened;
  const waiverBodies = step.waiver ?? [];
  requireRule(input.mode !== "waive" || waiverBodies.length > 0, `step/${step.id}`, "该步骤没有免除程序");
  if (input.mode === "vote") {
    const earliest = calendarDate(priorDate, step.wait_days, step.wait_months);
    requireRule(date >= earliest, `step/${step.id}`, `最早可在 ${earliest} 记录表决`);
  }
  const bodies = input.mode === "waive" ? waiverBodies : [step.body];
  const role = input.mode === "waive" ? "approve" : step.role;
  const eligible = bodies.map(body => eligibleOffices(government, body, role, record, date));
  requireRule(new Set(input.votes.map(vote => vote.office)).size === input.votes.length, `step/${step.id}`, "同一职位不能重复计票");
  if (step.distinct_people) {
    requireRule(new Set(input.votes.map(vote => vote.person)).size === input.votes.length,
      `step/${step.id}`, "此步骤要求不同任职者");
  }
  const priorSigners = new Set(record.records.filter(item => step.independent_of?.includes(item.step))
    .flatMap(item => item.votes.filter(vote => vote.choice === "yes").map(vote => vote.person)));
  requireRule(input.votes.every(vote => !priorSigners.has(vote.person)), `step/${step.id}`, "此步骤要求与前序签署人独立");
  for (const vote of input.votes) {
    requireHolder(government, vote.office, vote.person, role, date);
    requireRule(eligible.some(offices => offices.has(vote.office)), `office/${vote.office}`, "该职位不在本步骤合资格范围内");
  }
  if (input.mode === "waive") {
    const assigned = new Map<string, number>();
    const represent = (body: number, visited: Set<string>): boolean => {
      for (const vote of input.votes) {
        if (vote.choice !== "yes" || !eligible[body]?.has(vote.office) || visited.has(vote.office)) continue;
        visited.add(vote.office);
        const previous = assigned.get(vote.office);
        if (previous !== undefined && !represent(previous, visited)) continue;
        assigned.set(vote.office, body);
        return true;
      }
      return false;
    };
    requireRule(eligible.every((_offices, body) => represent(body, new Set())),
      `step/${step.id}`, "尚欠法定机关的同意，不可免除本步骤");
    return "waived" as const;
  }
  const weights = eligible[0]!;
  const present = input.votes.reduce((sum, vote) => sum + weights.get(vote.office)!, 0);
  requireRule(present >= step.quorum, `step/${step.id}`, `未达到法定人数或票权 ${step.quorum}`);
  const agreed = input.votes.reduce((sum, vote) => sum + (vote.choice === "yes" ? weights.get(vote.office)! : 0), 0);
  return agreed >= step.threshold ? "passed" as const : "rejected" as const;
}

function validateTree(government: Government): void {
  for (const node of Object.values(government.nodes)) {
    if (node.retired) continue;
    const visited = new Set([node.id]);
    let parent = node.parent;
    while (parent !== null) {
      const entry = isActiveNode(government, parent);
      requireRule(entry && !visited.has(parent), `node/${node.id}`, "行政归属循环或上级机构不存在");
      requireRule(entry.kind !== "office", `node/${node.id}`, "职务不能成为行政上级");
      visited.add(parent);
      parent = entry.parent;
    }
    requireRule(!node.access || node.kind === "office", `node/${node.id}`, "决策权限配置应关联职务");
  }
  const memberships = new Set<string>();
  for (const relation of Object.values(government.relations)) {
    const from = isActiveNode(government, relation.from);
    const to = isActiveNode(government, relation.to);
    requireRule(from && to && from.id !== to.id, `relation/${relation.id}`, "机构关系有无效端点");
    if (relation.type === "member") {
      const memberKey = canonicalizeJson([from.id, to.id]);
      requireRule(from.kind === "office" && to.kind === "body" && !memberships.has(memberKey),
        `relation/${relation.id}`, "同一集体机关的成员关系必须由唯一的有效职位声明");
      memberships.add(memberKey);
    }
  }
  for (const body of Object.values(government.nodes).filter(item => item.kind === "body" && !item.retired)) {
    const members = Object.values(government.relations).filter(item => item.type === "member" && item.to === body.id);
    requireRule(body.seats === undefined || members.length <= body.seats, `node/${body.id}`, "集体机关职位数超过编制席额");
  }
  for (const power of Object.values(government.powers)) {
    requireRule(isActiveNode(government, power.node) && (!power.from || !power.until || power.from < power.until),
      `power/${power.id}`, "职权节点不存在或有效期无效");
  }
}

function validateAppointments(government: Government): void {
  const offices = new Map<string, GovernmentAppointment[]>();
  for (const item of Object.values(government.appointments)) {
    requireRule(lookup(government.nodes, item.office)?.kind === "office" && isPoliticalDate(item.from) &&
      (!item.until || (isPoliticalDate(item.until) && item.from <= item.until)) &&
      (item.kind === "vacant" ? item.person === null : item.person && lookup(government.people, item.person)) &&
      (item.kind !== "acting" || (item.until && item.powers?.length)),
    `appointment/${item.id}`, "任职者、日期、代理权限或职务无效");
    if (item.until === item.from) continue;
    const entries = offices.get(item.office) ?? [];
    entries.push(item);
    offices.set(item.office, entries);
  }
  for (const [id, entries] of offices) {
    entries.sort((a, b) => a.from.localeCompare(b.from));
    for (let index = 1; index < entries.length; index++) {
      const before = entries[index - 1]!;
      requireRule(before.until && before.until <= entries[index]!.from, `node/${id}`, "独任职位的生效任期重叠");
    }
  }
}

function retireNode(government: Government, operation: Extract<GovernmentEffect, { kind: "retire_node" }>, date: string): void {
  const target = isActiveNode(government, operation.node);
  requireRule(target && operation.replacements.every(id => id !== target.id && isActiveNode(government, id)),
    `node/${operation.node}`, "撤销目标或承继机构无效");
  const canTransfer = (path: string) => {
    requireRule(Object.hasOwn(operation.dispositions, path), path, "必须明确承继、终止或待交接");
    const replacement = operation.dispositions[path];
    requireRule(replacement === null || (replacement && operation.replacements.includes(replacement)),
      path, "承继节点无效");
    return replacement!;
  };
  for (const child of Object.values(government.nodes)) {
    if (!child.retired && child.parent === target.id) {
      const successor = canTransfer(`node/${child.id}`);
      requireRule(successor !== null, `node/${child.id}`, "直属节点需要迁移或在同批次撤销");
      child.parent = successor;
    }
  }
  for (const power of Object.values(government.powers)) {
    if (power.node !== target.id) continue;
    const successor = canTransfer(`power/${power.id}`);
    if (successor) power.node = successor;
    else delete government.powers[power.id];
  }
  for (const link of Object.values(government.relations)) {
    if (link.from !== target.id && link.to !== target.id) continue;
    const successor = canTransfer(`relation/${link.id}`);
    if (!successor) delete government.relations[link.id];
    else if (link.from === target.id) link.from = successor;
    else link.to = successor;
  }
  for (const record of Object.values(government.cases)) {
    if (politicalCaseStatus(record, date) === "pending" && (record.proposal_office === target.id ||
      record.procedure.steps.some(step => step.body === target.id || step.waiver?.includes(target.id)))) {
      canTransfer(`case/${record.id}`);
      record.handover = true;
    }
  }
  for (const procedure of Object.values(government.procedures)) {
    if (!procedure.steps.some(step => step.body === target.id || step.waiver?.includes(target.id))) continue;
    const successor = canTransfer(`procedure/${procedure.id}`);
    if (!successor) delete government.procedures[procedure.id];
    else government.procedures[procedure.id] = { ...procedure, steps: procedure.steps.map(step => ({
      ...step, body: step.body === target.id ? successor : step.body,
      ...(step.waiver ? { waiver: step.waiver.map(id => id === target.id ? successor : id) } : {}),
    })) };
  }
  for (const office of Object.values(government.nodes)) {
    const visible = office.access?.visible_node_ids;
    if (!office.access || office.id === target.id || !visible?.includes(target.id)) continue;
    const successor = canTransfer(`access/${office.id}`);
    office.access.visible_node_ids = [...new Set(visible.flatMap(id => id !== target.id ? [id] : successor ? [successor] : []))];
  }
  for (const mandate of Object.keys(government.mandate_sources)) {
    requireRule(government.mandate_sources[mandate]?.office !== target.id, `mandate/${mandate}`, "先在本批次移交或终止该职位的执行权");
  }
  for (const item of Object.values(government.appointments)) {
    if (item.office === target.id && (!item.until || item.until > date)) {
      canTransfer(`appointment/${item.id}`);
      requireRule(item.from <= date, `appointment/${item.id}`, "先取消该职位未来生效的任职");
      item.until = date;
    }
  }
  government.successions.push({ node: target.id, replacements: operation.replacements, dispositions: operation.dispositions, date });
  target.retired = date;
  target.operational = false;
}

export function applyGovernmentChange(snapshot: CanonicalWorldSnapshot, input: GovernmentChange): CanonicalWorldSnapshot {
  const change = JSON.parse(canonicalizeJson(input)) as GovernmentChange;
  requireRule(isPoliticalDate(change.date) && change.reason.trim() && change.evidence.source.trim(),
    "change", "需要有效政治日期、依据和原因");
  const world = copyWorld(snapshot);
  if (change.political?.length && !change.operations.length) {
    applyPoliticalActions(world, change.country, change.date, change.evidence.source, change.political);
    return world;
  }
  const register: GovernmentRegister = world.government ??= { countries: {}, templates: {} };
  const existing = lookup(register.countries, change.country);
  requireRule(change.mode === "initialize" ? !existing : existing, `country/${change.country}`,
    change.mode === "initialize" ? "该国已建立政府编制" : "请先初始化该国政府编制");
  const government = existing ?? emptyGovernment(change.country);
  register.countries[change.country] = government;

  let enacted: GovernmentCase | undefined;
  if (change.mode === "enact") {
    enacted = change.case_id ? lookup(government.cases, change.case_id) : undefined;
    requireRule(enacted && politicalCaseStatus(enacted, change.date) === "passed" &&
      canonicalizeJson(enacted.effects) === canonicalizeJson(change.operations),
    "case", "必须引用已批准的相同变更事项");
  } else {
    const caseKinds = new Set(["open_case", "record_step"]);
    const enactOnly = new Set([
      "issue_mandate", "revoke_mandate",
      "set_tax_code", "enact_budget", "set_central_bank", "set_market_regulation", "set_state_holding",
    ]);
    requireRule(change.operations.every(item => change.mode === "procedure" ? caseKinds.has(item.kind) :
      !caseKinds.has(item.kind) && (change.mode === "initialize" || !enactOnly.has(item.kind))),
    "operations", "资料修订、程序记录和正式赋权需要各自的依据");
  }

  function ensureRegime(state: WorldState, country: string): CountryEconomicRegime {
    const map = state.state_economy ??= {};
    const current = map[country];
    if (current) return current;
    const treasury = orderedValues(state.actors).find(a => a.actor_type === "organization" && a.country_id === country && a.org_kind === "state");
    const issuer = orderedValues(state.actors).find(a => a.actor_type === "organization" && a.country_id === country && a.org_kind === "issuer");
    const created: CountryEconomicRegime = {
      country_id: country,
      tax_code: { corporate_profit_tax: 0, treasury_id: treasury?.id ?? "" },
      budget: null,
      central_bank: {
        issuer_org_id: issuer?.id ?? "", policy_rate: 0.005, discount_window_enabled: false,
        lolr_collateral_haircut: 0.25, lolr_monthly_limit: 0, min_reserve_ratio: 0,
        deposit_insurance: false, monetization_limit_per_quarter: 0, fx_regime: "floating",
      },
      regulation: { minimum_wages: {} },
      sovereign_bonds: {},
    };
    map[country] = created;
    return created;
  }

  for (const item of change.operations) {
    switch (item.kind) {
      case "put_template": {
        const key = `${item.template.id}@${item.template.version}`;
        const previous = lookup(register.templates, key);
        requireRule(!previous || canonicalizeJson(previous) === canonicalizeJson(item.template), `template/${key}`, "模板版本不可改写");
        requireRule(new Set(item.template.nodes.map(node => node.id)).size === item.template.nodes.length, `template/${key}`, "模板节点编号重复");
        const templateGovernment = { ...emptyGovernment(change.country), nodes: Object.fromEntries(item.template.nodes.map(node => [node.id, node])) };
        validateTree(templateGovernment);
        register.templates[key] = item.template;
        break;
      }
      case "use_template": {
        const template = lookup(register.templates, `${item.template}@${item.version}`);
        requireRule(template, `template/${item.template}`, "模板不存在");
        for (const node of template.nodes) {
          const prior = lookup(government.nodes, node.id);
          if (!prior) government.nodes[node.id] = JSON.parse(canonicalizeJson(node)) as GovernmentNode;
          else requireRule(!prior.retired && prior.kind === node.kind, `node/${node.id}`, "模板与既有编制节点冲突");
        }
        government.template = { id: template.id, version: template.version };
        break;
      }
      case "set_legacy_seats": government.legacy_seats = [...new Set(item.seats)]; break;
      case "put_node": {
        requireRule(!lookup(government.nodes, item.node.id) && !item.node.retired, `node/${item.node.id}`, "已存在的机构请使用编辑操作");
        government.nodes[item.node.id] = item.node;
        break;
      }
      case "edit_node": {
        const node = isActiveNode(government, item.node);
        requireRule(node, `node/${item.node}`, "机构不存在或已撤销");
        if (item.name !== undefined) node.name = item.name;
        if (item.parent !== undefined) node.parent = item.parent;
        if (item.lawful !== undefined) node.lawful = item.lawful;
        if (item.operational !== undefined) node.operational = item.operational;
        if (item.jurisdiction !== undefined) node.jurisdiction = item.jurisdiction;
        if (item.seats === null) delete node.seats;
        else if (item.seats !== undefined) node.seats = item.seats;
        if (item.access === null) delete node.access;
        else if (item.access !== undefined) node.access = item.access;
        break;
      }
      case "put_person": government.people[item.person.id] = item.person; break;
      case "assign": {
        requireRule(!lookup(government.appointments, item.appointment.id) && item.appointment.from === change.date &&
          isActiveNode(government, item.appointment.office), `appointment/${item.appointment.id}`, "任职编号、职位或生效日无效");
        government.appointments[item.appointment.id] = item.appointment;
        break;
      }
      case "end_appointment": {
        const itemBefore = lookup(government.appointments, item.appointment);
        requireRule(itemBefore && itemBefore.from <= change.date &&
          (!itemBefore.until || itemBefore.until >= change.date), `appointment/${item.appointment}`, "任职在该时点无效");
        itemBefore.until = change.date;
        break;
      }
      case "put_relation": government.relations[item.relation.id] = item.relation; break;
      case "remove_relation":
        requireRule(lookup(government.relations, item.relation), `relation/${item.relation}`, "机构关系不存在");
        delete government.relations[item.relation];
        break;
      case "put_power": government.powers[item.power.id] = item.power; break;
      case "remove_power":
        requireRule(lookup(government.powers, item.power), `power/${item.power}`, "职权不存在");
        delete government.powers[item.power];
        break;
      case "retire_node": retireNode(government, item, change.date); break;
      case "put_procedure": {
        const ids = item.procedure.steps.map(step => step.id);
        requireRule(ids.length && new Set(ids).size === ids.length, `procedure/${item.procedure.id}`, "程序必须有互不重复的步骤");
        requireRule(item.procedure.steps.every((step, index) => isActiveNode(government, step.body) &&
          step.waiver?.every(id => isActiveNode(government, id)) !== false &&
          new Set(step.waiver ?? []).size === (step.waiver?.length ?? 0) &&
          step.independent_of?.every(id => ids.slice(0, index).includes(id)) !== false),
        `procedure/${item.procedure.id}`, "政治程序含无效机关");
        government.procedures[item.procedure.id] = item.procedure;
        break;
      }
      case "open_case": {
        const procedure = lookup(government.procedures, item.procedure);
        requireRule(procedure && !lookup(government.cases, item.id) && item.effects.length > 0, `case/${item.id}`, "事项编号、拟议变更或程序无效");
        requireHolder(government, item.office, item.person, "propose", change.date);
        const jurisdiction = item.jurisdiction?.length ? [...new Set(item.jurisdiction)] : undefined;
        requireRule(hasPower(government, item.office, "propose", procedure.subject, change.date, jurisdiction ?? [change.country]),
          `office/${item.office}`, "该职位无权提出此类事项或超出管辖范围");
        government.cases[item.id] = { id: item.id, title: item.title, proposal_office: item.office, proposal_person: item.person,
          opened: change.date, ...(jurisdiction ? { jurisdiction } : {}), procedure, evidence: change.evidence, effects: item.effects, records: [] };
        break;
      }
      case "record_step": {
        const record = lookup(government.cases, item.case_id);
        requireRule(record && change.date >= record.opened && politicalCaseStatus(record, change.date) === "pending",
          `case/${item.case_id}`, "该政治事项不可继续办理");
        const step = record.procedure.steps[record.records.length]!;
        requireRule(step.id === item.step, `step/${item.step}`, "政治程序步骤顺序不符");
        const outcome = decideStep(government, record, step, item, change.date);
        record.records.push({ step: item.step, date: change.date, outcome, votes: item.votes, evidence: change.evidence });
        break;
      }
      case "issue_mandate": {
        const mandate = item.mandate;
        const office = item.office ? isActiveNode(government, item.office) : undefined;
        requireRule(enacted && lookup(world.actors, mandate.agent_id)?.country_id === change.country &&
          lookup(world.actors, mandate.principal_id)?.country_id === change.country &&
          (!item.office || office?.access?.actor_ids.includes(mandate.agent_id)) &&
          mandate.starts_at_tick >= world.tick &&
          (mandate.ends_before_tick === null || mandate.ends_before_tick > mandate.starts_at_tick),
        `mandate/${mandate.id}`, "授权须有批准依据、有效受托主体和正确生效期");
        const previousOffice = government.mandate_sources[mandate.id]?.office;
        if (previousOffice && previousOffice !== item.office) {
          const priorAccess = government.nodes[previousOffice]?.access;
          if (priorAccess) priorAccess.mandate_ids = priorAccess.mandate_ids.filter(id => id !== mandate.id);
        }
        if (office?.access && !office.access.mandate_ids.includes(mandate.id)) office.access.mandate_ids.push(mandate.id);
        world.mandates[mandate.id] = mandate;
        government.mandate_sources[mandate.id] = { case_id: enacted.id, ...(item.office ? { office: item.office } : {}) };
        break;
      }
      case "revoke_mandate": {
        const mandate = lookup(world.mandates, item.mandate);
        requireRule(enacted && mandate && lookup(world.actors, mandate.principal_id)?.country_id === change.country,
          `mandate/${item.mandate}`, "撤权须有批准依据且本国具有权源");
        mandate.active = false;
        delete government.mandate_sources[mandate.id];
        for (const itemNode of Object.values(government.nodes)) {
          if (itemNode.access) itemNode.access.mandate_ids = itemNode.access.mandate_ids.filter(id => id !== item.mandate);
        }
        break;
      }
      case "set_tax_code": {
        const treasury = lookup(world.actors, item.tax_code.treasury_id);
        requireRule((enacted || change.mode === "initialize") && treasury?.actor_type === "organization" && treasury.country_id === change.country,
          "state_economy/tax_code", "税法变更须经批准程序且国库账户属于本国");
        ensureRegime(world, change.country).tax_code = JSON.parse(canonicalizeJson(item.tax_code));
        break;
      }
      case "enact_budget": {
        const previous = world.state_economy?.[change.country]?.budget;
        if (item.budget !== null) {
          const treasury = lookup(world.actors, item.budget.treasury_id);
          requireRule((enacted || change.mode === "initialize") && treasury?.actor_type === "organization" && treasury.country_id === change.country,
            "state_economy/budget", "预算案须经批准程序且国库账户属于本国");
          const matterId = item.budget.legislative_matter_id;
          const matter = matterId && lookup(world.politics?.matters ?? {}, matterId);
          requireRule(change.mode === "initialize" || (!matterId && !previous?.legislative_matter_id) ||
            (matter && matterId !== previous?.legislative_matter_id && matter.kind === "budget" &&
              matter.budget_authority === "standing_budget" && matter.phase === "enacted" &&
              world.politics?.jurisdictions[matter.jurisdiction]?.country === change.country &&
              item.budget.lines.reduce((sum, line) => sum + line.monthly_cap, 0) <= (matter.budget ?? 0)),
            "state_economy/budget", "预算生效或修订须关联同国已生效的国库预算案");
          ensureRegime(world, change.country).budget = {
            ...JSON.parse(canonicalizeJson(item.budget)),
            enacted_case_id: enacted?.id ?? item.budget.enacted_case_id,
          };
        } else {
          requireRule(enacted || change.mode === "initialize", "state_economy/budget", "终止预算须经批准程序");
          requireRule(!previous?.legislative_matter_id || change.mode === "initialize", "state_economy/budget",
            "法定预算应以新预算案或预算期限结束");
          ensureRegime(world, change.country).budget = null;
        }
        break;
      }
      case "set_central_bank": {
        const issuer = item.central_bank.issuer_org_id ? lookup(world.actors, item.central_bank.issuer_org_id) : undefined;
        requireRule((enacted || change.mode === "initialize") && (!item.central_bank.issuer_org_id || issuer?.country_id === change.country),
          "state_economy/central_bank", "央行制度变更须经批准程序且发行主体属于本国");
        ensureRegime(world, change.country).central_bank = JSON.parse(canonicalizeJson(item.central_bank));
        break;
      }
      case "set_market_regulation": {
        requireRule(enacted || change.mode === "initialize", "state_economy/regulation", "市场监管法案须经批准程序");
        ensureRegime(world, change.country).regulation = JSON.parse(canonicalizeJson(item.regulation));
        break;
      }
      case "set_state_holding": {
        if (item.org_id !== null) {
          const org = lookup(world.actors, item.org_id);
          requireRule((enacted || change.mode === "initialize") && org?.actor_type === "organization" && org.country_id === change.country,
            "state_economy/state_holding", "国有控股主体须属于本国机构");
          ensureRegime(world, change.country).state_holding_org_id = item.org_id;
        } else {
          requireRule(enacted || change.mode === "initialize", "state_economy/state_holding", "撤销国有控股须经批准程序");
          delete ensureRegime(world, change.country).state_holding_org_id;
        }
        break;
      }
    }
  }
  if (enacted) enacted.applied = change.date;
  validateTree(government);
  validateAppointments(government);
  for (const node of Object.values(government.nodes)) {
    const access = node.access;
    if (!access || node.retired) continue;
    requireRule(access.actor_ids.every(id => lookup(world.actors, id)?.country_id === change.country) &&
      access.mandate_ids.every(id => {
        const mandate = lookup(world.mandates, id);
        const office = lookup(government.mandate_sources, id)?.office;
        return mandate && access.actor_ids.includes(mandate.agent_id) && (!office || office === node.id);
      }) &&
      access.visible_node_ids?.every(id => isActiveNode(government, id)) !== false,
    `node/${node.id}`, "职位的账本、机关视角或执行授权引用无效");
  }
  if (change.political?.length) applyPoliticalActions(world, change.country, change.date, change.evidence.source, change.political);
  return world;
}
