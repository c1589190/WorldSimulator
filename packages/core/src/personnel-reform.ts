import type { Government, GovernmentChange } from "./government.js";
import { activeAppointment, isPoliticalDate, requireRule as check } from "./government-rules.js";
import { adjustForcePersonnel, formationTotals } from "./military-formation.js";
import type { CadrePool, GovernmentPersonnel, GroupMove, PersonnelEffect, PersonnelEvent, PersonalMove, Posting } from "./personnel.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { lookup, orderedValues } from "./state.js";

function whole(n: number, min = 0) { return Number.isSafeInteger(n) && n >= min; }
function safeId(id: string) {
  return typeof id === "string" && !!id.trim() && !["__proto__", "prototype", "constructor"].includes(id);
}

function poolOf(staff: GovernmentPersonnel, id: string) {
  const pool = lookup(staff.pools,id);
  check(pool, "pool/" + id, "干部组不存在");
  return pool;
}

function record(staff: GovernmentPersonnel, change: GovernmentChange,
  event: Omit<PersonnelEvent,"date" | "sequence" | "mode" | "case_id" | "reason" | "evidence">) {
  const prior = staff.events.at(-1);
  check(change.mode !== "procedure" && (!prior || prior.date <= change.date) && safeId(event.id) &&
    !staff.events.some(e => e.id === event.id), "personnel/" + event.id, "人事事件重复或日期倒退");
  staff.events.push({ ...event, date: change.date, sequence: prior?.date === change.date ? prior.sequence + 1 : 1,
    mode: change.mode, ...(change.mode === "enact" && { case_id: change.case_id! }),
    reason: change.reason, evidence: change.evidence });
}

export function applyPersonnel(world: WorldState, gov: Government, op: PersonnelEffect, change: GovernmentChange) {
  const staff: GovernmentPersonnel = gov.personnel ??= { pools: {}, profiles: {}, links: {}, events: [] };
  const { date, evidence } = change;
  switch (op.kind) {
    case "register_pool": {
      const p = op.pool;
      const department = lookup(gov.nodes,p.department);
      check(safeId(p.id) && !lookup(staff.pools,p.id) && department && !department.retired &&
        department.kind !== "office" && p.region.trim() && p.grade.trim() && p.training.trim() &&
        whole(p.available) && whole(p.experience_months), "pool/" + p.id, "部门、人数、培训、经验或干部组编号无效");
      staff.pools[p.id] = { ...p, on_leave: 0, evidence };
      record(staff,change,{ id: "register/" + p.id, type:"register", count:p.available, to_pool:p.id });
      break;
    }
    case "identify_person": {
      const pool = poolOf(staff,op.pool);
      check(safeId(op.person) && lookup(gov.people,op.person) && !lookup(staff.profiles,op.person) && pool.available > 0 &&
        whole(op.monthly_hours,1) && whole(op.prior_months ?? 0) && (op.training === undefined || op.training.trim()),
      "person/" + op.person, "具名登记需存在的未登记人物、可用名额与有效工时和经验");
      pool.available--;
      staff.profiles[op.person] = { person: op.person, pool: pool.id, since: date, status: "available",
        training: op.training ?? pool.training, prior_months: op.prior_months ?? pool.experience_months,
        monthly_hours: op.monthly_hours, evidence };
      record(staff,change,{ id: "identify/" + op.person, type:"identify", count:1, person:op.person,
        from_pool: pool.id, to_pool: pool.id, status:"available" });
      break;
    }
    case "record_connection": {
      const l = op.link;
      const target = l.target_kind === "person" ? lookup(gov.people,l.target) && l.target !== l.source_person :
        l.target_kind === "actor" && (lookup(world.politics?.actors ?? {},l.target) ||
          change.political?.some(a => a.kind === "configure" && a.actors?.some(actor => actor.id === l.target)));
      check(safeId(l.id) && !lookup(staff.links,l.id) && target && lookup(gov.people,l.source_person) &&
        l.issue.trim() && l.evidence.source.trim() && isPoliticalDate(l.from) && l.from <= date &&
        (!l.until || (isPoliticalDate(l.until) && l.until > l.from)) &&
        ["recommend","support","colleague","disagree"].includes(l.relation) &&
        ["fact","assessment","allegation"].includes(l.basis) && (l.basis === "fact") === (l.evidence.status === "verified"),
      "connection/" + l.id, "关系对象、日期或证据等级无效，核实事实须有已核实依据");
      check(!l.commitment || world.support?.commitments?.some(c => c.id === l.commitment && c.issue === l.issue),
        "connection/" + l.id, "出资承诺与本议题不符");
      staff.links[l.id] = l;
      break;
    }
    case "end_connection": {
      const l = lookup(staff.links,op.link);
      check(l && l.from <= date && (!l.until || date < l.until), "connection/" + op.link, "关系已经结束或尚未生效");
      l.until = date;
      l.end_evidence = evidence;
      break;
    }
    case "move_person": movePerson(world,gov,staff,op.move,change); break;
    case "move_group": moveGroup(world,staff,op.move,change); break;
  }
}

type ReadGov = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];

export function personnelBalances(gov: ReadGov) {
  const staff = gov.personnel;
  const balances = Object.fromEntries(Object.keys(staff?.pools ?? {}).map(id => [id, {
    opening: 0, graduated: 0, incoming: 0, outgoing: 0, leave: 0, reinstated: 0,
    retired: 0, deceased: 0, exited_on_leave: 0, available: 0, on_leave: 0,
  }]));
  const seen = new Set<string>();
  let date = "", sequence = 0;
  for (const event of staff?.events ?? []) {
    const path = "personnel/" + event.id;
    const to = event.to_pool && lookup(balances,event.to_pool);
    const from = event.from_pool && lookup(balances,event.from_pool);
    const n = event.count;
    check(!seen.has(event.id) && whole(n,event.type === "register" ? 0 : 1) && isPoliticalDate(event.date) &&
      event.date >= date && event.sequence === (event.date === date ? sequence + 1 : 1),
    path, "人事事件的编号、日期、人数或次序无效");
    seen.add(event.id);
    date = event.date;
    sequence = event.sequence;
    if (event.type === "identify" || event.type === "appoint" || event.type === "dismiss") continue;
    if (event.type === "register" || event.type === "graduate") {
      check(to,path,"缺少接收组");
      if (event.type === "register") to.opening += n;
      else to.graduated += n;
      to.available += n;
      continue;
    }
    check(from,path,"缺少来源组");
    if (event.type === "transfer") {
      check(to,path,"缺少调入组");
      if (to === from) continue;
      from.outgoing += n;
      from.available -= n;
      to.incoming += n;
      to.available += n;
    } else if (event.type === "reinstate") {
      from.reinstated += n;
      from.on_leave -= n;
      from.available += n;
    } else if (event.type === "leave") {
      from.leave += n;
      from.on_leave += n;
      from.available -= n;
    } else if (event.previous === "leave") {
      from.exited_on_leave += n;
      from.on_leave -= n;
    } else {
      if (event.type === "retire") from.retired += n;
      else from.deceased += n;
      from.available -= n;
    }
    check(from.available >= 0 && from.on_leave >= 0,path,"干部流量出现负数");
  }
  return balances;
}

export function registeredService(gov: ReadGov, force: string) {
  const staff = gov.personnel;
  if (!staff) return 0;
  let count = 0;
  for (const pool of Object.values(staff.pools)) {
    if (pool.force_id === force) count += pool.available + pool.on_leave;
  }
  for (const p of Object.values(staff.profiles)) {
    if ((p.status === "available" || p.status === "leave") && staff.pools[p.pool]?.force_id === force) count++;
  }
  return count;
}

export function validatePersonnel(world: CanonicalWorldSnapshot, gov: ReadGov, date?: string) {
  const staff = gov.personnel;
  if (!staff) return;
  const totals = personnelBalances(gov);
  // 两人互换档案仍可能通过总量核对。逐人按最后一次有据可查的变动核实归属与状态。
  const latest = new Map<string, (typeof staff.events)[number]>();
  for (const event of staff.events) {
    if (!event.person) continue;
    const previous = latest.get(event.person);
    const profile = lookup(staff.profiles,event.person);
    check(profile?.person === event.person && event.count === 1 && event.status &&
      (event.type === "identify"
        ? !previous && event.date === profile.since && event.status === "available"
        : previous && previous.to_pool === event.from_pool && previous.status === event.previous),
    "personnel/" + event.id, "人员事件与原档案不符");
    latest.set(event.person, event);
  }
  const forces = new Set<string>();
  for (const pool of Object.values(staff.pools)) {
    const department = lookup(gov.nodes,pool.department);
    check(department && whole(pool.available) && whole(pool.on_leave), "pool/" + pool.id, "干部组来源或人数无效");
    if (department.retired) check(pool.available + pool.on_leave === 0 &&
      !Object.values(staff.profiles).some(p => p.pool === pool.id && (p.status === "available" || p.status === "leave")),
    "pool/" + pool.id, "撤销部门前须安置仍在册人员");
    const named = Object.values(staff.profiles).filter(p => p.pool === pool.id);
    const balance = lookup(totals,pool.id);
    check(balance && Number.isSafeInteger(balance.available) && Number.isSafeInteger(balance.on_leave) &&
      pool.available + named.filter(p => p.status === "available").length === balance.available &&
      pool.on_leave + named.filter(p => p.status === "leave").length === balance.on_leave,
    "pool/" + pool.id, "人员存量与历史流量不符");
    if (pool.force_id !== undefined) forces.add(pool.force_id);
  }
  for (const id of forces) {
    const force = lookup(world.military_forces,id);
    const pop = force && lookup(world.actors,force.pop_id);
    check(force && force.country_id === gov.country && pop?.actor_type === "pop" && pop.country_id === gov.country &&
      registeredService(gov,id) <= force.headcount &&
      (!force.formation || formationTotals(force.formation.actual).personnel === force.headcount) &&
      Math.abs(Object.values(world.military_forces).filter(f => f.pop_id === pop.id && f.skill_tier === force.skill_tier)
        .reduce((n,f) => n + f.headcount,0) - pop.alloc_military[force.skill_tier]) < 1e-8,
    "pool/force/" + id, "现役人数与干部登记、人口或实编不符");
  }
  for (const p of Object.values(staff.profiles)) {
    const path = "person/" + p.person;
    check(lookup(staff.pools,p.pool) && lookup(gov.people,p.person) && whole(p.monthly_hours,1) && whole(p.prior_months) &&
      Object.entries(p.practice ?? {}).every(([skill,hours]) => skill.trim() && Number.isFinite(hours) && hours >= 0) &&
      isPoliticalDate(p.since) && ["available","leave","retired","dead"].includes(p.status),path,"人物来源或状态无效");
    const last = latest.get(p.person);
    check(last && last.status === p.status && (last.to_pool ?? last.from_pool) === p.pool && (!date || last.date <= date),
      path, "人员状态或归属与最近变动不符");
    const terms = Object.values(gov.appointments).filter(t => t.person === p.person && t.from !== t.until &&
      (!t.until || t.until > p.since));
    for (const t of terms) {
      const start = t.from < p.since ? p.since : t.from;
      const concurrent = terms.filter(a => a.from <= start && (!a.until || a.until > start));
      check(concurrent.every(a => a.hours === undefined ? concurrent.length === 1 : whole(a.hours,1)) &&
        concurrent.reduce((n,a) => n + (a.hours ?? 0),0) <= p.monthly_hours, path, "兼任须逐岗登记工时且合计不超过可用工时");
      check(p.status === "available" || (t.until && t.until <= last.date),
        path, "暂离或退出人员不能在任");
    }
  }
}

function compatible(source: CadrePool, target: CadrePool, grouped: boolean) {
  check(source.id !== target.id && source.force_id === target.force_id, "pool/" + source.id,
    "调动须选择另一干部组，军内换岗须保持同一现役来源");
  check(!grouped || (source.training === target.training && source.experience_months === target.experience_months),
    "pool/" + target.id, "成组调入须保留原培训与经验口径");
}

// 暂离、免职、换岗均不改变人口账。实际退出从已核对的现役来源扣减一次。
function exitService(world: WorldState, source: CadrePool, count: number, reason: "retire" | "death") {
  if (!source.force_id) return {};
  const force = lookup(world.military_forces,source.force_id);
  const pop = force && lookup(world.actors,force.pop_id);
  check(force && pop?.actor_type === "pop" && force.headcount >= count &&
    pop.alloc_military[force.skill_tier] >= count && pop.working_age_by_tier[force.skill_tier] >= count,
  "pool/" + source.id, "实际退出人数超过可核实现役人数");
  adjustForcePersonnel(force,-count);
  const tier = force.skill_tier;
  pop.alloc_military[tier] -= count;
  if (reason === "retire") pop.alloc_idle_domestic[tier] += count;
  else pop.working_age_by_tier[tier] -= count;
  return { exit: { force: force.id, pop: pop.id, count, reason } };
}

function moveGroup(world: WorldState, staff: GovernmentPersonnel, move: GroupMove, change: GovernmentChange) {
  const { id, type, count } = move;
  const source = poolOf(staff,move.pool);
  const path = "personnel/" + id;
  check(whole(count,1),path,"调动人数须为正整数");
  if (type === "graduate") {
    source.available += count;
    record(staff,change,{ id, type, count, to_pool: source.id });
    return;
  }
  if (type === "reinstate") {
    check(source.on_leave >= count,path,"复职人数超过暂离人数");
    source.on_leave -= count;
    source.available += count;
    record(staff,change,{ id, type, count, from_pool: source.id, to_pool: source.id });
    return;
  }
  check(source.available >= count,path,"调出超过未具名可用人数");
  source.available -= count;
  const event = { id, type, count, from_pool: source.id };
  if (type === "transfer") {
    const target = poolOf(staff,move.to);
    compatible(source,target,true);
    target.available += count;
    record(staff,change,{ ...event, to_pool: target.id });
  } else if (type === "leave") {
    source.on_leave += count;
    record(staff,change,{ ...event, to_pool: source.id });
  } else {
    check(type === "retire" || type === "death",path,"无效人员事件");
    record(staff,change,{ ...event, ...exitService(world,source,count,type) });
  }
}

function post(gov: Government, person: string, to: Posting, change: GovernmentChange) {
  const node = lookup(gov.nodes,to.office);
  const prior = activeAppointment(gov,to.office,change.date);
  check(node?.kind === "office" && !node.retired && node.operational && safeId(to.id) &&
    !lookup(gov.appointments,to.id) && (!prior || prior.kind === "vacant") &&
    whole(to.hours,1) && (!to.until || (isPoliticalDate(to.until) && to.until > change.date)) &&
    (!to.acting_powers || (to.until && to.acting_powers.length)), "appointment/" + to.id,
  "目标职位已有任职、编号重复或工时与代理期限无效");
  if (prior) gov.appointments[prior.id]!.until = change.date;
  gov.appointments[to.id] = {
    id: to.id, office: to.office, person, kind: to.acting_powers ? "acting" : "incumbent",
    from: change.date, hours: to.hours, evidence: change.evidence,
    ...(to.until && { until: to.until }), ...(to.acting_powers && { powers: to.acting_powers }),
  };
}

function movePerson(world: WorldState, gov: Government, staff: GovernmentPersonnel, move: PersonalMove, change: GovernmentChange) {
  const { id, person, type } = move;
  const path = "personnel/" + id;
  const profile = lookup(staff.profiles,person);
  check(profile && (profile.status === "available" || profile.status === "leave"),path,"人员未登记或已退出");
  const previous = profile.status;
  const source = poolOf(staff,profile.pool);
  const ended: string[] = [];
  const { date, evidence } = change;
  const terminate = (termId: string) => {
    const term = lookup(gov.appointments,termId);
    check(term?.person === person && term.from <= date && (!term.until || term.until > date),
      path,"原任期与当事人或生效时间不符");
    const vacant = "vacant/" + termId;
    check(!lookup(gov.appointments,vacant),path,"空缺记录编号已占用");
    term.until = date;
    ended.push(termId);
    gov.appointments[vacant] = { id: vacant, office: term.office, person: null, kind:"vacant", from:date, evidence };
  };
  if (type === "reinstate") {
    check(previous === "leave",path,"仅暂离者可以复职");
    profile.status = "available";
  } else if (type === "leave" || type === "retire" || type === "death") {
    check(type !== "leave" || previous === "available",path,"不能重复暂离");
    for (const term of orderedValues(gov.appointments)) {
      if (term.person === person && term.from <= date && (!term.until || term.until > date)) terminate(term.id);
    }
    profile.status = type === "leave" ? "leave" : type === "retire" ? "retired" : "dead";
  } else {
    check(previous === "available",path,"暂离者须先复职");
    if (type === "transfer" || type === "dismiss") {
      terminate(move.from);
      if (type === "transfer") {
        check(move.to.office !== gov.appointments[move.from]!.office,path,"调任须变更职位");
        if (move.pool && move.pool !== source.id) {
          const target = poolOf(staff,move.pool);
          compatible(source,target,false);
          profile.pool = target.id;
        }
      }
    } else check(type === "appoint",path,"无效人员事件");
  }
  const to = "to" in move ? move.to : undefined;
  if (to) post(gov,person,to,change);
  const exits = type === "retire" || type === "death";
  record(staff,change,{ id, type, person, count:1, from_pool:source.id, previous, status:profile.status, ended,
    ...(to && { started:to.id }), ...(exits ? exitService(world,source,1,type) : { to_pool:profile.pool }) });
}
