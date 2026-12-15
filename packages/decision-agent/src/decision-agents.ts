import { type DecisionAgentOptions, type DecisionAgentSeat, type DecisionAgentResult } from "./decision/contracts.js";
import { createSession } from "./decision/session.js";
import { runSeat } from "./decision/seat.js";

export * from "./workspace.js";

export * from "./search/index.js";

export * from "./tools.js";

export * from "./ooc-feedback.js";

export * from "./context-viewer.js";

export * from "./gm-translator.js";

export { loadProjectSkills, attachGmSkills, verifyArchivedSkills } from "./project-skills.js";

export * from "./activity-round.js";

export { SeatMailCoordinator } from "./seat-mail.js";

export * from "./llm-config.js";

export {
  AgentError,
  buildPromptCacheKey,
  callModel,
  configureModelConcurrency,
  endpointForFormat,
  modelEndpoint,
  modelFailure,
  modelUsage,
  requestModel,
  takeModelMetrics,
  resolveApiFormat,
  resolveSeatCredentials,
  resolveStream,
  responsesEndpoint,
  stripJsonFence,
  type ChatCompletionReply,
  type ChatToolCall,
  type LlmApiFormat,
  type LlmCallRequest,
  type LlmCallResult,
  type LlmMessage,
  type LlmToolDefinition,
  type ResolvedLlmApiFormat,
} from "./llm-client.js";

export async function runDecisionAgents(
  options: DecisionAgentOptions,
  seats: readonly DecisionAgentSeat[],
): Promise<DecisionAgentResult[]> {
  const session = createSession(options, seats);
  const { memory, workspaceManagers } = session;

  const results: DecisionAgentResult[] = [];
  let next = 0;
  async function worker() {
    while (next < seats.length) {
      const index = next++;
      const seat = seats[index]!;
      const execute = () => runSeat(session, seat);
      results[index] = await (options.mail ? options.mail.runSeat(seat.id, execute) : execute());
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(options.concurrency, seats.length) }, worker));
    return results;
  } finally {
    memory.close();
    for (const manager of workspaceManagers.values()) manager.close();
  }
}
export { type DecisionAgentSeat, type OocFeedbackOptions, type DiplomacyCounterparty, type DecisionAgentOptions, type PoliticalOutcomeSummary, type DecisionAgentResult } from "./decision/contracts.js";
