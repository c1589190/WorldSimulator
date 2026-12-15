import { type CanonicalWorldSnapshot, type WorldState, compareIds } from "../snapshot.js";
import { type TransportLink, type Mandate, type Id, type Actor } from "../domain.js";
import { type PassageBlocker, type Route } from "./contracts.js";
import { activeTradeAgreements, activeSanctions } from "../trade-agreement.js";
import { economicTick, lookup, QUANTITY_EPSILON, orderedValues, finiteQuantity } from "../state.js";
import { effectiveMandates, isEffective } from "../authority.js";
import { closedTransportFacility } from "../infrastructure.js";
import { linkFees } from "../monetary.js";
import { shippingReserveDemand } from "../settlement.js";
import { spendableMoney } from "../finance.js";

function evaluatePassage(
  world: Pick<CanonicalWorldSnapshot, "mandates" | "tick" | "overlay" | "market_zones" | "trade_agreements" | "economy_month">,
  link: Pick<TransportLink, "id" | "carrier_org_id" | "from_zone_id" | "to_zone_id">,
): { pass: Mandate } | PassageBlocker {
  const from = world.market_zones[link.from_zone_id]?.country_id;
  const to = world.market_zones[link.to_zone_id]?.country_id;
  const bilateral = from && to && from !== to && world.trade_agreements?.length ? activeTradeAgreements(world)
    .filter(row => row.countries.includes(from) && row.countries.includes(to)) : undefined;
  // 对外只返回通行条件未满足。已签制裁可以暂时限制既有通行许可。
  if (bilateral?.some(row => activeSanctions(row,economicTick(world)).some(c => c.corridors.includes(link.id)))) {
    return { reason:"missing_permit" };
  }
  const agreement = bilateral?.find(row => row.corridors.includes(link.id));
  const pass = effectiveMandates(world, "transit_pass", link.id)
    .find(mandate => mandate.agent_id === link.carrier_org_id) ?? (agreement ? {
      id: agreement.agreement_id, principal_id: link.carrier_org_id, agent_id: link.carrier_org_id, target_ref: link.id,
      action: "transit_pass", active: true, starts_at_tick: world.tick, ends_before_tick: null, priority: 0, fee_rate: 0, params: {},
    } : undefined);
  if (!pass) return { reason: "missing_permit" };
  if (effectiveMandates(world, "transit_veto", link.id).some(veto => veto.priority >= pass.priority)) return { reason: "veto" };
  const binding = world.overlay?.transport_link_bindings[link.id];
  if (binding?.mandate_id) {
    const required = lookup(world.mandates, binding.mandate_id);
    if (
      !required || required.action !== "transit_pass" || required.target_ref !== link.id ||
      required.agent_id !== link.carrier_org_id || !isEffective(required, world.tick)
    ) return { reason: "required_permit" };
  }
  if (binding) {
    for (const [id, required] of Object.entries(binding.required_controller_ids ?? {})) {
      if (lookup(world.overlay!.province_controls, id)?.controller_id !== required) return { reason: "province", province_id: Number(id) };
    }
    const allowed = new Set([
      world.market_zones[link.from_zone_id]?.country_id,
      world.market_zones[link.to_zone_id]?.country_id,
      ...binding.allowed_controller_ids ?? [],
    ]);
    for (const id of binding.province_chain) {
      const control = world.overlay?.province_controls[String(id)];
      if (control && !allowed.has(control.controller_id)) return { reason: "province", province_id: id };
    }
    for (const id of binding.through_province_ids) {
      const control = world.overlay?.province_controls[String(id)];
      if (!control || !allowed.has(control.controller_id)) return { reason: "province", province_id: id };
    }
  }
  return { pass };
}

function winningPassage(world: CanonicalWorldSnapshot, link: TransportLink): Mandate | undefined {
  const result = evaluatePassage(world, link);
  return "pass" in result ? result.pass : undefined;
}

export function hasFreightPassage(world: CanonicalWorldSnapshot, link: CanonicalWorldSnapshot["transport_links"][Id]): boolean {
  const from = link.from_node_id && lookup(world.nodes, link.from_node_id);
  const to = link.to_node_id && lookup(world.nodes, link.to_node_id);
  const result = evaluatePassage(world, {
    ...link, from_zone_id: from ? from.market_zone_id : link.from_zone_id, to_zone_id: to ? to.market_zone_id : link.to_zone_id,
  });
  return "pass" in result;
}

export function passageBlocker(world: CanonicalWorldSnapshot, id: Id): PassageBlocker | undefined {
  const link = lookup(world.transport_links, id);
  if (!link || link.phys_capacity <= QUANTITY_EPSILON) return { reason: "no_capacity" };
  const facility = closedTransportFacility(world, id);
  if (facility !== undefined) return { reason: "facility", facility_id: facility };
  const result = evaluatePassage(world, link);
  return "pass" in result ? undefined : result;
}

export function passageAvailable(world: CanonicalWorldSnapshot, id: Id): boolean {
  return passageBlocker(world, id) === undefined;
}

export function instantaneousLinks(world: WorldState): TransportLink[] {
  return orderedValues(world.transport_links).filter(link => link.transit_delay === 0 &&
    passageAvailable(world, link.id));
}

function key(zone: Id, delay: boolean): string {
  return JSON.stringify([zone, delay]);
}

const linksJsonCache = new WeakMap<readonly Id[], string>();

function routeLinksKey(links: readonly Id[]): string {
  let cached = linksJsonCache.get(links);
  if (cached === undefined) {
    cached = JSON.stringify(links);
    linksJsonCache.set(links, cached);
  }
  return cached;
}

function compareRoute(a: Route, b: Route): number {
  return a.cost - b.cost || a.links.length - b.links.length ||
    compareIds(routeLinksKey(a.links), routeLinksKey(b.links)) || compareIds(a.zone, b.zone);
}

export function activePassages(
  world: CanonicalWorldSnapshot,
  links: readonly TransportLink[],
): Map<Id, Mandate> {
  const passages = new Map<Id, Mandate>();
  for (const link of links) {
    const pass = winningPassage(world, link);
    if (pass) passages.set(link.id, pass);
  }
  return passages;
}

export function routePayerKey(payer: Actor | undefined, feeAccounts: ReadonlySet<Id>): string {
  if (!payer) return "";
  if (feeAccounts.has(payer.id)) return "a:" + payer.id;
  if (payer.cash_by_currency) {
    for (const val of Object.values(payer.cash_by_currency)) {
      if (val > QUANTITY_EPSILON) return "a:" + payer.id;
    }
  }
  if (payer.foreign_wallets) {
    for (const key of Object.keys(payer.foreign_wallets)) {
      if (payer.foreign_wallets[key]) return "a:" + payer.id;
    }
  }
  return "c:" + (payer.currency ?? "");
}

export interface RouteContext {
  readonly links?: readonly TransportLink[];
  readonly passages?: ReadonlyMap<Id, Mandate>;
}

export function cheapestRoutes(
  world: WorldState, origin: Id, remaining: ReadonlyMap<Id, number>, minimumLoad = 0, payer?: Actor, maxTransitDelay = Infinity,
  context?: RouteContext,
): Route[] {
  const outgoing = new Map<Id, TransportLink[]>();
  const orderedLinks = context?.links ?? orderedValues(world.transport_links);
  for (const link of orderedLinks) {
    if (link.from_node_id !== undefined || link.to_node_id !== undefined) continue;
    const allowed = context?.passages ? context.passages.has(link.id) : winningPassage(world, link) !== undefined;
    if (link.transit_delay > maxTransitDelay || (remaining.get(link.id) ?? 0) <= minimumLoad || !allowed) continue;
    finiteQuantity(link.unit_freight_cost, "单位运费");
    finiteQuantity(link.unit_tariff, "单位关税");
    if (link.ad_valorem_tariff !== undefined) finiteQuantity(link.ad_valorem_tariff, "从价关税率");
    if (world.monetary && !Number.isFinite(linkFees(world, link, payer))) continue;
    if (world.monetary && payer) {
      const reserves = shippingReserveDemand(world, payer, link);
      if (!reserves || [...reserves].some(([id, fee]) => fee > 0 && spendableMoney(world.actors[id]!, world) <= QUANTITY_EPSILON)) continue;
    }
    const group = outgoing.get(link.from_zone_id) ?? [];
    group.push(link);
    outgoing.set(link.from_zone_id, group);
  }
  const frontier: Route[] = [{ zone: origin, ended_with_delay: false, cost: 0, links: [] }];
  const best = new Map<string, Route>([[key(origin, false), frontier[0]!]]);
  while (frontier.length) {
    frontier.sort(compareRoute);
    const current = frontier.shift()!;
    if (current !== best.get(key(current.zone, current.ended_with_delay)) || current.ended_with_delay) continue;
    for (const link of outgoing.get(current.zone) ?? []) {
      if (link.to_zone_id === origin) continue;
      const next: Route = {
        zone: link.to_zone_id,
        ended_with_delay: link.transit_delay > 0,
        cost: world.monetary ? current.cost + linkFees(world, link, payer) : current.cost + link.unit_freight_cost + link.unit_tariff,
        links: [...current.links, link.id],
      };
      const at = key(next.zone, next.ended_with_delay);
      const old = best.get(at);
      if (old && compareRoute(old, next) <= 0) continue;
      best.set(at, next);
      frontier.push(next);
    }
  }
  return [...best.values()].filter(route => route.links.length).sort(compareRoute);
}

export { compareRoute, winningPassage };
