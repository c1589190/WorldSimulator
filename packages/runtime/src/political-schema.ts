import { z } from "zod";

const id = z.string().regex(/^[\p{L}\p{N}_.:/@-]{1,160}$/u).refine(value => !["__proto__", "constructor", "prototype"].includes(value));
const date = z.iso.date();
const text = z.string().trim().min(1).max(12000);
const count = z.number().int().min(0).max(100000000);
const positive = count.min(1);
const ids = z.array(id).max(2048);
const quantity = z.number().finite().nonnegative().max(1e13);
const provinces = z.array(count).max(10000);
const jurisdiction = z.strictObject({ id, name: text, country: id, parent: id.nullable(), provinces: provinces.optional(), treasury: id.optional(), treasury_node: id.optional() });
const actor = z.strictObject({ id, name: text, jurisdiction: id, kind: z.enum(["party", "municipality", "coalition"]),
  party: id.optional(), mode: z.enum(["human", "ai_agent", "caretaker", "rule"]) });
const chamber = z.strictObject({ id, name: text, jurisdiction: id, capacity: positive });
const caucus = z.strictObject({ id, name: text, chamber: id, party: id.optional() });
const seat = z.strictObject({ id, chamber: id, district: id, until: date.optional() });
const term = z.strictObject({ id, seat: id, person: id, caucus: id.optional(), from: date, until: date.optional(),
  origin: z.enum(["elected", "appointed", "indirect"]), source: text });
const permission = z.enum(["propose", "amend", "offer", "respond", "vote", "sign", "nominate", "campaign"]);
const grant = z.strictObject({ id, actor: id, jurisdiction: id, target: z.union([
  z.strictObject({ kind: z.literal("office"), id, appointment: id }),
  z.strictObject({ kind: z.literal("seat"), id, term: id }),
  z.strictObject({ kind: z.enum(["caucus", "municipality"]), id }),
]), permissions: z.array(permission).min(1).max(8),
from: date, until: date.optional(), matter: id.optional(), required: ids.optional(), consents: ids.optional(), source: text });
export const voteRuleSchema = z.strictObject({ chamber: id, quorum: count, basis: z.enum(["capacity", "filled", "present", "cast"]),
  numerator: positive, denominator: positive, strict: z.boolean(), wait_days: count.max(365).optional() });
const formation = z.strictObject({ country: id, appointments: z.array(z.strictObject({ office: id, appointment: id, person: id, hours: positive.optional() })).max(128),
  grants: z.array(grant).max(2048), revoke: ids });
const filing = z.strictObject({hours:positive,cosigners:z.array(id).max(15).optional(),applications:z.array(id).max(64).optional()});
const implementation = z.strictObject({ procedure: id, tasks: z.array(z.discriminatedUnion("stage", [
  z.strictObject({ id, stage: z.literal("before"), office: id, requirement: text,filing:filing.optional(),
    payroll: z.strictObject({ budget: id, line: count, amount: quantity.positive() }).optional() }),
  z.strictObject({ id, stage: z.literal("together"), office: id, person: id, hours: positive }),
  z.strictObject({ id, stage: z.literal("after"), office: id, requirement: text, due_month: positive,filing:filing.optional() }),
])).min(1).max(64) });
const matter = z.strictObject({ implementation: implementation.optional(), id, jurisdiction: id, title: text, text, kind: z.enum(["bill", "formation", "budget"]),
  deadline: date, proposer: id.optional(), budget: quantity.optional(), signers: ids,
  budget_authority: z.enum(["standing_budget", "local_allocations"]).optional(),
  steps: z.array(voteRuleSchema).max(32), formation: formation.optional() });
const offer = z.strictObject({ id, jurisdiction: id, title: text, payer: id, recipient: id, amount: quantity.gt(0),
  own_funding: quantity, obligation: text, due: date });
const choice = z.enum(["yes", "no", "abstain", "absent", "recused"]);
export const politicalInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("amend"), text }),
  z.strictObject({ kind: z.literal("propose"), text }),
  z.strictObject({ kind: z.literal("offer"), offer }),
  z.strictObject({ kind: z.literal("respond"), offer: id, accept: z.boolean() }),
  z.strictObject({ kind: z.literal("sign") }),
  z.strictObject({ kind: z.literal("vote"), ballots: z.array(z.strictObject({ seat: id, choice })).min(1).max(2048) }),
]);
const record = z.strictObject({ id, actor: id, grant: id, revision: positive, at: date, source: text, input: politicalInputSchema });
const district = z.strictObject({ id, name: text, seats: ids.min(1), group: id.optional(),
  provinces: provinces.optional(), electorate: count.optional() });
const rule = z.strictObject({ id, kind: z.enum(["plurality", "list"]), method: z.enum(["dhondt", "largest_remainder"]).optional(),
  threshold_bp: count.max(10000).optional(), tie: z.enum(["priority", "manual"]), priority: ids.optional(), pooling: z.boolean().optional() });
const candidate = z.strictObject({ id, name: text, person: id, district: id, list: id, caucus: id.optional(), rank: positive, actor: id.optional() });
const group = z.strictObject({ id, district: id, eligible: count, turnout_bp: count.max(10000),
  preferences: z.record(id, count.max(100000)), sensitivity: z.record(id, z.number().min(-100).max(100)).optional() });
const signal = z.strictObject({ list: id, district: id, program: text.optional(), spending: count.max(100000),
  policy: z.number().int().min(-100000).max(100000), source: text,
  funding: z.strictObject({ mandate: id, weight: z.number().int().min(-100000).max(100000) }).optional() });
const ballot = z.strictObject({ district: id, votes: z.record(id, count), invalid: count, eligible: count.optional(), source: text });
const award = z.strictObject({ district: id, seat: id, person: id, list: id, caucus: id.optional() });
const coverage = z.enum(["complete", "partial", "results_only"]);
const electionData = { ballots: z.array(ballot).max(2048), groups: z.array(group).max(2048), signals: z.array(signal).max(2048),
  archived_awards: z.array(award).max(2048).optional(), seed: text.optional(), coverage, national_total: count.optional(), official_lists: z.record(id, z.strictObject({ votes: count, seats: count })).optional() };
const election = z.strictObject({ id, title: text, jurisdiction: id,
  reach: z.strictObject({ version: z.literal("reach/v2"), issue: id, cutoff_month: positive,
    responses: z.array(z.strictObject({ group: id, list: id, turnout_bp: z.int().min(-100000).max(100000),
      preference: z.int().min(-100000).max(100000) })).max(2048) }).optional(),
  target: z.strictObject({ kind: z.enum(["chamber", "office"]), id }), election_day: date, nominations_close: date, takes_office: date,
  rule, office_permissions: z.array(permission).min(1).max(8).optional(), districts: z.array(district).min(1).max(2048), candidates: z.array(candidate).max(2048), ...electionData });

const supportSetup = z.strictObject({
  estimates: z.array(z.strictObject({
    id, subject: id, issue: id, beneficiary: id, stance: z.enum(["support", "oppose", "neutral"]),
    visibility: z.enum(["host", "subject", "public"]), evidence: text,
    review_month: positive, until_month: positive, strength: z.int().min(1).max(5).optional(),
    cash_trigger: z.number().positive().optional(),
  })).min(1).max(2048).optional().describe("经济月零时登记 GM 判断，不能代替当事人的决定和出资授权"),
  resources: z.array(z.strictObject({
    id, month: positive, kind: z.enum(["hours", "volunteer", "print"]), subjects: ids.min(1),
    capacity: positive, source: text, contacts_per_hour: positive.optional(), provider: id.optional(),
  })).min(1).max(2048).optional().describe("按未来经济月、共享名册和来源登记工时与渠道。渠道须有每小时接触上限，印刷另须承印方"),
});

export const politicalActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("configure"), jurisdictions: z.array(jurisdiction).max(2048).optional(),
    support: supportSetup.optional(),
    actors: z.array(actor).max(2048).optional(), chambers: z.array(chamber).max(2048).optional(),
    caucuses: z.array(caucus).max(2048).optional(), seats: z.array(seat).max(2048).optional(),
    terms: z.array(term).max(2048).optional(), grants: z.array(grant).max(2048).optional(), migrated_seats: ids.optional() }),
  z.strictObject({ kind: z.literal("revoke"), grant: id }),
  z.strictObject({ kind: z.literal("end_term"), term: id }),
  z.strictObject({ kind: z.literal("open_matter"), matter }),
  z.strictObject({ kind: z.literal("register_actions"), matter: id, records: z.array(record).min(1).max(2048) }),
  z.strictObject({ kind: z.literal("revise_matter"), matter: id, text, deadline: date.optional(), offers: ids.optional(), implementation: implementation.optional() }),
  z.strictObject({ kind: z.literal("certify_task"), matter: id, revision: positive, task: id, appointment: id }),
  z.strictObject({kind:z.literal("handle_task"),matter:id,revision:positive,task:id,
    response:z.strictObject({office:id,appointment:id,choice:z.enum(["file","decline","defer"]),
      revisit_month:positive.optional(),returned:text.optional(),source:id,date}),
    material:z.strictObject({requirement:text,
      payroll:z.strictObject({budget:id,line:count,wage_ceiling:quantity,required:quantity}).optional(),
      applications:z.array(z.strictObject({id,pending:quantity,payable:quantity})).max(64).optional()})}),
  z.strictObject({ kind: z.literal("freeze_vote"), matter: id }),
  z.strictObject({ kind: z.literal("count_vote"), matter: id }),
  z.strictObject({ kind: z.literal("enact_matter"), matter: id }),
  z.strictObject({ kind: z.literal("record_maintenance"), matter: id, offer: id,
    status: z.enum(["verified", "missed"]), source: text }),
  z.strictObject({ kind: z.literal("announce"), election }),
  z.strictObject({ kind: z.literal("nominate"), election: id, candidates: z.array(candidate).max(2048) }),
  z.strictObject({ kind: z.literal("election_input"), election: id, ...z.strictObject(electionData).partial().shape }),
  z.strictObject({ kind: z.literal("freeze_election"), election: id }),
  z.strictObject({ kind: z.literal("certify_election"), election: id }),
  z.strictObject({ kind: z.literal("seat_election"), election: id }),
  z.strictObject({ kind: z.literal("recount"), election: id, ballots: electionData.ballots,
    archived_awards: electionData.archived_awards, official_lists: electionData.official_lists, national_total: electionData.national_total }),
]);
