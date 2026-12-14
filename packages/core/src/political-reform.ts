import { certifyTask, validatePlan } from "./implementation.js";
import { handleTask } from "./office-filing.js";
import { validatePersonnel } from "./personnel-reform.js";
import { freezeReach } from "./outreach.js";
import { countElection, simulateBallots } from "./election-count.js";
import { configureSupport } from "./political-support.js";
import { allocationPaid } from "./local-allocation.js";
import { authorizePolitical, currentSeatTerms, effectiveGrants, isWithin, newPoliticalRegister, politicalChamberFor, putPolitical } from "./political-authority.js";
import { isEffectiveTerm, lookupPolitical as lookup, politicalRule as require } from "./political-rules.js";
import type { Election, FrozenVote, PoliticalAction, PoliticalMatter, PoliticalRecord, PoliticalRegister, SeatTerm } from "./politics.js";
import type { WorldState } from "./snapshot.js";

function requireRecord<T>(table: Readonly<Record<string, T>>, id: string, category: string): T {
  const record = lookup(table, id);
  require(record, category + "/" + id, "指定记录不存在");
  return record;
}

function validateRegister(world: WorldState, state: PoliticalRegister) {
  for (const item of Object.values(state.jurisdictions)) {
    if (item.parent) {
      const parent = lookup(state.jurisdictions, item.parent);
      require(parent?.country === item.country && !isWithin(state, item.parent, item.id), "jurisdiction/" + item.id,
        "上级辖区冲突、缺失或出现循环");
    }
    if (item.treasury) require(lookup(world.actors, item.treasury)?.country_id === item.country, "jurisdiction/" + item.id, "地方财政账户不属于本国");
  }
  for (const item of Object.values(state.actors)) requireRecord(state.jurisdictions, item.jurisdiction, "jurisdiction");
  for (const item of Object.values(state.chambers)) requireRecord(state.jurisdictions, item.jurisdiction, "jurisdiction");
  for (const item of Object.values(state.caucuses)) requireRecord(state.chambers, item.chamber, "chamber");
  for (const item of Object.values(state.seats)) requireRecord(state.chambers, item.chamber, "chamber");
  for (const chamber of Object.values(state.chambers)) {
    require(Object.values(state.seats).filter(item => item.chamber === chamber.id && !item.until).length <= chamber.capacity,
      "chamber/" + chamber.id, "登记议席超出法定席额");
  }
  const terms = new Map<string, SeatTerm[]>();
  for (const term of Object.values(state.terms)) {
    const seat = requireRecord(state.seats, term.seat, "seat");
    require((!term.caucus || lookup(state.caucuses, term.caucus)?.chamber === seat.chamber) &&
      (!seat.until || (term.until !== undefined && term.until <= seat.until)) && (!term.until || term.from <= term.until), "term/" + term.id, "议席任期或党团不符");
    const group = terms.get(term.seat) ?? [];
    group.push(term);
    terms.set(term.seat, group);
  }
  for (const [seat, history] of terms) {
    let until = "";
    for (const term of history.filter(item => item.from !== item.until).sort((a, b) => a.from.localeCompare(b.from))) {
      require(until && until <= term.from || until === "", "seat/" + seat, "同一议席的任期重叠");
      until = term.until ?? "9999-12-31";
    }
  }
  for (const chamber of Object.values(state.chambers)) {
    const timeline = new Map<string, number>();
    for (const term of Object.values(state.terms)) {
      if (state.seats[term.seat]?.chamber !== chamber.id || term.from === term.until) continue;
      timeline.set(term.from, (timeline.get(term.from) ?? 0) + 1);
      if (term.until) timeline.set(term.until, (timeline.get(term.until) ?? 0) - 1);
    }
    let occupied = 0;
    for (const [, delta] of [...timeline].sort(([a], [b]) => a.localeCompare(b))) {
      occupied += delta;
      require(occupied <= chamber.capacity, "chamber/" + chamber.id, "历史或预定任期超过法定席额");
    }
  }
  for (const grant of Object.values(state.grants)) {
    const actor = requireRecord(state.actors, grant.actor, "actor");
    const jurisdiction = requireRecord(state.jurisdictions, grant.jurisdiction, "jurisdiction");
    const { target } = grant;
    const field = "grant/" + grant.id;
    require(state.jurisdictions[actor.jurisdiction]?.country === jurisdiction.country &&
      (!grant.until || grant.from <= grant.until) &&
      [...(grant.required ?? []), ...(grant.consents ?? [])].every(id => lookup(state.actors, id)),
    field, "委托辖区、日期或联合授权主体不符");
    if (target.kind === "municipality") require(target.id === jurisdiction.id, field, "市政委托必须准确引用辖区");
    if (target.kind === "caucus" || target.kind === "seat") {
      const chamber = politicalChamberFor(state, grant);
      require(chamber && lookup(state.chambers, chamber)?.jurisdiction === jurisdiction.id, field, "党团或议席不在本辖区");
    }
    if (target.kind === "seat") require(lookup(state.terms, target.term)?.seat === target.id, field, "个人委托须引用实际任期");
    if (target.kind === "office") {
      const gov = lookup(world.government?.countries ?? {}, jurisdiction.country);
      require(gov && lookup(gov.nodes, target.id)?.kind === "office" &&
        lookup(gov.appointments, target.appointment)?.office === target.id, field, "法定任职引用无效");
    }
  }
}

function validateElection(world: WorldState, state: PoliticalRegister, election: Election, country: string) {
  const field = "election/" + election.id;
  if (election.reach) require(election.reach.version === "reach/v2" &&
    !election.signals.some(s => s.spending !== 0), field, "新传播规则不能叠加旧竞选分值");
  require(lookup(state.jurisdictions, election.jurisdiction)?.country === country &&
    election.nominations_close <= election.election_day && election.election_day <= election.takes_office,
  field, "选举辖区或日期无效");
  require(new Set(election.districts.map(item => item.id)).size === election.districts.length, field, "选区编号不能重复");
  require(new Set(election.candidates.map(item => item.id)).size === election.candidates.length, field, "候选人编号不能重复");
  require(new Set(election.candidates.map(item => JSON.stringify([item.district, item.person]))).size === election.candidates.length &&
    new Set(election.candidates.map(item => JSON.stringify([item.district, item.list, item.rank]))).size === election.candidates.length,
  field, "同一选区存在重复候选人或名单顺位");
  require(new Set(election.signals.map(item => JSON.stringify([item.district, item.list]))).size === election.signals.length,
    field, "同一选区与名单存在多份公开竞选输入");
  require(new Set(election.groups.map(item => item.id)).size === election.groups.length, field, "选民群体编号不能重复");
  const ids = election.districts.flatMap(item => item.seats);
  require(ids.length && new Set(ids).size === ids.length, field, "应填席位为空或重复");
  if (election.rule.kind === "plurality") require(election.districts.every(item => item.seats.length === 1), field, "相对多数模式要求单席选区");
  require(!election.rule.pooling || election.rule.kind === "list", field, "联票需要名单选举");
  if (election.target.kind === "chamber") {
    require(!election.office_permissions, field, "议会换届使用议席和党团授权");
    const chamber = requireRecord(state.chambers, election.target.id, "chamber");
    require(election.candidates.every(item => !item.caucus || lookup(state.caucuses, item.caucus)?.chamber === chamber.id),
      field, "候选人的党团不属于本议事机关");
    require(election.archived_awards?.every(item => !item.caucus || lookup(state.caucuses, item.caucus)?.chamber === chamber.id) !== false,
      field, "席位档案中的党团不属于本议事机关");
    require(chamber.jurisdiction === election.jurisdiction && election.districts.every(district =>
      district.seats.every(id => lookup(state.seats, id)?.chamber === chamber.id && state.seats[id]?.district === district.id &&
        (!state.seats[id]?.until || election.takes_office < state.seats[id]!.until!))),
    field, "待填议席与选区或辖区不符");
  } else {
    const government = lookup(world.government?.countries ?? {}, country);
    const target = government && lookup(government.nodes, election.target.id);
    require(ids.length === 1 && ids[0] === election.target.id && election.rule.kind === "plurality" && target?.kind === "office" &&
      target.operational && !target.retired, field, "直选职位必须对应单一明确的有效法定职务");
    require(election.candidates.every(candidate => lookup(government!.people, candidate.person) &&
      (!candidate.actor || lookup(state.actors, candidate.actor)?.jurisdiction === election.jurisdiction)),
    field, "直选候选人或拟接任的政治主体与本辖区不符");
  }
  for (const item of [...election.candidates, ...election.groups, ...election.signals]) {
    require(election.districts.some(district => district.id === item.district), "district/" + item.district, "选举输入引用未知选区");
  }
}

function registerMatterAction(world: WorldState, state: PoliticalRegister, matter: PoliticalMatter, record: PoliticalRecord, date: string) {
  const field = "matter/" + matter.id;
  require(record.revision === matter.revision && !matter.records.some(item => item.id === record.id), field, "议案版本已改变或动作重复");
  const input = record.input;
  const voteChamber = input.kind === "vote" && matter.phase === "voting" ? matter.votes.at(-1)?.rule.chamber : undefined;
  const jurisdiction = voteChamber ? state.chambers[voteChamber]!.jurisdiction : matter.jurisdiction;
  require(record.at <= date && record.at <= matter.deadline, field, "该动作超出议事受理日期");
  const grant = authorizePolitical(world, record.actor, record.grant, input.kind, jurisdiction, date, matter.id);
  if (input.kind !== "vote") require(matter.phase === "negotiation" || (input.kind === "sign" && matter.phase === "passed"),
    field, "当前阶段不受理该动作");
  switch (input.kind) {
    case "propose":
    case "amend":
      matter.amendments.push({ id: record.id, revision: matter.revision, by: record.actor, text: input.text });
      break;
    case "offer": {
      const offer = input.offer;
      const local = requireRecord(state.jurisdictions, offer.jurisdiction, "jurisdiction");
      const source = requireRecord(state.jurisdictions, matter.jurisdiction, "jurisdiction");
      const payer = lookup(world.actors, offer.payer);
      const allocation = Object.values(state.jurisdictions).find(item => item.treasury === offer.payer &&
        isWithin(state, source.id, item.id));
      require(matter.kind === "budget" && !matter.offers.some(item => item.id === offer.id) &&
        grant.target.kind === "municipality" && grant.target.id === offer.jurisdiction &&
        payer?.country_id === source.country && allocation &&
        matter.steps.some(step => state.chambers[step.chamber]?.jurisdiction === allocation.id) &&
        local.treasury === offer.recipient && payer.id !== offer.recipient &&
        (matter.budget === undefined || offer.amount <= matter.budget),
      "offer/" + offer.id, "报价须由当地政府提出并引用本案的资金来源及受方");
      matter.offers.push({ ...offer, status: "offered" });
      break;
    }
    case "respond": {
      const offer = matter.offers.find(item => item.id === input.offer);
      require(offer && grant.target.kind === "municipality" && grant.target.id === offer.jurisdiction,
        "offer/" + input.offer, "只有具备权限的地方政府可接受或拒绝其义务");
      offer.status = input.accept ? "accepted" : "rejected";
      break;
    }
    case "sign":
      require(matter.signers.includes(record.actor), field, "该主体不在本案的授权签署人中");
      if (!matter.approvals.includes(record.actor)) matter.approvals.push(record.actor);
      break;
    case "vote": {
      require(matter.phase === "voting", field, "当前未开放表决");
      const vote = matter.votes.at(-1)!;
      require(politicalChamberFor(state, grant) === vote.rule.chamber, field, "票权属于其他议事机关");
      const current = currentSeatTerms(state, vote.rule.chamber, date);
      for (const ballot of input.ballots) {
        const seat = vote.seats.find(item => item.seat === ballot.seat);
        require(seat && current.some(item => item.id === seat.term) && ((grant.target.kind === "caucus" && seat.caucus === grant.target.id) ||
          (grant.target.kind === "seat" && seat.seat === grant.target.id)),
        "seat/" + ballot.seat, "议席不在已冻结的有效授权名册");
        const existing = lookup(vote.ballots, seat.seat);
        const individual = grant.target.kind === "seat";
        const previous = existing && lookup(state.grants, existing.grant);
        if (!individual && previous?.target.kind === "seat") continue;
        require(!existing || (individual && previous?.target.kind === "caucus"), "seat/" + seat.seat, "议席已经计入本次表决");
        vote.ballots[seat.seat] = { ...ballot, term: seat.term, by: record.actor, grant: grant.id };
      }
      break;
    }
  }
  matter.records.push(record);
}

function summarizeVote(vote: FrozenVote, chamberSize: number): NonNullable<FrozenVote["result"]> {
  const counts = { yes: 0, no: 0, abstain: 0, absent: 0, recused: 0 };
  for (const member of vote.seats) counts[lookup(vote.ballots, member.seat)?.choice ?? "absent"]++;
  const cast = counts.yes + counts.no;
  const present = cast + counts.abstain;
  const denominator = { capacity: chamberSize, filled: vote.seats.length, present, cast }[vote.rule.basis];
  const ratio = denominator * vote.rule.numerator / vote.rule.denominator;
  const required = Math.max(1, vote.rule.strict ? Math.floor(ratio) + 1 : Math.ceil(ratio));
  return { ...counts, capacity: chamberSize, filled: vote.seats.length, vacant: chamberSize - vote.seats.length, present, cast, required,
    status: present < vote.rule.quorum ? "no_quorum" : counts.yes >= required ? "passed" : "rejected" };
}

function enactMatter(world: WorldState, state: PoliticalRegister, matter: PoliticalMatter, date: string) {
  const field = "matter/" + matter.id;
  require(matter.phase === "passed" && matter.signers.every(id => matter.approvals.includes(id)), field, "尚缺通过的表决或独立承诺");
  for (const actor of matter.signers) {
    const choices = matter.records.filter(item => item.actor === actor && item.revision === matter.revision && item.input.kind === "sign");
    require(choices.some(record => effectiveGrants(world, actor, date).some(grant => grant.id === record.grant)),
      field, "签署职权已改变，请重新取得有效签署");
  }
  if (matter.kind === "budget") {
    const accepted = matter.offers.filter(item => item.status === "accepted");
    require((accepted.length > 0 || matter.budget_authority === "standing_budget") &&
      accepted.reduce((total, item) => total + item.amount, 0) <= (matter.budget ?? 0),
      field, "获准报价超出预算总额或未取得地方承诺");
    for (const offer of accepted) {
      const id = "allocation/" + matter.id + "/" + offer.id;
      require(!lookup(world.mandates, id), "mandate/" + id, "拨款权源已存在");
      world.mandates[id] = { id, principal_id: offer.payer, agent_id: offer.payer, target_ref: offer.payer,
        action: "transfer_money", active: true, starts_at_tick: world.tick + 1, ends_before_tick: null, priority: 1,
        fee_rate: 0, params: { maximum: offer.amount } };
      offer.mandate = id;
    }
  }
  if (matter.kind === "formation") {
    const formation = matter.formation;
    require(formation && lookup(state.jurisdictions, matter.jurisdiction)?.country === formation.country,
      field, "组阁名单缺少有效辖区");
    const gov = requireRecord(world.government?.countries ?? {}, formation.country, "country");
    require(formation.appointments.length > 0 && new Set(formation.appointments.map(item => item.office)).size === formation.appointments.length,
      field, "任命名单为空或同一职务有重复任命");
    for (const person of formation.appointments) {
      const office = requireRecord(gov.nodes, person.office, "office");
      require(office.kind === "office" && !office.retired && lookup(gov.people, person.person) && !lookup(gov.appointments, person.appointment),
        "office/" + office.id, "组阁任命缺少有效职务、任职编号或人物");
      for (const prior of Object.values(gov.appointments)) {
        if (prior.office === office.id && isEffectiveTerm(prior, date)) prior.until = date;
      }
      const next = Object.values(gov.appointments).filter(prior => prior.office === office.id && prior.from > date)
        .sort((a, b) => a.from.localeCompare(b.from))[0];
      gov.appointments[person.appointment] = { id: person.appointment, office: office.id, person: person.person,
        ...(person.hours !== undefined && { hours: person.hours }), from: date, ...(next ? { until: next.from } : {}), kind: "incumbent", evidence: { status: "verified", source: field } };
    }
    validatePersonnel(world, gov, date);
    for (const id of formation.revoke) {
      const prior = requireRecord(state.grants, id, "grant");
      require(state.jurisdictions[prior.jurisdiction]?.country === formation.country && isEffectiveTerm(prior, date),
        "grant/" + id, "组阁终止的委托不在本辖区或已失效");
      prior.until = date;
    }
    for (const grant of formation.grants) putPolitical(state.grants, grant, "grant");
  }
  matter.phase = "enacted";
}

export function applyPoliticalActions(world: WorldState, country: string, date: string, source: string, actions: readonly PoliticalAction[],
  filingMonth?:number): void {
  const state = world.politics ??= newPoliticalRegister();
  const matterFor = (id: string) => {
    const matter = requireRecord(state.matters, id, "matter");
    require(state.jurisdictions[matter.jurisdiction]?.country === country, "matter/" + id, "事项不在本次发布辖区");
    return matter;
  };
  const electionFor = (id: string, ...phases: Election["phase"][]) => {
    const election = requireRecord(state.elections, id, "election");
    require(phases.includes(election.phase) && state.jurisdictions[election.jurisdiction]?.country === country,
      "election/" + id, "选举阶段或辖区不符");
    return election;
  };
  for (const action of actions) {
    switch (action.kind) {
      case "configure":
        for (const item of action.jurisdictions ?? []) {
          require(item.country === country, "jurisdiction/" + item.id, "辖区不在本次初始化范围");
          if (item.treasury_node) {
            const location = requireRecord(world.nodes, item.treasury_node, "node");
            require(item.treasury && location.country_id === country, "jurisdiction/" + item.id, "财政账户地块必须位于本国");
            if (!lookup(world.actors, item.treasury)) world.actors[item.treasury] = {
              id: item.treasury, name: item.name + "财政账户", country_id: country, node_id: location.id,
              market_zone_id: location.market_zone_id, ...(world.monetary ? { currency: world.market_zones[location.market_zone_id]!.currency } : {}), actor_type: "organization", org_kind: "government",
              cash: 0, inventory: {}, isolated_reserves: {}, deposits: {}, loans: {},
              tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0, preferred_credit_pool_id: null,
              reserve_spoilage_rate: 0, tax_rate: 0,
            };
          }
          putPolitical(state.jurisdictions, item, "jurisdiction");
        }
        for (const item of action.actors ?? []) putPolitical(state.actors, item, "actor");
        for (const item of action.chambers ?? []) putPolitical(state.chambers, item, "chamber");
        for (const item of action.caucuses ?? []) putPolitical(state.caucuses, item, "caucus");
        for (const item of action.seats ?? []) putPolitical(state.seats, item, "seat");
        for (const item of action.terms ?? []) putPolitical(state.terms, item, "term");
        for (const item of action.grants ?? []) putPolitical(state.grants, item, "grant");
        if (action.support) configureSupport(world, country, action.support);
        if (action.migrated_seats?.length) {
          const government = requireRecord(world.government?.countries ?? {}, country, "country");
          government.legacy_seats = [...new Set([...government.legacy_seats, ...action.migrated_seats])];
          for (const node of Object.values(government.nodes)) if (action.migrated_seats.includes("government:" + country + "/" + node.id)) {
            delete node.access;
          }
        }
        break;
      case "revoke": {
        const grant = requireRecord(state.grants, action.grant, "grant");
        require(state.jurisdictions[grant.jurisdiction]?.country === country && (!grant.until || date <= grant.until),
          "grant/" + grant.id, "撤回必须发生在本辖区且不能延长授权");
        grant.until = date < grant.from ? grant.from : date;
        break;
      }
      case "end_term": {
        const term = requireRecord(state.terms, action.term, "term");
        const chamber = state.chambers[state.seats[term.seat]!.chamber]!;
        require(state.jurisdictions[chamber.jurisdiction]?.country === country && (!term.until || date <= term.until),
          "term/" + term.id, "结束任期必须发生在本辖区且不能延长任期");
        term.until = date < term.from ? term.from : date;
        break;
      }
      case "open_matter": {
        const seed = action.matter;
        require(state.jurisdictions[seed.jurisdiction]?.country === country &&
          (seed.kind === "bill" || (seed.steps.length > 0 && (seed.kind !== "budget" || (seed.budget ?? 0) > 0))) &&
          date <= seed.deadline && seed.signers.every(id => lookup(state.actors, id)) && !lookup(state.matters, seed.id),
        "matter/" + seed.id, "新议案的辖区、签署人或编号无效");
        if (seed.proposer) {
          require(effectiveGrants(world, seed.proposer, date).some(grant => grant.jurisdiction === seed.jurisdiction &&
            (!grant.matter || grant.matter === seed.id) && grant.permissions.includes("propose")),
          "matter/" + seed.id, "拟登记的提案人缺少该事项的提案权");
        }
        for (const step of seed.steps) {
          const chamber = requireRecord(state.chambers, step.chamber, "chamber");
          require(isWithin(state, seed.jurisdiction, chamber.jurisdiction) && step.numerator <= step.denominator,
            "chamber/" + chamber.id, "表决机关对此事项没有辖区或门槛无效");
        }
        state.matters[seed.id] = { ...seed, revision: 1, phase: "negotiation",
          approvals: [], votes: [], offers: [], amendments: [], records: [] };
        validatePlan(world, country, state.matters[seed.id]!);
        break;
      }
      case "register_actions": {
        const matter = matterFor(action.matter);
        for (const record of action.records) registerMatterAction(world, state, matter, record, date);
        break;
      }
      case "certify_task":
        certifyTask(world, country, date, source, matterFor(action.matter), action);
        break;
      case "handle_task":
        handleTask(world, country, date, matterFor(action.matter), action, filingMonth);
        break;
      case "revise_matter": {
        const matter = matterFor(action.matter);
        require(matter.phase !== "enacted", "matter/" + matter.id, "已生效的事项需另建修订案");
        (matter.history ??= []).push({ revision: matter.revision, text: matter.text, deadline: matter.deadline, phase: matter.phase,
          votes: matter.votes, offers: matter.offers.map(offer => ({ ...offer })), approvals: matter.approvals });
        matter.text = action.text;
        matter.revision++;
        delete matter.certificates;
        delete matter.filings;
        if (action.implementation) matter.implementation = action.implementation;
        validatePlan(world, country, matter);
        matter.phase = "negotiation";
        matter.votes = [];
        matter.approvals = [];
        if (action.deadline) matter.deadline = action.deadline;
        require(date <= matter.deadline, "matter/" + matter.id, "修订后截止时间早于当前日期");
        if (action.offers) {
          require(action.offers.every(id => matter.offers.some(offer => offer.id === id)), "matter/" + matter.id, "修订案引用未知报价");
          matter.offers = matter.offers.filter(item => action.offers!.includes(item.id));
        }
        for (const offer of matter.offers) if (offer.status === "accepted") offer.status = "offered";
        break;
      }
      case "freeze_vote": {
        const matter = matterFor(action.matter);
        require(matter.phase === "negotiation", "matter/" + matter.id, "议案当前不可冻结");
        const rule = matter.steps[matter.votes.length];
        const previous = matter.votes.at(-1)?.closed_at;
        if (previous && rule?.wait_days) {
          const earliest = new Date(Date.parse(previous + "T00:00:00Z") + rule.wait_days * 86400000).toISOString().slice(0, 10);
          require(date >= earliest, "matter/" + matter.id, "下一轮表决最早可在 " + earliest + " 冻结");
        }
        if (!rule) matter.phase = "passed";
        else {
          matter.votes.push({ rule, ballots: {}, seats: currentSeatTerms(state, rule.chamber, date).map(({ seat, id, person, caucus }) =>
            ({ seat, term: id, person, ...(caucus ? { caucus } : {}) })) });
          matter.phase = "voting";
        }
        break;
      }
      case "count_vote": {
        const matter = matterFor(action.matter);
        const vote = matter.votes.at(-1);
        require(matter.phase === "voting" && vote, "matter/" + matter.id, "没有开放的表决");
        const live = currentSeatTerms(state, vote.rule.chamber, date);
        require(live.length === vote.seats.length && vote.seats.every(member => live.some(term => term.id === member.term)) &&
          Object.values(vote.ballots).every(item => {
            authorizePolitical(world, item.by, item.grant, "vote", state.chambers[vote.rule.chamber]!.jurisdiction, date, matter.id);
            return true;
          }), "matter/" + matter.id, "名册或投票资格已变动，需重新核对表决");
        vote.closed_at = date;
        vote.result = summarizeVote(vote, state.chambers[vote.rule.chamber]!.capacity);
        matter.phase = vote.result.status === "passed"
          ? matter.steps.length === matter.votes.length ? "passed" : "negotiation" : "rejected";
        break;
      }
      case "enact_matter": enactMatter(world, state, matterFor(action.matter), date); break;
      case "record_maintenance": {
        const matter = matterFor(action.matter);
        const offer = matter.offers.find(item => item.id === action.offer);
        require(matter.phase === "enacted" && offer?.mandate && (action.status !== "missed" || date >= offer.due),
          "offer/" + action.offer, "只有已生效的地方承诺可登记维护、逾期及核验事实");
        (offer.maintenance ??= []).push({ date, status: action.status, source: action.source });
        break;
      }
      case "announce": {
        require(!("frozen_reach" in action.election), "election", "不得自行提供冻结证据");
        const election: Election = { ...action.election, phase: "announced", revision: 1, evidence: [] };
        validateElection(world, state, election, country);
        putPolitical(state.elections, election, "election");
        break;
      }
      case "nominate": {
        const election = electionFor(action.election, "announced");
        require(date <= election.nominations_close, "election/" + election.id, "提名已截止");
        election.candidates = action.candidates;
        validateElection(world, state, election, country);
        break;
      }
      case "election_input": {
        const election = electionFor(action.election, "announced");
        for (const key of ["ballots", "archived_awards", "groups", "signals", "seed", "coverage", "national_total", "official_lists"] as const) {
          const value = action[key];
          if (value !== undefined) Object.assign(election, { [key]: value });
        }
        validateElection(world, state, election, country);
        break;
      }
      case "freeze_election": {
        const election = electionFor(action.election, "announced");
        require(date >= election.election_day, "election/" + election.id, "尚未到投票日");
        if (!election.ballots.length && election.seed) {
          election.signals = election.signals.map(signal => {
            if (!signal.funding) return signal;
            const { mandate, weight } = signal.funding;
            const commitment = Object.values(state.matters).filter(matter => matter.phase === "enacted")
              .flatMap(matter => matter.offers).find(offer => offer.mandate === mandate && offer.jurisdiction === election.jurisdiction);
            require(commitment, "election/" + election.id, "财政绩效需要本辖区已生效的项目及命令回执");
            const applied = allocationPaid(world, mandate);
            return { ...signal, observed_funding: { applied, authorized: commitment.amount,
              delta: Math.round(weight * Math.min(1, applied / commitment.amount)) } };
          });
          if (election.reach) election.frozen_reach = freezeReach(world, election);
          election.ballots = simulateBallots(election);
        }
        validateElection(world, state, election, country);
        election.results = countElection(election);
        election.phase = "frozen";
        break;
      }
      case "certify_election": {
        const election = electionFor(action.election, "frozen");
        election.certified = date;
        election.phase = "certified";
        election.evidence.push({ revision: election.revision, date, ballots: election.ballots,
          results: election.results!, source, rule: election.rule, signals: election.signals, candidates: election.candidates,
          ...(election.frozen_reach ? { frozen_reach: election.frozen_reach } : {}),
          groups: election.groups, districts: election.districts, ...(election.seed ? { seed: election.seed } : {}) });
        break;
      }
      case "seat_election": {
        const election = electionFor(action.election, "certified");
        require(date >= election.takes_office, "election/" + election.id, "尚未到新任期生效日");
        const target = election.target;
        if (target.kind === "chamber") {
          const covered = new Set(election.districts.flatMap(item => item.seats));
          for (const term of Object.values(state.terms)) if (covered.has(term.seat) && isEffectiveTerm(term, date)) term.until = date;
          for (const award of election.results!) {
            const id = election.id + "/" + election.revision + "/" + award.seat;
            putPolitical(state.terms, { id, seat: award.seat, person: award.person,
              ...(award.caucus ? { caucus: award.caucus } : {}), from: date, source: "election/" + election.id, origin: "elected" }, "term");
          }
        } else {
          const gov = requireRecord(world.government?.countries ?? {}, country, "country");
          const office = lookup(gov.nodes, target.id);
          const winner = election.results?.[0];
          require(office?.kind === "office" && !office.retired && winner && lookup(gov.people, winner.person),
            "office/" + target.id, "直选需要有效的法定职位和当选人");
          for (const term of Object.values(gov.appointments)) if (term.office === target.id && isEffectiveTerm(term, date)) term.until = date;
          const id = election.id + "/" + election.revision;
          require(!lookup(gov.appointments, id), "appointment/" + id, "直选任期编号已占用");
          const next = Object.values(gov.appointments).filter(prior => prior.office === target.id && prior.from > date)
            .sort((a, b) => a.from.localeCompare(b.from))[0];
          gov.appointments[id] = { id, office: target.id, person: winner.person, from: date, ...(next ? { until: next.from } : {}),
            kind: "incumbent", evidence: { status: "verified", source: "election/" + election.id } };
          validatePersonnel(world, gov, date);
          const authorized = election.candidates.find(item => item.person === winner.person)?.actor;
          if (authorized && election.office_permissions?.length) putPolitical(state.grants, {
            id: "elected/" + id, actor: authorized, jurisdiction: election.jurisdiction,
            target: { kind: "office", id: target.id, appointment: id }, from: date, permissions: election.office_permissions,
            source: "election/" + election.id,
          }, "grant");
        }
        election.seated = date;
        election.phase = "seated";
        break;
      }
      case "recount": {
        const election = electionFor(action.election, "frozen", "certified", "seated");
        election.ballots = action.ballots;
        delete election.frozen_reach;
        if (action.archived_awards) election.archived_awards = action.archived_awards;
        else if (election.coverage === "complete") delete election.archived_awards;
        if (action.official_lists) election.official_lists = action.official_lists;
        if (action.national_total !== undefined) election.national_total = action.national_total;
        election.revision++;
        delete election.certified;
        delete election.seated;
        validateElection(world, state, election, country);
        election.results = countElection(election);
        election.phase = "frozen";
        break;
      }
    }
  }
  validateRegister(world, state);
}
