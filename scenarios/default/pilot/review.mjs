import { policy, gmMode, economyVersion, concurrency, timeoutMs, engineTimeoutMs, rounds } from "./config.mjs";
import { adjudicateFrozenRound } from "@worldsim/decision-agent";

async function reviewAndCommit({ roundFrozen, gm, desk, q, seatOperators, llmBaseUrl, llmApiKey, gmModel, gmApiFormat, observeGm, gmStream, unmappedStore, finishSettlement, activitySummary, quarterReports, startingTick, gmManagedCountries }) {
      if (!roundFrozen) await gm.call("freeze_round", { branch: "main", close_deferred: true, close_absent: true });
      const frozenInput = await gm.call("get_frozen_submissions", { branch: "main" });
      const headNode = await gm.call("query_world_slice", { branch: "main" });

      const docket = policy.enabled && await desk.status();
      const prior = docket && !docket.review?.stale && docket.review;
      const skills = ["gm-turn-adjudication", "gm-economy-audit"];
      const hasSupport = frozenInput.submissions.some(({ decision }) => decision.items.some(item =>
        ["RecordSupport","ReserveCommitment","PayCommitment","ReleaseCommitment","RecordOutreach"].includes(item.structured?.op_type)));
      if (docket && (hasSupport || docket.cases.some(c => !c.stale && (["open", "refer", "defer"].includes(c.action) ||
          c.sources.some(s => s.turn === q && (s.phase === "activity" || ["case", "report"].includes(s.intent?.kind ?? s.suggestion?.kind))))))) {
        skills.push("gm-politics-diplomacy");
      }
      const checklist = policy.enabled && !prior && await desk.prepare("initial", skills);
      if (policy.enabled && !prior && !checklist) return false;
      let { bundle } = prior || await adjudicateFrozenRound({
        politicalAdjudication: policy.enabled,
        world: headNode.snapshot,
        input: frozenInput,
        seatOperators,
        mode: gmMode,
        bundleId: `pilot-q${q}`,
        rulesVersion: economyVersion,
        concurrency,
        simDate: headNode.sim_date,
        llm: (gmMode === "hybrid" || gmMode === "llm")
          ? {
            baseUrl: llmBaseUrl,
            apiKey: llmApiKey,
            model: gmModel,
            apiFormat: gmApiFormat,
            observe: observeGm("translation"), stream: gmStream,
            timeoutMs,
          }
          : undefined,
        unmappedStore,
      });

      if (checklist) bundle = desk.attach(bundle, checklist);
      let preview = prior ? { kind: "valid", ...prior } : await gm.call("simulate_turn", { bundle }, undefined, engineTimeoutMs);
      // 不删命令或替主持改判。保留冻结原单，由主持修正后重新试算。
      if (preview.kind === "validation") {
        process.stderr.write(`[pilot] R${q} 试算退回 ${preview.code}，未发布，原单仍冻结\n`);
      }
      if (preview.kind !== "valid") {
        throw new Error(`第 ${q} 回合试跑失败 (${preview.kind}): ${preview.message}`);
      }

      const digest = policy.enabled ? await desk.sign(skills) : preview.bundle_digest;
      if (!digest) return false;
      const committed = await gm.call("commit_turn", { branch: "main", bundle_digest: digest });
      policy.interrupt("after-commit");
      const replay = await gm.call("verify_replay", { branch: "main" }, undefined, engineTimeoutMs);
      if (replay.at(-1)?.state_hash !== committed.state_hash) {
        throw new Error(`第 ${q} 回合重放哈希不一致`);
      }

      const report = await finishSettlement(committed, activitySummary);
      quarterReports.push(report);
      process.stderr.write(
        `[pilot] R${q}/${startingTick + rounds}: committed ${committed.sim_date} (commands=${report.translated_commands}, unmapped=${report.unmapped_orders}, gm_updates=${gmManagedCountries.length}, replay=ok)\n`,
      );
      return true;
}

export { reviewAndCommit };
