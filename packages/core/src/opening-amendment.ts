import type { ProductionUnit } from "./domain.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { addAmount, amount, copyWorld, lookup, orderedValues, requireEntry, setAmount } from "./state.js";
import { sameCurrency } from "./monetary.js";
import { receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import { syncBorrower, transferMoney } from "./finance.js";
import { validateOpening } from "./validate.js";

export interface InventoryAmendment {
  readonly kind: "inventory";
  readonly actor_id: string;
  readonly good_id: string;
  readonly before: number;
  readonly after: number;
  readonly source: string;
  readonly reason: string;
}

export interface ExchangeAmendment {
  readonly kind: "exchange_rate";
  readonly currency: string;
  readonly before: number | null;
  readonly after: number;
  readonly source: string;
  readonly reason: string;
  readonly effective_date: string;
}

export interface DynamicEconomyAmendment {
  readonly kind: "dynamic_economy";
  readonly source: string;
  readonly reason: string;
  readonly industries: readonly { actor_id: string; industry_id: string }[];
  readonly construction?: readonly { unit_id: string; terms: NonNullable<ProductionUnit["expansion"]> }[] | undefined;
  readonly portfolio_transfers?: readonly { account_id: string; owner_id: string }[] | undefined;
}

export interface IndustrySpinoutAmendment {
  readonly kind: "industry_spinout";
  readonly source: string;
  readonly reason: string;
  readonly pool_id: string;
  readonly enterprise_id: string;
  readonly unit_ids: readonly string[];
  readonly inventory: Record<string, number>;
  readonly cash: number;
}

export type OpeningAmendment = InventoryAmendment | ExchangeAmendment | DynamicEconomyAmendment | IndustrySpinoutAmendment;

function spinOut(world: WorldState, change: IndustrySpinoutAmendment): void {
  const pool = requireEntry(world.actors, change.pool_id, "原产业账户");
  const buyer = requireEntry(world.actors, change.enterprise_id, "具名经营账户");
  if (world.economy_month === undefined || pool.actor_type !== "organization" || pool.org_kind !== "enterprises" ||
    buyer.actor_type !== "organization" || !["enterprise", "state_enterprise"].includes(buyer.org_kind) ||
    !sameCurrency(world, pool, buyer) || pool.market_zone_id !== buyer.market_zone_id ||
    (buyer.industry_id && buyer.industry_id !== pool.industry_id) || !Number.isFinite(change.cash) || change.cash < 0) {
    throw new Error("产业拆分账户或资金无效");
  }
  const moved = new Set(change.unit_ids);
  if (!moved.size || moved.size !== change.unit_ids.length) throw new Error("产业拆分须选择不同生产单位");
  const fundIds = new Set<string>();
  for (const id of moved) {
    const unit = requireEntry(world.units, id, "拆分生产单位");
    if (unit.operator_id !== pool.id) throw new Error("生产单位不属于原产业账户 " + id);
    for (const assetId of unit.bound_fund_ids) fundIds.add(assetId);
  }
  if (orderedValues(world.units).some(unit => !moved.has(unit.id) && unit.bound_fund_ids.some(id => fundIds.has(id)))) {
    throw new Error("共用设施的使用权须在拆分前先分割");
  }
  if (transferMoney(world, pool, buyer, change.cash, "transfer") !== change.cash) throw new Error("拆分现金无足额来源");
  for (const [good, qty] of Object.entries(change.inventory)) {
    if (!Number.isFinite(qty) || qty < 0 || amount(pool.inventory, good) < qty) throw new Error("拆分实物无足额来源 " + good);
    const basis = withdrawInventoryCost(world, pool, good, qty);
    addAmount(pool.inventory, good, -qty);
    receiveInventory(world, buyer, good, qty, "inventory", basis);
  }
  buyer.industry_id = pool.industry_id!;
  for (const id of moved) world.units[id]!.operator_id = buyer.id;
  for (const id of fundIds) {
    const fund = requireEntry(world.funds, id, "拆分经营资产");
    if (fund.operator_id !== pool.id) throw new Error("经营产权与生产单位不符 " + id);
    fund.operator_id = buyer.id;
  }
  for (const order of Object.values(world.expansion_orders)) if (fundIds.has(order.fund_id)) order.operator_id = buyer.id;
  for (const claim of Object.values(world.claims)) if (claim.unit_id && moved.has(claim.unit_id) && claim.payer_id === pool.id) {
    claim.payer_id = buyer.id;
  }
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "credit_pool") continue;
    for (const loan of Object.values(actor.loans_out)) {
      if (loan.borrower_id === pool.id && loan.collateral_fund_id && fundIds.has(loan.collateral_fund_id)) loan.borrower_id = buyer.id;
    }
    syncBorrower(actor, pool);
    syncBorrower(actor, buyer);
  }
}

function migrateQuarter(world: WorldState, change: DynamicEconomyAmendment): void {
  if (world.economy_month !== undefined) throw new Error("该节点已启用月度经济");
  world.economy_month = world.tick * 3;
  const fraction = (rate: number) => -Math.expm1(Math.log1p(-rate) / 3);
  const marked = new Set<string>();
  for (const { account_id, owner_id } of change.portfolio_transfers ?? []) {
    const account = requireEntry(world.actors, account_id, "旧持仓专户");
    const owner = requireEntry(world.actors, owner_id, "真实住户产权人");
    if (account.actor_type !== "organization" || account.org_kind !== "inventory_investor" || marked.has(account_id) ||
      owner.actor_type !== "pop" || owner.market_zone_id !== account.market_zone_id || !sameCurrency(world, owner, account) ||
      orderedValues(world.claims).some(claim => claim.payer_id === account_id || claim.payee_id === account_id) ||
      orderedValues(world.funds).some(fund => fund.owner_id === account_id || fund.operator_id === account_id) ||
      Object.keys(account.isolated_reserves).length || Object.keys(account.public_bonds ?? {}).length || Object.keys(account.public_debt ?? {}).length) {
      throw new Error("持仓专户存在未确权资产、合同或币种冲突 " + account_id);
    }
    marked.add(account_id);
    for (const code of Object.keys(account.foreign_wallets ?? {})) {
      if (owner.foreign_wallets?.[code]) throw new Error("需先处理重叠的外币钱包 " + code);
      (owner.foreign_wallets ??= {})[code] = account.foreign_wallets![code]!;
    }
    delete account.foreign_wallets;
    for (const [good, qty] of Object.entries(account.inventory)) addAmount(owner.trading_inventory ??= {}, good, qty);
    for (const [good, qty] of Object.entries(account.trading_inventory ?? {})) addAmount(owner.trading_inventory ??= {}, good, qty);
    account.inventory = {};
    delete account.trading_inventory;
    owner.cash += account.cash;
    account.cash = 0;
    for (const bank of orderedValues(world.actors)) {
      if (bank.actor_type !== "credit_pool") continue;
      const deposit = amount(account.deposits, bank.id);
      if (deposit > 0) {
        delete bank.deposits_in[account_id];
        addAmount(bank.deposits_in, owner_id, deposit);
        addAmount(owner.deposits, bank.id, deposit);
      }
      for (const loan of Object.values(bank.loans_out)) if (loan.borrower_id === account_id) loan.borrower_id = owner_id;
      addAmount(owner.loans, bank.id, amount(account.loans, bank.id));
    }
    account.deposits = {};
    account.loans = {};
  }
  for (const { actor_id, industry_id } of change.industries) {
    const actor = requireEntry(world.actors, actor_id, "产业经营账户");
    if (actor.actor_type !== "organization" || !["enterprise", "enterprises"].includes(actor.org_kind) ||
      !industry_id || marked.has(actor_id) || !orderedValues(world.units).some(unit => unit.operator_id === actor_id)) {
      throw new Error("产业映射无效 " + actor_id);
    }
    actor.org_kind = "enterprises";
    actor.industry_id = industry_id;
    marked.add(actor_id);
  }
  for (const { unit_id, terms } of change.construction ?? []) {
    const unit = requireEntry(world.units, unit_id, "可扩建生产单位");
    if (!marked.has(unit.operator_id) || unit.expansion) throw new Error("扩建方案无有效产业归属或重复 " + unit_id);
    unit.expansion = structuredClone(terms);
  }
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type === "pop") {
      actor.hours_per_worker /= 3;
      for (const basket of [actor.l1_per_capita, actor.l2_per_capita, actor.l3_per_capita]) {
        for (const id of Object.keys(basket)) basket[id]! /= 3;
      }
    } else if (actor.actor_type === "organization") {
      actor.reserve_spoilage_rate = fraction(actor.reserve_spoilage_rate);
      for (const id of Object.keys(actor.stock_spoilage_rates ?? {})) actor.stock_spoilage_rates![id] = fraction(actor.stock_spoilage_rates![id]!);
    } else if (actor.actor_type === "credit_pool") {
      actor.base_interest_rate = Math.expm1(Math.log1p(actor.base_interest_rate) / 3);
      actor.deposit_interest_rate = Math.expm1(Math.log1p(actor.deposit_interest_rate) / 3);
      for (const loan of Object.values(actor.loans_out)) {
        loan.originated_tick *= 3;
        loan.term_ticks *= 3;
        loan.overdue_ticks *= 3;
        loan.overdue_threshold *= 3;
        loan.interest_rate = Math.expm1(Math.log1p(loan.interest_rate) / 3);
        loan.amortization_rate = fraction(loan.amortization_rate);
      }
    } else {
      for (const quota of [actor.sell_offers, actor.buy_caps]) for (const good of Object.keys(quota)) quota[good]! /= 3;
    }
  }
  for (const unit of orderedValues(world.units)) {
    unit.conversion_remaining_ticks *= 3;
    for (const binding of unit.labor_bindings) {
      binding.contract_months = 3;
      binding.signed_month = Math.max(0, (binding.renew_from_tick ?? (world.tick + 1)) * 3 - 3);
    }
  }
  for (const recipe of orderedValues(world.recipes)) {
    recipe.fund_per_scale *= 3;
    recipe.conversion_ticks *= 3;
    if (recipe.education) recipe.education.duration *= 3;
  }
  for (const reservoir of orderedValues(world.school_reservoirs)) {
    reservoir.grad_tick *= 3;
    reservoir.required_ticks *= 3;
    reservoir.completed_ticks *= 3;
  }
  for (const order of orderedValues(world.expansion_orders)) order.remaining_ticks *= 3;
  for (const fund of orderedValues(world.funds)) fund.depreciation_rate = fraction(fund.depreciation_rate);
  for (const claim of orderedValues(world.claims)) {
    if (claim.rule_type === "fixed" || claim.rule_type === "fixed_goods") claim.rate_or_amount /= 3;
    claim.overdue_ticks *= 3;
    claim.overdue_threshold *= 3;
  }
  for (const link of orderedValues(world.transport_links)) {
    link.phys_capacity /= 3;
    link.transit_delay *= 3;
    for (const batch of link.in_transit) batch.eta_tick *= 3;
  }
}

export function applyOpeningAmendment(snapshot: CanonicalWorldSnapshot, change: OpeningAmendment): CanonicalWorldSnapshot {
  const world = copyWorld(snapshot);
  if (typeof change.source !== "string" || !change.source.trim() || typeof change.reason !== "string" || !change.reason.trim() ||
    ((change.kind === "inventory" || change.kind === "exchange_rate") && (!Number.isFinite(change.after) || change.before === change.after))) {
    throw new Error("期初更正无效或数值未变更");
  }
  if (change.kind === "inventory") {
    const actor = lookup(world.actors, change.actor_id);
    if (!actor || !lookup(world.commodities, change.good_id) || change.after < 0 ||
      amount(actor.inventory, change.good_id) !== change.before) throw new Error("期初库存更正无效或原余额已变更");
    setAmount(actor.inventory, change.good_id, change.after);
  } else if (change.kind === "exchange_rate") {
    const money = world.monetary;
    const previous = money && lookup(money.rates, change.currency);
    if (!money || !lookup(money.currencies, change.currency) || change.currency === money.reference_currency ||
      !(change.after > 0) || (previous?.rate ?? null) !== change.before ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(change.effective_date) ||
      (previous && change.effective_date < previous.effective_date)) throw new Error("期初汇率无效或原报价已变更");
    const date = new Date(change.effective_date + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== change.effective_date) throw new Error("汇率生效日期无效");
    const sequence = Number(previous?.version.match(/\/(\d+)$/u)?.[1] ?? 0) + 1;
    money.rates[change.currency] = { rate: change.after, source: change.source, effective_date: change.effective_date,
      version: ["fx", change.currency, world.tick, change.effective_date, change.after, sequence].join("/") };
  } else if (change.kind === "dynamic_economy") migrateQuarter(world, change);
  else if (change.kind === "industry_spinout") spinOut(world, change);
  else throw new Error("未知期初更正");
  validateOpening(world);
  return world;
}
