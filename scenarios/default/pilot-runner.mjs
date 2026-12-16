import { values, directory, port, policy, rounds, validApiFormats, monthsPerTurn, economyVersion, inputProfile, successionTrial, timeoutMs, gmMode, concurrency, engineTimeoutMs, maxToolSteps, mailTailMs } from "./pilot/config.mjs";
import { studioOpening, installedSubstrate } from "./scenario-studio.mjs";
import { runServeOnly, existingOpening, createPilotContextProvider, openPilotRuntimeServer } from "./pilot/server.mjs";
import { loadLlmConfig, configureModelConcurrency, apiFormats, readLlmConnection, discoverModelRoutes, modelRoute, WebResearchTool, DeepSeekSearchProvider, OocFeedbackStore, UnmappedOrdersStore, takeModelMetrics, resolveSeatCredentials, collectOocFeedback, SeatMailCoordinator, runDecisionAgents } from "@worldsim/decision-agent";
import { readFile, mkdir, writeFile, appendFile } from "node:fs/promises";
import { watchQuestions } from './pilot/questions.mjs';
import { relationBrief } from './pilot/relations.mjs';
import { readWorldNode } from "./world-node.mjs";
import { regionalFixture } from "./regional-fixture.mjs";
import { supportFixture } from "./support-fixture.mjs";
import { readBaseline } from "./baseline.mjs";
import { personOpening } from "./decision-people.mjs";
import { regionalRosterSchema, readMapSubstrate, CampaignRuntime, RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";
import { compactWorld, canonicalStateHash } from "@worldsim/core";
import { personnelTrial, personnelTrialProfiles, personnelNotes } from "./personnel-trial.mjs";
import { createPoliticalFixture, POLITICAL_FIXTURE } from "./political-fixture.mjs";
import { existsSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { startMockLlmServer } from "./pilot/mock-server.mjs";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { hostRunIdPattern, publishHostRun } from "./host-wait.mjs";
import { assignSeats } from "./pilot/roster.mjs";
import { checkPilotConfig, createPilotHost } from "./pilot-adjudication.mjs";
import { replaceFile, settlementFinisher, activityReport } from "./pilot-settlement.mjs";
import { summarizeFiscalMetrics, buildGmNonSeatNodeUpdate } from "./pilot/metrics.mjs";
import { readUsage, regionalUsage } from "./regional-usage.mjs";
import { runConcurrent } from "./pilot/concurrency.mjs";
import { runActivity } from "./pilot/activity.mjs";
import { prepareCandidate } from './pilot/assistance.mjs';
import { hostModel, reviewIntake } from './pilot/host-review.mjs';
import { reviewAndCommit } from "./pilot/review.mjs";
import { publishReport } from "./pilot/report.mjs";

async function main() {
  if ((values.author || values.scenario) && !process.argv.slice(2).some(arg => arg === "--dir" || arg.startsWith("--dir=")))
    throw new Error("请用 --dir .local/<新目录> 指定建局工作区");
  const studio = await studioOpening(values,directory,port,policy,rounds);
  if (studio) policy.scenario = studio.checksum;
  if (values["serve-only"]) {
    await runServeOnly(studio);
    return;
  }

  const mockLlm = values["mock-llm"];
  const config = !mockLlm || values["llm-config"] ? await loadLlmConfig(values["llm-config"]) : {};
  configureModelConcurrency(config.model_concurrency);
  const profilesPath = values.profiles ?? config.profiles_file;
  let profileOverrides = {};
  if (profilesPath) {
    try {
      profileOverrides = JSON.parse(await readFile(profilesPath, "utf8"));
    } catch {
      throw new Error(`无法读取或解析分席配置文件 ${profilesPath}。`);
    }
    if (!profileOverrides || typeof profileOverrides !== "object" || Array.isArray(profileOverrides)) {
      throw new Error(`分席配置文件 ${profilesPath} 须按席位编号组织。`);
    }
  }
  const forcedFormat = values["api-format"] ?? (mockLlm ? undefined : process.env.WORLDSIM_LLM_API_FORMAT);
  const apiFormat = forcedFormat ?? config.api_format ?? (mockLlm ? "chat_completions" : "auto");
  const gmOverride = values["gm-api-format"] ?? config.gm_api_format ?? forcedFormat;
  const streamRaw = values.stream ?? (mockLlm ? undefined : process.env.WORLDSIM_LLM_STREAM);
  const streamOverride = streamRaw === "true" || streamRaw === "1" ? true
    : streamRaw === "false" || streamRaw === "0" ? false : config.stream;
  if (!validApiFormats.has(apiFormat) || !validApiFormats.has(gmOverride ?? apiFormat)) {
    throw new Error("--api-format / --gm-api-format 须为 " + apiFormats.join("|"));
  }

  if (values["from-node"] && (values.resume || policy.offline || policy.roster || policy.personnel || monthsPerTurn !== undefined)) {
    throw new Error("独立节点在新目录接续，沿用原名册与期长，不叠加模拟夹具或 --resume");
  }
  const imported = values["from-node"] && await readWorldNode(values["from-node"]);
  if (imported?.handover?.requires_review && !policy.enabled) throw new Error("本节点须重新确认 --political-review");
  if (imported?.settings?.economy_rules_version && imported.settings.economy_rules_version !== economyVersion) {
    throw new Error("请选择与节点一致的经济版本");
  }
  const stored = values.resume ? await existingOpening() : undefined;
  const base = stored ?? studio?.opening ?? (imported ? { profiles:{} } :
    policy.regional ? regionalFixture() : policy.support ? supportFixture() : await readBaseline());
  const baseline = !imported && !studio && !policy.offline && !policy.roster && !policy.personnel && !values.resume
    ? personOpening(base) : base;
  const { date } = baseline;
  const settings = imported ? imported.settings : policy.roster ? { ...baseline.settings, regions: regionalRosterSchema.parse(JSON.parse(await readFile(policy.roster,"utf8"))) } : baseline.settings;
  policy.regions = settings.regions;
  const world = stored?.world ?? (imported ? imported.snapshot : compactWorld(policy.personnel ? personnelTrial(baseline.world, policy.verifiedDeputy, policy.pressure, policy.office) :
    policy.fixture ? createPoliticalFixture(baseline.world) : baseline.world));
  // Restoring a campaign cannot change the binding, credentials or endpoint via its role notes.
  const savedProfiles = values.resume && existsSync(join(directory,"agent-profiles.json")) ?
    Object.fromEntries(Object.entries(JSON.parse(await readFile(join(directory,"agent-profiles.json"),"utf8")))
      .map(([id,{role,objective,model}]) => [id,{role,objective,...(model && {model})}])) : undefined;
  const profiles = { ...(savedProfiles ?? baseline.profiles), ...(policy.fixture && POLITICAL_FIXTURE.profiles),
    ...(policy.personnel && personnelTrialProfiles(policy.verifiedDeputy, policy.pressure, policy.office)) };
  const openingHash = stored?.state_hash ?? await canonicalStateHash(world);
  const mockServer = mockLlm ? startMockLlmServer() : undefined;
  let llmBaseUrl;
  let llmApiKey;
  const llmModel = (mockLlm ? undefined : process.env.WORLDSIM_LLM_MODEL) ?? config.model ?? "deepseek-chat";
  const gmModel = values["gm-model"] ?? (mockLlm ? undefined : process.env.WORLDSIM_GM_MODEL) ?? config.gm_model ?? llmModel;
  const politicalModel = values["political-model"] ?? config.political_model;

  let catalog = new Map();
  if (mockServer) {
    mockServer.listen(0, "127.0.0.1");
    await once(mockServer, "listening");
    llmBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    llmApiKey = "mock-pilot-key";
  } else {
    ({ baseUrl: llmBaseUrl, apiKey: llmApiKey } = await readLlmConnection(config));
    catalog = await discoverModelRoutes({ baseUrl: llmBaseUrl, apiKey: llmApiKey });
  }
  const route = (model, seat = {}) => modelRoute(model, { ...config, api_format: apiFormat }, catalog, {
    apiFormat: seat.apiFormat ?? forcedFormat, baseUrl: seat.baseUrl,
    stream: seat.stream ?? (streamRaw === undefined ? undefined : streamOverride),
  });
  const { apiFormat: gmApiFormat, stream: gmStream } = route(gmModel, { apiFormat: gmOverride });

  const map = process.env.WORLDSIM_MAP_SUBSTRATE;
  const mounted = studio?.mounted ?? (map ? readMapSubstrate(map) : (imported || stored) && installedSubstrate(world.overlay?.substrate_id));
  if (mounted && mounted.substrate_id !== world.overlay?.substrate_id) throw new Error("底图与当前剧本不匹配");

  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const runId = values["run-id"] ?? randomUUID();
  if (!hostRunIdPattern.test(runId)) throw new Error("--run-id 格式无效");
  const hostRun = { run_id: runId };
  const metricFile = join(directory, "seat-request-metrics.jsonl");
  let metricTurn = 0;
  let metricsUnavailable = false;
  const recordMetric = metric => {
    if (metricsUnavailable) return;
    try {
      appendFileSync(metricFile, JSON.stringify({ run_id: runId, input_profile: inputProfile, ...metric,
        turn: metricTurn, ...(metric.kind === "model" && { request_id: randomUUID() }) }) + "\n", { mode: 0o600 });
    } catch {
      metricsUnavailable = true;
      process.stderr.write("[pilot] 席位请求计量无法写入，本次推演继续。\n");
    }
  };
  const observeGm = phase => observation =>
    recordMetric({ role: "gm", seat: "GM", phase, kind: "model", ...observation });
  await publishHostRun(directory, hostRun, { status: "running" });
  process.stderr.write(`[pilot] run_id=${runId}\n`);

  let webResearch;
  if (values["enable-search"]) {
    webResearch = new WebResearchTool({
      provider: new DeepSeekSearchProvider(),
      cacheDbPath: join(directory, "web-research-cache.sqlite"),
    });
  }

  const {
    workspaceBaseDir,
    oocFeedbackPath,
    unmappedPath,
    agentContext,
  } = createPilotContextProvider(directory);

  const runtime = new CampaignRuntime(join(directory, "campaign.sqlite"), undefined, undefined, mounted, { separateSessions: true });
  const resuming = Boolean(values.resume);
  const host = resuming
    ? JSON.parse(await readFile(join(directory, "credentials.json"), "utf8")).host
    : imported ? runtime.importNode(imported) : runtime.initialize({ ...settings, ...(policy.office && {identity_policy:"person"}), economy_rules_version: economyVersion, months_per_turn: studio?.opening.settings.months_per_turn ?? monthsPerTurn ?? (policy.regional ? 1 : policy.support ? 2 : 3) }, world, date);
  const existingTokens = resuming
    ? JSON.parse(await readFile(join(directory, "seat-tokens.json"), "utf8"))
    : undefined;
  const { server, close } = openPilotRuntimeServer(runtime, host, agentContext, mounted);

  const identities = runtime.querySeatIdentities(host,"main");
  const official = new Map(identities.seats.map(item => [item.seat_id,item]));
  const strict = identities.policy === "person";
  const atlasSeats = runtime.atlasView(host, "main").seats.filter(s => !strict || official.get(s.seat_id)?.mode === "ai_agent");
  if (strict && identities.unrepresented.length) {
    process.stderr.write("[pilot] 缺具名代表，未开放独立决策席 "+identities.unrepresented.join(", ")+"\n");
  }
  const prefix = policy.regional ? "central:" : policy.support ? "support:" : "government:";
  const allExecutiveSeats = atlasSeats.filter(s => strict ? official.get(s.seat_id)?.representation?.kind !== "political" : s.seat_id.startsWith(prefix));
  const seatCountry = s => official.get(s.seat_id)?.country ?? s.seat_id.slice(prefix.length).split("/")[0];
  const aiCountrySet = new Set(allExecutiveSeats.map(seatCountry));
  const gmManagedCountries = Object.keys(world.government?.countries ?? {})
    .filter(code => !aiCountrySet.has(code))
    .sort();
  const countries = successionTrial ? "SU" : values.countries;
  const countryFilter = countries
    ? new Set(countries.split(",").map(s => s.trim().toUpperCase()).filter(Boolean))
    : undefined;

  const selectedSeats = allExecutiveSeats.filter(s => {
    const code = seatCountry(s);
    return !countryFilter || (code && countryFilter.has(code));
  });
  if (selectedSeats.length === 0) throw new Error("未匹配到任何可执行国家席位");

    const { seatTokens, seatOperators, agentSeats, politicalAgentSeats, regionalSeats, regionalIds, capacitySeats, allActivitySeats } = assignSeats({ existingTokens, selectedSeats, seatCountry, official, prefix, resuming, runtime, host, profiles, profileOverrides, mockLlm, atlasSeats, countryFilter, politicalModel, route, llmModel, llmBaseUrl, llmApiKey });
  await checkPilotConfig(directory, resuming, policy, allActivitySeats, economyVersion);
  if (!resuming) {
    await writeFile(join(directory, "credentials.json"), JSON.stringify({ host }) + "\n", { mode: 0o600 });
    await writeFile(join(directory, "seat-tokens.json"), JSON.stringify(seatTokens, null, 2) + "\n", { mode: 0o600 });
    await writeFile(join(directory, "agent-profiles.json"), JSON.stringify(profiles, null, 2) + "\n");
  }

  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  if (values.serve || policy.live) {
    process.stderr.write(`[pilot] runtime & agent-context viewer listening on ${baseUrl} (mcp: ${baseUrl}/mcp)\n`);
  }
  const gm = new RuntimeMcpClient(runtimeMcpUrl(baseUrl), host, "pilot-gm");
  runtime.startHostRun(host, "main", runId);
  await gm.connect();
  hostRun.mcp = `${baseUrl}/mcp`;
  const initialHostEvents = await runtime.waitForHostEvents(host, "main", { run_id: runId, timeout_ms: 0 });
  if (initialHostEvents.cursor) hostRun.cursor = { ...initialHostEvents.cursor, question_after: 0, events: [] };
  await publishHostRun(directory, hostRun, { status: "running" });

  const automatic = mockLlm ? values.ga : gmMode === 'llm';
  const choose = automatic ? hostModel({llmBaseUrl,llmApiKey,gmModel,gmApiFormat,gmStream,observeGm,timeoutMs}) : undefined;
  const questions = automatic && values['gm-rules'] !== false ? watchQuestions({
    runtime, host, gm, runId, seatTokens, connection: { baseUrl:llmBaseUrl, apiKey:llmApiKey, observe:observeGm('question'),
      request:{ model:gmModel, apiFormat:gmApiFormat, stream:gmStream } },
  }) : undefined;
  async function publishTerminalState(status) {
    const page = await runtime.waitForHostEvents(host, "main", { run_id: runId, timeout_ms: 0 });
    const cursor = page.cursor && { ...page.cursor, question_after: 0, events: [] };
    await publishHostRun(directory, hostRun, {
      status, ...runtime.hostInboxState(host, "main"), cursor, phases: page.phases, milestones: page.milestones,
    });
  }

  const oocStore = new OocFeedbackStore(oocFeedbackPath);
  const unmappedStore = new UnmappedOrdersStore(unmappedPath);
  const quarterReports = [];
  const selectedCountries = [...new Set(agentSeats.map(s => s.country))].sort();
  try {
    const desk = createPilotHost({ runtime, host, gm, policy, seats: allActivitySeats, directory, timeoutMs, recordAttempts });
    await desk.configure();

    async function refreshBindings() {
      if (!policy.enabled) return;
      const { roster } = await desk.status();
      for (const seat of allActivitySeats) {
        const binding = roster.find(row => row.seat_id === seat.id);
        const operator = `pilot-agent/${seat.id.replace(/\s+/gu, "_")}`;
        if (!binding || binding.operator_id !== operator || binding.operator_type !== "ai_agent") {
          throw new Error("席位已被撤回或更换操作者，暂停旧调度 " + seat.id);
        }
        try {
          if (runtime.seatContext(seat.token).seat_id !== seat.id) throw new Error("席位凭证不符");
        } catch (error) {
          if (binding.active !== false || !seat.id.startsWith("government:")) throw error;
          const next = runtime.bindSeat(host, "main", seat.id, operator, "ai_agent");
          seat.token = seatTokens[seat.id] = next.active_session_token;
          const executive = agentSeats.find(row => row.id === seat.id);
          executive.token = seat.token;
          await replaceFile(join(directory, "seat-tokens.json"), JSON.stringify(seatTokens, null, 2) + "\n");
        }
      }
      await desk.drafts(d => ["government", "authority", "correction", "handover", "invitation"].includes(d.kind));
    }

    const finishSettlement = settlementFinisher({
      directory, runtime, host, gm, seats: capacitySeats, drafts: desk.drafts, interrupt: policy.interrupt,
      fiscal: snapshot => summarizeFiscalMetrics(snapshot, selectedCountries), unmappedStore, modelMetrics: takeModelMetrics,
      usage: policy.regions && (async ({ regional, submissions }, turn) => {
        const { rows, missing } = await readUsage(metricFile, turn);
        return regionalUsage({ turn, regions: policy.regions, plan: regional, submissions, rows,
          missing: metricsUnavailable || missing, mock: mockLlm, external: policy.live });
      }),
      gmUpdate: (quarter, simDate, postWorld, prevWorld) => gmManagedCountries.length ? buildGmNonSeatNodeUpdate({
        quarter, simDate, postWorld, prevWorld, countryCodes: gmManagedCountries, observe: observeGm("summary"),
        gmMode, mockLlm, llmBaseUrl, llmApiKey, gmModel, gmApiFormat, streamOverride: gmStream, timeoutMs,
      }) : undefined,
      async collectFeedback(eligible, committed, headNode, roundId) {
        if (!values["ooc-feedback"]) return [];
        await runConcurrent(eligible, concurrency, async s => {
          const seatCtx = runtime.seatContext(s.token);
          const collect = async context => {
            try {
              const connection = resolveSeatCredentials(s, { model: llmModel, baseUrl: llmBaseUrl, apiKey: llmApiKey });
              await collectOocFeedback({
                observe: policy.regions ? obs => recordMetric({ kind: "model", seat: s.id, phase: "feedback", ...obs }) : undefined,
                baseUrl: connection.baseUrl, apiKey: connection.apiKey, model: connection.model,
                apiFormat: connection.apiFormat, stream: connection.stream,
                ...(s.store !== undefined ? { llmStore: s.store } : {}),
                timeoutMs: Math.min(timeoutMs, 180_000),
                store: oocStore,
                context,
              });
            } catch {
              oocStore.recordFailure(context);
            }
          };
          try {
            const { settlements, ...receipt } = runtime.readReceipt(s.token, committed.node_hash);
            const context = {
              campaign_id: seatCtx.campaign_id,
              participant_id: seatCtx.participant_id,
              seat_id: s.id,
              country: s.country,
              role: s.role,
              round_id: roundId,
            };
            oocStore.defer({
              ...context, sim_date: committed.sim_date, order_sim_date: headNode.sim_date, stage: "post_turn", receipt_summary: receipt,
            });
          } catch {
            oocStore.recordFailure({ seat_id: s.id, round_id: roundId, stage: "post_turn" });
          }
          for (const job of oocStore.pending()) {
            if (job.seat_id === s.id && job.campaign_id === seatCtx.campaign_id && job.participant_id === seatCtx.participant_id) {
              await collect(job);
            }
          }
        });
        return oocStore.readAll({ roundId }).map(({ seat_id, stage, feedback_id }) => ({ seat_id, stage, feedback_id }));
      },
    });

    const startingTick = resuming ? Math.min(...runtime.timeline(host).map(node => node.tick)) : world.tick;
    let completedTurns = startingTick;
    if (resuming) {
      await refreshBindings();
      // Replay follows ancestors of the current head, excluding withdrawn paths. Several
      // government nodes may share a tick with a single economic settlement.
      const replay = await gm.call("verify_replay", { branch: "main" }, undefined, engineTimeoutMs);
      const activity = await gm.call("gm_list_activity_rounds", { branch: "main" });
      for (const entry of replay.slice(1)) {
        if (!runtime.chronicle(host, entry.node_hash).archive?.bundle) continue;
        const node = runtime.readArchivedNode(host, "main", entry.node_hash);
        metricTurn = completedTurns = node.snapshot.tick;
        const report = activityReport(activity.find(r => r.turn === completedTurns && r.state === "closed"));
        quarterReports.push(await finishSettlement(node, report, { recover: true }));
      }
      process.stderr.write(`[pilot] resumed existing campaign with ${completedTurns} committed round(s)\n`);
    }

    async function recordAttempts(phase, roundId, attempt, outcomes) {
      if (!outcomes.length) return;
      const rows = outcomes.map(result => JSON.stringify({
        phase, round_id: roundId, seat_id: result.seat, attempt, status: result.status,
        ...(result.decision_status ? { decision_status: result.decision_status } : {}),
        ...(result.skill_uses?.length ? { skill_uses: result.skill_uses } : {}),
        ...(result.failure ? { failure: result.failure } : {}),
      }));
      await appendFile(join(directory, "seat-attempts.jsonl"), rows.join("\n") + "\n", { mode: 0o600 });
      if (phase === "decision") for (const result of outcomes) {
        if (result.failure) runtime.recordSeatAttemptFailure(host, roundId, result.seat, result.failure);
      }
    }

    async function checkPendingDecisions(roundId) {
      const { round } = await gm.call("round_status", { branch: "main" });
      if (!round || round.round_id !== roundId) throw Object.assign(new Error("无法核对本轮正式收单状态"), {
        code: "ERR_STALE_ROUND",
      });
      const pending = round.states.filter(s => s.status === "pending");
      if (!round.frozen && !values["allow-offline-defaults"] && pending.length >= (world.chronology ? 1 : Math.min(2, round.states.length)) && pending.length) {
        await publishTerminalState("pilot_paused");
        throw new Error(`正式收单暂停冻结：${pending.length}/${round.states.length} 席未交单。可在截止前续跑未交单席，或由主持确认按缺省结算。`);
      }
      return round.states.length - pending.length;
    }

    function trialNotes() {
      const head = runtime.worldView(host,"main");
      return personnelNotes(head.snapshot,head.sim_date,runtime.worksPayments(host,"main"));
    }
    const mailRoster = allActivitySeats;
    const originalGoals=new Map(mailRoster.map(s=>[s.id,s.objective]));
    async function runTurn(q) {
      const current=runtime.worldView(host,"main").snapshot.chronology;
      if(current){
        for(const seat of new Set([...mailRoster,...capacitySeats])){
          seat.objective = (originalGoals.get(seat.id) ?? '') + relationBrief(current, seat.country);
        }
      }
      const allocation = await desk.schedule();
      const participating = seat => !regionalIds.has(seat.id) || allocation?.active.includes(seat.id);
      const agentSeats = capacitySeats.filter(participating);
      const allActivitySeats = mailRoster.filter(participating);
      await refreshBindings();
    const activitySummary = await runActivity({ values, resuming, gm, q, allocation, startingTick, allActivitySeats, trialNotes, desk, baseUrl, llmBaseUrl, llmApiKey, llmModel, apiFormat, streamOverride, recordMetric, oocFeedbackPath, mailRoster, workspaceBaseDir, webResearch, recordAttempts });

      if (policy.enabled) {
        await desk.politics(q, {
          runtime: baseUrl, branch: "main", baseUrl: llmBaseUrl, apiKey: llmApiKey,
          model: llmModel, apiFormat, stream: streamOverride, timeoutMs, concurrency,
          memoryPath: join(directory, "agent-memory.sqlite"), workspaceBaseDir, inputProfile, recordMetric,
          maxToolSteps, finishAfterMs: mailTailMs, feedbackFile: values["ooc-feedback"] ? oocFeedbackPath : undefined,
        });
        if (allocation && (await desk.status()).node_hash !== allocation.request.base_node_hash) return false;
        await refreshBindings();
        await desk.drafts(d => d.round_id === null && d.kind === "narrative" && (d.payload.case_notice || d.payload.matter_notice));
      }

      const existingStatus = await gm.call("round_status", { branch: "main" });
      let planRoundId;
      let roundDeadline;
      let roundFrozen = false;
      let dispatchSeats = agentSeats;
      if (existingStatus.round && existingStatus.round.turn === q) {
        planRoundId = existingStatus.round.round_id;
        roundDeadline = Date.parse(existingStatus.round.deadline);
        roundFrozen = Boolean(existingStatus.round.frozen);
        const pendingIds = new Set(existingStatus.round.states.filter(s => s.status === "pending").map(s => s.seat_id));
        dispatchSeats = agentSeats.filter(s => pendingIds.has(s.id));
        process.stderr.write(
          `[pilot] R${q}/${startingTick + rounds}: resuming existing decision round (frozen=${roundFrozen}, pending=${dispatchSeats.length}/${agentSeats.length})\n`,
        );
      } else {
        const existingPlan = await gm.call("gm_get_preparation", { branch: "main" });
        const plan = existingPlan && ["preparing", "locked"].includes(existingPlan.state)
          ? existingPlan : await gm.call("gm_prepare_round", {
          branch: "main",
          seat_ids: agentSeats.map(s => s.id),
        });
        planRoundId = plan.round_id;
        await gm.call("gm_lock_round_base", { round_id: planRoundId });
        const invited = new Set(agentSeats.map(s => s.id));
        await desk.drafts(d => d.round_id === null && invited.has(d.seat_id) && (!policy.enabled ||
          ["invitation", "handover", "government", "correction", "authority"].includes(d.kind)));
        await desk.drafts(d => d.round_id === planRoundId && invited.has(d.seat_id));
        const deadlineIso = new Date(Date.now() + Math.max(timeoutMs * 4, 2_400_000)).toISOString();
        roundDeadline = Date.parse(deadlineIso);
        await gm.call("gm_open_intake", {
          round_id: planRoundId,
          deadline: deadlineIso,
        });
      }

      const plan = { round_id: planRoundId };
      if (values.ga && !policy.enabled && !roundFrozen) runtime.requireIntakeReview(host,'main',planRoundId);
      const assistedRound = values.ga || !!runtime.intakeProgress(host,'main').review;
      let decisionResults = [];
      const diplomacyCounterparties = agentSeats.map(s => ({ seat_id: s.id, country: s.country, role: s.role }));
      if (choose && !roundFrozen && Date.now() >= roundDeadline) {
        throw new Error('收单已截止，尚未完成主持初审，请主持核对原单后处理');
      }
      if (!roundFrozen && Date.now() < roundDeadline) {
        await questions?.revisit(planRoundId);
        const mail = new SeatMailCoordinator({
          host: gm, runtime: baseUrl, branch: "main", baseUrl: llmBaseUrl, apiKey: llmApiKey, model: llmModel, apiFormat,
          stream: streamOverride, timeoutMs, phase: "decision", phaseId: planRoundId, deadline: new Date(roundDeadline).toISOString(),
          finishAfterMs: mailTailMs, consultation: policy.live, inputProfile, recordMetric,
          feedbackFile: values["ooc-feedback"] ? oocFeedbackPath : undefined,
        }, mailRoster);
        decisionResults = await mail.run(async () => {
          const decisionOptions = {
            ...(assistedRound && {assist: async (seat, round, version, signal) => {
              const ga = runtime.grantAssistant(host, 'main', seat, {round_id:round, topic:'decision'});
              await prepareCandidate(ga, version, choose, roundDeadline, signal);
            }}),
            politicalAdjudication: policy.enabled, seatSkill:desk.seatSkill,
            runtime: baseUrl,
            branch: "main",
            baseUrl: llmBaseUrl,
            apiKey: llmApiKey,
            model: llmModel,
            apiFormat,
            ...(streamOverride !== undefined ? { stream: streamOverride } : {}),
            timeoutMs,
            concurrency,
            memoryPath: join(directory, "agent-memory.sqlite"),
            workspaceBaseDir,
            enableTools: true,
            maxToolSteps,
            mail, inputProfile, recordMetric,
            gmManagedCountries,
            diplomacyCounterparties,
            ...(webResearch ? { webResearch } : {}),
            ...(values["ooc-feedback"] ? { oocFeedback: { enabled: true, filePath: oocFeedbackPath, deferUntilSettlement: true } } : {}),
          };
          let results = dispatchSeats.length ? await runDecisionAgents(decisionOptions, dispatchSeats) : [];
          await recordAttempts("decision", planRoundId, 1, results);

          const failedResults = results.filter(r => r.status === "failed" &&
            ["transport_disconnect", "provider_rate_limit", "timeout"].includes(r.failure.category));
          if (failedResults.length > 0 && Date.now() < roundDeadline) {
            const failedSeats = dispatchSeats.filter(s => failedResults.some(f => f.seat === s.id));
            process.stderr.write(
              `[pilot] R${q}/${startingTick + rounds}: retrying ${failedSeats.length} transient decision failure(s): ${failedResults.map(f => `${f.seat}(${f.failure.category})`).join(", ")}\n`,
            );
            const retried = await runDecisionAgents(decisionOptions, failedSeats);
            await recordAttempts("decision", planRoundId, 2, retried);
            const retryBySeat = new Map(retried.map(r => [r.seat, r]));
            results = results.map(r => retryBySeat.get(r.seat) ?? r);
          }
          if (assistedRound && results.some(result=>result.status==='failed')) {
            await publishTerminalState('pilot_paused');
            throw new Error('协商仍有未确认事项。进度已保存，主持可通过 gm_intake_progress 查看异常并续跑。');
          }
          await checkPendingDecisions(planRoundId);
          if (choose) await reviewIntake({gm,roundId:planRoundId,deadline:roundDeadline,seats:agentSeats,choose,
            read: (seat,view) => {
              const token = seatTokens[seat.id];
              if (view==='questions') return runtime.seatQuestions(token,0,planRoundId);
              if (view==='pending') return runtime.seatCarryItems(token);
              const packet=runtime.getBriefing(token);
              if (packet.round_id!==planRoundId) throw new Error('初审简报已失效');
              return packet.views[view] ?? [];
            },
            redispatch: async seats => {
              const revised=await runDecisionAgents(decisionOptions,seats);
              await recordAttempts('decision',planRoundId,3,revised);
              results=results.filter(r=>!seats.some(s=>s.id===r.seat)).concat(revised);
              if (revised.some(r=>r.status!=='submitted')) throw new Error('修订未完成，保留收单窗口');
            },
          });
          return results;
        });
      }
      const submittedCount = await checkPendingDecisions(planRoundId);
      const failedAfterRetryCount = decisionResults.filter(r => r.status === "failed").length;
      process.stderr.write(
        `[pilot] R${q}/${startingTick + rounds}: decision round done (submitted=${submittedCount}/${agentSeats.length}, failed=${failedAfterRetryCount})\n`,
      );

      if(!roundFrozen)policy.interrupt("before-freeze");
    return reviewAndCommit({ choose, roundFrozen, gm, desk, q, seatOperators, llmBaseUrl, llmApiKey, gmModel, gmApiFormat, observeGm, gmStream, unmappedStore, finishSettlement, activitySummary, quarterReports, startingTick, gmManagedCountries });
    }

    for (let q = completedTurns + 1; q <= startingTick + rounds;) {
      metricTurn = q;
      const before = runtime.roundStatus(host, "main");
      if (before.tick >= q) {
        // The host may have published through the workbench while the runner waited.
        const chain = await gm.call("verify_replay", { branch: "main" }, undefined, engineTimeoutMs);
        const row = chain.find(n => runtime.chronicle(host, n.node_hash).archive?.bundle?.turn === q);
        if (!row) throw new Error("当前分支缺少经济结算归档");
        const node = runtime.readArchivedNode(host, "main", row.node_hash);
        const activity = await gm.call("gm_list_activity_rounds", { branch: "main" });
        quarterReports.push(await finishSettlement(node, activityReport(activity.find(a => a.turn === q)), { recover: true }));
        q++;
        continue;
      }
      try {
        if (await runTurn(q)) q++;
      } catch (error) {
        if (!policy.live || !["ERR_STALE_ROUND", "ERR_STALE_DRAFT", "ERR_WORKFLOW", "ERR_AUTHENTICATION"].includes(error.code) ||
            runtime.roundStatus(host, "main").node_hash === before.node_hash) throw error;
        process.stderr.write(`[pilot] R${q} 主持已发布新节点，重新核对任期、投递和收单基点。\n`);
      }
    }

    await publishReport({ values, runtime, host, quarterReports, studio, mockLlm, imported, startingTick, stored, openingHash, selectedCountries, strict, identities, gmManagedCountries, allActivitySeats, regionalSeats, agentSeats, politicalAgentSeats, unmappedStore, oocStore, publishTerminalState, baseUrl });

    if (values.serve) {
      process.stderr.write(`[pilot] completed ${rounds} rounds; serving runtime on ${baseUrl}/mcp\n`);
      await new Promise(resolveServe => {
        const stop = () => resolveServe();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    }
  } catch (error) {
    if (error.code === "PILOT_PAUSED") await publishTerminalState("pilot_paused");
    throw error;
  } finally {
    await questions?.stop();
    await gm.close();
    await close();
    agentContext.close();
    runtime.close();
    webResearch?.close();
    if (mockServer) await new Promise(resolveClose => mockServer.close(resolveClose));
  }
}

await main();
