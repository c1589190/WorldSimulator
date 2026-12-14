import type { ActivityBriefing, BriefingPacket, CampaignRuntime } from "@worldsim/runtime";
import type { LlmMessage } from "./llm-client.js";

export type DecisionInputProfile = "compact" | "reference";
export type ModelHistory = ReturnType<CampaignRuntime["modelHistory"]>;

export function decisionBriefing(packet: BriefingPacket, profile: DecisionInputProfile, tools: boolean) {
  if (profile === "reference" || !tools) return packet;
  const { map: _map, population: _population, freight: _freight, intel, monetary, views, government, organization, ...anchor } = packet;
  const accounts = views.accounts?.map(({ id, value }) => {
    const { cash, currency, earmarked, spendable, inventory, actor_type, name, market_zone_id, deposits, loans } = value as Record<string, unknown>;
    return { id, value: { cash, currency, earmarked, spendable, name, actor_type, market_zone_id, deposits, loans, inventory } };
  });
  return { ...anchor, views: { ...(accounts ? { accounts } : {}), ...(views.mandates ? { mandates: views.mandates } : {}) },
    ...(monetary ? { monetary: { reference: monetary.reference, reporting_currency: monetary.reporting_currency, rates: monetary.rates } } : {}), ...(intel.length ? { intel_channels: [...new Set(intel.map(item => item.channel_id))] } : {}),
    ...(organization && { organization: { actors: organization.actors, order_count: organization.orders.length,
      pending: organization.records.filter(r => r.respond_as || r.react_as).map(r => ({ directive_id: r.directive_id, status: r.status })),
      tool: "world_query_directives" } }),
    ...(government ? { government: { country: government.country, node_hash: government.node_hash,
      offices: Object.keys(government.government.nodes ?? {}), cases: Object.keys(government.government.cases ?? {}) } } : {}) };
}

export function activityBriefing(briefing: ActivityBriefing, profile: DecisionInputProfile, tools: boolean) {
  if (profile === "reference" || !tools) return briefing;
  const { public_overview: overview, ...anchor } = briefing;
  return { ...anchor, public_overview: { ...overview,
    markets: overview.markets.map(({ id, name, currency }) => ({ id, name, currency })),
    recent_public_activities: overview.recent_public_activities.slice(-4),
    direct_messages: overview.direct_messages.slice(-6),
  } };
}

export function communicationBriefing(packet: BriefingPacket | null, profile: DecisionInputProfile) {
  if (!packet || profile === "reference") return packet;
  const { briefing_id, base_node_hash, round_id, sim_date, deadline, political_identity, pending_cases } = packet;
  return { briefing_id, base_node_hash, round_id, sim_date, deadline, political_identity,
    ...(pending_cases ? { pending_cases } : {}),
    query_views: Object.keys(packet.views) };
}

const repeatableReads = new Set([
  "world_get_receipt", "world_query_scoped", "world_query_country_economy", "world_query_market_detail",
  "world_query_transport", "world_query_waterborne_freight", "world_query_capacity", "world_query_population", "world_query_formations",
  "world_query_directives", "world_query_government", "world_query_politics", "world_activity_public",
]);

export function compactToolHistory(messages: readonly LlmMessage[], currentBoundary = 32_000): readonly LlmMessage[] {
  let size = messages.reduce((total, message) => message.role === "tool" ? total + Buffer.byteLength(message.content) : total, 0);
  if (size <= currentBoundary) return messages;
  let last = messages.length - 1;
  while (last >= 0) {
    const message = messages[last];
    if (message?.role === "assistant" && message.tool_calls?.length) break;
    last--;
  }
  const projected = [...messages];
  for (let index = 0; index < last && size > currentBoundary; index++) {
    const message = messages[index];
    if (message?.role !== "assistant" || !message.tool_calls?.length ||
        message.tool_calls.some(call => !repeatableReads.has(call.function.name))) continue;
    const calls = message.tool_calls;
    const results = messages.slice(index + 1, index + 1 + calls.length);
    if (results.length !== calls.length || !results.every((result, i) =>
      result.role === "tool" && result.tool_call_id === calls[i]?.id && result.content.startsWith('{"ok":true'))) continue;
    for (const [i, result] of results.entries()) {
      if (result.role !== "tool" || Buffer.byteLength(result.content) < 512) continue;
      const folded = JSON.stringify({ ok: true, compacted: true,
        tool: calls[i]!.function.name, note: "旧结果已收起，可用同一查询条件复查。" });
      size += Buffer.byteLength(folded) - Buffer.byteLength(result.content);
      projected[index + i + 1] = { ...result, content: folded };
    }
  }
  return projected;
}
