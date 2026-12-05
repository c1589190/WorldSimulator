import { SKILL_ORDER, type Amounts, type Id } from "./domain.js";
import { validateMonetary } from "./monetary.js";
import type { WorldState } from "./snapshot.js";
import { finiteQuantity, orderedKeys, orderedValues, requireEntry } from "./state.js";

function counts(data: Readonly<Amounts>, context: string): void {
  for (const id of orderedKeys(data)) finiteQuantity(data[id]!, `${context}/${id}`);
}

function fraction(value: number, label: string): void {
  finiteQuantity(value, label);
  if (value > 1) throw new RangeError(`${label}须不大于 1`);
}

export function validateOpening(world: WorldState): void {
  if (world.schema_version !== 1 || !Number.isSafeInteger(world.tick) || world.tick < 0 ||
    world.tick >= Number.MAX_SAFE_INTEGER) throw new Error("期初快照版本或期次无效");
  const tables: ReadonlyArray<readonly [string, Readonly<Record<Id, { readonly id: Id }>>]> = [
    ["节点", world.nodes], ["市场区", world.market_zones], ["通道", world.transport_links],
    ["商品", world.commodities], ["生产资料", world.funds], ["工艺", world.recipes], ["主体", world.actors],
    ["生产单位", world.units], ["项目", world.projects], ["扩建订单", world.expansion_orders],
    ["在读批次", world.school_reservoirs], ["编制", world.military_forces], ["授权", world.mandates], ["索取", world.claims],
  ];
  for (const [table, records] of tables) {
    if (!records || Array.isArray(records) || typeof records !== "object") throw new Error(`期初缺少${table}表`);
    for (const id of orderedKeys(records)) {
      if (!id || records[id]?.id !== id) throw new Error(`${table}键与全局编号不一致 ${id}`);
    }
  }
  validateMonetary(world);
  const store = (stock: Amounts, context: string) => {
    counts(stock, context);
    for (const id of orderedKeys(stock)) {
      if (requireEntry(world.commodities, id, "库存商品").kind !== "flow") throw new Error(`库存包含不可囤积服务 ${context}/${id}`);
    }
  };
  for (const actor of orderedValues(world.actors)) {
    requireEntry(world.nodes, actor.node_id, "账户节点");
    requireEntry(world.market_zones, actor.market_zone_id, "账户市场区");
    finiteQuantity(actor.cash, `${actor.id}现金`);
    store(actor.inventory, actor.id);
    store(actor.isolated_reserves, actor.id);
    counts(actor.deposits, `${actor.id}存款`);
    counts(actor.loans, `${actor.id}借款`);
    if (actor.actor_type === "pop") {
      fraction(actor.participation_rate, `${actor.id}参与率`);
      fraction(actor.savings_propensity, `${actor.id}储蓄倾向`);
      finiteQuantity(actor.labor_efficiency_mod, `${actor.id}劳动效率`);
      finiteQuantity(actor.hours_per_worker, `${actor.id}工时`);
      finiteQuantity(actor.youth, `${actor.id}未成年人`);
      finiteQuantity(actor.elderly_disabled, `${actor.id}老弱人口`);
      for (const tier of SKILL_ORDER) finiteQuantity(actor.working_age_by_tier[tier], `${actor.id}/${tier}`);
    } else if (actor.actor_type === "organization") {
      fraction(actor.reserve_spoilage_rate, `${actor.id}储备损耗率`);
      fraction(actor.tax_rate, `${actor.id}税率`);
      if (actor.tax_cash_buffer !== undefined) finiteQuantity(actor.tax_cash_buffer, `${actor.id}计税流动资金底数`);
      if (actor.tax_recipient_id !== undefined) {
        const recipient = requireEntry(world.actors, actor.tax_recipient_id, "征税主体");
        if (recipient.actor_type !== "organization" || recipient.id === actor.id) throw new Error(`征税主体无效 ${actor.id}`);
      }
    } else if (actor.actor_type === "credit_pool") {
      fraction(actor.reserve_ratio, `${actor.id}准备金率`);
      fraction(actor.min_capital_ratio, `${actor.id}资本充足率`);
      finiteQuantity(actor.base_interest_rate, `${actor.id}贷款利率`);
      finiteQuantity(actor.deposit_interest_rate, `${actor.id}存款利率`);
      counts(actor.deposits_in, `${actor.id}应付存款`);
    } else if (actor.actor_type === "external_market") {
      counts(actor.sell_offers, `${actor.id}出口季配额`);
      counts(actor.buy_caps, `${actor.id}进口季配额`);
    } else throw new Error("未知账户类型");
  }
  for (const unit of orderedValues(world.units)) {
    requireEntry(world.nodes, unit.node_id, "生产节点");
    requireEntry(world.market_zones, unit.market_zone_id, "生产市场区");
    requireEntry(world.actors, unit.operator_id, "经营者");
    requireEntry(world.recipes, unit.active_recipe_id, "生产工艺");
    fraction(unit.line_efficiency, `${unit.id}产线效率`);
    finiteQuantity(unit.target_stock_periods, `${unit.id}目标库存期数`);
    for (const binding of unit.labor_bindings) {
      if (!binding.id || !SKILL_ORDER.includes(binding.skill_tier) || world.actors[binding.pop_id]?.actor_type !== "pop" ||
        !Number.isSafeInteger(binding.priority)) throw new Error(`用工条目无效 ${unit.id}`);
      finiteQuantity(binding.requested_workers, `${unit.id}/${binding.id}用工量`);
      finiteQuantity(binding.wage_per_hour, `${unit.id}/${binding.id}时薪`);
    }
  }
  for (const fund of orderedValues(world.funds)) {
    requireEntry(world.nodes, fund.node_id, "生产资料节点");
    requireEntry(world.actors, fund.owner_id, "生产资料产权方");
    requireEntry(world.actors, fund.operator_id, "生产资料经营方");
    finiteQuantity(fund.capacity, `${fund.id}产能`);
    fraction(fund.depreciation_rate, `${fund.id}折旧率`);
    if (fund.depletable_reserve !== null) finiteQuantity(fund.depletable_reserve, `${fund.id}储量`);
  }
  for (const recipe of orderedValues(world.recipes)) {
    if (!(recipe.fund_per_scale > 0) || !Number.isFinite(recipe.fund_per_scale)) throw new Error(`工艺基金系数无效 ${recipe.id}`);
    store(recipe.flow_inputs, `${recipe.id}投入`);
    counts(recipe.flow_outputs, `${recipe.id}产出`);
    counts(recipe.labor_reqs, `${recipe.id}工时`);
    for (const good of orderedKeys(recipe.flow_outputs)) requireEntry(world.commodities, good, "产出商品");
    if (recipe.education && (!Number.isSafeInteger(recipe.education.duration) || recipe.education.duration < 1)) {
      throw new Error(`教育工艺期限无效 ${recipe.id}`);
    }
  }
  for (const claim of orderedValues(world.claims)) {
    requireEntry(world.actors, claim.payer_id, "索取支付方");
    requireEntry(world.actors, claim.payee_id, "索取权人");
    finiteQuantity(claim.rate_or_amount, `${claim.id}应计量`);
    finiteQuantity(claim.arrears, `${claim.id}欠额`);
  }
  for (const mandate of orderedValues(world.mandates)) fraction(mandate.fee_rate, `${mandate.id}代理报酬率`);
  for (const link of orderedValues(world.transport_links)) {
    requireEntry(world.market_zones, link.from_zone_id, "起运市场区");
    requireEntry(world.market_zones, link.to_zone_id, "到达市场区");
    requireEntry(world.actors, link.carrier_org_id, "承运方");
  }
}
