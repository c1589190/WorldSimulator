import { normalizeSeatOverride } from "./metrics.mjs";
import { includePoliticalSeats, maxPoliticalPerCountry, successionTrial, activityMaxToolSteps, policy } from "./config.mjs";
import { POLITICAL_FIXTURE } from "../political-fixture.mjs";
import { resolveSeatCredentials } from "@worldsim/decision-agent";

function assignSeats({ existingTokens, selectedSeats, seatCountry, official, prefix, resuming, runtime, host, profiles, profileOverrides, mockLlm, atlasSeats, countryFilter, politicalModel, route, llmModel, llmBaseUrl, llmApiKey }) {
  const seatTokens = existingTokens ? { ...existingTokens } : {};
  const seatOperators = {};
  const agentSeats = [];
  for (const seat of selectedSeats) {
    const code = seatCountry(seat);
    const person = official.get(seat.seat_id);
    const office = person?.office ?? seat.seat_id.slice(prefix.length + code.length + 1);
    const operatorId = `pilot-agent/${seat.seat_id.replace(/\s+/gu, "_")}`;
    const token = resuming
      ? existingTokens?.[seat.seat_id]
      : runtime.bindSeat(host, "main", seat.seat_id, operatorId, "ai_agent").active_session_token;
    if (!token) throw new Error(`恢复模式缺少席位凭证: ${seat.seat_id}`);
    seatTokens[seat.seat_id] = token;
    seatOperators[seat.seat_id] = operatorId;
    const baseProf = profiles[seat.seat_id] ?? { role: person ? person.title+" · "+person.name : `${code} 行政首脑`,
      objective: "在本人有效委托和职权范围内处理公务" };
    const over = normalizeSeatOverride(profileOverrides[seat.seat_id], mockLlm);
    agentSeats.push({
      id: seat.seat_id,
      token,
      country: code,
      office,
      ...baseProf,
      ...over,
    });
  }

  const politicalAgentSeats = [];
  if (includePoliticalSeats !== "none") {
    const candidates = atlasSeats.filter(s => s.seat_id.startsWith("actor:"));
    const byCountry = new Map();
    for (const seat of candidates) {
      const code = official.get(seat.seat_id)?.country ?? seat.seat_id.slice("actor:".length).split("/")[0];
      if (countryFilter && (!code || !countryFilter.has(code))) continue;
      const list = byCountry.get(code) ?? [];
      list.push(seat);
      byCountry.set(code, list);
    }
    const cap = includePoliticalSeats === "all" ? Number.POSITIVE_INFINITY : Math.max(0, maxPoliticalPerCountry);
    for (const [code, list] of [...byCountry.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const sorted = [...list].sort((a, b) =>
        Number(b.political_kind === "party") - Number(a.political_kind === "party") || a.seat_id.localeCompare(b.seat_id),
      );
      for (const seat of sorted.slice(0, cap)) {
        if (successionTrial && !Object.hasOwn(POLITICAL_FIXTURE.profiles, seat.seat_id)) continue;
        const actorKey = seat.seat_id.slice("actor:".length);
        const token = resuming
          ? existingTokens?.[seat.seat_id]
          : runtime.bindSeat(host, "main", seat.seat_id, `pilot-agent/${seat.seat_id.replace(/\s+/gu, "_")}`, "ai_agent").active_session_token;
        if (!token) continue;
        seatTokens[seat.seat_id] = token;
        const person = official.get(seat.seat_id);
        const baseProf = profiles[seat.seat_id] ?? { role: person ? person.name+" · "+person.title : `${code} · ${actorKey}`,
          objective: "依本人判断，在当前受托范围内参与协商与动议" };
        const over = normalizeSeatOverride(profileOverrides[seat.seat_id], mockLlm);
        politicalAgentSeats.push({
          id: seat.seat_id,
          token,
          country: code,
          ...(politicalModel ? { model: politicalModel } : {}),
          maxToolSteps: activityMaxToolSteps,
          ...baseProf,
          ...over,
        });
      }
    }
  }

  // All representatives have an address for incoming mail. Only the GM's selection is dispatched.
  const regionalSeats = (policy.regions ?? []).flatMap(region => region.slots.map(slot => {
    const id = slot.seat_id;
    const operator = `pilot-agent/${id.replace(/\s+/gu, "_")}`;
    const token = resuming ? existingTokens?.[id] : runtime.bindSeat(host, "main", id, operator, "ai_agent").active_session_token;
    if (!token) throw new Error("恢复模式缺少地方席位凭证 " + id);
    seatTokens[id] = token;
    seatOperators[id] = operator;
    return { id, token, country: region.country, role: slot.role, objective: slot.trigger,
      ...normalizeSeatOverride(profileOverrides[id], mockLlm) };
  }));
  const regionalIds = new Set(regionalSeats.map(s => s.id));
  const capacitySeats = [...agentSeats, ...regionalSeats];
  for (const seat of [...capacitySeats, ...politicalAgentSeats]) {
    Object.assign(seat, route(seat.model ?? llmModel, seat));
    resolveSeatCredentials(seat, { model: llmModel, baseUrl: llmBaseUrl, apiKey: llmApiKey });
  }
  if (policy.regions) for (const seat of [...capacitySeats, ...politicalAgentSeats]) seat.regional = true;
  const allActivitySeats = [
    ...capacitySeats.map(s => ({ ...s, maxToolSteps: activityMaxToolSteps })),
    ...politicalAgentSeats,
  ];

  return { seatTokens, seatOperators, agentSeats, politicalAgentSeats, regionalSeats, regionalIds, capacitySeats, allActivitySeats };
}

export { assignSeats };
