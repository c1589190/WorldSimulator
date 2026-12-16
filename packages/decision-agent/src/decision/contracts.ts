import { type LlmApiFormat } from "../llm-client.js";
import { type DecisionInputProfile } from "../model-context.js";
import { type SeatMetricSink } from "../seat-metrics.js";
import { type WorkspaceLimits } from "../workspace.js";
import { type WebResearchTool } from "../search/service.js";
import { type SeatMailCoordinator } from "../seat-mail.js";
import { type PoliticalPlan, type ModelUsage } from "../memory.js";
import { type DecisionModelSource, type SeatAttemptFailure, type DecisionSubmission } from "@worldsim/runtime";

export interface DecisionAgentSeat {
  readonly regional?: boolean;
  readonly id: string;
  readonly token: string;
  readonly role?: string | undefined;
  readonly objective?: string | undefined;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly country?: string | undefined;
  readonly office?: string | undefined;
}

export interface OocFeedbackOptions {
  readonly enabled: boolean;
  readonly filePath?: string | undefined;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly deferUntilSettlement?: boolean | undefined;
}

export interface DiplomacyCounterparty {
  readonly seat_id: string;
  readonly country?: string | undefined;
  readonly role?: string | undefined;
}

export interface DecisionAgentOptions {
  readonly assist?: (seat: string, round: string, version: string, signal: AbortSignal) => Promise<void>;
  readonly politicalAdjudication?: boolean | undefined;
  /** 主持确认的本分支席位规程，只取已签发的席位部分。 */
  readonly seatSkill?: import("../project-skills.js").ArchivedSkill | undefined;
  /** 仅处理这个已实发的事项，不检查或提交行政单。 */
  readonly politicalAgendaId?: string | undefined;
  readonly runtime: string;
  readonly branch: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly timeoutMs: number;
  readonly concurrency: number;
  readonly dryRun?: boolean | undefined;
  readonly memoryPath?: string | undefined;
  readonly enableTools?: boolean | undefined;
  readonly inputProfile?: DecisionInputProfile | undefined;
  readonly recordMetric?: SeatMetricSink | undefined;
  readonly maxToolSteps?: number | undefined;
  readonly workspaceBaseDir?: string | undefined;
  readonly workspaceLimits?: WorkspaceLimits | undefined;
  readonly webResearch?: WebResearchTool | undefined;
  readonly oocFeedback?: OocFeedbackOptions | undefined;
  readonly gmManagedCountries?: readonly string[] | undefined;
  readonly diplomacyCounterparties?: readonly DiplomacyCounterparty[] | undefined;
  readonly mail?: SeatMailCoordinator | undefined;
}

export interface PoliticalOutcomeSummary {
  readonly submitted: number;
  readonly drafts: readonly PoliticalPlan[];
}

export type DecisionAgentResult = { readonly model_usage?: readonly ModelUsage[]; readonly skill_uses?: DecisionModelSource["skill_uses"] } & (
  | { readonly seat: string; readonly status: "skipped"; readonly reason: "submitted" | "closed" }
  | { readonly seat: string; readonly status: "political"; readonly submitted: number; readonly drafts: readonly PoliticalPlan[] }
  | { readonly seat: string; readonly status: "failed"; readonly reason: string; readonly failure: SeatAttemptFailure }
  | {
    readonly seat: string;
    readonly status: "draft";
    readonly decision: DecisionSubmission;
    readonly political?: PoliticalOutcomeSummary | undefined;
    readonly tool_calls?: number | undefined;
    readonly ooc_feedback_id?: string | undefined;
    readonly ooc_feedback_error?: string | undefined;
  }
  | {
    readonly seat: string;
    readonly status: "submitted";
    readonly turn: number;
    readonly decision_status: DecisionSubmission["submission_status"];
    readonly content_hash: string;
    readonly model_source: DecisionModelSource;
    readonly political?: PoliticalOutcomeSummary | undefined;
    readonly tool_calls?: number | undefined;
    readonly ooc_feedback_id?: string | undefined;
    readonly ooc_feedback_error?: string | undefined;
  }
);
