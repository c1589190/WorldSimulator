import type { Candidate, DistrictBallots, ElectedSeat, Election, ElectionDistrict, ElectionRule } from "./politics.js";
import { compareIds } from "./snapshot.js";
import { politicalRule as require } from "./political-rules.js";

type Votes = Record<string, number>;

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function choose(scores: { id: string; n: bigint; d: bigint }[], rule: ElectionRule, field: string): string {
  scores.sort((a, b) => {
    const score = b.n * a.d - a.n * b.d;
    return score === 0n ? compareIds(a.id, b.id) : score > 0n ? 1 : -1;
  });
  const first = scores[0];
  require(first, field, "缺少可分配的候选名单");
  const tied = scores.filter(item => first.n * item.d === item.n * first.d);
  if (tied.length === 1) return first.id;
  const chosen = rule.tie === "priority" && rule.priority?.find(id => tied.some(item => item.id === id));
  require(chosen, field, "并列者需要有记载的处理顺序");
  return chosen;
}

function seatsFor(votes: Votes, slots: number, rule: ElectionRule, field: string, caps: Readonly<Record<string, number>>): string[] {
  const total = sum(Object.values(votes));
  const entries = Object.entries(votes).filter(([id, value]) => (caps[id] ?? 0) > 0 && value > 0 &&
    (value * 10000 >= total * (rule.threshold_bp ?? 0)));
  const allocation = new Map(entries.map(([id]) => [id, 0]));
  const order: string[] = [];
  if (rule.kind === "list" && rule.method === "largest_remainder" && entries.length) {
    const qualified = sum(entries.map(([, value]) => value));
    for (const [id, value] of entries.sort(([a], [b]) => compareIds(a, b))) {
      const qty = Math.min(caps[id]!, Math.floor(value * slots / qualified));
      allocation.set(id, qty);
      order.push(...Array<string>(qty).fill(id));
    }
  }
  while (order.length < slots) {
    const scores = entries.flatMap(([id, value]) => {
      const current = allocation.get(id)!;
      if (current >= caps[id]!) return [];
      if (rule.kind === "list" && rule.method === "largest_remainder") {
        const qualified = sum(entries.map(([, item]) => item));
        return [{ id, n: BigInt(value) * BigInt(slots) - BigInt(current) * BigInt(qualified), d: 1n }];
      }
      return [{ id, n: BigInt(value), d: BigInt(rule.kind === "plurality" ? 1 : current + 1) }];
    });
    if (!scores.length) break;
    const id = choose(scores, rule, field);
    allocation.set(id, allocation.get(id)! + 1);
    order.push(id);
  }
  return order;
}

function candidatesIn(election: Election, district: string): Map<string, Candidate[]> {
  const lists = new Map<string, Candidate[]>();
  for (const candidate of election.candidates.filter(item => item.district === district)
    .sort((a, b) => a.rank - b.rank || compareIds(a.id, b.id))) {
    const list = lists.get(candidate.list) ?? [];
    list.push(candidate);
    lists.set(candidate.list, list);
  }
  return lists;
}

function idForBallot(rule: ElectionRule, candidate: Candidate) {
  return rule.kind === "plurality" ? candidate.id : candidate.list;
}

function makeAward(district: ElectionDistrict, seat: string, candidate: Candidate): ElectedSeat {
  return { district: district.id, seat, person: candidate.person, list: candidate.list,
    ...(candidate.caucus ? { caucus: candidate.caucus } : {}) };
}

function ballotDistrict(election: Election, district: ElectionDistrict) {
  return election.ballots.find(item => item.district === district.id);
}

function assignPool(election: Election, districts: ElectionDistrict[], field: string) {
  const votes: Votes = {};
  const lists = new Map(districts.map(district => [district.id, candidatesIn(election, district.id)]));
  const seats = new Map(districts.map(district => [district.id, [...district.seats].sort(compareIds)]));
  const caps: Votes = {};
  for (const district of districts) {
    for (const [list, value] of Object.entries(ballotDistrict(election, district)!.votes)) {
      votes[list] = (votes[list] ?? 0) + value;
    }
    for (const [list, candidates] of lists.get(district.id)!) {
      caps[list] = (caps[list] ?? 0) + Math.min(district.seats.length, candidates.length);
    }
  }
  const awards: ElectedSeat[] = [];
  const count = sum(districts.map(item => item.seats.length));
  for (const list of seatsFor(votes, count, election.rule, field, caps)) {
    const choices = districts.flatMap(district => {
      const filled = district.seats.length - seats.get(district.id)!.length;
      if (!seats.get(district.id)!.length || !lists.get(district.id)!.get(list)?.length) return [];
      return [{ id: district.id, n: BigInt(ballotDistrict(election, district)!.votes[list] ?? 0), d: BigInt(filled + 1) }];
    }).filter(item => item.n > 0);
    require(choices.length, field, "联票席额无法分配至有效选区，请核对名单及选区容量");
    const id = choices.length === 1 ? choices[0]!.id : choose(choices, election.rule, field);
    const district = districts.find(entry => entry.id === id)!;
    awards.push(makeAward(district, seats.get(id)!.shift()!, lists.get(id)!.get(list)!.shift()!));
  }
  return awards;
}

function checkBallots(election: Election) {
  const field = "election/" + election.id;
  const districts = new Set(election.districts.map(item => item.id));
  require(new Set(election.ballots.map(item => item.district)).size === election.ballots.length &&
    election.ballots.every(item => districts.has(item.district)), field, "选区票表重复或引用了未知选区");
  for (const ballot of election.ballots) {
    const district = election.districts.find(item => item.id === ballot.district)!;
    const candidates = election.candidates.filter(item => item.district === ballot.district);
    const valid = new Set(candidates.map(candidate => idForBallot(election.rule, candidate)));
    const quantities = [...Object.values(ballot.votes), ballot.invalid];
    require(quantities.every(value => Number.isSafeInteger(value) && value >= 0) &&
      (!candidates.length || Object.keys(ballot.votes).every(id => valid.has(id))),
    "district/" + district.id, "票数无效或候选名单不符");
    const total = sum(quantities);
    require(Number.isSafeInteger(total) && (ballot.eligible ?? district.electorate ?? total) >= total &&
      (ballot.eligible === undefined || district.electorate === undefined || ballot.eligible === district.electorate),
    "district/" + district.id, "有效票及无效票超出或不符选民名册");
  }
}

export function countElection(election: Election): ElectedSeat[] {
  checkBallots(election);
  const field = "election/" + election.id;
  const direct = election.districts.filter(item => !election.rule.pooling || !item.group)
    .sort((a, b) => compareIds(a.id, b.id));
  if (election.coverage === "complete") {
    require(election.districts.every(district => ballotDistrict(election, district) &&
      election.candidates.some(item => item.district === district.id)), field, "逐区重算需要完整的票表与候选名册");
  }
  const result = election.coverage === "results_only" ? [] : direct.flatMap(district => {
    const ballot = ballotDistrict(election, district);
    if (!ballot || !election.candidates.some(c => c.district === district.id)) return [];
    const lists = election.rule.kind === "plurality" ? new Map(election.candidates.filter(item => item.district === district.id)
      .map(item => [item.id, [item]])) : candidatesIn(election, district.id);
    const caps = Object.fromEntries([...lists].map(([id, candidates]) => [id, candidates.length]));
    return seatsFor(ballot.votes, district.seats.length, election.rule, "district/" + district.id, caps)
      .map((list, index) => makeAward(district, [...district.seats].sort(compareIds)[index]!, lists.get(list)!.shift()!));
  });
  if (election.rule.pooling && election.coverage !== "results_only") {
    const groups = new Set(election.districts.flatMap(district => district.group ? [district.group] : []));
    for (const group of [...groups].sort(compareIds)) {
      const districts = election.districts.filter(district => district.group === group);
      if (districts.every(district => ballotDistrict(election, district) && candidatesIn(election, district.id).size)) {
        result.push(...assignPool(election, districts, "group/" + group));
      }
    }
  }
  const archived = election.archived_awards;
  if (archived) {
    const seats = new Set<string>();
    for (const award of archived) {
      require(!seats.has(award.seat) && election.districts.some(item => item.id === award.district && item.seats.includes(award.seat)),
        "district/" + award.district, "档案中的席位重复或不属于相应选区");
      const candidates = election.candidates.filter(candidate => candidate.district === award.district && candidate.list === award.list);
      require(!candidates.length || candidates.some(candidate => candidate.person === award.person && candidate.caucus === award.caucus),
        "district/" + award.district, "存档当选人与候选名册不符");
      seats.add(award.seat);
    }
    const summarized = (rows: ElectedSeat[]) => rows.map(item => item.district + "/" + item.list).sort(compareIds).join("|");
    const comparable = new Set(result.map(item => item.district));
    if (result.length && election.coverage !== "results_only") require(
      summarized(result) === summarized(archived.filter(item => comparable.has(item.district))),
      field, "复算席额与公布结果不符");
    require(election.national_total === undefined || archived.length === election.national_total, field, "归档总席额无法对账");
    if (election.official_lists) {
      const counts = new Map<string, number>();
      const votes = new Map<string, number>();
      for (const award of archived) counts.set(award.list, (counts.get(award.list) ?? 0) + 1);
      for (const ballot of election.ballots) for (const [list, count] of Object.entries(ballot.votes)) {
        votes.set(list, (votes.get(list) ?? 0) + count);
      }
      const allDistricts = election.ballots.length === election.districts.length;
      const ids = new Set([...counts.keys(), ...votes.keys(), ...Object.keys(election.official_lists)]);
      for (const id of ids) {
        const official = Object.hasOwn(election.official_lists, id) ? election.official_lists[id] : undefined;
        require(official && official.seats === (counts.get(id) ?? 0) &&
          (!allDistricts || official.votes === (votes.get(id) ?? 0)), field + "/list/" + id, "分区记录与官方全国合计不符");
      }
    }
    return [...archived].sort((a, b) => compareIds(a.seat, b.seat));
  }
  require(election.coverage === "complete", field, "资料不齐时需要经核实的公布席额");
  return result.sort((a, b) => compareIds(a.seat, b.seat));
}

function noise(seed: string): number {
  let number = 2166136261;
  for (let i = 0; i < seed.length; i++) number = Math.imul(number ^ seed.charCodeAt(i), 16777619);
  return ((number >>> 0) % 201) - 100;
}

export function simulateBallots(election: Election): DistrictBallots[] {
  const seed = election.seed;
  const reach = election.frozen_reach;
  if (election.reach || reach) require(reach?.version === "reach/v2" && election.reach?.version === reach.version &&
    reach.seed === seed && !election.signals.some(s => s.spending !== 0), "election/" + election.id, "传播输入没有冻结或混入旧竞选分值");
  require(seed && election.groups.length, "election/" + election.id, "试算需要冻结选民群体和随机种子");
  return [...election.districts].sort((a, b) => compareIds(a.id, b.id)).map(district => {
    const candidates = election.candidates.filter(item => item.district === district.id);
    const lists = [...new Set(candidates.map(item => idForBallot(election.rule, item)))].sort(compareIds);
    const votes: Votes = Object.fromEntries(lists.map(id => [id, 0]));
    const groups = election.groups.filter(item => item.district === district.id).sort((a, b) => compareIds(a.id, b.id));
    require(groups.length && lists.length, "district/" + district.id, "试算缺少选民群体或候选名单");
    let eligible = 0;
    for (const group of groups) {
      eligible += group.eligible;
      const inputs = reach?.inputs.filter(row => row.district === district.id && row.group === group.id);
      const adjustment = inputs?.reduce((n, row) => n + row.turnout_delta, 0) ?? 0;
      const turnout = Math.max(0, Math.min(10000, group.turnout_bp + adjustment + noise(seed + "|turnout|" + group.id)));
      const cast = Math.round(group.eligible * turnout / 10000);
      const scores = lists.map(id => {
        const signal = election.signals.find(item => item.district === district.id && item.list === id);
        const base = group.preferences[id] ?? 0;
        const policy = (signal?.policy ?? 0) + (signal?.observed_funding?.delta ?? 0);
        const sensitivity = group.sensitivity?.[id] ?? 1;
        return { id, weight: Math.max(1, base + Math.round(policy * sensitivity) + (inputs?.find(row => row.list === id)?.preference_delta ?? signal?.spending ?? 0) +
          Math.round(noise(seed + "|" + district.id + "|" + group.id + "|" + id) / 4)) };
      });
      const weights = sum(scores.map(item => item.weight));
      const shares = scores.map(item => {
        const part = cast * item.weight;
        const qty = Math.floor(part / weights);
        return { id: item.id, qty, remainder: part - qty * weights };
      }).sort((a, b) => b.remainder - a.remainder || compareIds(a.id, b.id));
      const remaining = cast - sum(shares.map(item => item.qty));
      shares.forEach((item, index) => { votes[item.id] = votes[item.id]! + item.qty + Number(index < remaining); });
    }
    return { district: district.id, votes, invalid: 0, eligible, source: reach?.version ?? "aggregate/v1" };
  });
}
