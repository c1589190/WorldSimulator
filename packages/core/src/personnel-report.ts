import { isPoliticalDate, requireRule } from "./government-rules.js";
import { personnelBalances } from "./personnel-reform.js";
import { compareIds, type CanonicalWorldSnapshot } from "./snapshot.js";
import { lookup, orderedValues } from "./state.js";

type Register = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];
type Term = Register["appointments"][string];

const effective = (entry: { from: string; until?: string }, date: string) =>
  entry.from <= date && (!entry.until || date < entry.until);
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;

// 按任期并集计日。兼任两职不会在同一天多积累一天经验。
function served(terms: Term[], since: string, date: string) {
  let through = since;
  let total = 0;
  for (const term of terms) {
    const start = term.from > through ? term.from : through;
    const end = term.until && term.until < date ? term.until : date;
    if (start < end) {
      total += days(start, end);
      through = end;
    }
  }
  return total;
}

/** 由调用者先选定历史快照。禁止拿最新人力余额倒推较早日期。 */
export function staffingReport(gov: Register, date: string) {
  const staff = gov.personnel;
  requireRule(isPoliticalDate(date) && (!staff?.events.length || staff.events.at(-1)!.date <= date),
    "personnel/date", "请使用查询日期对应的历史节点");
  const terms = orderedValues(gov.appointments).filter(t => t.from <= date)
    .sort((a,b) => compareIds(a.from,b.from));
  const byOffice = new Map(terms.filter(t => effective(t,date)).map(t => [t.office,t]));
  const seats = orderedValues(gov.nodes).filter(n => n.kind === "office" && (!n.retired || date < n.retired))
    .map(n => {
      const t = byOffice.get(n.id);
      return { office: n.id, kind: t?.kind ?? "unknown" as const, person: t?.person ?? null,
        appointment: t?.id ?? null, days: t ? days(t.from,date) : null, hours: t?.hours ?? null,
        evidence: t?.evidence ?? n.evidence };
    });
  const count = (kind: typeof seats[number]["kind"]) => seats.filter(s => s.kind === kind).length;
  const unknown = count("unknown");
  const holders = new Set(seats.flatMap(s => s.person ? [s.person] : []));
  const people = orderedValues(staff?.profiles ?? {}).map(p => {
    const positions = seats.filter(s => s.person === p.person);
    const service = terms.filter(t => t.person === p.person);
    return { ...p, service_days: served(service,p.since,date), assignments: positions.length,
      assigned_hours: positions.some(s => s.hours === null) ? null : positions.reduce((sum,s) => sum + s.hours!,0) };
  });
  const totals = personnelBalances(gov);
  const pools = orderedValues(staff?.pools ?? {}).map(pool => {
    const named = people.filter(p => p.pool === pool.id && p.status === "available");
    const absent = people.filter(p => p.pool === pool.id && p.status === "leave");
    return { ...pool, balance: totals[pool.id]!, named: named.length, named_on_leave: absent.length,
      total_available: pool.available + named.length, total_on_leave: pool.on_leave + absent.length,
      assigned_hours: named.some(p => p.assigned_hours === null) ? null : named.reduce((n,p) => n + p.assigned_hours!,0) };
  });
  return { date, seats, people, pools, offices: seats.length, incumbent: count("incumbent"), acting: count("acting"),
    vacant: count("vacant"), unknown, coverage: seats.length ? (seats.length - unknown) / seats.length : null,
    holders: holders.size, untracked_holders: [...holders].filter(id => !lookup(staff?.profiles ?? {},id)).length,
    available: pools.reduce((n,p) => n + p.total_available,0), on_leave: pools.reduce((n,p) => n + p.total_on_leave,0) };
}

/** 主持按选定的分支节点查证。关系只提供证据，不参与有效职权的计算。 */
export function personnelHistory(world: CanonicalWorldSnapshot, country: string, person: string, date: string, issue?: string) {
  const gov = lookup(world.government?.countries ?? {},country);
  requireRule(gov && lookup(gov.people,person) && isPoliticalDate(date), "personnel", "人物或日期无效");
  const connections = orderedValues(gov.personnel?.links ?? {}).filter(link =>
    (link.source_person === person || (link.target_kind === "person" && link.target === person)) &&
    (!issue || link.issue === issue) && effective(link,date));
  const associated = new Set(connections.flatMap(link => link.commitment ? [link.commitment] : []));
  const cases = orderedValues(gov.cases).filter(c => c.opened <= date && (!issue || c.procedure.subject === issue));
  return { person: gov.people[person]!, date, connections,
    commitments: world.support?.commitments?.filter(c => associated.has(c.id)) ?? [],
    proposed: cases.filter(c => c.proposal_person === person).map(c => ({
      id: c.id, date: c.opened, office: c.proposal_office, applied: c.applied ?? null, evidence: c.evidence })),
    votes: cases.flatMap(c => c.records.filter(r => r.date <= date).flatMap(r => r.votes.filter(v => v.person === person)
      .map(v => ({ case_id: c.id, date: r.date, step: r.step, choice: v.choice, evidence: r.evidence })))),
    appointments: orderedValues(gov.appointments).filter(t => t.person === person && t.from <= date)
      .sort((a,b) => compareIds(a.from,b.from)),
    events: gov.personnel?.events.filter(e => e.person === person && e.date <= date) ?? [] };
}
