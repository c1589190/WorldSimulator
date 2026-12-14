import type { Id } from "./domain.js";

export interface Jurisdiction {
  id: Id;
  name: string;
  country: Id;
  parent: Id | null;
  provinces?: number[];
  treasury?: Id;
  treasury_node?: Id;
}

export interface PoliticalActor {
  id: Id;
  name: string;
  jurisdiction: Id;
  kind: "party" | "municipality" | "coalition";
  party?: Id;
  mode: "human" | "ai_agent" | "caretaker" | "rule";
}

export interface Chamber {
  id: Id;
  name: string;
  jurisdiction: Id;
  capacity: number;
}

export interface Caucus {
  id: Id;
  name: string;
  chamber: Id;
  party?: Id;
}

export interface LegislativeSeat {
  id: Id;
  chamber: Id;
  district: Id;
  until?: string;
}

export interface SeatTerm {
  id: Id;
  seat: Id;
  person: Id;
  caucus?: Id;
  from: string;
  until?: string;
  origin: "elected" | "appointed" | "indirect";
  source: string;
}

export type PoliticalPermission = "propose" | "amend" | "offer" | "respond" | "vote" | "sign" | "nominate" | "campaign";
export type PoliticalTarget =
  | { kind: "office"; id: Id; appointment: Id }
  | { kind: "seat"; id: Id; term: Id }
  | { kind: "caucus" | "municipality"; id: Id };

export interface PoliticalGrant {
  id: Id;
  actor: Id;
  jurisdiction: Id;
  target: PoliticalTarget;
  permissions: PoliticalPermission[];
  from: string;
  until?: string;
  matter?: Id;
  required?: Id[];
  consents?: Id[];
  source: string;
}

export type Choice = "yes" | "no" | "abstain" | "absent" | "recused";
export type MajorityBasis = "capacity" | "filled" | "present" | "cast";
export interface VoteRule {
  chamber: Id;
  quorum: number;
  basis: MajorityBasis;
  numerator: number;
  denominator: number;
  strict: boolean;
  wait_days?: number;
}
export interface FrozenVote {
  rule: VoteRule;
  seats: { seat: Id; term: Id; person: Id; caucus?: Id }[];
  ballots: Record<Id, { seat: Id; term: Id; choice: Choice; by: Id; grant: Id }>;
  closed_at?: string;
  result?: {
    yes: number; no: number; abstain: number; absent: number; recused: number; vacant: number;
    capacity: number; filled: number; present: number; cast: number; required: number;
    status: "passed" | "rejected" | "no_quorum";
  };
}

export interface LocalCommitment {
  id: Id;
  jurisdiction: Id;
  title: string;
  payer: Id;
  recipient: Id;
  amount: number;
  own_funding: number;
  obligation: string;
  due: string;
  status: "offered" | "accepted" | "rejected";
  mandate?: Id;
  maintenance?: { date: string; status: "verified" | "missed"; source: string }[];
}

export interface FilingRule {
  hours: number;
  cosigners?: Id[];
  applications?: Id[];
}
export interface TaskResponse {
  office: Id;
  appointment: Id;
  choice: "file" | "decline" | "defer";
  revisit_month?: number;
  returned?: string;
  source: string;
  date: string;
}
export interface TaskMaterial {
  requirement: string;
  payroll?: { budget: Id; line: number; wage_ceiling: number; required: number };
  applications?: { id: Id; pending: number; payable: number }[];
}
export type ImplementationTask =
  | { id: Id; stage: "before"; office: Id; requirement: string; filing?: FilingRule;
      payroll?: { budget: Id; line: number; amount: number } }
  | { id: Id; stage: "together"; office: Id; person: Id; hours: number }
  | { id: Id; stage: "after"; office: Id; requirement: string; due_month: number; filing?: FilingRule };

export interface ImplementationPlan {
  procedure: Id;
  tasks: ImplementationTask[];
}

export interface PoliticalMatter {
  implementation?: ImplementationPlan;
  certificates?: { task: Id; appointment: Id; source: string; date: string }[];
  filings?: { task:Id; material:TaskMaterial; responses:TaskResponse[] }[];
  implemented_by?: Id;
  id: Id;
  jurisdiction: Id;
  title: string;
  text: string;
  kind: "bill" | "formation" | "budget";
  revision: number;
  phase: "negotiation" | "voting" | "passed" | "rejected" | "enacted";
  deadline: string;
  proposer?: Id;
  budget?: number;
  budget_authority?: "standing_budget" | "local_allocations";
  signers: Id[];
  approvals: Id[];
  steps: VoteRule[];
  votes: FrozenVote[];
  offers: LocalCommitment[];
  amendments: { id: Id; text: string; by: Id; revision: number }[];
  records: PoliticalRecord[];
  history?: { revision: number; text: string; deadline: string; phase: PoliticalMatter["phase"];
    votes: FrozenVote[]; offers: LocalCommitment[]; approvals: Id[] }[];
  formation?: Formation;
}

export interface Formation {
  country: Id;
  appointments: { office: Id; appointment: Id; person: Id; hours?: number }[];
  grants: PoliticalGrant[];
  revoke: Id[];
}

export interface PoliticalRecord {
  id: Id;
  actor: Id;
  grant: Id;
  revision: number;
  at: string;
  source: string;
  input: PoliticalInput;
}

export type PoliticalInput =
  | { kind: "amend" | "propose"; text: string }
  | { kind: "offer"; offer: Omit<LocalCommitment, "status" | "mandate" | "maintenance"> }
  | { kind: "respond"; offer: Id; accept: boolean }
  | { kind: "sign" }
  | { kind: "vote"; ballots: { seat: Id; choice: Choice }[] };

export interface ElectionDistrict {
  id: Id;
  name: string;
  seats: Id[];
  group?: Id;
  provinces?: number[];
  electorate?: number;
}

export interface ElectionRule {
  id: Id;
  kind: "plurality" | "list";
  method?: "dhondt" | "largest_remainder";
  threshold_bp?: number;
  tie: "priority" | "manual";
  priority?: Id[];
  pooling?: boolean;
}

export interface Candidate {
  id: Id;
  name: string;
  person: Id;
  district: Id;
  list: Id;
  caucus?: Id;
  rank: number;
  actor?: Id;
}

export interface Electorate {
  id: Id;
  district: Id;
  eligible: number;
  turnout_bp: number;
  preferences: Record<Id, number>;
  sensitivity?: Record<Id, number>;
}

export interface CampaignSignal {
  list: Id;
  district: Id;
  program?: string;
  spending: number;
  policy: number;
  source: string;
  funding?: { mandate: Id; weight: number };
  observed_funding?: { applied: number; authorized: number; delta: number };
}

export interface DistrictBallots {
  district: Id;
  votes: Record<Id, number>;
  invalid: number;
  eligible?: number;
  source: string;
}

export interface ElectedSeat {
  district: Id;
  seat: Id;
  person: Id;
  list: Id;
  caucus?: Id;
}

export interface Election {
  reach?: import("./outreach.js").ReachRule;
  frozen_reach?: ReturnType<typeof import("./outreach.js").freezeReach>;
  id: Id;
  title: string;
  jurisdiction: Id;
  target: { kind: "chamber" | "office"; id: Id };
  election_day: string;
  nominations_close: string;
  takes_office: string;
  rule: ElectionRule;
  districts: ElectionDistrict[];
  office_permissions?: PoliticalPermission[];
  candidates: Candidate[];
  groups: Electorate[];
  signals: CampaignSignal[];
  ballots: DistrictBallots[];
  archived_awards?: ElectedSeat[];
  national_total?: number;
  official_lists?: Record<Id, { votes: number; seats: number }>;
  seed?: string;
  revision: number;
  coverage: "complete" | "partial" | "results_only";
  phase: "announced" | "frozen" | "certified" | "seated";
  results?: ElectedSeat[];
  certified?: string;
  seated?: string;
  evidence: { revision: number; date: string; ballots: DistrictBallots[]; results: ElectedSeat[]; source: string; rule: ElectionRule;
    frozen_reach?: Election["frozen_reach"];
    signals?: CampaignSignal[]; candidates?: Candidate[]; groups?: Electorate[]; districts?: ElectionDistrict[]; seed?: string }[];
}

export interface PoliticalRegister {
  jurisdictions: Record<Id, Jurisdiction>;
  actors: Record<Id, PoliticalActor>;
  chambers: Record<Id, Chamber>;
  caucuses: Record<Id, Caucus>;
  seats: Record<Id, LegislativeSeat>;
  terms: Record<Id, SeatTerm>;
  grants: Record<Id, PoliticalGrant>;
  matters: Record<Id, PoliticalMatter>;
  elections: Record<Id, Election>;
}

export type PoliticalAction =
  | { kind: "configure"; jurisdictions?: Jurisdiction[]; actors?: PoliticalActor[]; chambers?: Chamber[]; caucuses?: Caucus[];
      seats?: LegislativeSeat[]; terms?: SeatTerm[]; grants?: PoliticalGrant[]; migrated_seats?: Id[];
      support?: import("./political-support.js").SupportSetup }
  | { kind: "revoke"; grant: Id }
  | { kind: "end_term"; term: Id }
  | { kind: "open_matter"; matter: Pick<PoliticalMatter, "id" | "jurisdiction" | "title" | "text" | "kind" | "deadline" | "steps" |
      "budget" | "budget_authority" | "signers" | "formation" | "proposer" | "implementation"> }
  | { kind: "register_actions"; matter: Id; records: PoliticalRecord[] }
  | { kind: "revise_matter"; matter: Id; text: string; deadline?: string; offers?: Id[]; implementation?: ImplementationPlan }
  | { kind: "certify_task"; matter: Id; revision: number; task: Id; appointment: Id }
  | { kind: "handle_task"; matter: Id; revision: number; task: Id; response:TaskResponse; material:TaskMaterial }
  | { kind: "freeze_vote"; matter: Id }
  | { kind: "count_vote"; matter: Id }
  | { kind: "enact_matter"; matter: Id }
  | { kind: "record_maintenance"; matter: Id; offer: Id; status: "verified" | "missed"; source: string }
  | { kind: "announce"; election: Omit<Election, "frozen_reach" | "phase" | "results" | "certified" | "seated" | "evidence" | "revision"> }
  | { kind: "nominate"; election: Id; candidates: Candidate[] }
  | { kind: "election_input"; election: Id; ballots?: DistrictBallots[]; archived_awards?: ElectedSeat[]; groups?: Electorate[];
      signals?: CampaignSignal[]; seed?: string; coverage?: Election["coverage"]; national_total?: number; official_lists?: Election["official_lists"] }
  | { kind: "freeze_election"; election: Id }
  | { kind: "certify_election"; election: Id }
  | { kind: "seat_election"; election: Id }
  | { kind: "recount"; election: Id; ballots: DistrictBallots[]; archived_awards?: ElectedSeat[];
      official_lists?: Election["official_lists"]; national_total?: number };
