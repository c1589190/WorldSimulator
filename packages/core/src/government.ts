import type { PoliticalAction } from "./politics.js";
import type { Id, Mandate } from "./domain.js";
import type { CentralBankState, MarketRegulation, StandingBudget, TaxCode } from "./state-economy.js";

export interface GovernmentEvidence {
  source: string;
  status: "verified" | "estimated" | "unknown";
}

export type GovernmentNodeKind = "institution" | "body" | "office" | "unit";
export type GovernmentView = "accounts" | "forces" | "logistics" | "mandates" | "intel" | "sna" | "map" | "capacity";
export type PoliticalRole = "propose" | "vote" | "approve" | "countersign" | "supervise" | "execute" | "command";

/** 仅适用于受任代表的组织席，任职变更不会自动转交原代表资格。 */
export interface SeatRepresentation {
  seat_id: Id;
  appointment: Id;
  kind: "manager" | "shareholder" | "delegate" | "political";
  subject: Id;
  from: string;
  until?: string;
  source: string;
  political_grant_ids?: Id[];
}

export interface GovernmentSeatAccess {
  /** 未指定时沿用旧档的账户视角。 */
  read_actor_ids?: Id[];
  /** 明列本席可兼办组织公务的其他职务。逐任期核验同人，不合并账户。 */
  combined_offices?: Id[];
  representation?: SeatRepresentation;
  actor_ids: Id[];
  mandate_ids: Id[];
  query_views: GovernmentView[];
  visible_province_ids?: number[];
  visible_node_ids?: Id[];
  mode: "human" | "ai_agent" | "caretaker" | "rule";
}

export interface GovernmentNode {
  id: Id;
  name: string;
  kind: GovernmentNodeKind;
  parent: Id | null;
  lawful: boolean;
  operational: boolean;
  evidence: GovernmentEvidence;
  jurisdiction?: Id[];
  seats?: number;
  access?: GovernmentSeatAccess;
  retired?: string;
}

export interface GovernmentPerson {
  id: Id;
  name: string;
  evidence: GovernmentEvidence;
}

export interface GovernmentAppointment {
  id: Id;
  office: Id;
  person: Id | null;
  kind: "incumbent" | "acting" | "vacant";
  from: string;
  until?: string;
  powers?: PoliticalRole[];
  hours?: number;
  evidence: GovernmentEvidence;
}

export type GovernmentRelationType = "appoints" | "member" | "oversees" | "co_approves" | "delegates";
export interface GovernmentRelation {
  id: Id;
  type: GovernmentRelationType;
  from: Id;
  to: Id;
  weight?: number;
  evidence: GovernmentEvidence;
}

export interface GovernmentPower {
  id: Id;
  node: Id;
  role: PoliticalRole;
  /** command 的 subject 是本国单位编号，范围只指向实编。 */
  formation?: { node_id: Id; reserved_node_ids?: Id[]; independent?: boolean };
  subject: Id;
  jurisdiction?: Id[];
  from?: string;
  until?: string;
  evidence: GovernmentEvidence;
}

export interface GovernmentTemplate {
  id: Id;
  version: number;
  label: string;
  nodes: GovernmentNode[];
}

export interface GovernmentProcedureStep {
  id: Id;
  role: "vote" | "approve" | "countersign";
  body: Id;
  quorum: number;
  threshold: number;
  distinct_people?: boolean;
  independent_of?: Id[];
  wait_days?: number;
  wait_months?: number;
  waiver?: Id[];
}

export interface GovernmentProcedure {
  id: Id;
  subject: Id;
  steps: GovernmentProcedureStep[];
  evidence: GovernmentEvidence;
  deadline_days?: number;
}

export interface GovernmentVote {
  office: Id;
  person: Id;
  choice: "yes" | "no" | "abstain";
}

export interface GovernmentStepRecord {
  step: Id;
  date: string;
  outcome: "passed" | "rejected" | "waived";
  votes: GovernmentVote[];
  evidence: GovernmentEvidence;
}

export interface GovernmentCase {
  mandate_matter?: { id: Id; revision: number };
  id: Id;
  title: string;
  proposal_office: Id;
  proposal_person: Id;
  opened: string;
  jurisdiction?: Id[];
  procedure: GovernmentProcedure;
  evidence: GovernmentEvidence;
  effects: GovernmentEffect[];
  records: GovernmentStepRecord[];
  applied?: string;
  handover?: boolean;
}

export interface GovernmentSuccession {
  node: Id;
  replacements: Id[];
  dispositions: Record<Id, Id | null>;
  date: string;
}

export interface Government {
  country: Id;
  template?: { id: Id; version: number };
  legacy_seats: Id[];
  nodes: Record<Id, GovernmentNode>;
  people: Record<Id, GovernmentPerson>;
  personnel?: import("./personnel.js").GovernmentPersonnel;
  /** 当期已用于经办的工时，换任不能释放已经消耗的时间。 */
  office_load?: Record<number,{ people:Record<Id,number>; offices:Record<Id,number> }>;
  appointments: Record<Id, GovernmentAppointment>;
  relations: Record<Id, GovernmentRelation>;
  powers: Record<Id, GovernmentPower>;
  directives?: Record<Id, import("./directives.js").DirectiveRecord>;
  procedures: Record<Id, GovernmentProcedure>;
  cases: Record<Id, GovernmentCase>;
  successions: GovernmentSuccession[];
  mandate_sources: Record<Id, { case_id: Id; office?: Id }>;
}

export interface GovernmentRegister {
  identity_policy?: "person";
  templates: Record<Id, GovernmentTemplate>;
  countries: Record<Id, Government>;
}

export type GovernmentEffect =
  | import("./personnel.js").PersonnelEffect
  | { kind: "put_node"; node: GovernmentNode }
  | { kind: "edit_node"; node: Id; name?: string; parent?: Id | null; lawful?: boolean; operational?: boolean;
      jurisdiction?: Id[]; seats?: number | null; access?: GovernmentSeatAccess | null }
  | { kind: "put_person"; person: GovernmentPerson }
  | { kind: "assign"; appointment: GovernmentAppointment }
  | { kind: "end_appointment"; appointment: Id }
  | { kind: "put_relation"; relation: GovernmentRelation }
  | { kind: "remove_relation"; relation: Id }
  | { kind: "put_power"; power: GovernmentPower }
  | { kind: "remove_power"; power: Id }
  | { kind: "retire_node"; node: Id; replacements: Id[]; dispositions: Record<Id, Id | null> }
  | { kind: "issue_mandate"; mandate: Mandate; office?: Id }
  | { kind: "revoke_mandate"; mandate: Id }
  | { kind: "set_tax_code"; tax_code: TaxCode }
  | { kind: "enact_budget"; budget: StandingBudget | null }
  | { kind: "set_central_bank"; central_bank: CentralBankState }
  | { kind: "set_market_regulation"; regulation: MarketRegulation }
  | { kind: "set_state_holding"; org_id: Id | null };

export type GovernmentOperation = GovernmentEffect
  | { kind: "require_person_seats" }
  | { kind: "put_template"; template: GovernmentTemplate }
  | { kind: "use_template"; template: Id; version: number }
  | { kind: "set_legacy_seats"; seats: Id[] }
  | { kind: "put_procedure"; procedure: GovernmentProcedure }
  | { kind: "open_case"; id: Id; title: string; office: Id; person: Id; procedure: Id; jurisdiction?: Id[]; effects: GovernmentEffect[] }
  | { kind: "record_step"; case_id: Id; step: Id; mode: "vote" | "waive"; votes: GovernmentVote[] };

export interface GovernmentChange {
  country: Id;
  date: string;
  mode: "initialize" | "correction" | "procedure" | "enact";
  reason: string;
  evidence: GovernmentEvidence;
  case_id?: Id;
  operations: GovernmentOperation[];
  political?: PoliticalAction[];
}
