import { SKILL_ORDER, type Amounts, type Id } from "./domain.js";
import { validateMonetary } from "./monetary.js";
import { validatePersonnel } from "./personnel-reform.js";
import { validateSupport } from "./political-support.js";
import { auditTreaties } from "./treaty-payments.js";
import { auditCommitments } from "./commitments.js";
import { validateCommandPowers } from "./directives.js";
import { validateMilitaryFormations } from "./military-formation.js";
import { validateInfrastructure } from "./infrastructure.js";
import { validateFreightNetwork } from "./node-freight.js";
import { validateFreightReservations } from "./freight-reservations.js";
import { validateWaterborne } from "./waterborne.js";
import type { WorldState } from "./snapshot.js";
import { finiteQuantity, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry, sumAmounts } from "./state.js";

function counts(data: Readonly<Amounts>, context: string): void {
  for (const id of orderedKeys(data)) finiteQuantity(data[id]!, `${context}/${id}`);
}

function fraction(value: number, label: string): void {
  finiteQuantity(value, label);
  if (value > 1) throw new RangeError(`${label}须不大于 1`);
}

export function validateOpening(world: WorldState): void {
  if(Object.hasOwn(world,"conflicts"))throw new Error("旧案件存档不受支持");
  for(const region of Object.values(world.overlay?.stat_regions??{}))if(region.capital!==undefined&&(!region.province_ids.includes(region.capital)||!world.overlay?.province_controls[region.capital]))throw new Error("无效州首府");
  if (world.schema_version !== 1 || !Number.isSafeInteger(world.tick) || world.tick < 0 ||
    world.tick >= Number.MAX_SAFE_INTEGER) throw new Error("期初快照版本或期次无效");
  if (world.economy_month !== undefined && (!Number.isSafeInteger(world.economy_month) || world.economy_month < 0 ||
    world.economy_month >= Number.MAX_SAFE_INTEGER - 3)) throw new Error("期初经济月份无效");
  for (const regime of Object.values(world.state_economy ?? {})) {
    const budget = regime.budget;
    if (!budget) continue;
    for (const line of budget.lines) {
      const term = line.cap_term;
      if (term !== undefined && (!term || world.economy_month === undefined || !Number.isSafeInteger(term.last_month) ||
          term.last_month <= world.economy_month || term.last_month < budget.effective_from_month ||
          (budget.expires_after_month !== null && term.last_month > budget.expires_after_month) ||
          !Number.isFinite(term.restore_cap) || term.restore_cap < 0))
        throw new Error("临时预算上限的恢复条款或剩余期限无效");
    }
  }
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
  validateSupport(world);
  auditCommitments(world);
  auditTreaties(world);
  validateMilitaryFormations(world);
  validateCommandPowers(world);
  for (const gov of Object.values(world.government?.countries ?? {})) validatePersonnel(world,gov);
  validateInfrastructure(world);
  validateFreightNetwork(world);
  validateFreightReservations(world);
  validateWaterborne(world);
  const store = (stock: Amounts, context: string) => {
    counts(stock, context);
    for (const id of orderedKeys(stock)) {
      if (requireEntry(world.commodities, id, "库存商品").kind !== "flow") throw new Error(`库存包含不可囤积服务 ${context}/${id}`);
    }
  };
  const industryKeys = new Set<string>();
  for (const force of orderedValues(world.military_forces)) {
    if (force.supply_district_id !== undefined && !/^[^\s\u0000-\u001f]{1,160}$/u.test(force.supply_district_id)) {
      throw new Error("无效的补给军区引用 " + force.id);
    }
    for (const [good, need] of Object.entries(force.supply_requirements ?? {})) {
      if (world.commodities[good]?.kind !== "flow") throw new Error("无效的部队补给品 " + good);
      finiteQuantity(need.fixed ?? 0, force.id + "/固定补给");
      finiteQuantity(need.per_person ?? 0, force.id + "/人均补给");
    }
  }
  for (const actor of orderedValues(world.actors)) {
    requireEntry(world.nodes, actor.node_id, "账户节点");
    requireEntry(world.market_zones, actor.market_zone_id, "账户市场区");
    finiteQuantity(actor.cash, `${actor.id}现金`);
    if (actor.cash_by_currency) {
      if (!world.monetary && orderedKeys(actor.cash_by_currency).length) {
        throw new Error(`无多币账本时不得登记外币现金 ${actor.id}`);
      }
      counts(actor.cash_by_currency, `${actor.id}多币现金`);
    }
    store(actor.inventory, actor.id);
    if (actor.trading_inventory) store(actor.trading_inventory, actor.id + "/商业存货");
    if (actor.invoice_wallets?.some(currency => !actor.foreign_wallets?.[currency])) throw new Error("未登记消费钱包 " + actor.id);
    store(actor.isolated_reserves, actor.id);
    for (const [force, stores] of Object.entries(actor.unit_supply_stock ?? {})) {
      if (world.military_forces[force]?.owner_org_id !== actor.id) throw new Error("无效的部队分仓归属 " + force);
      for (const [node, stock] of Object.entries(stores)) {
        requireEntry(world.nodes, node, "部队仓位节点");
        store(stock.quantities, force + "/" + node);
        counts(stock.costs, force + "/" + node + "/成本");
        for (const [good, cost] of Object.entries(stock.costs)) {
          if (cost > QUANTITY_EPSILON && !(stock.quantities[good]! > QUANTITY_EPSILON)) throw new Error("无实物的部队分仓成本 " + good);
        }
      }
    }
    counts(actor.deposits, `${actor.id}存款`);
    counts(actor.loans, `${actor.id}借款`);
    if (actor.actor_type === "pop") {
      if (actor.reinvestment_rate !== undefined) fraction(actor.reinvestment_rate, actor.id + "/剩余资产配置率");
      if (actor.market_max_prices) counts(actor.market_max_prices, actor.id + "/最高买价");
      fraction(actor.participation_rate, `${actor.id}参与率`);
      fraction(actor.savings_propensity, `${actor.id}储蓄倾向`);
      finiteQuantity(actor.labor_efficiency_mod, `${actor.id}劳动效率`);
      finiteQuantity(actor.hours_per_worker, `${actor.id}工时`);
      finiteQuantity(actor.youth, `${actor.id}未成年人`);
      finiteQuantity(actor.elderly_disabled, `${actor.id}老弱人口`);
      for (const tier of SKILL_ORDER) finiteQuantity(actor.working_age_by_tier[tier], `${actor.id}/${tier}`);
    } else if (actor.actor_type === "organization") {
      if (actor.org_kind === "enterprises") {
        if (!actor.industry_id) throw new Error("行业账户缺少产业归属 " + actor.id);
        const key = JSON.stringify([actor.market_zone_id, actor.industry_id]);
        if (industryKeys.has(key)) throw new Error("同一市场区的产业集合体重复 " + key);
        industryKeys.add(key);
        counts(actor.control_blocks ?? {}, actor.id + "/控制块");
        if (sumAmounts(actor.control_blocks ?? {}) > 1 + QUANTITY_EPSILON) throw new Error("控制块份额超过实物容量 " + actor.id);
        for (const id of orderedKeys(actor.control_blocks ?? {})) requireEntry(world.actors, id, "独立控制方");
      }
      if (actor.market_min_prices) counts(actor.market_min_prices, actor.id + "/最低卖价");
      if (actor.issued_currency_liability !== undefined) {
        if (actor.org_kind !== "issuer") throw new Error("只有法定发行账户可登记发行负债 " + actor.id);
        finiteQuantity(actor.issued_currency_liability, actor.id + "/发行负债");
      }
      for (const [good, rate] of Object.entries(actor.stock_spoilage_rates ?? {})) {
        requireEntry(world.commodities, good, "损耗商品");
        fraction(rate, actor.id + "/存货损耗/" + good);
      }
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
      if (actor.posting_residual !== undefined) {
        for (const field of ["cash", "capital_equity"] as const) {
          const residual = actor.posting_residual?.[field];
          if (!Number.isFinite(residual) || Math.abs(residual) > Number.EPSILON * Math.abs(actor[field])) {
            throw new Error(actor.id + "银行尾差无效 " + field);
          }
        }
      }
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
    if (unit.expansion) {
      const expansion = unit.expansion;
      const contractor = requireEntry(world.actors, expansion.contractor, "扩建承包方");
      if (contractor.id === unit.operator_id || !(expansion.cost_per_capacity > 0) ||
        !Number.isSafeInteger(expansion.months) || expansion.months < 1 || !Number.isSafeInteger(expansion.term_months) ||
        expansion.term_months < 1 || Boolean(expansion.work_per_capacity) !== Boolean(expansion.construction_wage)) {
        throw new Error("扩建条款无效 " + unit.id);
      }
      finiteQuantity(expansion.cost_per_capacity, unit.id + "/单位建设付款");
      finiteQuantity(expansion.maintenance_per_capacity, unit.id + "/单位维修支出");
      fraction(expansion.scale_fraction, unit.id + "/扩建比例");
      if (expansion.work_per_capacity !== undefined) finiteQuantity(expansion.work_per_capacity, unit.id + "/单位工时");
      if (expansion.construction_wage !== undefined) finiteQuantity(expansion.construction_wage, unit.id + "/施工时薪");
      if (expansion.dividend_fraction !== undefined) fraction(expansion.dividend_fraction, unit.id + "/合同股息率");
      store(expansion.material_per_capacity, unit.id + "/建设用料");
    }
    for (const binding of unit.labor_bindings) {
      if (binding.contract_months !== undefined &&
        (!Number.isSafeInteger(binding.contract_months) || binding.contract_months < 1)) throw new Error("劳动合同期限无效 " + binding.id);
      if (binding.signed_month !== undefined &&
        (!Number.isSafeInteger(binding.signed_month) || binding.signed_month < 0)) throw new Error("劳动合同签约月份无效 " + binding.id);
      if (binding.renew_from_tick !== undefined && (!Number.isSafeInteger(binding.renew_from_tick) || binding.renew_from_tick < 1)) {
        throw new Error(`工资议定期无效 ${unit.id}/${binding.id}`);
      }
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
    if (link.ad_valorem_tariff !== undefined) {
      finiteQuantity(link.ad_valorem_tariff, `${link.id}从价关税率`);
      if (link.ad_valorem_tariff > 2) throw new RangeError(`${link.id}从价关税率须不大于 2`);
    }
    for (const [good, rate] of Object.entries(link.good_ad_valorem_tariffs ?? {})) {
      finiteQuantity(rate, `${link.id}/从价关税/${good}`);
      if (rate > 2) throw new RangeError(`${link.id}从价关税率须不大于 2/${good}`);
    }
    counts(link.good_unit_tariffs ?? {}, `${link.id}/分商品单位关税`);
  }
  for (const [countryId, regime] of Object.entries(world.state_economy ?? {})) {
    if (regime.country_id !== countryId) throw new Error(`国家经济制度键不一致 ${countryId}`);
    fraction(regime.tax_code.corporate_profit_tax, `${countryId}企业利润税率`);
    if (regime.tax_code.wealth_tax_rate !== undefined) fraction(regime.tax_code.wealth_tax_rate, `${countryId}财产税率`);
    if (regime.tax_code.inventory_tax_rate !== undefined) fraction(regime.tax_code.inventory_tax_rate, `${countryId}库存税率`);
    fraction(regime.central_bank.min_reserve_ratio, `${countryId}法定准备金率`);
    fraction(regime.central_bank.lolr_collateral_haircut, `${countryId}贴现抵押折价率`);
    finiteQuantity(regime.central_bank.policy_rate, `${countryId}政策利率`);
    finiteQuantity(regime.central_bank.lolr_monthly_limit, `${countryId}再贷款上限`);
    finiteQuantity(regime.central_bank.monetization_limit_per_quarter, `${countryId}货币化上限`);
    if (regime.regulation.collective_bargaining_weight !== undefined) {
      fraction(regime.regulation.collective_bargaining_weight, `${countryId}集体协商权重`);
    }
    if (regime.regulation.ltv_limit !== undefined) fraction(regime.regulation.ltv_limit, `${countryId}LTV上限`);
  }
  for (const zone of orderedValues(world.market_zones)) {
    const decree = zone.decree;
    if (!decree) continue;
    fraction(decree.tax_code.corporate_profit_tax, `${zone.id}市场企业利润税率`);
    if (decree.tax_code.wealth_tax_rate !== undefined) fraction(decree.tax_code.wealth_tax_rate, `${zone.id}市场财产税率`);
    if (decree.tax_code.inventory_tax_rate !== undefined) fraction(decree.tax_code.inventory_tax_rate, `${zone.id}市场库存税率`);
    for (const [good, rate] of Object.entries(decree.tax_code.sales_tax_by_good ?? {})) fraction(rate, `${zone.id}流转税/${good}`);
    for (const [tier, rate] of Object.entries(decree.tax_code.sales_tax_by_tier ?? {})) fraction(rate, `${zone.id}层级税/${tier}`);
    finiteQuantity(decree.minimum_wage, `${zone.id}最低工资`);
    fraction(decree.collective_bargaining_weight, `${zone.id}集体协商权重`);
    fraction(decree.min_reserve_ratio, `${zone.id}法定准备金率`);
    if (decree.min_reserve_ratio >= 1) throw new RangeError(`${zone.id}法定准备金率须小于 1`);
    if (decree.ltv_limit !== undefined) fraction(decree.ltv_limit, `${zone.id}LTV上限`);
    for (const [good, cap] of Object.entries(decree.price_caps)) {
      if (!Number.isFinite(cap) || cap <= 0) throw new RangeError(`${zone.id}限价须为正数/${good}`);
    }
    if (decree.fiscal_account_id !== null) requireEntry(world.actors, decree.fiscal_account_id, "市场财政收款账户");
  }
}
