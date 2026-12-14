import { freightLocation, inventoryAtNode, passageAvailable, type CanonicalWorldSnapshot, type CommandReceipt, type Id } from "@worldsim/core";
import type {
  BriefingEntry, BriefingPacket, IntelChannel, IntelEntry, QueryView, RoundAnchor, SeatFact, TimelineNode, VisibilityScope,
  DecisionSeat, DisclosedSupplyStock,
} from "./contracts.js";
import { digest } from "./store.js";
import { spendableMoney } from "@worldsim/core";
import { currenciesAt } from "./currency-view.js";
import { populationRows } from "./population.js";
import { createMapProjection } from "./map-projection.js";

export type ErrorCode =
  | "ERR_AUTHENTICATION" | "ERR_SCOPE" | "ERR_STALE_ROUND" | "ERR_FROZEN" | "ERR_WORKFLOW" | "ERR_INVALID_INPUT"
  | "ERR_STALE_DRAFT" | "ERR_REVIEW_REQUIRED" | "ERR_UNDELIVERED" | "ERR_MAP_SUBSTRATE_REQUIRED";

const publicMessages: Readonly<Record<ErrorCode, string>> = {
  ERR_AUTHENTICATION: "会话无效或已结束",
  ERR_SCOPE: "未满足查看或处置条件",
  ERR_STALE_ROUND: "决策窗口已切换",
  ERR_FROZEN: "收单窗口已截止",
  ERR_WORKFLOW: "当前请求无法完成",
  ERR_INVALID_INPUT: "输入不符合收单契约",
  ERR_STALE_DRAFT: "草稿版本、基点或授权已失效，请重新起草审阅",
  ERR_REVIEW_REQUIRED: "请先整备期初、确认并投递简报，再使用 gm_open_intake 受理",
  ERR_UNDELIVERED: "部分受理席缺少有效实发简报或邀请",
  ERR_MAP_SUBSTRATE_REQUIRED: "当前请求需要匹配的地图底图",
};

export class RuntimeError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(detail ? publicMessages[code] + "：" + detail : publicMessages[code]);
    this.name = "RuntimeError";
  }
}

export class ErrorProjector {
  static project(error: unknown): RuntimeError {
    return new RuntimeError(error instanceof RuntimeError ? error.code : "ERR_WORKFLOW");
  }
}

function own<T>(values: Readonly<Record<Id, T>>, id: Id): T | undefined {
  return Object.hasOwn(values, id) ? values[id] : undefined;
}

export function collectIntel(channel: IntelChannel, historical: TimelineNode[]): IntelEntry | undefined {
  const base = historical[0];
  if (channel.delay_turns && base?.delayed) {
    const key = digest(channel);
    return base.delayed.find(row => row.key === key && row.entry.as_of_turn === base.snapshot.tick - channel.delay_turns)?.entry;
  }
  const node = historical[channel.delay_turns];
  if (!node) return undefined;
  const world = node.snapshot;
  const target = channel.target_scope;
  let value: IntelEntry["value"];
  if (target.kind === "passage") {
    if (!own(world.transport_links, target.link_id)) return undefined;
    const passed = passageAvailable(world, target.link_id);
    value = channel.noise_model === "qualitative" ? passed ? "present" : "none" : passed;
  } else {
    const amounts = target.kind === "inventory" ? own(world.actors, target.actor_id)?.inventory
      : own(world.transport_links, target.link_id)?.last_flow;
    if (!amounts || !own(world.commodities, target.good_id)) return undefined;
    const amount = own(amounts, target.good_id) ?? 0;
    if (channel.noise_model === "bounded_band") {
      const step = channel.band_width!;
      const lower = Math.floor(amount / step) * step;
      value = { lower, upper: lower + step };
    } else if (channel.noise_model === "qualitative") value = amount > 0 ? "present" : "none";
    else value = amount;
  }
  return {
    channel_id: channel.channel_id, target, as_of_turn: world.tick, source: channel.source,
    confidence: channel.confidence, is_delayed_or_noisy: channel.delay_turns > 0 || channel.noise_model !== "exact", value,
  };
}

function projectedViews(
  world: CanonicalWorldSnapshot, scope: VisibilityScope, seat: DecisionSeat,
): BriefingPacket["views"] {
  const owners = new Set(scope.owned_actor_ids);
  const allowed = new Set(scope.allowed_query_views);
  const views: Partial<Record<Exclude<QueryView, "intel" | "map" | "capacity">, BriefingEntry[]>> = {};
  if (allowed.has("accounts")) {
    views.accounts = [...owners].sort().flatMap(id => {
      const actor = own(world.actors, id);
      if (!actor) return [];
      const supply_stocks: DisclosedSupplyStock[] = [];
      if (allowed.has("map") && allowed.has("logistics")) {
        const locations = new Set([actor.node_id, ...Object.keys(actor.location_inventory_qty ?? {})]);
        for (const nodeId of locations) {
          const place = freightLocation(world, nodeId);
          if (!place || place.province_id === null || (nodeId !== actor.node_id && !scope.visible_province_ids?.includes(place.province_id))) continue;
          const goods = Object.fromEntries(Object.keys(actor.inventory).flatMap(good => {
            const qty = inventoryAtNode(actor, nodeId, good);
            return qty > 0 ? [[good, qty]] : [];
          }));
          supply_stocks.push({ node_id: nodeId, province_id: place.province_id, goods });
        }
      }
      const portfolios = world.economy_month === undefined ? {} : {
        commercial_inventory: actor.trading_inventory ?? {},
        foreign_wallets: Object.fromEntries(Object.entries(actor.foreign_wallets ?? {}).flatMap(([code, walletId]) => {
          const wallet = own(world.actors, walletId);
          return wallet ? [[code, { cash: wallet.cash, deposits: wallet.deposits }]] : [];
        })),
      };
      return [{ id, value: {
        ...(world.monetary ? { currency: actor.currency! } : {}),
        id, name: actor.name, actor_type: actor.actor_type, market_zone_id: actor.market_zone_id,
        cash: actor.cash, inventory: actor.inventory, isolated_reserves: actor.isolated_reserves,
        ...(actor.earmarked && { earmarked: actor.earmarked, spendable: spendableMoney(actor, world) }),
        deposits: actor.deposits, loans: actor.loans,
        ...(supply_stocks.length ? { supply_stocks } : {}),
        ...portfolios,
      } }];
    });
  }
  if (allowed.has("forces")) {
    views.forces = Object.keys(world.military_forces).sort().flatMap(id => {
      const force = world.military_forces[id]!;
      return owners.has(force.owner_org_id) ? [{ id, value: {
        id, name: force.name, branch: force.branch, headcount: force.headcount,
        equipment_stock: force.equipment_stock, province_id: force.province_id,
        ...(allowed.has("map") && allowed.has("logistics") && force.province_id !== null ? {
          supply_stocks: Object.entries(world.actors[force.owner_org_id]?.unit_supply_stock?.[id] ?? {}).flatMap(([nodeId, stock]) =>
            world.nodes[nodeId]?.province_id === force.province_id ? [{ node_id: nodeId, province_id: force.province_id, goods: stock.quantities }] : []),
        } : {}),
      } }] : [];
    });
  }
  if (allowed.has("logistics")) {
    views.logistics = Object.keys(world.transport_links).sort().flatMap(id =>
      world.transport_links[id]!.in_transit
        .filter(batch => owners.has(batch.owner_id) || owners.has(batch.consignee_id) || owners.has(batch.shipper_id) || owners.has(batch.payer_id))
        .map(batch => ({
          id: batch.batch_id,
          value: { good_id: batch.good_id, qty: batch.qty, eta_tick: batch.eta_tick,
            status: batch.status === "stranded" ? "unavailable" : batch.status },
        })));
  }
  if (allowed.has("mandates")) {
    views.mandates = [...seat.mandate_ids].sort().flatMap(id => {
      const grant = own(world.mandates, id);
      return grant && seat.actor_ids.includes(grant.agent_id) && grant.active && world.tick + 1 >= grant.starts_at_tick &&
        (grant.ends_before_tick === null || world.tick + 1 < grant.ends_before_tick)
        ? [{ id, value: { id, principal_id: grant.principal_id, actor_id: grant.agent_id, target: grant.target_ref,
          action: grant.action, starts_at_tick: grant.starts_at_tick, ends_before_tick: grant.ends_before_tick,
          ...(grant.commitment_terms && { commitment_terms: grant.commitment_terms, maximum: grant.params.maximum }) } }]
        : [];
    });
  }
  if (allowed.has("sna")) {
    views.sna = world.sna_actor_logs.flatMap(row =>
      row.tick === world.tick && (world.economy_month === undefined || row.month === world.economy_month) &&
        typeof row.actor_id === "string" && owners.has(row.actor_id)
        ? [{ id: row.actor_id, value: row }] : []);
  }
  return views;
}

export function createBriefing(
  anchor: RoundAnchor, deadline: string, ancestors: TimelineNode[], scope: VisibilityScope, seat: DecisionSeat,
): BriefingPacket {
  const base = ancestors[0];
  if (!base || base.node_hash !== anchor.base_node_hash) throw new RuntimeError("ERR_STALE_ROUND");
  const views = projectedViews(base.snapshot, scope, seat);
  const intel = scope.allowed_query_views.includes("intel")
    ? [...scope.intel_channels].sort((a, b) => a.channel_id < b.channel_id ? -1 : a.channel_id > b.channel_id ? 1 : 0)
      .flatMap(channel => {
        const observed = collectIntel(channel, ancestors);
        return observed ? [observed] : [];
      }) : [];
  const map = scope.allowed_query_views.includes("map")
    ? createMapProjection(base, "seat", { scope, intel, ancestors }) : undefined;
  const owners = new Set(scope.owned_actor_ids);
  const population = scope.allowed_query_views.includes("sna") && owners.size
    ? populationRows(base.snapshot, id => owners.has(id)) : [];
  const money = scope.allowed_query_views.some(view => ["accounts", "map", "logistics"].includes(view)) ? currenciesAt(base.snapshot) : undefined;
  const payload = { ...anchor, ...(money ? { monetary: money } : {}), ...(population.length ? { population } : {}), seat_id: scope.seat_id, scope_id: scope.scope_id, sim_date: base.sim_date, deadline,
    views, intel, ...(map === undefined ? {} : { map }) };
  return { ...payload, briefing_id: digest(payload) };
}

export function projectFacts(
  receipts: readonly CommandReceipt[], ownCommands: ReadonlySet<Id>, goodUnits?: Readonly<Record<Id, string>>,
  markets: readonly import("@worldsim/core").TurnPreview["markets"][number][] = [],
): SeatFact[] {
  return receipts.filter(receipt => ownCommands.has(receipt.cmd_id)).map(receipt => {
    const batches = receipt.details.shipments;
    const shipments = Array.isArray(batches) ? batches.flatMap(batch =>
      batch && typeof batch === "object" && "batch_id" in batch && typeof batch.batch_id === "string" &&
      typeof batch.qty === "number" && typeof batch.eta_tick === "number"
        ? [{ batch_id: batch.batch_id, qty: batch.qty, eta_tick: batch.eta_tick }] : []) : [];
    const bookings = receipt.details.reservations;
    const reservations = Array.isArray(bookings) ? bookings.flatMap(booking =>
      booking && typeof booking === "object" && !Array.isArray(booking) && typeof booking.batch_id === "string" && typeof booking.qty === "number" &&
      typeof booking.departure_month === "number" && typeof booking.arrival_month === "number"
        ? [{ batch_id: booking.batch_id, qty: booking.qty, departure_month: booking.departure_month, arrival_month: booking.arrival_month }] : []) : [];
    const good = receipt.details.good ?? receipt.details.good_id;
    const unit = typeof good === "string" ? goodUnits?.[good] : undefined;
    const budget = Object.fromEntries(["kind", "currency", "before_cap", "after_cap", "before_pay_per_personnel",
      "pay_per_personnel", "before_wage_share", "wage_share", "before_qty", "qty", "before_max_price", "max_price", "budget_id",
      "budget_line_index","duration_months","last_month","restore_cap"]
      .flatMap(key => {
        const value = receipt.details[key];
        return typeof value === "string" || typeof value === "number" ? [[key, value]] : [];
      }));
    const kind = receipt.details.kind;
    const purpose = kind === "procurement" || kind === "public_works" || kind === "military_upkeep"
      ? `budget_${kind === "public_works" ? "works" : kind === "military_upkeep" ? "military" : kind}/${receipt.details.budget_id}/${receipt.details.budget_line_index}` : undefined;
    const procurement = purpose && receipt.economy_month !== undefined && receipt.details.budget_id ? markets.flatMap(row => {
      const month = row.economy_month;
      if (month === undefined || month < receipt.economy_month! ||
          typeof receipt.details.last_month === "number" && month > receipt.details.last_month) return [];
      const lastRevision = receipts.filter(other => typeof other.details.after_cap === "number" &&
        other.details.budget_id === receipt.details.budget_id && other.details.budget_line_index === receipt.details.budget_line_index &&
        other.details.treasury_id === receipt.details.treasury_id && other.economy_month !== undefined && other.economy_month <= month).at(-1);
      if (lastRevision?.cmd_id !== receipt.cmd_id) return [];
      const matching = row.buys.filter(buy => (buy.purpose === purpose || buy.purpose.startsWith(purpose + "/")) &&
        buy.buyer_id === receipt.details.treasury_id);
      if (!matching.length) return [];
      const goodUnit = goodUnits?.[row.good_id];
      return [{ month, good_id: row.good_id, ...(goodUnit ? { unit: goodUnit } : {}),
        ordered_qty: matching.reduce((n, buy) => n + buy.desired_qty, 0),
        contracted_qty: matching.reduce((n, buy) => n + buy.bought_qty, 0),
        procurement_payment: matching.reduce((n, buy) => n + buy.paid_money, 0) }];
    }) : [];
    const support = receipt.details.commitment_id || receipt.details.delivery_record || receipt.details.stance
      ? Object.fromEntries(["id", "commitment_id", "request_id", "currency", "reserved", "paid", "released", "remaining",
        "delivery_record", "applied_hours", "applied_units", "verified_contacts", "verified_unique", "reason", "stance"].flatMap(key => {
        const value = receipt.details[key];
        return typeof value === "string" || typeof value === "number" ? [[key, value]] : [];
      })) : undefined;
    return { ...(support && { support }), cmd_id: receipt.cmd_id, status: receipt.status, applied_qty: receipt.applied_qty, effective_tick: receipt.effective_tick,
      ...(receipt.economy_month !== undefined ? { economy_month: receipt.economy_month } : {}),
      requested_qty: receipt.requested_qty, approved_qty: receipt.approved_qty,
      ...(typeof good === "string" ? { good_id: good } : {}), ...(unit ? { unit } : {}),
      ...(typeof receipt.details.after_cap === "number" ? { budget: {
        ...budget, periodicity: "monthly",
        ...(typeof budget.qty === "number" && typeof budget.max_price === "number"
          ? { quantity_basis: unit ?? "engine_unit", price_basis: "per_engine_unit",
            qty_times_limit_price: budget.qty * budget.max_price } : {}),
      } } : {}),
      ...(procurement.length ? { procurement } : {}),
      ...(receipt.details.reason === "dependency_not_fulfilled" ? { reason: "dependency_not_fulfilled" as const } : {}),
      ...(shipments.length ? { shipments } : {}), ...(reservations.length ? { reservations } : {}) };
  });
}
