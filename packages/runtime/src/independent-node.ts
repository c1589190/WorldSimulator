import { canonicalizeJson, compactWorld, validateOpening, type CanonicalWorldSnapshot, type TurnPreview, type EffectiveTradeAgreement } from "@worldsim/core";
import type { CampaignSettings, IntelEntry, TimelineNode } from "./contracts.js";
import type { RegionalPlan } from "./regions.js";
import { digest, type CampaignStore } from "./store.js";
import { collectIntel, RuntimeError } from "./visibility.js";
import { linkGeometry } from "./map-projection.js";

export type Observation = {
  key: string; entry: IntelEntry; geometry?: NonNullable<ReturnType<typeof linkGeometry>>;
};
export interface Handover {
  observations: Observation[];
  region: RegionalPlan | null;
  agreements: EffectiveTradeAgreement[];
  requires_review: boolean;
  works?: TurnPreview["journal"];
  cases?: import("./adjudication-docket.js").MatterCase[];
  transport?: { seat: string; scope: string }[];
}
export interface IndependentNode {
  format: "world-node/1";
  source: string;
  date: string;
  start: string;
  calendarDay: number;
  settings: CampaignSettings;
  snapshot: CanonicalWorldSnapshot;
  handover: Handover;
  checksum: string;
}

/** 情报按原渠道脱敏后排队。只保留本期尚可到达的样本，换届不改变月龄。 */
export function observe(settings: CampaignSettings, node: TimelineNode, prior: Observation[], tick: number) {
  const channels = new Map(settings.scopes.flatMap(scope =>
    scope.intel_channels.filter(channel => channel.delay_turns > 0).map(channel => [digest(channel), channel] as const)));
  const rows = prior.filter(row => tick - row.entry.as_of_turn <= (channels.get(row.key)?.delay_turns ?? -1));
  for (const [key, channel] of channels) {
    if (tick - node.snapshot.tick > channel.delay_turns) continue;
    const entry = collectIntel({ ...channel, delay_turns: 0 }, [node]);
    if (!entry) continue;
    const id = entry.target.kind === "passage" ? entry.target.link_id : undefined;
    const link = id && node.snapshot.transport_links[id];
    const geometry = id && link && (linkGeometry(node.snapshot, id) ?? {
      id, from_zone_id: link.from_zone_id, to_zone_id: link.to_zone_id, province_chain: [], railway_ids: [], through_province_ids: [],
    });
    rows.push({ key, entry: { ...entry, is_delayed_or_noisy: true }, ...(geometry && { geometry }) });
  }
  return rows;
}

export function readHandover(store: CampaignStore, node: TimelineNode): Handover | undefined {
  const row = store.row("SELECT payload FROM node_handover WHERE node_hash=?", node.node_hash);
  return row ? JSON.parse(String(row.payload)) : undefined;
}

export function retainHandover(store: CampaignStore, key: string, handover: Handover) {
  store.run("INSERT INTO node_handover VALUES(?,?)", key, canonicalizeJson(handover));
}

export function sealNode(body: Omit<IndependentNode,"checksum">): IndependentNode {
  return { ...body, checksum: digest(body) };
}

export function verifyNode(input: IndependentNode) {
  const { checksum, ...body } = JSON.parse(canonicalizeJson(input)) as IndependentNode;
  const { snapshot, start, date, calendarDay, handover } = body;
  if (body.format !== "world-node/1" || checksum !== digest(body) || !snapshot.period_state ||
      !Number.isInteger(calendarDay) || calendarDay < 1 || calendarDay > 31 ||
      ![start, date].every(day => /^\d{4}-\d{2}-\d{2}$/u.test(day) && Number.isFinite(Date.parse(day)) &&
        new Date(day).toISOString().slice(0, 10) === day) || date < start ||
      handover.observations.some(r => r.entry.as_of_turn >= snapshot.tick)) {
    throw new RuntimeError("ERR_INVALID_INPUT", "节点格式、期界或校验摘要错误");
  }
  if ((handover.agreements.some(row => row.clauses?.length) || snapshot.trade_agreements?.some(row => row.clauses?.length)) &&
      digest(handover.agreements) !== digest(snapshot.trade_agreements ?? [])) {
    throw new RuntimeError("ERR_INVALID_INPUT", "条约交接与节点内的履约事实不一致");
  }
  const compact = compactWorld(snapshot);
  if (digest(compact) !== digest(snapshot)) throw new RuntimeError("ERR_INVALID_INPUT", "节点含未折算的旧账");
  validateOpening(compact);
  return body;
}
