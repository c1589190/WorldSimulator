import type { createSession } from "./session.js";
import { consultation, consultationPrompt, consultationTools } from './consultation.js';
import { decisionLoop } from "./tool-loop.js";
import { type DecisionAgentSeat, type DecisionAgentResult, type PoliticalOutcomeSummary } from "./contracts.js";
import { RuntimeMcpClient } from "@worldsim/runtime/seat-client";
import { type ModelUsage, type PoliticalPlan, type DecisionMemoryNote } from "../memory.js";
import { type SeatAttemptFailure, type SeatMessage, type DecisionModelSource, type RoundStatus, type BriefingPacket, type FormalOffer, type DecisionSubmission } from "@worldsim/runtime";
import { type SeatMailCoordinator, sharedDecisionGuide } from "../seat-mail.js";
import { seatRequest, observeSeatModel } from "../seat-metrics.js";
import { legacySystemPrompt,legacyToolPrompt,invalidLetterReference, type SeatContext, version, politicalPrompt, politicalReply, type Intent, systemPrompt, type ChatMessage, intentGuide, parseIntent, correctionHint, toolEnabledSystemPrompt } from "./intent.js";
import { AgentError, type LlmMessage, type LlmCallResult, callModel, buildPromptCacheKey, stripJsonFence, resolveSeatCredentials, identifier } from "../llm-client.js";
import { seatProcedure } from "../project-skills.js";
import { AgentToolkit } from "../tools.js";
import { type ModelHistory, decisionBriefing, compactToolHistory } from "../model-context.js";
import { summarizeWorkspace } from "../workspace.js";
import { collectOocFeedback } from "../ooc-feedback.js";
import { createHash } from "node:crypto";
import { describeAttemptFailure } from "../attempt-failure.js";

async function runSeat(session: ReturnType<typeof createSession>, seat: DecisionAgentSeat): Promise<DecisionAgentResult> {
    const { options, seats, runtime, resolvedCreds, inputProfile, toolsEnabled, maxToolSteps, memory, getWorkspaceManager, getOocStore } = session;
    const attemptStarted = performance.now();
    const creds = resolvedCreds.get(seat.id)!;
    const client = new RuntimeMcpClient(runtime, seat.token, "worldsim-decision-seat");
    const usage: ModelUsage[] = [];
    let failureStage: SeatAttemptFailure["stage"] = "setup";
    let key: string | undefined;
    let activeRound: string | undefined;
    const attemptOrigin = () => options.politicalAgendaId
      ? { seat: seat.id, phase: "political" as const, phase_id: options.politicalAgendaId }
      : { seat: seat.id, phase: "decision" as const, phase_id: activeRound };
    let reportFeedback: ReturnType<SeatMailCoordinator["reporter"]>;
    try {
      let deadlineMs = Date.now() + options.timeoutMs;
      const timeout = AbortSignal.timeout(options.timeoutMs);
      let signal = timeout;
      await client.connect(signal);
      const call = <T>(name: string, body: Record<string, unknown> = {}) => seatRequest<T>(client, name, body, signal, options.recordMetric,
        attemptOrigin());
      const identity = await call<SeatContext>("seat_context");
      if (identity.seat_id !== seat.id || identity.branch !== options.branch || identity.operator_type === "human") {
        throw new AgentError("席位凭证与模型配置不符");
      }
      reportFeedback = options.mail?.reporter(seat, identity, "decision");
      key = version([identity.campaign_id, identity.participant_id]);
      if (identity.memory_owner_id) memory.associateOwner(key, version([identity.campaign_id, identity.memory_owner_id]));

      const manager = getWorkspaceManager(identity.campaign_id);
      const seatWorkspace = manager?.seat(seat.id, options.politicalAdjudication ? identity.participant_id : undefined);
      if (seatWorkspace) {
        seatWorkspace.syncCharter({
          seat_id: seat.id,
          role: seat.role,
          objective: seat.objective,
          country: seat.country,
          office: seat.office,
        });
        if (options.mail) seatWorkspace.syncSharedGuide(sharedDecisionGuide);
      }

      const incoming = await call<SeatMessage[]>("seat_list_messages", { after: memory.cursor(key) });
      memory.receive(key, incoming);
      for (const item of incoming) {
        if (seatWorkspace) seatWorkspace.syncInboxMessage(item);
        await call("seat_mark_message_read", { message_id: item.message_id });
      }

      let politicalOutcome: PoliticalOutcomeSummary | undefined;
      const agendaId = options.politicalAgendaId;
      if (identity.political_actor_id && (agendaId || !options.politicalAdjudication)) {
        const tasks = await call<{ message: SeatMessage; submissions: { record: { grant: string } }[] }[]>("seat_political_inbox");
        const drafts: PoliticalPlan[] = [];
        const skillUses: NonNullable<DecisionModelSource["skill_uses"]>[number][] = [];
        let submitted = 0;
        for (const { message, submissions } of tasks) {
          const docket = message.payload.political!;
          if (agendaId && docket.id !== agendaId) continue;
          for (const grant of docket.grants) {
            const scope = version([key, grant.id, grant.target]);
            const planKey = version(options.politicalAdjudication
              ? [key, docket.id, docket.fingerprint, grant.id, ...(options.mail ? [message.message_id] : [])] : [docket.fingerprint, grant.id]);
            let plan = memory.politicalPlan(scope, planKey);
            if (plan?.complete) continue;
            // 本地计划可续交剩余动作。只有服务端已收原单时，不另请模型改写同一委托。
            if (agendaId && !plan && submissions.some(row => row.record.grant === grant.id)) continue;
            if (!plan) {
              const targetSeats = docket.seats.filter(s => grant.target.kind === "caucus" ? s.caucus === grant.target.id :
                grant.target.kind === "seat" && s.seat === grant.target.id);
              const procedure = options.politicalAdjudication ? seatProcedure(seat, "political", options.seatSkill) : undefined;
              failureStage = "model";
              const mail = agendaId && !options.dryRun ? options.mail : undefined;
              const tools = mail ? new AgentToolkit({ branch: options.branch, seatId: seat.id, mode: "political",
                answerDeadlineMs: Math.min(mail.deadline, deadlineMs - Math.min(30000, options.timeoutMs / 2)),
                roundId: mail.phaseId, mailEnabled: true, dryRun: false, callMcp: call }) : undefined;
              const prompt = mail ? politicalPrompt + "\n" + sharedDecisionGuide +
                "\n签署前可先联络或调查。此阶段 world_ask_gm 后会短暂等候主持，未获回音可自行决定。最终只返回政治行动 JSON。" : politicalPrompt;
              const conversation: LlmMessage[] = [
                { role: "system", content: procedure?.prompt(prompt) ?? prompt },
                { role: "user", content: JSON.stringify({ current_person:identity.current_person,role: seat.role, objective: seat.objective, charter: procedure?.charter,
                  prior: memory.politicalStrategy(scope), docket: { ...docket, grants: [grant], seats: targetSeats }, note: message.payload.note }) },
              ];
              const limit = tools ? maxToolSteps : 0;
              let reply: LlmCallResult;
              let parsed: ReturnType<typeof politicalReply.safeParse>;
              let repairing = false;
              const format = '只返回 {"actions":[{"grant":"' + grant.id +
                '","input":{"kind":"允许的动作"}}]}。动作仅限 ' + grant.permissions.join("、") +
                '。propose 和 amend 必须在 input 内加 text，sign 的 input 只有 kind。可交空 actions。不要附加其他字段。';
              for (let step = 0; ; step++) {
                const allow = !repairing && step < limit;
                if (tools && !allow && !repairing) conversation.push({ role: "user", content: format });
                let inbox: Awaited<ReturnType<SeatMailCoordinator["modelInbox"]>> | undefined;
                reply = await callModel({
                  baseUrl: creds.baseUrl, apiKey: creds.apiKey, signal, task: "decision",
                  observeInput: procedure?.observeInput,
                  observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "political", phase_id: docket.id }, step),
                  deadlineMs: Math.min(deadlineMs, mail?.deadline ?? deadlineMs),
                  beforeSend: async () => {
                    inbox = await mail?.modelInbox(seat.id, conversation, call);
                    return inbox?.messages ?? conversation;
                  },
                  request: {
                    model: creds.model, messages: conversation, jsonObject: !allow,
                    ...(allow ? { tools: tools!.definitions(), toolChoice: "auto" } : {}),
                    apiFormat: creds.apiFormat, stream: creds.stream, store: creds.store,
                    promptCacheKey: creds.promptCacheKey ?? buildPromptCacheKey(["ws-pol", key, creds.model]),
                  },
                });
                if (reply.content?.trim() || reply.tool_calls?.length) await inbox?.confirm();
                usage.push(reply.usage);
                memory.recordUsage(key, planKey, seat.id, creds.model, reply.request_id ?? reply.id, reply.usage);
                if (!reply.tool_calls?.length) {
                  let data: unknown;
                  try { data = JSON.parse(stripJsonFence(reply.content ?? "")); } catch { /* 进入同一次纠错 */ }
                  parsed = politicalReply.safeParse(data);
                  if (parsed.success && parsed.data.actions.every(action =>
                    action.grant === grant.id && grant.permissions.includes(action.input.kind))) break;
                  if (!mail || repairing) throw new AgentError("模型的政治行动与当前委托不符", "schema_invalid");
                  repairing = true;
                  const issues = parsed.success ? "委托或动作越权" :
                    parsed.error.issues.map(i => i.path.join(".") + " " + i.message).join("，").slice(0, 500);
                  if (reply.content) conversation.push({ role: "assistant", content: reply.content });
                  conversation.push({ role: "user", content: "原单尚未受理。请保留原意，仅修正格式。" + issues + "。" + format });
                  continue;
                }
                if (!allow || !tools || !mail) throw new AgentError("政治议事工具步骤已用完", "schema_invalid");
                conversation.push({ role: "assistant", content: reply.content, tool_calls: reply.tool_calls });
                const questions: string[] = [];
                for (const tc of reply.tool_calls) {
                  const outcome = await tools.execute(tc.function.name, tc.function.arguments, signal);
                  conversation.push({ role: "tool", tool_call_id: tc.id, content: outcome.output });
                  if (tc.function.name === "world_ask_gm" && outcome.ok) {
                    const result = JSON.parse(outcome.output).result;
                    if (result?.question_id && !result.wait_finished && !result.answers?.length) questions.push(result.question_id);
                  }
                }
                const until = Math.min(Date.now() + 45000, mail.deadline, deadlineMs - Math.min(30000, options.timeoutMs / 2));
                for (const question_id of questions) {
                  const timeout_ms = Math.floor(until - Date.now());
                  if (timeout_ms > 0) await call("seat_wait_gm", { phase_id: mail.phaseId, question_id, timeout_ms });
                }
              }
              const candidate = procedure ? { ...parsed.data, model_source: {
                requested_model: creds.model, message_ids: [message.message_id],
                ...(reply.request_id ? { request_id: reply.request_id } : {}),
                ...procedure.evidence(reply.request_id),
              } } : parsed.data;
              plan = options.dryRun ? candidate : memory.savePoliticalPlan(scope, planKey, candidate);
            }
            if (plan.model_source?.skill_uses) skillUses.push(...plan.model_source.skill_uses);
            if (options.dryRun) { drafts.push(plan); continue; }
            for (const [index, action] of plan.actions.entries()) {
              failureStage = "submit";
              await call("seat_submit_political", { message_id: message.message_id, request_id: version([planKey, index]),
                ...(plan.model_source ? { model_source: plan.model_source } : {}), ...action });
              submitted++;
            }
            memory.completePoliticalPlan(scope, planKey);
          }
        }
        if (agendaId) return { seat: seat.id, status: "political", submitted, drafts,
          ...(usage.length ? { model_usage: usage } : {}), ...(skillUses.length ? { skill_uses: skillUses } : {}) };
        politicalOutcome = { submitted, drafts };
      }
      if (agendaId) return { seat: seat.id, status: "skipped", reason: "closed" };

      for (const pending of memory.unsettled(key)) {
        const accepted = await call<{ submission_id: string; content_hash: string } | null>("seat_get_submission",
          { round_id: pending.round_id! });
        if (accepted?.submission_id === pending.submission_id) memory.confirm(key, pending.round_id!, accepted.content_hash);
      }

      const { round } = await call<RoundStatus>("round_status", { branch: options.branch });
      const canJoinEconomicRound = Boolean(
        round?.round_id &&
        !round.frozen &&
        Date.parse(round.deadline) > Date.now() &&
        round.states.length === 1 &&
        round.states[0]?.seat_id === seat.id &&
        round.states[0].status === "pending",
      );

      if (politicalOutcome && !canJoinEconomicRound) {
        return {
          seat: seat.id,
          status: "political",
          submitted: politicalOutcome.submitted,
          drafts: politicalOutcome.drafts,
          ...(usage.length ? { model_usage: usage } : {}),
        };
      }

      if (!round?.round_id) return { seat: seat.id, status: "skipped", reason: "closed" };
      activeRound = round.round_id;
      let staged = memory.prepared(key, activeRound);
      if (round.frozen || Date.parse(round.deadline) <= Date.now()) {
        return { seat: seat.id, status: "skipped", reason: "closed" };
      }
      if (round.states.length !== 1 || round.states[0]?.seat_id !== seat.id) throw new AgentError("席位凭证与配置不符");
      if (round.states[0].status !== "pending") return { seat: seat.id, status: "skipped", reason: "submitted" };

      const returned = (await call<{ decision: DecisionSubmission; reason: string; content_hash: string }[]>(
        "seat_returned_submissions", { round_id: activeRound })).at(-1);
      const saveDraft = async (text: string, step: number) => {
        if (options.dryRun) return;
        await call('seat_ask_ga', { round_id: activeRound, topic: 'decision',
          request_id: version([activeRound, returned?.content_hash ?? null, step, text]), text });
      };
      const checkReferences=async (items:Intent['items'])=>{
        const refs=items.flatMap((item,i)=>(item.references ?? []).map((ref,j)=>({ref,path:`orders[${i}].references[${j}]`})));
        if (!refs.length) return;
        const {invalid}=await call<{invalid:number[]}>('seat_check_references',{round_id:activeRound,refs:refs.map(r=>r.ref)});
        if (invalid.length) return `以下引用无法核实：${invalid.slice(0,10).map(i=>refs[i]?.path).join('、')}。只引用本人实际收发的信件编号、实收材料编号或待办 reference。引用可选。请本人核对并重新返回完整 orders，不要重复发信。`;
      };
      const referenceIssue=staged && await checkReferences(staged.items);
      const invalidDraft = referenceIssue || staged?.items.some(invalidLetterReference) ? staged : undefined;
      if (staged && (invalidDraft || staged.submission_id === returned?.decision.submission_id)) {
        if (!options.dryRun) memory.clearReturned(key, activeRound, staged.submission_id);
        staged = undefined;
      }
      const messages = memory.messages(key);
      const action = [...messages].reverse().find(item => item.kind === "briefing" && item.round_id === activeRound);
      const briefing = action ? await call<BriefingPacket>("seat_get_briefing") : undefined;
      if (!action || !briefing || briefing.round_id !== activeRound || briefing.base_node_hash !== round.base_node_hash) {
        throw new AgentError("席位简报与当前收单锚点不符");
      }

      if (seatWorkspace) {
        seatWorkspace.snapshotBranchState(briefing.base_node_hash);
      }

      deadlineMs = Math.min(deadlineMs, Date.parse(round.deadline));
      signal = AbortSignal.any([
        timeout,
        AbortSignal.timeout(Math.min(2_147_483_647, Math.max(0, Date.parse(round.deadline) - Date.now()))),
      ]);
      const offers = await call<FormalOffer[]>("seat_list_offers");
      const archive = memory.prior(key);
      const prior = inputProfile === "compact" && toolsEnabled ? archive.slice(-3).map(row => ({
        ...row, rationale: row.rationale?.slice(0, 480),
        choices: row.choices.map(item => ({ item_id: item.item_id, raw_order: item.raw_order.slice(0, 260),
          effective_month: item.effective_month })),
      })) : archive;
      const standing = memory.standing(key);
      const information = await call<ModelHistory>("seat_model_history", {
        reference: toolsEnabled && inputProfile === "reference", include_facts: !toolsEnabled,
      });
      const workspaceSummary = seatWorkspace ? summarizeWorkspace(seatWorkspace) : undefined;
      const memoryVersion = version({ prior, standing, information, ...(workspaceSummary ? { workspace: workspaceSummary.files } : {}) });
      const procedure = options.politicalAdjudication ? seatProcedure(seat, "decision", options.seatSkill) : undefined;
      const profile = JSON.stringify({
        current_person: identity.current_person,
        role: seat.role,
        objective: seat.objective,
        charter: procedure?.charter,
        ...(seat.country ? { country: seat.country } : {}),
        ...(seat.office ? { office: seat.office } : {}),
      });
      const allowedViews = [
        ...Object.keys(briefing.views),
        ...(briefing.intel.length > 0 ? ["intel"] : []),
        ...(briefing.map ? ["map"] : []),
      ];
      const viewEntityIds = Object.fromEntries(
        Object.entries(briefing.views).map(([viewName, rows]) => [
          viewName,
          (rows ?? [])
            .map(entry => (entry && typeof entry === "object" && "id" in entry ? String((entry as { id: unknown }).id) : ""))
            .filter(Boolean)
            .slice(0, 80),
        ]),
      );
      const diplomacyCounterparties = (options.diplomacyCounterparties ?? seats.map(other => ({
        seat_id: other.id,
        ...(other.country ? { country: other.country } : {}),
        ...(other.role ? { role: other.role } : {}),
      }))).filter(other => other.seat_id !== seat.id);
      const tariffMandates = (briefing.views.mandates ?? [])
        .flatMap(entry => {
          const val = entry?.value && typeof entry.value === "object"
            ? (entry.value as Record<string, unknown>)
            : (entry as unknown as Record<string, unknown>);
          if (val?.action !== "set_tariff") return [];
          const targetRef = typeof val.target === "string"
            ? val.target
            : (typeof val.target_ref === "string" ? val.target_ref : "");
          const [fromZone, toZone] = targetRef.split("->");
          const dstCountry = toZone ? toZone.split("-")[0] : (seat.country ?? "");
          return [{
            mandate_id: typeof val.id === "string" ? val.id : entry.id,
            target_ref: targetRef,
            direction: fromZone && toZone
              ? `${dstCountry} import tariff on goods entering from ${fromZone} to ${toZone} (supports ad_valorem_rate e.g. 0.05 = 5%, optional goods map, or unit_tariff)`
              : `Import tariff on corridor ${targetRef} (supports ad_valorem_rate e.g. 0.05 = 5%, optional goods map, or unit_tariff)`,
          }];
        });
      const scopeGuide = {
        allowed_views: allowedViews,
        ...(inputProfile === "reference" ? { view_entity_ids: viewEntityIds } : {}),
        diplomacy_counterparties: diplomacyCounterparties,
        ...(tariffMandates.length > 0 ? { tariff_mandates: tariffMandates } : {}),
        units_meta: {
          policy_rate_basis: "monthly_decimal (0.005 ≈ 6% APR, max 0.25)",
          satisfaction_scale: "0..1",
          fx_direction: "USD_per_local",
        },
        ...(options.gmManagedCountries?.length ? { gm_managed_countries: options.gmManagedCountries } : {}),
      };
      const contextObj: Record<string, unknown> = {
        ...(invalidDraft && { rejected_draft: { items: invalidDraft.items, reason: referenceIssue ?? '已寄信件请单独列项，只填 item_id、raw_order 与 sent_letter_id。本人重填整单，请勿重复发信。' } }),
        ...(returned && { returned_for_clarification: { reason: returned.reason, previous_items: returned.decision.items,
          instruction: "请本人核对退回原因，重新提交完整决定。保留原意，可修订或明确弃权。" } }),
        prior,
        information: [...information.messages, ...information.receipts.map(({ message_id, ...receipt }) => ({ message_id, receipt }))],
        carry_items: information.carry,
        standing,
        briefing: decisionBriefing({ ...briefing, deadline: round.deadline }, inputProfile, toolsEnabled),
        offers,
        scope_guide: scopeGuide,
        ...(workspaceSummary ? { workspace: workspaceSummary } : {}),
      };
      const context = JSON.stringify(contextObj);

      const maybeCollectOoc = async (
        decision: DecisionSubmission,
        toolErrors?: readonly { readonly tool: string; readonly error: string }[],
      ): Promise<{ readonly feedbackId?: string; readonly feedbackError?: string }> => {
        const oocStore = getOocStore(manager);
        if (!oocStore || !options.oocFeedback?.enabled) return {};
        const feedbackContext = {
          campaign_id: identity.campaign_id,
          participant_id: identity.participant_id,
          seat_id: seat.id,
          country: seat.country,
          role: seat.role,
          round_id: activeRound!,
          sim_date: briefing.sim_date,
          stage: "post_decision" as const,
          decision,
          tool_errors: toolErrors,
        };
        try {
          if (options.oocFeedback.deferUntilSettlement && !options.dryRun) {
            oocStore.defer(feedbackContext);
            return {};
          }
          const feedback = resolveSeatCredentials({ id: seat.id, ...options.oocFeedback }, creds);
          const oocRes = await collectOocFeedback({
            observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "feedback", phase_id: activeRound }, 0),
            baseUrl: feedback.baseUrl,
            apiKey: feedback.apiKey,
            model: feedback.model,
            apiFormat: feedback.apiFormat,
            stream: feedback.stream,
            llmStore: feedback.store,
            promptCacheKey: buildPromptCacheKey(["ws-ooc", "post_decision", feedback.model]),
            timeoutMs: Math.min(options.timeoutMs, 180_000),
            signal,
            store: oocStore,
            context: feedbackContext,
          });
          usage.push(oocRes.usage);
          return { feedbackId: oocRes.record.feedback_id };
        } catch (err) {
          return {
            feedbackError: err instanceof Error ? err.message.slice(0, 200) : "OOC 反馈采集失败",
          };
        }
      };

      const submit = async (
        decision: DecisionSubmission,
        toolCallsCount?: number,
        toolErrors?: readonly { readonly tool: string; readonly error: string }[],
        confirmedHash?: string,
      ): Promise<DecisionAgentResult> => {
        failureStage = "submit";
        const content_hash = confirmedHash ?? (await call<{ content_hash: string }>("seat_submit_decision", { decision })).content_hash;
        memory.confirm(key!, activeRound!, content_hash);
        options.mail?.releaseSeat(seat.id);
        const ooc = await maybeCollectOoc(decision, toolErrors);
        return {
          seat: seat.id,
          status: "submitted",
          turn: decision.turn,
          decision_status: decision.submission_status,
          content_hash,
          model_source: decision.model_source!,
          ...(decision.model_source?.skill_uses ? { skill_uses: decision.model_source.skill_uses } : {}),
          ...(politicalOutcome ? { political: politicalOutcome } : {}),
          ...(toolCallsCount !== undefined ? { tool_calls: toolCallsCount } : {}),
          ...(ooc.feedbackId !== undefined ? { ooc_feedback_id: ooc.feedbackId } : {}),
          ...(ooc.feedbackError !== undefined ? { ooc_feedback_error: ooc.feedbackError } : {}),
          ...(usage.length ? { model_usage: usage } : {}),
        };
      };

      if (staged && !options.dryRun) return await submit(staged);

      const finalizeIntent = async (
        intent: Intent & { memory?: DecisionMemoryNote | undefined; case_id?: string | undefined },
        promptHash: string,
        reported: unknown,
        requestIdentifier: string | undefined,
        toolCallsCount?: number,
        toolErrors?: readonly { readonly tool: string; readonly error: string }[],
        confirmation?: {round_id:string; topic:string; version:string; choice:number},
      ): Promise<DecisionAgentResult> => {
        const model_source: DecisionModelSource = {
          requested_model: creds.model,
          message_ids: [...new Set([action.message_id, ...information.messages.map(item => item.delivery_message_id),
            ...information.receipts.map(item => item.delivery_message_id)])],
          memory_version: memoryVersion,
          ...(procedure?.evidence(requestIdentifier) ?? { prompt_version: promptHash }),
          ...(typeof reported === "string" && identifier.test(reported) ? { reported_model: reported } : {}),
          ...(requestIdentifier === undefined ? {} : { request_id: requestIdentifier }),
        };
        const submission_id = "agent/" + createHash("sha256").update(JSON.stringify([briefing.briefing_id, seat.id, ...(returned ? [returned.content_hash] : [])])).digest("hex");
        const { memory: notesData, case_id, ...order } = intent;
        const decision: DecisionSubmission = {
          ...order,
          round_id: activeRound!,
          model_source,
          submission_id,
          seat_id: seat.id,
          branch: briefing.branch,
          turn: briefing.turn,
          base_node_hash: briefing.base_node_hash,
          ...(briefing.political_identity ? { political_identity: { ...briefing.political_identity, ...(case_id ? { case_id } : {}) } } : {}),
        };
        if (options.dryRun) {
          const ooc = await maybeCollectOoc(decision, toolErrors);
          return {
            seat: seat.id,
            status: "draft",
            decision,
            ...(model_source.skill_uses ? { skill_uses: model_source.skill_uses } : {}),
            ...(politicalOutcome ? { political: politicalOutcome } : {}),
            ...(toolCallsCount !== undefined ? { tool_calls: toolCallsCount } : {}),
            ...(ooc.feedbackId !== undefined ? { ooc_feedback_id: ooc.feedbackId } : {}),
            ...(ooc.feedbackError !== undefined ? { ooc_feedback_error: ooc.feedbackError } : {}),
            model_usage: usage,
          };
        }
        if (confirmation) {
          failureStage = 'submit';
          const receipt = await call<{content_hash:string;submission_id:string}>('seat_confirm_ga',{...confirmation,model_source});
          const saved = memory.prepare(key!,activeRound!,{...decision,submission_id:receipt.submission_id},notesData);
          return await submit(saved,toolCallsCount,toolErrors,receipt.content_hash);
        }
        return await submit(memory.prepare(key!, activeRound!, decision, notesData), toolCallsCount, toolErrors);
      };

      if (!toolsEnabled) {
        const basePrompt = procedure ? legacySystemPrompt : systemPrompt;
        const promptHash = version([basePrompt, "decision-context-v4", inputProfile, "no-tools"]);
        const conversation: ChatMessage[] = [
          { role: "system", content: procedure?.prompt(basePrompt + "\n" + intentGuide) ?? basePrompt },
          { role: "user", content: profile },
          { role: "user", content: context },
        ];
        for (const retry of [false, true]) {

          let inbox: Awaited<ReturnType<SeatMailCoordinator["modelInbox"]>> | undefined;
          failureStage = "model";
          const response = await callModel({
            baseUrl: creds.baseUrl,
            apiKey: creds.apiKey,
            signal,
            beforeSend: options.mail ? async () => {
              inbox = await options.mail?.modelInbox(seat.id, conversation, call);
              return inbox?.messages ?? conversation;
            } : undefined,
            task: "decision",
            observeInput: procedure?.observeInput,
            observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "decision", phase_id: activeRound }, Number(retry)),
            deadlineMs,
            request: {
              model: creds.model,
              messages: conversation,
              apiFormat: creds.apiFormat,
              stream: creds.stream,
              store: creds.store,
              promptCacheKey: creds.promptCacheKey ?? buildPromptCacheKey(["ws-dec", key, creds.model, inputProfile]),
            },
          });
          if (response.content?.trim() || response.tool_calls?.length) await inbox?.confirm();
          const measured = response.usage;
          usage.push(measured);
          const reported = response.model;
          const requestIdentifier = response.request_id;
          memory.recordUsage(key, activeRound, seat.id, creds.model, requestIdentifier, measured);
          if (response.content?.trim()) await saveDraft(response.content, Number(retry));
          const intent = parseIntent(response.content);
          if (!intent || (intent.case_id && !Object.hasOwn(briefing.government?.government.cases ?? {}, intent.case_id))) {
            if (!retry) {
              if (response.content?.trim()) conversation.push({ role: "assistant", content: response.content });
              conversation.push({ role: "user", content: correctionHint(response.content) });
            }
            continue;
          }
          return await finalizeIntent(intent, promptHash, reported, requestIdentifier);
        }
        throw new AgentError("模型回复两次未通过决策单校验", "schema_invalid");
      }

      const toolkit = new AgentToolkit({
        answerDeadlineMs: deadlineMs - Math.min(30000, options.timeoutMs / 2),
        branch: options.branch,
        seatId: seat.id,
        roundId: activeRound,
        simDate: briefing.sim_date,
        dryRun: Boolean(options.dryRun),
        callMcp: call,
        mailEnabled: Boolean(options.mail),
        reportFeedback,
        workspace: seatWorkspace,
        webResearch: options.webResearch,
        scopedHints: {
          allowedViews,
          viewEntityIds,
          counterpartySeatIds: diplomacyCounterparties.map(p => p.seat_id),
          gmManagedCountries: options.gmManagedCountries,
        },
      });
      const ga = options.assist && !options.dryRun ? consultation(seat.id, activeRound, call, options.assist, signal) : undefined;
      const basePrompt = ga ? consultationPrompt : procedure ? legacyToolPrompt : toolEnabledSystemPrompt;
      const prompt = options.mail ? basePrompt + "\n请阅读共用手册 01-shared-guide.md。\n" + sharedDecisionGuide : basePrompt;
      const promptHash = version([prompt, "decision-context-v4", inputProfile, "tools"]);
      const conversation: ChatMessage[] = [
        { role: "system", content: procedure?.prompt(ga ? prompt : prompt + "\n" + intentGuide) ?? prompt },
        { role: "user", content: profile },
        { role: "user", content: context },
      ];
      const cacheKey = creds.promptCacheKey ?? buildPromptCacheKey(["ws-dec", key, creds.model, inputProfile]);
      const outcome = await decisionLoop({
        ga, messages: conversation, toolkit, signal, maxSteps: maxToolSteps, feedback: reportFeedback, checkReferences, saveDraft,
        allowedCase: id => Object.hasOwn(briefing.government?.government.cases ?? {}, id),
        request: async (step, allowToolsNow, consultationOnly) => {
        if (!consultationOnly) await toolkit.refreshCapabilities(call);
        failureStage = "model";
        let inbox: Awaited<ReturnType<SeatMailCoordinator["modelInbox"]>> | undefined;
        const beforeSend = async () => {
          inbox = await options.mail?.modelInbox(seat.id, conversation, call);
          const messages = inbox?.messages ?? conversation;
          return inputProfile === "compact" ? compactToolHistory(messages) : messages;
        };
        const response = await callModel({
          baseUrl: creds.baseUrl,
          apiKey: creds.apiKey,
          signal,
          beforeSend,
          task: "decision",
          observeInput: procedure?.observeInput,
          observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "decision", phase_id: activeRound }, step),
          deadlineMs,
          request: {
            model: creds.model,
            messages: conversation,
            tools: consultationOnly ? consultationTools : ga ? [...toolkit.definitions(), ...consultationTools] : toolkit.definitions(),
            toolChoice: allowToolsNow ? "auto" : "none",
            apiFormat: creds.apiFormat,
            stream: creds.stream,
            store: creds.store,
            promptCacheKey: cacheKey,
          },
        });
        if (response.content?.trim() || response.tool_calls?.length) await inbox?.confirm();
        usage.push(response.usage);
        memory.recordUsage(key!, activeRound!, seat.id, creds.model, response.request_id, response.usage);
        return response;
        },
      });
      return await finalizeIntent(outcome.intent, promptHash, outcome.response.model,
        outcome.response.request_id, outcome.count, toolkit.errors(), outcome.confirmation);
    } catch (error) {
      const { reason, ...failure } = describeAttemptFailure(error, failureStage);
      if (key) memory.fail(key, activeRound, reason);
      reportFeedback?.("runner-failure", { category: "tool_or_ux_friction", severity: "major", title: "决策流程中断", detail: reason });
      return { seat: seat.id, status: "failed", reason, failure, ...(usage.length ? { model_usage: usage } : {}) };
    } finally {
      await client.close().catch(() => {});
      options.recordMetric?.({ kind: "seat_attempt", ...attemptOrigin(),
        duration_ms: Math.round(performance.now() - attemptStarted) });
    }
  }

export { runSeat };
