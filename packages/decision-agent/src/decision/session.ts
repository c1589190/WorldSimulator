import { type DecisionAgentOptions, type DecisionAgentSeat } from "./contracts.js";
import { runtimeMcpUrl } from "@worldsim/runtime/seat-client";
import { modelEndpoint, identifier, resolveSeatCredentials } from "../llm-client.js";
import { DecisionMemory } from "../memory.js";
import { WorkspaceManager } from "../workspace.js";
import { OocFeedbackStore } from "../ooc-feedback.js";
import { join } from "node:path";

function createSession(options: DecisionAgentOptions, seats: readonly DecisionAgentSeat[]) {
  const runtime = runtimeMcpUrl(options.runtime);
  modelEndpoint(options.baseUrl);
  if (options.politicalAgendaId !== undefined && !identifier.test(options.politicalAgendaId)) throw new Error("议事编号无效");
  if (!identifier.test(options.branch) || !identifier.test(options.model) || !options.apiKey.trim() ||
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(options.concurrency) || options.concurrency < 1) throw new Error("决策席连接配置无效");
  if (seats.length === 0 || new Set(seats.map(seat => seat.id)).size !== seats.length ||
    new Set(seats.map(seat => seat.token)).size !== seats.length ||
    seats.some(seat => !identifier.test(seat.id) || !seat.token.trim())) throw new Error("席位和凭证必须逐席唯一且非空");

  const resolvedCreds = new Map(seats.map(seat => [seat.id, resolveSeatCredentials(seat, options)]));
  const inputProfile = options.inputProfile ?? "compact";
  const toolsEnabled = options.enableTools ?? Boolean(options.workspaceBaseDir || options.webResearch);
  if (options.maxToolSteps !== undefined && (!Number.isSafeInteger(options.maxToolSteps) || options.maxToolSteps < 1)) {
    throw new Error('maxToolSteps 须为正整数');
  }
  const maxToolSteps = options.maxToolSteps ?? Infinity;

  const memory = new DecisionMemory(options.memoryPath ?? ".local/decision-agent.sqlite");
  const workspaceManagers = new Map<string, WorkspaceManager>();
  const oocStores = new Map<string, OocFeedbackStore>();

  function getWorkspaceManager(campaignId: string): WorkspaceManager | undefined {
    if (!options.workspaceBaseDir) return undefined;
    let manager = workspaceManagers.get(campaignId);
    if (!manager) {
      manager = new WorkspaceManager({
        baseDir: options.workspaceBaseDir,
        campaignId,
        limits: options.workspaceLimits,
      });
      workspaceManagers.set(campaignId, manager);
    }
    return manager;
  }

  function getOocStore(manager?: WorkspaceManager): OocFeedbackStore | undefined {
    if (!options.oocFeedback?.enabled) return undefined;
    const filePath = options.oocFeedback.filePath ??
      (manager ? join(manager.oocFeedbackDir, "ooc-feedback.jsonl") : ".local/ooc-feedback.jsonl");
    let store = oocStores.get(filePath);
    if (!store) {
      store = new OocFeedbackStore(filePath);
      oocStores.set(filePath, store);
    }
    return store;
  }

  return { options, seats, runtime, resolvedCreds, inputProfile, toolsEnabled, maxToolSteps, memory, getWorkspaceManager, getOocStore, workspaceManagers };
}

export { createSession };
