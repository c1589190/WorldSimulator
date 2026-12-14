import type { Id } from "./domain.js";
import type { GovernmentEvidence, PoliticalRole } from "./government.js";

/** 具名者登记后即从本组未具名人数中扣除，暂离者单列。 */
export interface CadrePool {
  id: Id;
  department: Id;
  region: Id;
  grade: Id;
  training: string;
  experience_months: number;
  available: number;
  on_leave: number;
  force_id?: Id;
  evidence: GovernmentEvidence;
}

export interface PersonnelProfile {
  person: Id;
  pool: Id;
  since: string;
  status: "available" | "leave" | "retired" | "dead";
  training: string;
  prior_months: number;
  monthly_hours: number;
  /** 当前已经积累的同类实作工时，随人调动。未登记的履历不产生熟练度。 */
  practice?: Record<string, number>;
  evidence: GovernmentEvidence;
}

export interface PersonnelLink {
  id: Id;
  source_person: Id;
  target_kind: "person" | "actor";
  target: Id;
  issue: Id;
  relation: "recommend" | "support" | "colleague" | "disagree";
  basis: "fact" | "allegation" | "assessment";
  from: string;
  until?: string;
  commitment?: Id;
  evidence: GovernmentEvidence;
  end_evidence?: GovernmentEvidence;
}

export interface Posting {
  id: Id;
  office: Id;
  hours: number;
  until?: string;
  acting_powers?: PoliticalRole[];
}

export type PersonalMove = { id: Id; person: Id } & (
  | { type: "appoint"; to: Posting }
  | { type: "transfer"; from: Id; to: Posting; pool?: Id }
  | { type: "dismiss"; from: Id }
  | { type: "reinstate"; to?: Posting }
  | { type: "leave" | "retire" | "death" }
);

export type GroupMove = { id: Id; pool: Id; count: number } & (
  | { type: "transfer"; to: Id }
  | { type: "graduate" | "leave" | "reinstate" | "retire" | "death" }
);

export interface PersonnelEvent {
  id: Id;
  type: PersonalMove["type"] | GroupMove["type"] | "identify" | "register";
  date: string;
  sequence: number;
  mode: "initialize" | "correction" | "enact";
  case_id?: Id;
  reason: string;
  evidence: GovernmentEvidence;
  person?: Id;
  count: number;
  from_pool?: Id;
  to_pool?: Id;
  previous?: PersonnelProfile["status"];
  status?: PersonnelProfile["status"];
  ended?: Id[];
  started?: Id;
  exit?: { force: Id; pop: Id; count: number; reason: "retire" | "death" };
}

export interface GovernmentPersonnel {
  pools: Record<Id, CadrePool>;
  profiles: Record<Id, PersonnelProfile>;
  links: Record<Id, PersonnelLink>;
  events: PersonnelEvent[];
}

export type PersonnelEffect =
  | { kind: "register_pool"; pool: Omit<CadrePool, "on_leave" | "evidence"> }
  | { kind: "identify_person"; person: Id; pool: Id; monthly_hours: number; prior_months?: number; training?: string }
  | { kind: "record_connection"; link: Omit<PersonnelLink, "end_evidence"> }
  | { kind: "end_connection"; link: Id }
  | { kind: "move_person"; move: PersonalMove }
  | { kind: "move_group"; move: GroupMove };
