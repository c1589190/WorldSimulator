import { writeWorldNode } from "../world-node.mjs";
import { directory, policy, rounds } from "./config.mjs";
import { certifySupportPoll } from "../support-fixture.mjs";
import { replaceFile } from "../pilot-settlement.mjs";
import { join } from "node:path";
import { usageSummary } from "../regional-usage.mjs";

async function publishReport({ values, runtime, host, quarterReports, studio, mockLlm, imported, startingTick, stored, openingHash, selectedCountries, strict, identities, gmManagedCountries, allActivitySeats, regionalSeats, agentSeats, politicalAgentSeats, unmappedStore, oocStore, publishTerminalState, baseUrl }) {
    if (values["export-node"]) process.stderr.write("[pilot] 已导出 " + await writeWorldNode(directory, runtime, host) + "\n");
    if (policy.support) certifySupportPoll(runtime, host);
    const usage = quarterReports.map(report => report.regional_usage).filter(Boolean);
    if (policy.regions) await replaceFile(join(directory, "regional-usage.json"), JSON.stringify(usage, null, 2) + "\n");
    const questions = policy.live ? runtime.gmAnswerTiming(host, "main") : [];
    const answers = questions.flatMap(q => q.answers);
    if (policy.live) await replaceFile(join(directory, "answer-timing.json"), JSON.stringify(questions, null, 2) + "\n");
    const reportMd = [
      studio ? "# " + studio.data.scenario.title + (mockLlm ? "（离线替身）" : " 多席推演") :
        imported || startingTick > 0 || stored && stored.date !== "1936-01-01" ? "# 独立节点接续推演" + (mockLlm ? "（离线替身）" : "") :
        policy.regional ? "# 1936 大区合成推演报告（离线模拟请求）" : "# 1936 默认世界多代理实跑报告",
      "",
      `- 输出目录: ${directory}`,
      ...(policy.live ? [`- 主持问答共 ${questions.length} 问，答复 ${answers.length} 份，进入模型 ${answers.filter(a=>a.first_confirmed).length} 份，活动交单前确认 ${answers.filter(a=>a.before_activity_submission).length} 份。详见 answer-timing.json。`] : []),
      `- 初始快照哈希: ${openingHash}`,
      ...(policy.enabled ? [`- 政治审签已启用，主持为 ${policy.actor}，${policy.office ? "四席经办试局" : policy.personnel ? "三席人事试局" : policy.fixture ? "合成任免对照 " + policy.fixture : policy.support ? "合成支持对照 " + policy.support : policy.regional ? "合成大区对照 " + policy.regional : "由主持逐项确认"}`] : []),
      `- 参演国家 (${selectedCountries.length}): ${selectedCountries.join(", ")}`,
      ...(strict ? ["- 需登记代表后方可开席的旧席号 "+(identities.unrepresented.join("、") || "无")] : []),
      `- GM 代管无席位国家 (${gmManagedCountries.length}): ${gmManagedCountries.join(", ") || "无"}`,
      policy.regions ? `- 常规活动名册共 ${allActivitySeats.length} 席，其中地方名额 ${regionalSeats.length} 席` : `- 常规活动轮启用席位数: ${allActivitySeats.length}（行政 ${agentSeats.length} + 政党/地方 ${politicalAgentSeats.length}）`,
      `- 模拟回合数: ${rounds}`,
      "",
      ...(usage.length ? usageSummary(usage) : []),
      "## 回合运行摘要",
      "",
      ...quarterReports.map(q =>
        `- **第 ${q.quarter} 回合 (${q.sim_date})**: 已响应 ${q.submitted_seats}/${q.submitted_seats + q.failed_seats}，失败 ${q.failed_seats}，` +
        `执行引擎命令 ${q.translated_commands} 条，未映射 ${q.unmapped_orders} 条，重放校验 \`${q.state_hash.slice(0, 18)}\``,
      ),
      "",
      ...(quarterReports.some(q => q.activity_round) ? [
        "## 常规活动轮摘要",
        "",
        ...quarterReports.filter(q => q.activity_round).map(q =>
          `- **第 ${q.quarter} 回合活动轮**: 参演 ${q.activity_round.participants} 席（发声 ${q.activity_round.active_seats} / 观望 ${q.activity_round.quiet_seats} / 失败 ${q.activity_round.failed_seats}），` +
          `公开表态 ${q.activity_round.public_statements} 条，定向往来 ${q.activity_round.direct_messages} 条，GM 动议 ${q.activity_round.gm_initiatives} 条，已转发收件箱 ${q.activity_round.relayed_messages} 席`,
        ),
        "",
      ] : []),
      ...(quarterReports.some(q => q.gm_non_seat_updates?.length) ? [
        "## 无决策席位国家 GM 节点更新",
        "",
        ...quarterReports.filter(q => q.gm_non_seat_updates?.length).flatMap(q => [
          `### 第 ${q.quarter} 回合 (${q.sim_date})`,
          "",
          ...q.gm_non_seat_updates.map(u => `- **${u.name} (${u.country})**: ${u.summary}（${u.policy_stance}）`),
          "",
        ]),
      ] : []),
      unmappedStore.renderMarkdownReport(),
      "",
      oocStore.renderMarkdownReport(),
    ].join("\n");
    await replaceFile(join(directory, "pilot-report.md"), reportMd);
    await publishTerminalState("pilot_complete");

    console.log(JSON.stringify({
      ok: true,
      directory,
      mcp: `${baseUrl}/mcp`,
      countries: selectedCountries,
      gm_managed_countries: gmManagedCountries,
      quarters: quarterReports,
      unmapped_summary: unmappedStore.aggregate(),
      ooc_summary: oocStore.aggregate(),
    }, null, 2));
}

export { publishReport };
