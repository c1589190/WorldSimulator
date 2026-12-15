import { policy, rounds, timeoutMs, mailTailMs, inputProfile, concurrency, directory, activityMaxToolSteps } from "./config.mjs";
import { activityReport } from "../pilot-settlement.mjs";
import { SeatMailCoordinator, runActivityRound } from "@worldsim/decision-agent";
import { join } from "node:path";
import { appendFile } from "node:fs/promises";

async function runActivity({ values, resuming, gm, q, allocation, startingTick, allActivitySeats, trialNotes, desk, baseUrl, llmBaseUrl, llmApiKey, llmModel, apiFormat, streamOverride, recordMetric, oocFeedbackPath, mailRoster, workspaceBaseDir, webResearch, recordAttempts }) {
      let activitySummary;
      if (values["activity-round"]) {
        const existingActRounds = resuming || policy.enabled ? await gm.call("gm_list_activity_rounds", { branch: "main" }) : [];
        const sameTurn = r => r.turn === q && (!allocation || r.base_node_hash === allocation.request.base_node_hash);
        // 按最新轮次继续。主持可能在空轮关闭后、正式交单前重开活动。
        const latestActivity=existingActRounds.find(r=>sameTurn(r) && r.state!=="void");
        const existingClosed = latestActivity?.state==="closed" ? latestActivity : undefined;
        if (existingClosed) {
          activitySummary = activityReport(existingClosed);
          process.stderr.write(
            `[pilot] R${q}/${startingTick + rounds}: resuming past already-closed activity round (${activitySummary.active_seats}/${activitySummary.participants})\n`,
          );
        } else {
          process.stderr.write(`[pilot] R${q}/${startingTick + rounds}: activity round starting (${allActivitySeats.length} seats)\n`);
          const actRound = existingActRounds.find(r => sameTurn(r) && r.state === "open") ?? await gm.call("gm_open_activity_round", {
            branch: "main",
            seat_ids: allActivitySeats.map(s => s.id),
            deadline: new Date(Date.now() + Math.max(timeoutMs * 4, 2_400_000)).toISOString(),
            auto_deliver: !policy.live,
            ...(policy.personnel && { notes: trialNotes() }),
          });
          if (policy.live) await desk.drafts(d => d.round_id === actRound.activity_round_id && d.kind === "activity");
          if (Date.now() < Date.parse(actRound.deadline)) {
            const activityMail = new SeatMailCoordinator({
              host: gm, runtime: baseUrl, branch: "main", baseUrl: llmBaseUrl, apiKey: llmApiKey, model: llmModel, apiFormat,
              stream: streamOverride, timeoutMs, phase: "activity", phaseId: actRound.activity_round_id, deadline: actRound.deadline,
              finishAfterMs: mailTailMs, consultation: policy.live, inputProfile, recordMetric,
              feedbackFile: values["ooc-feedback"] ? oocFeedbackPath : undefined,
            }, mailRoster);
            await activityMail.run(async () => {
              const activityOptions = {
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
                maxToolSteps: activityMaxToolSteps,
                mail: activityMail, inputProfile, recordMetric,
                ...(webResearch ? { webResearch } : {}),
              };
              const participants = allActivitySeats.filter(s => !actRound.submitted_seats.includes(s.id));
              const activityResults = await runActivityRound(activityOptions, participants);
              await recordAttempts("activity", actRound.activity_round_id, 1, activityResults);
              if (policy.live && Date.now() < Date.parse(actRound.deadline)) {
                const missing = participants.filter(seat => activityResults.some(r => r.seat === seat.id && r.status === "failed" &&
                  r.failure.stage === "model" && ["timeout","transport_disconnect","provider_rate_limit"].includes(r.failure.category)));
                if (missing.length) {
                  const retry = await runActivityRound(activityOptions, missing);
                  await recordAttempts("activity", actRound.activity_round_id, 2, retry);
                }
              }
              // 技术失败不能记为主动观望。保留窗口与已交原单，重连只派发缺席者。
              if(policy.live && !values["allow-offline-defaults"]) {
                const current=(await gm.call("gm_list_activity_rounds",{branch:"main"}))
                  .find(r=>r.activity_round_id===actRound.activity_round_id);
                const missing=current?.seats.filter(id=>!current.submitted_seats.includes(id));
                if(missing?.length && missing.length>=Math.min(2,current.seats.length)) {
                  throw Object.assign(new Error(`活动收单暂停：${missing.length}/${current.seats.length} 席无有效原单。截止前可续跑未交单席，或主持确认采用缺省。`),{code:"PILOT_PAUSED"});
                }
              }
            });
          }
          const closed = await gm.call("gm_close_activity_round", {
            branch: "main",
            activity_round_id: actRound.activity_round_id,
            relay_to_inboxes: true,
          });
          if (closed.gm_initiatives.length > 0) {
            await appendFile(
              join(directory, "activity-initiatives.jsonl"),
              JSON.stringify({
                quarter: q,
                activity_round_id: actRound.activity_round_id,
                sim_date: closed.round.sim_date,
                initiatives: closed.gm_initiatives,
              }) + "\n",
              { encoding: "utf8", mode: 0o600 },
            );
          }
          activitySummary = {
            activity_round_id: actRound.activity_round_id,
            participants: closed.round.seats.length,
            active_seats: closed.round.stats?.active_seats ?? 0,
            quiet_seats: closed.round.stats?.quiet_seats ?? 0,
            failed_seats: closed.round.seats.length - closed.round.submitted_seats.length,
            public_statements: closed.public_statements.length,
            direct_messages: closed.direct_messages.length,
            gm_initiatives: closed.gm_initiatives.length,
            relayed_messages: closed.relayed_messages,
          };
          process.stderr.write(
            `[pilot] R${q}/${startingTick + rounds}: activity round done (active=${activitySummary.active_seats}, quiet=${activitySummary.quiet_seats}, failed=${activitySummary.failed_seats}, relayed=${activitySummary.relayed_messages})\n`,
          );
        }
      }
  return activitySummary;
}

export { runActivity };
