import { callModel, buildPromptCacheKey } from "@worldsim/decision-agent";

function summarizeFiscalMetrics(world, selectedCountries) {
  const reports = world.fiscal_reports ?? [];
  const summary = {};
  for (const code of selectedCountries) {
    const latest = [...reports].reverse().find(r => r.country_id === code);
    if (latest) {
      summary[code] = {
        month: latest.month,
        currency: latest.currency,
        unemployment_rate: Number(latest.unemployment_rate.toFixed(4)),
        avg_l1_satisfaction: Number(latest.avg_l1_satisfaction.toFixed(4)),
        ...(latest.avg_l2_satisfaction !== undefined ? { avg_l2_satisfaction: Number(latest.avg_l2_satisfaction.toFixed(4)) } : {}),
        ...(latest.avg_public_satisfaction !== undefined ? { avg_public_satisfaction: Number(latest.avg_public_satisfaction.toFixed(4)) } : {}),
        ...(latest.avg_unrest !== undefined ? { avg_unrest: Number(latest.avg_unrest.toFixed(4)) } : {}),
        ...(latest.zone_satisfaction ? { zone_satisfaction: latest.zone_satisfaction } : {}),
        fiscal_balance: Number(latest.fiscal_balance.toFixed(2)),
        sovereign_debt: Number(latest.sovereign_debt_outstanding.toFixed(2)),
      };
    }
  }
  return summary;
}

function normalizeSeatOverride(raw, mockLlm = false) {
  if (!raw || typeof raw !== "object") return {};
  // Model overrides are not seat credentials, entitlements or alternate identities.
  const { base_url, api_key_env, api_format, model, stream, store, role, objective, maxToolSteps } = raw;
  const rest = Object.fromEntries(Object.entries({ model, stream, store, role, objective, maxToolSteps }).filter(([,v]) => v !== undefined));
  return {
    ...rest,
    ...(!mockLlm && base_url ? { baseUrl: base_url } : {}),
    ...(!mockLlm && api_key_env ? { apiKeyEnv: api_key_env } : {}),
    ...(api_format ? { apiFormat: api_format } : {}),
  };
}

function stripJsonFence(raw) {
  return raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1").trim();
}

function averageZonePrices(world, countryCode, commodities = ["grain", "coal", "steel"]) {
  const zones = Object.values(world.market_zones ?? {}).filter(z => z.country_id === countryCode);
  if (zones.length === 0) return {};
  const out = {};
  for (const good of commodities) {
    const vals = zones.map(z => Number(z.prices?.[good])).filter(v => Number.isFinite(v));
    if (vals.length > 0) {
      out[good] = Number((vals.reduce((sum, v) => sum + v, 0) / vals.length).toFixed(3));
    }
  }
  return out;
}

function collectNonSeatCountrySnapshots(postWorld, prevWorld, countryCodes, simDate) {
  const snapshots = [];
  const postFiscal = postWorld.fiscal_reports ?? [];
  const prevFiscal = prevWorld.fiscal_reports ?? [];

  for (const code of countryCodes) {
    const gov = postWorld.government?.countries?.[code];
    const name = gov?.nodes?.[`${code}/state`]?.name ?? code;
    const execOfficeId = gov?.nodes?.[`${code}/premier`] ? `${code}/premier` : `${code}/head`;
    const execTitle = gov?.nodes?.[execOfficeId]?.name ?? "政府";
    const activeAppt = Object.values(gov?.appointments ?? {}).find(a =>
      a.office === execOfficeId && a.person && a.kind !== "vacant" && (!a.until || a.until > simDate),
    );
    const execPerson = activeAppt?.person ? gov?.people?.[activeAppt.person]?.name : undefined;

    const latest = [...postFiscal].reverse().find(r => r.country_id === code);
    const prev = [...prevFiscal].reverse().find(r => r.country_id === code);
    const prices = averageZonePrices(postWorld, code);

    const unempPct = latest ? (latest.unemployment_rate * 100).toFixed(2) : null;
    const satPct = latest ? (latest.avg_l1_satisfaction * 100).toFixed(1) : null;
    const balance = latest ? Number(latest.fiscal_balance.toFixed(2)) : null;
    const debt = latest ? Number(latest.sovereign_debt_outstanding.toFixed(2)) : null;
    const unempDeltaPp = latest && prev
      ? Number(((latest.unemployment_rate - prev.unemployment_rate) * 100).toFixed(2))
      : null;

    const deltaNote = unempDeltaPp === null
      ? ""
      : `（失业率环比 ${unempDeltaPp >= 0 ? "+" : ""}${unempDeltaPp} 个百分点）`;
    const priceNote = Object.keys(prices).length > 0
      ? `；主要物价均值：${Object.entries(prices).map(([k, v]) => `${k}=${v}`).join("、")}`
      : "";
    const defaultSummary = latest
      ? `${name}（${execTitle}${execPerson ? `：${execPerson}` : ""}）${latest.month} 失业率 ${unempPct}%${deltaNote}，基础民生满意度 ${satPct}%，财政结余 ${balance} ${latest.currency}，公共债务 ${debt} ${latest.currency}${priceNote}。`
      : `${name}（${execTitle}${execPerson ? `：${execPerson}` : ""}）由 GM 维持既定行政、财政与边贸参数运行。`;
    const defaultStance = latest && latest.unemployment_rate > 0.14
      ? "GM 代管维持常规财政与稳定币值政策，同时持续观测高失业地区工业就业恢复。"
      : "GM 代管延续基准税率、固定汇率与对外贸易通道平稳运转。";

    snapshots.push({
      country: code,
      name,
      leader: execPerson ? `${execTitle} ${execPerson}` : execTitle,
      fiscal: latest ? {
        month: latest.month,
        currency: latest.currency,
        unemployment_rate: Number(latest.unemployment_rate.toFixed(4)),
        unemployment_delta_pp: unempDeltaPp,
        avg_l1_satisfaction: Number(latest.avg_l1_satisfaction.toFixed(4)),
        ...(latest.avg_l2_satisfaction !== undefined ? { avg_l2_satisfaction: Number(latest.avg_l2_satisfaction.toFixed(4)) } : {}),
        ...(latest.avg_public_satisfaction !== undefined ? { avg_public_satisfaction: Number(latest.avg_public_satisfaction.toFixed(4)) } : {}),
        ...(latest.avg_unrest !== undefined ? { avg_unrest: Number(latest.avg_unrest.toFixed(4)) } : {}),
        ...(latest.zone_satisfaction ? { zone_satisfaction: latest.zone_satisfaction } : {}),
        fiscal_balance: balance,
        sovereign_debt: debt,
      } : null,
      prices,
      default_summary: defaultSummary,
      default_stance: defaultStance,
    });
  }
  return snapshots;
}

async function buildGmNonSeatNodeUpdate({
  quarter,
  simDate,
  postWorld,
  prevWorld,
  countryCodes,
  gmMode,
  mockLlm,
  llmBaseUrl,
  llmApiKey,
  gmModel,
  gmApiFormat,
  streamOverride,
  timeoutMs, observe,
}) {
  const snapshots = collectNonSeatCountrySnapshots(postWorld, prevWorld, countryCodes, simDate);
  let llmUpdates = {};
  let source = "deterministic";

  if ((gmMode === "hybrid" || gmMode === "llm") && !mockLlm && snapshots.length > 0) {
    try {
      const reply = await callModel({
        observe,
        baseUrl: llmBaseUrl,
        apiKey: llmApiKey,
        signal: AbortSignal.timeout(Math.min(timeoutMs, 180_000)),
        request: {
          model: gmModel,
          messages: [
            {
              role: "system",
              content:
                "你是 WorldSimulator 1936 推演的总主持 GM。以下国家本轮未设置独立 AI 决策席位，请你基于节点实际统计指标，" +
                "为每个无席位国家撰写 1-2 句严谨客观的中文节点状态更新与代管施政摘要。严禁编造数据中不存在的战争、条约或具体数值。" +
                '只输出单个 JSON 对象：{"updates":{"<CODE>":{"summary":"...","policy_stance":"..."}}}。',
            },
            {
              role: "user",
              content: JSON.stringify({
                quarter,
                sim_date: simDate,
                countries: snapshots.map(({ country, name, leader, fiscal, prices }) => ({
                  country,
                  name,
                  leader,
                  fiscal,
                  prices,
                })),
              }),
            },
          ],
          jsonObject: true,
          apiFormat: gmApiFormat,
          stream: streamOverride,
          promptCacheKey: buildPromptCacheKey(["ws-gm-nonseat", gmModel]),
        },
      });
      const raw = reply.content;
      if (typeof raw === "string") {
        const parsed = JSON.parse(stripJsonFence(raw));
        if (parsed?.updates && typeof parsed.updates === "object") {
          llmUpdates = parsed.updates;
          source = `llm:${gmModel}`;
        }
      }
    } catch {
      // Fall back cleanly to deterministic node summary.
    }
  }

  const countries = snapshots.map(snap => {
    const custom = llmUpdates?.[snap.country];
    const summary = typeof custom?.summary === "string" && custom.summary.trim()
      ? custom.summary.trim()
      : snap.default_summary;
    const policy_stance = typeof custom?.policy_stance === "string" && custom.policy_stance.trim()
      ? custom.policy_stance.trim()
      : snap.default_stance;
    return {
      country: snap.country,
      name: snap.name,
      leader: snap.leader,
      ...(snap.fiscal ? { fiscal: snap.fiscal } : {}),
      prices: snap.prices,
      summary,
      policy_stance,
    };
  });

  const markdown = [
    `## 第 ${quarter} 回合 (${simDate}) 无决策席位国家 GM 节点更新`,
    "",
    `> 说明：${countryCodes.join("、")} 未设 AI 决策席位，以下信息由 GM 于节点提交后依据世界实绩统一更新并抄送各席。`,
    "",
    ...countries.map(c => `- **${c.name} (${c.country})**：${c.summary} *代管取向*：${c.policy_stance}`),
  ].join("\n");

  return { source, countries, markdown };
}

export { summarizeFiscalMetrics, buildGmNonSeatNodeUpdate, normalizeSeatOverride };
