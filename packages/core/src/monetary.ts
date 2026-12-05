import type { Actor, Commodity, Id, TransportLink } from "./domain.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { lookup, orderedValues, requireEntry } from "./state.js";

export interface MonetarySystem {
  version: "fixed-v1";
  reference_currency: Id;
  currencies: Record<Id, { name: string; decimals: number; opening_rate: number }>;
  rates: Record<Id, { rate: number; source: string; effective_date: string; version: Id }>;
  reserves: Record<Id, Id>;
  /** When present, only these directed conversions can be executed. */
  channels?: { from: Id; to: Id; receive_account: Id; pay_account: Id }[];
  invoices?: { from_zone: Id; to_zone: Id; good_id?: Id; currency: Id; unit_price?: number }[];
}

export function actorCurrency(world: CanonicalWorldSnapshot, actor: Readonly<Actor>): Id | undefined {
  return world.monetary ? actor.currency : undefined;
}

export function sameCurrency(world: CanonicalWorldSnapshot, left: Readonly<Actor>, right: Readonly<Actor>): boolean {
  return !world.monetary || (left.currency !== undefined && left.currency === right.currency);
}

export function exchange(world: CanonicalWorldSnapshot, qty: number, from: Id, to: Id): number | undefined {
  if (from === to) return qty;
  const rates = world.monetary?.rates;
  const source = rates && lookup(rates, from);
  const target = rates && lookup(rates, to);
  if (!source || !target) return undefined;
  const result = qty * source.rate / target.rate;
  return Number.isFinite(result) ? result : undefined;
}

export function openingPrice(world: CanonicalWorldSnapshot, zone: Id, good: Readonly<Commodity>): number {
  const currency = world.market_zones[zone]?.currency;
  const rate = world.monetary && currency ? lookup(world.monetary.currencies, currency)?.opening_rate : undefined;
  return good.base_price / (rate ?? 1);
}

export function priceFloor(world: CanonicalWorldSnapshot, zone: Id): number {
  const currency = world.market_zones[zone]?.currency;
  const rate = world.monetary && currency ? lookup(world.monetary.currencies, currency)?.opening_rate : undefined;
  return 0.05 / (rate ?? 1);
}

export function linkFees(world: CanonicalWorldSnapshot, link: Readonly<TransportLink>, payer?: Readonly<Actor>): number {
  const freight = payer?.id === link.carrier_org_id ? 0 : link.unit_freight_cost;
  const tariff = payer?.id === link.customs_org_id ? 0 : link.unit_tariff;
  if (!world.monetary) return freight + tariff;
  const target = payer?.currency ?? world.monetary.reference_currency;
  const cost = (qty: number, account: Id | null) => qty === 0 ? 0 :
    exchange(world, qty, requireEntry(world.actors, account ?? "", "收费方").currency!, target) ?? Infinity;
  return cost(freight, link.carrier_org_id) + cost(tariff, link.customs_org_id);
}

export function validateMonetary(world: WorldState): void {
  const money = world.monetary;
  if (!money) return;
  if (money.version !== "fixed-v1" || lookup(money.rates, money.reference_currency)?.rate !== 1 ||
    lookup(money.currencies, money.reference_currency)?.opening_rate !== 1) throw new Error("记账币与基准汇率无效");
  const currency = (id: Id | undefined) => {
    const row = id && lookup(money.currencies, id);
    if (!row) throw new Error(`未知币种 ${id ?? ""}`);
    return row;
  };
  for (const [code, record] of Object.entries(money.currencies)) {
    if (!code || !record.name || !(record.opening_rate > 0) || !Number.isFinite(record.opening_rate) ||
      !Number.isInteger(record.decimals) || record.decimals < 0 || record.decimals > 6) throw new Error(`币种无效 ${code}`);
  }
  for (const [code, quote] of Object.entries(money.rates)) {
    currency(code);
    if (!(quote.rate > 0) || !Number.isFinite(quote.rate) || !quote.source.trim() || !quote.version ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(quote.effective_date)) throw new Error(`汇率无效 ${code}`);
  }
  const reserve = (code: Id, id: Id) => {
    currency(code);
    const actor = requireEntry(world.actors, id, "清算储备账户");
    if (actor.currency !== code || actor.actor_type !== "organization" || actor.org_kind !== "fx_reserve" ||
      Object.keys(actor.loans).length) throw new Error(`清算储备账户无效 ${id}`);
  };
  for (const [code, id] of Object.entries(money.reserves)) reserve(code, id);
  const channels = new Set<string>();
  for (const row of money.channels ?? []) {
    const key = JSON.stringify([row.from, row.to]);
    if (row.from === row.to || channels.has(key)) throw new Error("重复或同币清算渠道");
    channels.add(key);
    reserve(row.from, row.receive_account);
    reserve(row.to, row.pay_account);
  }
  for (const zone of orderedValues(world.market_zones)) currency(zone.currency);
  for (const actor of orderedValues(world.actors)) {
    currency(actor.currency);
    const check = (id: Id) => {
      if (!sameCurrency(world, actor, requireEntry(world.actors, id, "本币合同主体"))) throw new Error(`本币合同币种不符 ${actor.id}/${id}`);
    };
    for (const id of [...Object.keys(actor.deposits), ...Object.keys(actor.loans)]) check(id);
    if ("preferred_credit_pool_id" in actor && actor.preferred_credit_pool_id) check(actor.preferred_credit_pool_id);
    if (actor.actor_type === "organization" && actor.tax_recipient_id) check(actor.tax_recipient_id);
    if (actor.actor_type === "credit_pool") {
      for (const id of Object.keys(actor.deposits_in)) check(id);
      for (const loan of orderedValues(actor.loans_out)) {
        check(loan.borrower_id);
        if (loan.guarantor_id) check(loan.guarantor_id);
      }
    }
  }
  for (const claim of orderedValues(world.claims)) {
    const payer = requireEntry(world.actors, claim.payer_id, "索取支付方");
    const payee = requireEntry(world.actors, claim.payee_id, "索取权人");
    if (claim.asset === "money" && !sameCurrency(world, payer, payee)) throw new Error(`仅支持本币索取权 ${claim.id}`);
  }
  for (const unit of orderedValues(world.units)) {
    const operator = requireEntry(world.actors, unit.operator_id, "经营者");
    if (operator.currency !== world.market_zones[unit.market_zone_id]?.currency ||
      unit.labor_bindings.some(binding => !sameCurrency(world, operator, requireEntry(world.actors, binding.pop_id, "工人")))) {
      throw new Error(`生产计价或工资币种不符 ${unit.id}`);
    }
  }
  const invoices = new Set<string>();
  for (const row of money.invoices ?? []) {
    currency(row.currency);
    const key = JSON.stringify([row.from_zone, row.to_zone, row.good_id ?? null]);
    if (row.from_zone === row.to_zone || invoices.has(key) ||
      (row.unit_price !== undefined && (!(row.unit_price > 0) || !Number.isFinite(row.unit_price)))) throw new Error("贸易计价条款无效");
    invoices.add(key);
    requireEntry(world.market_zones, row.from_zone, "报价起运市场区");
    requireEntry(world.market_zones, row.to_zone, "报价目的市场区");
    if (row.good_id) requireEntry(world.commodities, row.good_id, "贸易商品");
  }
}
