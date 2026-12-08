import type { Actor, Commodity, Id, TransportLink } from "./domain.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { lookup, orderedValues, requireEntry } from "./state.js";

export interface CurrencyAuthority {
  readonly currency_id: Id;
  readonly issuer_country_id: Id;
  readonly issuer_org_id: Id;
  readonly reserve_org_id?: Id | null;
  policy_rate: number;
  discount_window_enabled: boolean;
  lolr_collateral_haircut: number;
  lolr_monthly_limit: number;
  monetization_limit_per_quarter: number;
  fx_regime: "floating" | "managed" | "fixed";
  fx_band?: { lower: number | null; upper: number | null };
}

export interface MonetarySystem {
  version: "fixed-v1" | "market-v1";
  reference_currency: Id;
  reporting_currency?: Id;
  currencies: Record<Id, { name: string; decimals: number; opening_rate: number; issuer_country_id?: Id }>;
  rates: Record<Id, { rate: number; source: string; effective_date: string; version: Id }>;
  reserves: Record<Id, Id>;
  /** When present, only these directed conversions can be executed. */
  channels?: { from: Id; to: Id; receive_account: Id; pay_account: Id; monthly_quota?: number }[];
  invoices?: { from_zone: Id; to_zone: Id; good_id?: Id; currency: Id; unit_price?: number }[];
  order_book?: Record<Id, { demand: number; supply: number; private_sales?: number; thin: boolean }>;
  rate_history?: Record<Id, number>[];
  authorities?: Record<Id, CurrencyAuthority>;
}

export function currencyAuthority(world: CanonicalWorldSnapshot, currencyId: Id | undefined): CurrencyAuthority | undefined {
  return currencyId ? lookup(world.monetary?.authorities ?? {}, currencyId) : undefined;
}

export function actorCurrency(world: CanonicalWorldSnapshot, actor: Readonly<Actor>): Id | undefined {
  return world.monetary ? actor.currency : undefined;
}

export function currencyScale(world: CanonicalWorldSnapshot, currency: Id | undefined): number | undefined {
  if (world.economy_month === undefined || !world.monetary || !currency) return undefined;
  const spec = lookup(world.monetary.currencies, currency);
  return spec ? 10 ** spec.decimals : undefined;
}

export function quantizeMoney(
  world: CanonicalWorldSnapshot, currency: Id | undefined, value: number, mode: "round" | "floor" | "ceil" = "round",
): { qty: number; minor_units?: number } {
  const scale = currencyScale(world, currency);
  if (!scale) return { qty: value };
  const raw = value * scale;
  const units = mode === "floor" ? Math.floor(raw + 1e-9) : mode === "ceil" ? Math.ceil(raw - 1e-9) : Math.round(raw);
  if (!Number.isSafeInteger(units)) return { qty: value };
  return { qty: units / scale, minor_units: units };
}

/** Split a monetary total across weighted recipients on the currency minor-unit grid (largest remainder). */
export function allocateMinorUnits(
  world: CanonicalWorldSnapshot, currency: Id | undefined, total: number, weights: readonly number[],
): number[] {
  const weightSum = weights.reduce((sum, weight) => sum + Math.max(0, weight), 0);
  if (total <= 0 || weightSum <= 0) return weights.map(() => 0);
  const scale = currencyScale(world, currency);
  if (!scale) return weights.map(weight => Math.max(0, weight) / weightSum * total);
  const totalUnits = Math.round(total * scale);
  if (!Number.isSafeInteger(totalUnits) || totalUnits <= 0) return weights.map(() => 0);
  const exact = weights.map((weight, index) => {
    const share = Math.max(0, weight) / weightSum * totalUnits;
    const base = Math.floor(share);
    return { index, base, remainder: share - base };
  });
  let leftover = totalUnits - exact.reduce((sum, item) => sum + item.base, 0);
  const ranked = [...exact].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; i < ranked.length && leftover > 0; i++) {
    ranked[i]!.base++;
    leftover--;
  }
  const result = new Array<number>(weights.length).fill(0);
  for (const item of exact) result[item.index] = item.base / scale;
  return result;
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
  const market = world.market_zones[zone];
  const currency = market?.decree?.unit_of_account ?? market?.currency;
  const rate = world.monetary && currency ? lookup(world.monetary.currencies, currency)?.opening_rate : undefined;
  return good.base_price / (rate ?? 1);
}

export function liveParityPrice(world: CanonicalWorldSnapshot, zone: Id, good: Readonly<Commodity>): number {
  const market = world.market_zones[zone];
  const currency = market?.decree?.unit_of_account ?? market?.currency;
  const rate = world.monetary && currency
    ? (world.economy_month !== undefined
        ? lookup(world.monetary.rates, currency)?.rate ?? lookup(world.monetary.currencies, currency)?.opening_rate
        : lookup(world.monetary.currencies, currency)?.opening_rate)
    : undefined;
  return good.base_price / (rate ?? 1);
}

export function priceFloor(world: CanonicalWorldSnapshot, zone: Id): number {
  const market = world.market_zones[zone];
  const currency = market?.decree?.unit_of_account ?? market?.currency;
  const rate = world.monetary && currency
    ? (world.economy_month !== undefined
        ? lookup(world.monetary.rates, currency)?.rate ?? lookup(world.monetary.currencies, currency)?.opening_rate
        : lookup(world.monetary.currencies, currency)?.opening_rate)
    : undefined;
  return 0.05 / (rate ?? 1);
}

export function effectiveUnitTariff(
  world: CanonicalWorldSnapshot,
  link: Readonly<TransportLink>,
  goodId?: Id,
  unitPrice?: number,
  priceCurrency?: Id,
): number {
  const unitPart = goodId && link.good_unit_tariffs?.[goodId] !== undefined
    ? link.good_unit_tariffs[goodId]!
    : link.unit_tariff;
  const rate = goodId && link.good_ad_valorem_tariffs?.[goodId] !== undefined
    ? link.good_ad_valorem_tariffs[goodId]!
    : (link.ad_valorem_tariff ?? 0);
  if (!(rate > 0) || !(unitPrice && unitPrice > 0)) return unitPart;
  const customs = link.customs_org_id ? world.actors[link.customs_org_id] : undefined;
  const customsCurrency = customs?.currency ?? world.market_zones[link.to_zone_id]?.currency;
  const convertedPrice = world.monetary && priceCurrency && customsCurrency && priceCurrency !== customsCurrency
    ? exchange(world, unitPrice, priceCurrency, customsCurrency)
    : unitPrice;
  if (convertedPrice === undefined || !Number.isFinite(convertedPrice)) return unitPart;
  return unitPart + convertedPrice * rate;
}

export function linkFees(
  world: CanonicalWorldSnapshot,
  link: Readonly<TransportLink>,
  payer?: Readonly<Actor>,
  goodId?: Id,
  unitPrice?: number,
  priceCurrency?: Id,
): number {
  const freight = payer?.id === link.carrier_org_id ? 0 : link.unit_freight_cost;
  const rawTariff = effectiveUnitTariff(world, link, goodId, unitPrice, priceCurrency);
  const tariff = payer?.id === link.customs_org_id ? 0 : rawTariff;
  if (!world.monetary) return freight + tariff;
  const target = payer?.currency ?? world.monetary.reference_currency;
  const cost = (qty: number, account: Id | null) => qty === 0 ? 0 :
    exchange(world, qty, requireEntry(world.actors, account ?? "", "收费方").currency!, target) ?? Infinity;
  return cost(freight, link.carrier_org_id) + cost(tariff, link.customs_org_id);
}

export function validateMonetary(world: WorldState): void {
  const money = world.monetary;
  if (!money) return;
  if ((money.version !== "fixed-v1" && money.version !== "market-v1") || lookup(money.rates, money.reference_currency)?.rate !== 1 ||
    lookup(money.currencies, money.reference_currency)?.opening_rate !== 1) throw new Error("记账币与基准汇率无效");
  const currency = (id: Id | undefined) => {
    const row = id && lookup(money.currencies, id);
    if (!row) throw new Error(`未知币种 ${id ?? ""}`);
    return row;
  };
  if (money.reporting_currency) currency(money.reporting_currency);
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
    if (row.monthly_quota !== undefined && (!Number.isFinite(row.monthly_quota) || row.monthly_quota < 0)) {
      throw new Error("外汇通道月配额无效");
    }
    channels.add(key);
    reserve(row.from, row.receive_account);
    reserve(row.to, row.pay_account);
  }
  for (const [id, auth] of Object.entries(money.authorities ?? {})) {
    if (id !== auth.currency_id) throw new Error(`货币发行权限键不一致 ${id}`);
    currency(auth.currency_id);
    const issuer = requireEntry(world.actors, auth.issuer_org_id, "货币发行机构");
    if (issuer.actor_type !== "organization" || issuer.org_kind !== "issuer" || issuer.currency !== auth.currency_id) {
      throw new Error(`货币发行机构无效 ${id}`);
    }
    if (auth.reserve_org_id) {
      const res = requireEntry(world.actors, auth.reserve_org_id, "货币储备账户");
      if (res.actor_type !== "organization" || res.currency !== auth.currency_id) {
        throw new Error(`货币储备账户无效 ${id}`);
      }
    }
    if (!Number.isFinite(auth.policy_rate) || auth.policy_rate < 0 ||
      !Number.isFinite(auth.lolr_collateral_haircut) || auth.lolr_collateral_haircut < 0 || auth.lolr_collateral_haircut > 1 ||
      !Number.isFinite(auth.lolr_monthly_limit) || auth.lolr_monthly_limit < 0 ||
      !Number.isFinite(auth.monetization_limit_per_quarter) || auth.monetization_limit_per_quarter < 0 ||
      !["floating", "managed", "fixed"].includes(auth.fx_regime)) {
      throw new Error(`货币制度参数无效 ${id}`);
    }
  }
  for (const zone of orderedValues(world.market_zones)) {
    currency(zone.currency);
    if (zone.price_currency !== undefined) currency(zone.price_currency);
    if (zone.decree) {
      currency(zone.decree.unit_of_account);
      if (!zone.decree.tax_currencies.length) throw new Error(`市场法令缺少纳税币种 ${zone.id}`);
      for (const code of zone.decree.tax_currencies) currency(code);
      if (zone.decree.settlement_policy.mode === "multi_currency" && zone.decree.settlement_policy.allowed_currencies !== "any") {
        for (const code of zone.decree.settlement_policy.allowed_currencies) currency(code);
      }
    }
  }
  const ownedWallets = new Set<Id>();
  for (const actor of orderedValues(world.actors)) {
    currency(actor.currency);
    for (const [code, qty] of Object.entries(actor.cash_by_currency ?? {})) {
      currency(code);
      if (code === actor.currency) throw new Error(`多币钱包不得重复存放记账本币 ${actor.id}/${code}`);
      if (!Number.isFinite(qty) || qty < 0) throw new RangeError(`多币钱包余额无效 ${actor.id}/${code}`);
    }
    const check = (id: Id) => {
      if (!sameCurrency(world, actor, requireEntry(world.actors, id, "本币合同主体"))) throw new Error(`本币合同币种不符 ${actor.id}/${id}`);
    };
    for (const id of [...Object.keys(actor.deposits), ...Object.keys(actor.loans)]) check(id);
    if ("preferred_credit_pool_id" in actor && actor.preferred_credit_pool_id) check(actor.preferred_credit_pool_id);
    if (actor.actor_type === "organization" && actor.tax_recipient_id) check(actor.tax_recipient_id);
    for (const [code, id] of Object.entries(actor.foreign_wallets ?? {})) {
        const wallet = requireEntry(world.actors, id, "外币子账户");
        if (ownedWallets.has(id) || code === actor.currency || wallet.currency !== code ||
          wallet.country_id !== actor.country_id || wallet.actor_type !== "organization" ||
          wallet.org_kind !== "foreign_wallet" || Object.keys(wallet.foreign_wallets ?? {}).length > 0) {
          throw new Error(`外币子账户归属无效 ${actor.id}/${id}`);
        }
        ownedWallets.add(id);
    }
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
    if (claim.currency !== undefined) currency(claim.currency);
    else if (claim.asset === "money" &&
      !world.market_zones[payer.market_zone_id]?.decree &&
      !world.market_zones[payee.market_zone_id]?.decree &&
      !sameCurrency(world, payer, payee)) {
      throw new Error(`仅支持本币索取权 ${claim.id}`);
    }
  }
  for (const unit of orderedValues(world.units)) {
    if (world.market_zones[unit.market_zone_id]?.decree !== undefined) continue;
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
