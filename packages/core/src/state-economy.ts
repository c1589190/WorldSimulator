import { releaseWorks } from "./administration.js";
import { lookup, operationIndex } from "./state.js";
import type { Actor, Amounts, CreditPool, Id, Pop } from "./domain.js";
import { householdRiskSurplus } from "./dynamic-capital.js";
import { poolLoans, postPoolAmount, spendableMoney, spendableMoneyInCurrency, transferCashInCurrency, transferMoney } from "./finance.js";
import { receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import type { Journal } from "./ledger.js";
import { localAllocation } from "./local-allocation.js";
import type { FreightBid, SeasonLogistics } from "./logistics.js";
import { hasMarketDecrees, marketUnitCurrency, resolveMarketDecree, type MarketMonthlyReport } from "./market-decree.js";
import { actorCurrency, currencyAuthority, currencyScale, exchange, quantizeMoney, sameCurrency } from "./monetary.js";
import type { EconomyPolicies, ReservePolicy } from "./policies.js";
import type { UnitProduction } from "./production.js";
import { referencePrice } from "./rounds.js";
import type { WorldState } from "./snapshot.js";
import { addAmount, amount, economicTick, orderedKeys, orderedValues, population, QUANTITY_EPSILON, sumAmounts } from "./state.js";

export interface TaxCode {
  /** 商品流转/消费税率：按商品 ID 配置 */
  sales_tax_by_good?: Amounts;
  /** 商品流转/消费税率：按商品层级（L1/L2/L3/industrial/strategic）配置 */
  sales_tax_by_tier?: Amounts;
  /** 企业当月实际净利润所得税率 (0..1) */
  corporate_profit_tax: number;
  /** 富裕住户超额财产月税率 (0..1)，仅对超过生计安全垫的净流动/金融财富征收 */
  wealth_tax_rate?: number;
  /** 商业囤积存货月税率 (0..1) */
  inventory_tax_rate?: number;
  /** 税款归属国库账户 ID */
  treasury_id: Id;
}

export type BudgetLine = {
  /** 尚待履行的自动恢复义务，最后一个适用月结算完立即移除。 */
  cap_term?: { last_month:number; restore_cap:number };
} & (
  | {
      kind: "military_upkeep";
      priority: number;
      monthly_cap: number;
      pay_per_personnel: number;
      supply_goods?: Amounts;
    }
  | {
      kind: "public_service";
      priority: number;
      monthly_cap: number;
      recipient_unit_ids: Id[];
    }
  | {
      kind: "social_transfer";
      priority: number;
      monthly_cap: number;
      max_l1_satisfaction: number;
      per_capita_amount: number;
    }
  | {
      kind: "procurement";
      priority: number;
      monthly_cap: number;
      good_id: Id;
      qty: number;
      max_price: number;
      delivery_months: number;
      to_reserve?: boolean;
    }
  | {
      kind: "public_works";
      application?: import("./administration.js").WorksApplication;
      priority: number;
      monthly_cap: number;
      contractor_id: Id;
      target_link_id?: Id;
      capacity_gain_per_unit?: number;
      good_id?: Id;
      qty?: number;
      max_price?: number;
      wage_transfer_pop_id?: Id;
      wage_share?: number;
    }
  | {
      kind: "local_grant";
      priority: number;
      monthly_cap: number;
      commitment_id: Id;
    });

export function closeBudgetMonth(world:WorldState) {
  const month = economicTick(world);
  for (const regime of orderedValues(world.state_economy ?? {})) {
    for (const line of regime.budget?.lines ?? []) {
      if (line.cap_term && line.cap_term.last_month <= month) {
        line.monthly_cap = line.cap_term.restore_cap;
        delete line.cap_term;
      }
    }
  }
}

export interface StandingBudget {
  budget_id: Id;
  enacted_case_id: Id | null;
  legislative_matter_id?: Id;
  effective_from_month: number;
  expires_after_month: number | null;
  treasury_id: Id;
  /** 法定国债存量上限（本币） */
  debt_ceiling: number;
  /** 目标国库周转现金缓冲月数（默认 1） */
  target_cash_buffer_months?: number;
  /** 月度常态支出项，按 priority 从小到大执行 */
  lines: BudgetLine[];
}

export interface SovereignBond {
  bond_id: Id;
  issuer_treasury_id: Id;
  holder_id: Id;
  currency: Id;
  principal: number;
  /** 月票息率 */
  coupon_rate: number;
  issued_month: number;
  maturity_month: number;
  overdue_months: number;
}

export interface CentralBankState {
  issuer_org_id: Id;
  /** 央行政策基准月利率 */
  policy_rate: number;
  /** 是否开启最后贷款人贴现窗 */
  discount_window_enabled: boolean;
  /** 贴现窗合格抵押品折价率 (0..1) */
  lolr_collateral_haircut: number;
  /** 每月贴现窗最高再贷款额度 */
  lolr_monthly_limit: number;
  /** 商业银行法定准备金率下限 */
  min_reserve_ratio: number;
  /** 是否实行法定存款保险 */
  deposit_insurance: boolean;
  /** 每季度央行获准直接购债发行基础货币上限 */
  monetization_limit_per_quarter: number;
  /** 汇率制度 */
  fx_regime: "floating" | "managed" | "fixed";
  /** 管理浮动目标区间 */
  fx_band?: { lower: number | null; upper: number | null };
}

export interface MarketRegulation {
  minimum_wages: Amounts;
  wage_priority_zones?: Id[];
  /** 集体协商权重 (0..1)，按比例对冲雇主买方垄断 HHI_labor */
  collective_bargaining_weight?: number;
  ltv_limit?: number;
  ban_inventory_investment?: boolean;
  ban_portfolio_exchange?: boolean;
  /** 行业集合体强制公开供给比例 (org_id -> competitive_share 0..1) */
  open_offer_shares?: Amounts;
  /** 公共平价出货主体清单（如国有控股机构在 control_blocks 中放弃垄断惜售） */
  public_pricing_owners?: Id[];
  reserve_rules?: ReservePolicy[];
}

export interface CountryEconomicRegime {
  pending_fiscal?: import("./period-state.js").FiscalChange[];
  country_id: Id;
  tax_code: TaxCode;
  budget: StandingBudget | null;
  central_bank: CentralBankState;
  regulation: MarketRegulation;
  sovereign_bonds: Record<Id, SovereignBond>;
  sovereign_default_month?: number;
  /** 国有控股主体 ID（可参与破产资产竞购与混合持股，如 IRI） */
  state_holding_org_id?: Id;
  /** 国债发行序号 */
  next_bond_seq?: number;
}

export type ZoneSatisfactionSnapshot = {
  readonly public_satisfaction: number;
  readonly l1_satisfaction: number;
  readonly l2_satisfaction: number;
  readonly unemployment_rate: number;
  readonly price_index: number;
  readonly unrest: number;
  readonly primary_drag: string;
};

export interface CountryFiscalSnapshot {
  country_id: Id;
  month: number;
  currency: Id | null;
  tax_sales: number;
  tax_corporate: number;
  tax_wealth: number;
  tax_inventory: number;
  tax_tariff: number;
  tax_total: number;
  spend_military: number;
  spend_public_service: number;
  spend_social_transfer: number;
  spend_procurement: number;
  spend_public_works: number;
  spend_local_grant: number;
  spend_debt_interest: number;
  spend_total: number;
  fiscal_balance: number;
  fiscal_shortfall: number;
  /** 主权核算第 3 版起，仅在债限阻止全部或部分拍卖时记录可发行金额的差额。 */
  bonds_ceiling_blocked?: number;
  bonds_requested: number;
  bonds_sold_market: number;
  bonds_sold_cb: number;
  bonds_unsubscribed: number;
  sovereign_debt_outstanding: number;
  sovereign_defaulted: number;
  lolr_issued: number;
  suspended_banks: number;
  avg_l1_satisfaction: number;
  avg_l2_satisfaction?: number;
  avg_public_satisfaction?: number;
  avg_unrest?: number;
  unemployment_rate: number;
  avg_price_index: number;
  zone_satisfaction?: Readonly<Record<Id, ZoneSatisfactionSnapshot>>;
}

/** Merge persistent country regimes from `world.state_economy` and `zone.decree` with explicit per-turn `options.policies` overrides. */
export function resolveDynamicPolicies(world: WorldState, override?: EconomyPolicies): EconomyPolicies {
  const regimes = world.state_economy ?? {};
  const decreeZones = orderedValues(world.market_zones).filter(zone => zone.decree !== undefined);
  const hasAuthorities = Boolean(world.monetary?.authorities && orderedKeys(world.monetary.authorities).length);
  if (!orderedKeys(regimes).length && !decreeZones.length && !hasAuthorities) return override ?? {};

  const minimumWages: Amounts = {};
  const wagePriorityZones = new Set<Id>(override?.labor_market?.wage_priority_zones ?? []);
  const minReserveRatio: Amounts = {};
  const reserves: ReservePolicy[] = [...(override?.reserves ?? [])];
  let fxMarket = override?.fx_market;

  const regimesByCurrency: Record<Id, "floating" | "managed" | "fixed"> = {};
  const lowerRates: Record<Id, number> = {};
  const upperRates: Record<Id, number> = {};

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    for (const [zoneId, wage] of Object.entries(regime.regulation.minimum_wages ?? {})) {
      minimumWages[zoneId] = Math.max(minimumWages[zoneId] ?? 0, wage);
    }
    for (const zoneId of regime.regulation.wage_priority_zones ?? []) wagePriorityZones.add(zoneId);
    for (const rule of regime.regulation.reserve_rules ?? []) {
      if (!reserves.some(existing => existing.mandate_id === rule.mandate_id && existing.good_id === rule.good_id)) {
        reserves.push(rule);
      }
    }
    if (regime.central_bank.min_reserve_ratio > 0) {
      for (const actor of orderedValues(world.actors)) {
        if (actor.actor_type === "credit_pool" && actor.country_id === countryId) {
          minReserveRatio[actor.id] = Math.max(minReserveRatio[actor.id] ?? 0, regime.central_bank.min_reserve_ratio);
        }
      }
    }
    if (world.monetary) {
      const countryZones = orderedValues(world.market_zones).filter(z => z.country_id === countryId);
      const codes = new Set<Id>(countryZones.map(z => marketUnitCurrency(z)));
      for (const [code, spec] of Object.entries(world.monetary.currencies)) {
        if (spec.issuer_country_id === countryId) codes.add(code);
      }
      for (const code of codes) {
        regimesByCurrency[code] = regime.central_bank.fx_regime;
        if (regime.central_bank.fx_regime === "managed" && regime.central_bank.fx_band) {
          if (regime.central_bank.fx_band.lower !== null) lowerRates[code] = regime.central_bank.fx_band.lower;
          if (regime.central_bank.fx_band.upper !== null) upperRates[code] = regime.central_bank.fx_band.upper;
        }
      }
    }
  }

  for (const zone of decreeZones) {
    const decree = zone.decree!;
    if (decree.minimum_wage > 0) minimumWages[zone.id] = Math.max(minimumWages[zone.id] ?? 0, decree.minimum_wage);
    if (decree.wage_priority) wagePriorityZones.add(zone.id);
    if (decree.min_reserve_ratio > 0) {
      for (const actor of orderedValues(world.actors)) {
        if (actor.actor_type === "credit_pool" && actor.market_zone_id === zone.id) {
          minReserveRatio[actor.id] = Math.max(minReserveRatio[actor.id] ?? 0, decree.min_reserve_ratio);
        }
      }
    }
  }

  if (world.monetary?.authorities) {
    for (const code of orderedKeys(world.monetary.authorities)) {
      const auth = world.monetary.authorities[code]!;
      regimesByCurrency[code] = auth.fx_regime;
      if (auth.fx_regime === "managed" && auth.fx_band) {
        if (auth.fx_band.lower !== null) lowerRates[code] = auth.fx_band.lower;
        if (auth.fx_band.upper !== null) upperRates[code] = auth.fx_band.upper;
      } else {
        delete lowerRates[code];
        delete upperRates[code];
      }
    }
  }

  if (!fxMarket && world.monetary && orderedKeys(regimesByCurrency).length) {
    const uniqueRegimes = new Set(Object.values(regimesByCurrency));
    const topRegime = uniqueRegimes.size === 1 ? [...uniqueRegimes][0]! : "floating";
    fxMarket = {
      regime: topRegime,
      regimes_by_currency: regimesByCurrency,
      ...(orderedKeys(lowerRates).length ? { lower_rates: lowerRates } : {}),
      ...(orderedKeys(upperRates).length ? { upper_rates: upperRates } : {}),
    };
  }

  for (const [zoneId, wage] of Object.entries(override?.labor_market?.minimum_wages ?? {})) {
    minimumWages[zoneId] = wage;
  }
  for (const [poolId, ratio] of Object.entries(override?.minimum_reserve_ratio ?? {})) {
    minReserveRatio[poolId] = ratio;
  }

  // Transactions resolve these unkeyed restrictions from their own market decree.
  return {
    ...override,
    ...(orderedKeys(minReserveRatio).length ? { minimum_reserve_ratio: minReserveRatio } : {}),
    ...(reserves.length ? { reserves } : {}),
    ...(fxMarket ? { fx_market: fxMarket } : {}),
    labor_market: {
      ...override?.labor_market,
      ...(orderedKeys(minimumWages).length ? { minimum_wages: minimumWages } : {}),
      ...(wagePriorityZones.size ? { wage_priority_zones: [...wagePriorityZones].sort() } : {}),
    },
  };
}

function bankCentralBankPolicy(world: WorldState, pool: CreditPool) {
  const auth = currencyAuthority(world, pool.currency);
  if (auth) return auth;
  return world.state_economy?.[pool.country_id]?.central_bank;
}

/**
 * Endogenously update commercial bank lending and deposit rates from central bank policy rate,
 * loan-to-deposit liquidity pressure, and solvency cushion (active for countries with `state_economy` or currency authorities).
 */
export function updateBankInterestRates(world: WorldState): void {
  if (world.economy_month === undefined) return;
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "credit_pool") continue;
    const cb = bankCentralBankPolicy(world, actor);
    if (!cb) continue;
    const pool: CreditPool = actor;
    const minReserve = Math.max(pool.reserve_ratio, resolveMarketDecree(world, pool.market_zone_id).min_reserve_ratio,
      "min_reserve_ratio" in cb ? cb.min_reserve_ratio : 0);
    const deposits = sumAmounts(pool.deposits_in);
    const loans = poolLoans(pool);
    const ldr = deposits > QUANTITY_EPSILON ? loans / deposits : 0;
    const excessLiquidity = deposits > QUANTITY_EPSILON
      ? Math.max(0, (pool.cash - deposits * minReserve) / deposits)
      : pool.cash > QUANTITY_EPSILON ? 0.5 : 0;
    const minCap = loans * Math.max(pool.min_capital_ratio, 0.04);
    const capitalStress = minCap > QUANTITY_EPSILON && pool.capital_equity < minCap * 1.5
      ? Math.min(0.03, 0.015 * (1 - Math.max(0, pool.capital_equity) / (minCap * 1.5)))
      : 0;
    const liquidityPremium = Math.max(0, ldr - 0.75) * 0.025;
    const liquidityDiscount = Math.min(0.008, excessLiquidity * 0.01);
    const targetLoanRate = Math.max(0.001, Math.min(0.10,
      cb.policy_rate + 0.004 + liquidityPremium + capitalStress - liquidityDiscount));
    const spread = Math.max(0.002, targetLoanRate * 0.35);
    const targetDepositRate = Math.max(0.0005, targetLoanRate - spread);
    pool.base_interest_rate = Number((0.5 * pool.base_interest_rate + 0.5 * targetLoanRate).toFixed(6));
    pool.deposit_interest_rate = Number((0.5 * pool.deposit_interest_rate + 0.5 * targetDepositRate).toFixed(6));
  }
}

export function countryCollectiveBargaining(world: WorldState, countryId: Id): number {
  const weight = world.state_economy?.[countryId]?.regulation.collective_bargaining_weight ?? 0;
  return Math.max(0, Math.min(1, weight));
}

export function countryDepositInsurance(world: WorldState, countryId: Id, fallback = false): boolean {
  return fallback || Boolean(world.state_economy?.[countryId]?.central_bank.deposit_insurance);
}

export function countryLtvLimit(world: WorldState, countryId: Id, fallback?: number): number | undefined {
  return fallback ?? world.state_economy?.[countryId]?.regulation.ltv_limit;
}

export function countryBanInventory(world: WorldState, countryId: Id, fallback = false): boolean {
  return fallback || Boolean(world.state_economy?.[countryId]?.regulation.ban_inventory_investment);
}

export function countryBanPortfolioExchange(world: WorldState, countryId: Id, fallback = false): boolean {
  return fallback || Boolean(world.state_economy?.[countryId]?.regulation.ban_portfolio_exchange);
}

export function countryOpenOfferShare(world: WorldState, orgId: Id, countryId: Id): number {
  return amount(world.state_economy?.[countryId]?.regulation.open_offer_shares ?? {}, orgId);
}

export function isPublicPricingOwner(world: WorldState, ownerId: Id, countryId: Id): boolean {
  const regime = world.state_economy?.[countryId];
  if (!regime) return false;
  if (regime.regulation.public_pricing_owners?.includes(ownerId)) return true;
  return regime.state_holding_org_id !== undefined && regime.state_holding_org_id === ownerId;
}

export function initFiscalTrackers(world: WorldState): Map<Id, CountryFiscalSnapshot> {
  const trackers = new Map<Id, CountryFiscalSnapshot>();
  const regimes = world.state_economy;
  if (!regimes || world.economy_month === undefined) return trackers;
  const month = economicTick(world);
  for (const countryId of orderedKeys(regimes)) {
    const zone = orderedValues(world.market_zones).find(z => z.country_id === countryId);
    trackers.set(countryId, {
      country_id: countryId, month, currency: zone?.currency ?? null,
      tax_sales: 0, tax_corporate: 0, tax_wealth: 0, tax_inventory: 0, tax_tariff: 0, tax_total: 0,
      spend_military: 0, spend_public_service: 0, spend_social_transfer: 0, spend_procurement: 0,
      spend_public_works: 0, spend_local_grant: 0, spend_debt_interest: 0, spend_total: 0,
      fiscal_balance: 0, fiscal_shortfall: 0,
      bonds_requested: 0, bonds_sold_market: 0, bonds_sold_cb: 0, bonds_unsubscribed: 0,
      sovereign_debt_outstanding: 0, sovereign_defaulted: 0,
      lolr_issued: 0, suspended_banks: 0,
      avg_l1_satisfaction: 1, unemployment_rate: 0, avg_price_index: 1,
    });
  }
  return trackers;
}

export function isBudgetActive(world: WorldState, budget: StandingBudget | null): budget is StandingBudget {
  if (!budget || world.economy_month === undefined) return false;
  const month = economicTick(world);
  return month >= budget.effective_from_month && (budget.expires_after_month === null || month <= budget.expires_after_month);
}

/** Estimate total monthly treasury cash outlay required by active budget lines plus maturing sovereign bond service. */
export function plannedMonthlyBudgetOutlay(world: WorldState, regime: CountryEconomicRegime): number {
  return plannedBudgetFunding(world, regime, 2, 1);
}

function plannedBudgetFunding(world: WorldState, regime: CountryEconomicRegime, allocationVersion: 1 | 2, bufferMonths: number): number {
  const month = economicTick(world);
  let total = 0;
  for (const bond of orderedValues(regime.sovereign_bonds)) {
    if (bond.principal <= QUANTITY_EPSILON) continue;
    total += bond.principal * bond.coupon_rate;
    if (month >= bond.maturity_month) total += bond.principal;
  }
  if (!isBudgetActive(world, regime.budget)) return total * bufferMonths;
  const planned = new Map<Id, number>();
  let temporary = 0;
  for (const line of regime.budget.lines) {
    const remainingMonths = line.cap_term ? Math.min(bufferMonths,Math.max(0,line.cap_term.last_month-month+1)) : bufferMonths;
    const needed = Math.max(0,line.monthly_cap) * remainingMonths +
      (bufferMonths-remainingMonths) * (line.cap_term?.restore_cap ?? 0);
    if (line.kind === "public_works" && line.application) {
      const balance = lookup(world.administration ?? {}, line.application.id);
      const remaining = balance ? balance.pending + balance.payable : line.application.amount;
      const key = "works/" + line.application.id;
      planned.set(key, Math.min(remaining, (planned.get(key) ?? 0) + needed));
      continue;
    }
    if (line.kind !== "local_grant" || allocationVersion === 1) {
      if (line.cap_term) temporary += needed;
      else total += Math.max(0, line.monthly_cap);
      continue;
    }
    const allocation = localAllocation(world, regime.budget.treasury_id,
      { commitment: line.commitment_id, matter: regime.budget.legislative_matter_id });
    if (!allocation) continue;
    const prior = planned.get(allocation.mandate) ?? 0;
    planned.set(allocation.mandate, Math.min(allocation.remaining, prior + Math.max(0, line.monthly_cap) * bufferMonths));
  }
  // 目标周转金可以覆盖多个月，但不能把一次性拨款余额再乘以月数。
  return total * bufferMonths + [...planned.values()].reduce((sum, amount) => sum + amount, 0) + temporary;
}

export interface BudgetCoverage {
  country_id: Id;
  treasury_id: Id;
  month: number;
  military_personnel_represented: number;
  relief_groups_paid: number;
  relief_population_represented: number;
  budget_id?:Id;
  lines?: { index:number; kind:BudgetLine["kind"]; cap:number; direct_paid:number; procurement_paid:number;
    last_month?:number; restore_cap?:number }[];
}

/** Execute pre-market standing budget cash outlays and return market procurement bids. */
export function executeStandingBudgets(
  world: WorldState, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal, coverage?: BudgetCoverage[],
  allocationVersion: 1 | 2 = 2, settlementDate?: string, termsVersion: 1 | 2 = 2,
): FreightBid[] {
  const regimes = world.state_economy;
  if (!regimes || world.economy_month === undefined) return [];
  const month = economicTick(world);
  const procurementBids: FreightBid[] = [];
  const usedHours = new Map<string, number>();

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const tracker = trackers.get(countryId);
    const budget = regime.budget;
    if (!isBudgetActive(world, budget)) continue;
    const treasury = world.actors[budget.treasury_id];
    if (!treasury || treasury.actor_type !== "organization") continue;
    const paidForces = new Map<Id, number>();
    const paidReliefGroups = new Map<Id, number>();

    // Reserve cash for maturing bond interest/principal before discretionary spending
    let bondServiceReserve = 0;
    for (const bond of orderedValues(regime.sovereign_bonds)) {
      if (bond.principal <= QUANTITY_EPSILON) continue;
      bondServiceReserve += bond.principal * bond.coupon_rate + (month >= bond.maturity_month ? bond.principal : 0);
    }
    let reservedForBids = 0;
    const availableForBudget = () => Math.max(0, spendableMoney(treasury, world) - bondServiceReserve - reservedForBids);

    const indexedLines = budget.lines.map((line, index) => ({ line, index }))
      .sort((a, b) => a.line.priority - b.line.priority || a.index - b.index);
    const lines:BudgetCoverage["lines"] = coverage && termsVersion === 2
      ? budget.lines.map((line,index) => ({index,kind:line.kind,cap:line.monthly_cap,direct_paid:0,procurement_paid:0,...line.cap_term}))
      : undefined;

    for (const { line, index } of indexedLines) {
      const execution = lines?.[index];
      let capLeft = Math.max(0, line.monthly_cap);
      if (capLeft <= QUANTITY_EPSILON) continue;

      if (line.kind === "military_upkeep") {
        let requested = 0;
        let paidTotal = 0;
        const priorReservation = reservedForBids;
        const forces = orderedValues(world.military_forces).filter(f => f.headcount > 0 && world.actors[f.owner_org_id]?.country_id === countryId);
        for (const force of forces) {
          const pop = world.actors[force.pop_id];
          if (!pop || !sameCurrency(world, treasury, pop)) continue;
          const due = Math.min(capLeft, force.headcount * line.pay_per_personnel);
          if (due <= QUANTITY_EPSILON) continue;
          requested += due;
          const pay = transferMoney(world, treasury, pop, Math.min(due, availableForBudget()), "public_payroll", journal, `MILPAY/${force.id}`);
          pop.tick_wage_income += pay;
          paidTotal += pay;
          if (pay > 0 && coverage) paidForces.set(force.id, force.headcount);
          capLeft -= pay;
        }
        for (const goodId of orderedKeys(line.supply_goods ?? {})) {
          const qty = amount(line.supply_goods ?? {}, goodId);
          const good = world.commodities[goodId];
          if (!good || qty <= QUANTITY_EPSILON || capLeft <= QUANTITY_EPSILON) continue;
          const ref = referencePrice(world, treasury.market_zone_id, goodId);
          const maxPrice = ref * 1.5;
          const bidBudget = Math.min(capLeft, qty * maxPrice, availableForBudget());
          requested += Math.min(capLeft, qty * ref);
          if (bidBudget > QUANTITY_EPSILON) {
            procurementBids.push({
              good_id: goodId, buyer_id: treasury.id, purpose: `budget_military/${budget.budget_id}/${index}/${goodId}`,
              priority_tier: 1, intent_seq: index, desired_qty: qty, budget: bidBudget, max_price: maxPrice, restock_within_ticks: 1,
            });
            reservedForBids += bidBudget;
            capLeft -= bidBudget;
          }
        }
        if (execution) execution.direct_paid = paidTotal;
        if (tracker) {
          tracker.spend_military += paidTotal;
          tracker.fiscal_shortfall += Math.max(0, requested - paidTotal - (reservedForBids - (coverage ? priorReservation : 0)));
        }
      } else if (line.kind === "public_service") {
        let requested = 0;
        let paidTotal = 0;
        for (const unitId of line.recipient_unit_ids) {
          const unit = world.units[unitId];
          if (!unit || unit.country_id !== countryId) continue;
          const operator = world.actors[unit.operator_id];
          if (!operator || operator.id === treasury.id || !sameCurrency(world, treasury, operator)) continue;
          const wageNeed = unit.labor_bindings.reduce((sum, b) => {
            const p = world.actors[b.pop_id];
            const hours = p?.actor_type === "pop" ? p.hours_per_worker : 1;
            return sum + b.requested_workers * hours * b.wage_per_hour;
          }, 0);
          const due = Math.min(capLeft, Math.max(0, wageNeed - spendableMoney(operator, world)));
          if (due <= QUANTITY_EPSILON) continue;
          requested += due;
          const pay = transferMoney(world, treasury, operator, Math.min(due, availableForBudget()), "public_payroll", journal, `PUBSVC/${unitId}`);
          paidTotal += pay;
          capLeft -= pay;
        }
        if (execution) execution.direct_paid = paidTotal;
        if (tracker) {
          tracker.spend_public_service += paidTotal;
          tracker.fiscal_shortfall += Math.max(0, requested - paidTotal);
        }
      } else if (line.kind === "social_transfer") {
        let requested = 0;
        let paidTotal = 0;
        const pops = orderedValues(world.actors).filter((a): a is Pop => a.actor_type === "pop" && a.country_id === countryId);
        for (const pop of pops) {
          if (!orderedKeys(pop.l1_per_capita).length) continue;
          if (pop.l1_satisfaction > line.max_l1_satisfaction + QUANTITY_EPSILON) continue;
          if (!sameCurrency(world, treasury, pop)) continue;
          const due = Math.min(capLeft, population(pop) * line.per_capita_amount);
          if (due <= QUANTITY_EPSILON) continue;
          requested += due;
          const pay = transferMoney(world, treasury, pop, Math.min(due, availableForBudget()), "social_transfer", journal, `WELFARE/${pop.id}`);
          pop.tick_claim_income += pay;
          paidTotal += pay;
          if (pay > 0 && coverage) paidReliefGroups.set(pop.id, population(pop));
          capLeft -= pay;
        }
        if (execution) execution.direct_paid = paidTotal;
        if (tracker) {
          tracker.spend_social_transfer += paidTotal;
          tracker.fiscal_shortfall += Math.max(0, requested - paidTotal);
        }
      } else if (line.kind === "local_grant") {
        const allocation = allocationVersion === 2 ? localAllocation(world, treasury.id,
          { commitment: line.commitment_id, matter: budget.legislative_matter_id }) : undefined;
        const commitment = allocationVersion === 1 ? orderedValues(world.politics?.matters ?? {})
          .flatMap(m => m.offers).find(o => o.id === line.commitment_id && o.status === "accepted") : allocation?.offer;
        if (!commitment || commitment.payer !== treasury.id) continue;
        const recipient = world.actors[commitment.recipient];
        if (!recipient || !sameCurrency(world, treasury, recipient)) continue;
        const due = Math.min(capLeft, allocation?.remaining ?? commitment.amount);
        const request = Math.min(due, availableForBudget());
        const ref = allocation ? `GRANT/${allocation.mandate}/${month}/${index}` : `GRANT/${commitment.id}`;
        const pay = transferMoney(world, treasury, recipient, allocation
          ? quantizeMoney(world, actorCurrency(world, treasury), request, "floor").qty : request, "transfer", journal, ref);
        if (allocation && pay > 0) world.op_log.push({
          op_id: ref, tick: world.tick, actor_id: treasury.id, mandate_id: allocation.mandate,
          op_type: "TransferMoney", summary: "地方常设拨款",
          payload: { matter_id: allocation.matter, revision: allocation.revision, commitment_id: commitment.id,
            month, recipient: recipient.id, target_id: treasury.id, requested_qty: due, applied_qty: pay },
        });
        if (execution) execution.direct_paid = pay;
        if (tracker) {
          tracker.spend_local_grant += pay;
          tracker.fiscal_shortfall += Math.max(0, due - pay);
        }
      } else if (line.kind === "public_works") {
        if (line.application && !settlementDate) throw new Error("工程复核缺少结算日");
        const review = line.application ? releaseWorks(world, countryId, treasury.id, line, settlementDate!, usedHours) : undefined;
        if (review) capLeft = review.cap;
        const contractor = world.actors[line.contractor_id];
        const wagePop = line.wage_transfer_pop_id ? world.actors[line.wage_transfer_pop_id] : undefined;
        const totalAvail = Math.min(capLeft, availableForBudget());
        const shortfall = Math.max(0, capLeft - totalAvail);
        const wageShare = wagePop && sameCurrency(world, treasury, wagePop) ? Math.max(0, Math.min(1, line.wage_share ?? 0.4)) : 0;
        let materialBudget = 0;
        if (line.good_id && (line.qty ?? 0) > QUANTITY_EPSILON && world.commodities[line.good_id]) {
          const maxP = line.max_price ?? referencePrice(world, treasury.market_zone_id, line.good_id) * 1.5;
          materialBudget = Math.min(totalAvail * (1 - wageShare), (line.qty ?? 0) * maxP);
          if (materialBudget > QUANTITY_EPSILON) {
            procurementBids.push({
              good_id: line.good_id, buyer_id: treasury.id, purpose: `budget_works/${budget.budget_id}/${index}`,
              priority_tier: 1, intent_seq: index, desired_qty: line.qty!, budget: materialBudget, max_price: maxP, restock_within_ticks: 1,
            });
            reservedForBids += materialBudget;
          }
        }
        const cashPool = Math.max(0, totalAvail - materialBudget);
        let paidWorks = 0;
        if (wagePop && wageShare > 0) {
          const wagePay = transferMoney(world, treasury, wagePop, Math.min(cashPool, totalAvail * wageShare),
            "public_payroll", journal, `WORKS/${budget.budget_id}/${index}/wage`);
          wagePop.tick_wage_income += wagePay;
          paidWorks += wagePay;
        }
        const contractorDue = Math.max(0, cashPool - paidWorks);
        if (contractor && contractor.id !== treasury.id && sameCurrency(world, treasury, contractor) && contractorDue > QUANTITY_EPSILON) {
          const contractorPay = transferMoney(world, treasury, contractor, contractorDue, "capital_spending", journal, `WORKS/${budget.budget_id}/${index}`);
          contractor.tick_operating_income += contractorPay;
          paidWorks += contractorPay;
        }
        review?.settle(paidWorks);
        if (execution) execution.direct_paid = paidWorks;
        // 旧版把采购预留视为实付。新规则只在实际成交后确认材料对应的增量。
        const totalExecuted = paidWorks + (termsVersion === 1 ? materialBudget : 0);
        if (line.target_link_id && (line.capacity_gain_per_unit ?? 0) > 0 && totalExecuted > QUANTITY_EPSILON) {
          const link = world.transport_links[line.target_link_id];
          if (link) link.phys_capacity += totalExecuted * line.capacity_gain_per_unit!;
        }
        if (tracker) {
          tracker.spend_public_works += paidWorks;
          tracker.fiscal_shortfall += shortfall;
        }
      } else if (line.kind === "procurement") {
        const good = world.commodities[line.good_id];
        if (!good || line.qty <= QUANTITY_EPSILON) continue;
        const desiredBudget = Math.min(capLeft, line.qty * line.max_price);
        const bidBudget = Math.min(desiredBudget, availableForBudget());
        if (bidBudget > QUANTITY_EPSILON) {
          procurementBids.push({
            good_id: line.good_id, buyer_id: treasury.id,
            purpose: `budget_procurement/${budget.budget_id}/${index}/${line.to_reserve ? "reserve" : "stock"}`,
            priority_tier: 1, intent_seq: index, desired_qty: line.qty, budget: bidBudget, max_price: line.max_price,
            restock_within_ticks: line.delivery_months,
          });
          reservedForBids += bidBudget;
        }
        if (tracker) tracker.fiscal_shortfall += Math.max(0, desiredBudget - bidBudget);
      }
    }

    coverage?.push({ country_id: countryId, treasury_id: treasury.id, month,...(lines && {budget_id:budget.budget_id,lines}),
      military_personnel_represented: [...paidForces.values()].reduce((total, headcount) => total + headcount, 0),
      relief_groups_paid: paidReliefGroups.size,
      relief_population_represented: [...paidReliefGroups.values()].reduce((total, headcount) => total + headcount, 0) });
    if (tracker && tracker.fiscal_shortfall > QUANTITY_EPSILON) {
      world.op_log.push({
        op_id: `FISCAL/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: treasury.id, mandate_id: null,
        op_type: "FiscalShortfall", summary: "国库资金不足，部分常态预算按顺位削减",
        payload: { country: countryId, month, budget: budget.budget_id, shortfall: tracker.fiscal_shortfall },
      });
    }
  }
  return procurementBids;
}

function estimateMonthlyInflation(world: WorldState, countryId: Id): number {
  const zones = orderedValues(world.market_zones).filter(z => z.country_id === countryId);
  let sum = 0;
  let count = 0;
  for (const zone of zones) {
    const prev = zone.price_history.at(-2);
    if (!prev) continue;
    for (const goodId of orderedKeys(zone.prices)) {
      const p0 = amount(prev, goodId);
      const p1 = amount(zone.prices, goodId);
      if (p0 > QUANTITY_EPSILON && p1 > QUANTITY_EPSILON) {
        sum += Math.max(-0.5, Math.min(2, p1 / p0 - 1));
        count++;
      }
    }
  }
  return count > 0 ? Math.max(0, sum / count) : 0;
}

function bestHardCurrencyReturn(world: WorldState, baseCurrency: Id | undefined): number {
  const money = world.monetary;
  if (!money || !baseCurrency) return 0;
  const history = money.rate_history?.at(-2);
  let best = 0;
  for (const code of orderedKeys(money.currencies)) {
    if (code === baseCurrency) continue;
    const price = exchange(world, 1, code, baseCurrency);
    const old = history?.[code] && history[baseCurrency] ? history[code]! / history[baseCurrency]! : price;
    if (!price || !old) continue;
    const ret = 0.5 * (price / old - 1);
    if (ret > best) best = ret;
  }
  return best;
}

function registerBond(
  regime: CountryEconomicRegime, treasury: Actor, holder: Actor, amountPaid: number,
  couponRate: number, month: number, termMonths: number, curr: Id,
): SovereignBond {
  const seq = regime.next_bond_seq ?? 1;
  regime.next_bond_seq = seq + 1;
  const bondId = `BOND-${regime.country_id}-${String(seq).padStart(4, "0")}`;
  const bond: SovereignBond = {
    bond_id: bondId, issuer_treasury_id: treasury.id, holder_id: holder.id, currency: curr,
    principal: amountPaid, coupon_rate: couponRate, issued_month: month,
    maturity_month: month + termMonths, overdue_months: 0,
  };
  regime.sovereign_bonds[bondId] = bond;
  addAmount(holder.public_bonds ??= {}, treasury.id, amountPaid);
  addAmount(treasury.public_debt ??= {}, holder.id, amountPaid);
  return bond;
}

/**
 * Fund projected monthly treasury budget deficits via market sovereign bond auctions
 * (commercial banks & surplus capitalist households) followed by authorized central bank monetization.
 * Unsubscribed bonds leave real fiscal shortfalls ("bond strike" / austerity).
 */
export function fundTreasuryDeficits(
  world: WorldState, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal,
  allocationVersion: 1 | 2 = 2,
  quarterStart: number | null = economicTick(world) - (economicTick(world) - 1) % 3,
  sovereignVersion: 1 | 2 | 3 = 3,
): void {
  const regimes = world.state_economy;
  if (!regimes || world.economy_month === undefined) return;
  const month = economicTick(world);

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const tracker = trackers.get(countryId);
    const budget = regime.budget;
    const treasury = world.actors[budget?.treasury_id ?? regime.tax_code.treasury_id];
    if (!treasury || treasury.actor_type !== "organization") continue;

    const bufferMonths = Math.max(1, budget?.target_cash_buffer_months ?? 1);
    const planned = plannedBudgetFunding(world, regime, allocationVersion, bufferMonths);
    const deficit = Math.max(0, planned - spendableMoney(treasury, world));
    if (deficit <= QUANTITY_EPSILON) continue;

    const curr = actorCurrency(world, treasury);
    const scale = currencyScale(world, curr);
    const debtCeiling = budget?.debt_ceiling ?? 0;
    const currentDebt = orderedValues(regime.sovereign_bonds).reduce((s, b) => s + b.principal, 0);
    const room = Math.max(0, debtCeiling - currentDebt);
    const toIssue = quantizeMoney(world, curr, Math.min(deficit, room), "floor").qty;
    if (tracker && sovereignVersion === 3 && deficit > room) {
      // 不足最小记账单位的余额原本就无法发行，不能归入债限或流拍。
      const demand = quantizeMoney(world, curr, deficit, "floor").qty;
      const blocked = quantizeMoney(world, curr, demand - toIssue, "round").qty;
      if (blocked > QUANTITY_EPSILON) tracker.bonds_ceiling_blocked = blocked;
    }
    if (toIssue <= QUANTITY_EPSILON) {
      if (tracker && sovereignVersion !== 3) tracker.bonds_unsubscribed += deficit;
      continue;
    }

    const cb = regime.central_bank;
    const inflation = estimateMonthlyInflation(world, countryId);
    const recentDefault = regime.sovereign_default_month !== undefined && month - regime.sovereign_default_month <= 6;
    const debtRatio = debtCeiling > QUANTITY_EPSILON ? currentDebt / debtCeiling : 1;
    const couponRate = Math.min(0.08, Math.max(0.002, cb.policy_rate + 0.002 + 0.004 * debtRatio));
    const wealthTaxDrag = regime.tax_code.wealth_tax_rate ?? 0;
    const defaultPenalty = recentDefault ? 0.10 : 0;
    const realReturn = couponRate - inflation - wealthTaxDrag - defaultPenalty;
    const banFx = Boolean(regime.regulation.ban_portfolio_exchange);
    const fxAlt = banFx ? 0 : bestHardCurrencyReturn(world, treasury.currency);

    let remaining = toIssue;
    let marketSold = 0;

    // 1. Commercial bank subscriptions from excess vault cash (banks strike if sovereign recently defaulted or real return collapses)
    if (!recentDefault && realReturn > -0.005) {
      for (const actor of orderedValues(world.actors)) {
        if (remaining <= QUANTITY_EPSILON) break;
        if (actor.actor_type !== "credit_pool" || actor.country_id !== countryId || actor.liquidity_suspended) continue;
        if (!sameCurrency(world, actor, treasury)) continue;
        const deposits = sumAmounts(actor.deposits_in);
        const requiredCash = deposits * Math.max(actor.reserve_ratio, cb.min_reserve_ratio, 0.10) * 1.15;
        const excessCash = Math.max(0, actor.cash - requiredCash);
        const existingGov = amount(actor.public_bonds ?? {}, treasury.id);
        const exposureCap = Math.max(0, actor.capital_equity * 2 - existingGov);
        const maxSub = Math.min(remaining, excessCash * 0.6, exposureCap);
        const sub = quantizeMoney(world, curr, maxSub, "floor").qty;
        if (sub <= QUANTITY_EPSILON) continue;
        const seqPreview = regime.next_bond_seq ?? 1;
        const ref = `BOND-${countryId}-${String(seqPreview).padStart(4, "0")}`;
        const paid = transferMoney(world, actor, treasury, sub, "bond_purchase", journal, ref);
        if (paid > QUANTITY_EPSILON) {
          registerBond(regime, treasury, actor, paid, couponRate, month, 12, curr ?? "");
          remaining = Math.max(0, remaining - paid);
          marketSold += paid;
        }
      }
    }

    // 2. Wealthy capitalist household subscriptions (bond strike when real return <= 0 or hard FX dominates)
    const minPopReturn = Math.max(0.0005, fxAlt * 0.8);
    if (remaining > QUANTITY_EPSILON && realReturn >= minPopReturn) {
      for (const actor of orderedValues(world.actors)) {
        if (remaining <= QUANTITY_EPSILON) break;
        if (actor.actor_type !== "pop" || actor.country_id !== countryId || !sameCurrency(world, actor, treasury)) continue;
        const { surplus } = householdRiskSurplus(world, actor);
        if (surplus <= QUANTITY_EPSILON) continue;
        const maxSub = Math.min(remaining, surplus * 0.35);
        const sub = quantizeMoney(world, curr, maxSub, "floor").qty;
        if (sub <= QUANTITY_EPSILON) continue;
        const seqPreview = regime.next_bond_seq ?? 1;
        const ref = `BOND-${countryId}-${String(seqPreview).padStart(4, "0")}`;
        const paid = transferMoney(world, actor, treasury, sub, "bond_purchase", journal, ref);
        if (paid > QUANTITY_EPSILON) {
          registerBond(regime, treasury, actor, paid, couponRate, month, 12, curr ?? "");
          remaining = Math.max(0, remaining - paid);
          marketSold += paid;
        }
      }
    }

    // 3. Central bank monetization backstop (strictly capped by `monetization_limit_per_quarter`)
    let cbSold = 0;
    if (remaining > QUANTITY_EPSILON && cb.monetization_limit_per_quarter > QUANTITY_EPSILON && world.monetary) {
      const issuer = world.actors[cb.issuer_org_id];
      if (issuer?.actor_type === "organization" && issuer.org_kind === "issuer" && sameCurrency(world, issuer, treasury)) {
        const carried = quarterStart === null ? 0 : (world.period_state?.bond_usage ?? [])
          .reduce((sum, row) => row.issuer === issuer.id && row.month >= quarterStart && row.month <= month ? sum + row.amount : sum, 0);
        const usedThisQuarter = world.op_log
          .filter(op => op.actor_id === issuer.id && op.op_type === "CentralBankBondPurchase" &&
            (quarterStart === null ? op.tick === world.tick :
              Number(op.payload.month) >= quarterStart && Number(op.payload.month) <= month))
          .reduce((sum, op) => sum + Number(op.payload.amount ?? 0), carried);
        const cbRoom = Math.max(0, cb.monetization_limit_per_quarter - usedThisQuarter);
        const buy = quantizeMoney(world, curr, Math.min(remaining, cbRoom), "floor").qty;
        if (buy > QUANTITY_EPSILON) {
          const bond = registerBond(regime, treasury, issuer, buy, couponRate, month, 24, curr ?? "");
          treasury.cash += buy;
          issuer.issued_currency_liability = (issuer.issued_currency_liability ?? 0) + buy;
          const minorUnits = scale ? Math.round(buy * scale) : undefined;
          journal.push({
            type: "money", category: "bond_purchase", payer: null, payee: treasury.id, qty: buy,
            ...(minorUnits !== undefined ? { minor_units: minorUnits } : {}),
            reference: bond.bond_id, currency: treasury.currency!,
            payer_liquid_delta: 0, payee_liquid_delta: buy, base_delta: buy,
          });
          world.op_log.push({
            op_id: `CBBOND/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: issuer.id, mandate_id: null,
            op_type: "CentralBankBondPurchase", summary: "央行在法定额度内购入国债并投放基础货币",
            payload: { country: countryId, month, treasury: treasury.id, bond_id: bond.bond_id, amount: buy },
          });
          remaining = Math.max(0, remaining - buy);
          cbSold += buy;
        }
      }
    }

    if (tracker) {
      tracker.bonds_requested += toIssue;
      tracker.bonds_sold_market += marketSold;
      tracker.bonds_sold_cb += cbSold;
      tracker.bonds_unsubscribed += remaining;
    }
    world.op_log.push({
      op_id: `AUCTION/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: treasury.id, mandate_id: null,
      op_type: "SovereignBondAuction", summary: remaining > QUANTITY_EPSILON ? "国债发行未获足额认购" : "国债发行完成",
      payload: {
        country: countryId, month, requested: toIssue, market_sold: marketSold, cb_sold: cbSold,
        unsubscribed: remaining, coupon_rate: couponRate, real_return: realReturn, inflation,
      },
    });
  }
}

/** Pay interest and maturing principal on sovereign bonds; trigger haircut & sovereign-bank doom loop on persistent arrears. */
export function serviceSovereignBonds(
  world: WorldState, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal,
): void {
  const regimes = world.state_economy;
  if (!regimes || world.economy_month === undefined) return;
  const month = economicTick(world);

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const tracker = trackers.get(countryId);
    for (const bond of orderedValues(regime.sovereign_bonds)) {
      if (bond.principal <= QUANTITY_EPSILON || bond.issued_month === month) continue;
      const treasury = world.actors[bond.issuer_treasury_id];
      const holder = world.actors[bond.holder_id];
      if (!treasury || !holder) continue;
      const curr = actorCurrency(world, treasury);
      const interestDue = quantizeMoney(world, curr, bond.principal * bond.coupon_rate, "round").qty;
      const paidInterest = interestDue > 0
        ? transferMoney(world, treasury, holder, interestDue, "bond_interest", journal, bond.bond_id)
        : 0;
      holder.tick_claim_income += paidInterest;
      if (tracker) tracker.spend_debt_interest += paidInterest;

      let principalShort = false;
      if (month >= bond.maturity_month) {
        const due = bond.principal;
        const paidPrincipal = transferMoney(world, treasury, holder, due, "bond_redemption", journal, bond.bond_id);
        if (paidPrincipal > QUANTITY_EPSILON) {
          bond.principal = Math.max(0, bond.principal - paidPrincipal);
          addAmount(holder.public_bonds ??= {}, treasury.id, -paidPrincipal);
          addAmount(treasury.public_debt ??= {}, holder.id, -paidPrincipal);
        }
        principalShort = bond.principal > QUANTITY_EPSILON;
      }

      if (paidInterest + QUANTITY_EPSILON < interestDue || principalShort) {
        bond.overdue_months += 1;
        if (bond.overdue_months >= 2 && bond.principal > QUANTITY_EPSILON) {
          const writeOff = quantizeMoney(world, curr, bond.principal * 0.5, "round").qty || bond.principal;
          const actualCut = Math.min(bond.principal, writeOff);
          bond.principal = Math.max(0, bond.principal - actualCut);
          addAmount(holder.public_bonds ??= {}, treasury.id, -actualCut);
          addAmount(treasury.public_debt ??= {}, holder.id, -actualCut);
          if (holder.actor_type === "credit_pool") postPoolAmount(holder, "capital_equity", -actualCut);
          regime.sovereign_default_month = month;
          bond.overdue_months = 0;
          if (tracker) tracker.sovereign_defaulted += actualCut;
          world.op_log.push({
            op_id: `SOVDEF/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: treasury.id, mandate_id: null,
            op_type: "SovereignDefault", summary: "主权债务违约并减记持债本金",
            payload: { country: countryId, month, bond_id: bond.bond_id, holder: holder.id, written_off: actualCut },
          });
        }
      } else {
        bond.overdue_months = 0;
      }

      if (bond.principal <= QUANTITY_EPSILON) delete regime.sovereign_bonds[bond.bond_id];
    }
  }
}

/**
 * Central Bank Lender of Last Resort (LOLR) collateralized discount window advance.
 * Issues base cash to a liquidity-stressed commercial bank backed by performing loans and sovereign bonds.
 */
export function provideLolrLiquidity(
  world: WorldState, pool: CreditPool, shortfallCash: number,
  trackers: Map<Id, CountryFiscalSnapshot> | undefined, journal: Journal,
): number {
  if (world.economy_month === undefined || !world.monetary || shortfallCash <= QUANTITY_EPSILON) return 0;
  const cb = bankCentralBankPolicy(world, pool);
  if (!cb || !cb.discount_window_enabled) return 0;
  const issuer = world.actors[cb.issuer_org_id];
  if (!issuer || issuer.actor_type !== "organization" || issuer.org_kind !== "issuer" || !sameCurrency(world, issuer, pool)) {
    return 0;
  }
  const month = economicTick(world);
  const usedThisMonth = world.op_log
    .filter(op => op.op_type === "CentralBankLolrAdvance" && op.actor_id === issuer.id && Number(op.payload.month) === month)
    .reduce((sum, op) => sum + Number(op.payload.amount ?? 0), 0);
  const monthlyRoom = Math.max(0, cb.lolr_monthly_limit - usedThisMonth);
  const performingLoans = orderedValues(pool.loans_out)
    .filter(loan => loan.overdue_ticks === 0 && loan.principal > QUANTITY_EPSILON)
    .reduce((sum, loan) => sum + loan.principal, 0);
  const govBonds = sumAmounts(pool.public_bonds ?? {});
  const existingLolr = amount(pool.public_debt ?? {}, issuer.id);
  const eligible = (performingLoans + govBonds) * Math.max(0, 1 - cb.lolr_collateral_haircut);
  const collateralRoom = Math.max(0, eligible - existingLolr);
  const curr = actorCurrency(world, pool);
  const scale = currencyScale(world, curr);
  const needed = quantizeMoney(world, curr, shortfallCash, "ceil").qty;
  const maxCap = quantizeMoney(world, curr, Math.min(monthlyRoom, collateralRoom), "floor").qty;
  const advance = Math.min(needed, maxCap);
  if (advance <= QUANTITY_EPSILON) return 0;

  postPoolAmount(pool, "cash", advance);
  issuer.issued_currency_liability = (issuer.issued_currency_liability ?? 0) + advance;
  addAmount(issuer.public_bonds ??= {}, pool.id, advance);
  addAmount(pool.public_debt ??= {}, issuer.id, advance);
  const minorUnits = scale ? Math.round(advance * scale) : undefined;
  const ref = `LOLR/${month}/${pool.id}`;
  journal.push({
    type: "money", category: "lolr_advance", payer: null, payee: pool.id, qty: advance,
    ...(minorUnits !== undefined ? { minor_units: minorUnits } : {}),
    reference: ref, currency: pool.currency!,
    payer_liquid_delta: 0, payee_liquid_delta: advance, base_delta: advance,
  });
  world.op_log.push({
    op_id: `LOLR/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: issuer.id, mandate_id: null,
    op_type: "CentralBankLolrAdvance", summary: "央行贴现窗按合格抵押品向银行发放紧急再贷款",
    payload: { country: pool.country_id, month, pool: pool.id, amount: advance, eligible_collateral: eligible },
  });
  const tracker = trackers?.get(pool.country_id);
  if (tracker) tracker.lolr_issued += advance;
  return advance;
}

/** Service and amortize outstanding Central Bank LOLR discount advances when banks hold excess cash. */
export function serviceLolrAdvances(world: WorldState, journal: Journal): void {
  if (world.economy_month === undefined || !world.monetary) return;
  for (const pool of orderedValues(world.actors)) {
    if (pool.actor_type !== "credit_pool") continue;
    const cb = bankCentralBankPolicy(world, pool);
    if (!cb) continue;
    const issuer = world.actors[cb.issuer_org_id];
    if (!issuer || issuer.actor_type !== "organization" || issuer.org_kind !== "issuer" || !sameCurrency(world, issuer, pool)) continue;
    const owed = amount(pool.public_debt ?? {}, issuer.id);
    if (owed <= QUANTITY_EPSILON) continue;
    const curr = actorCurrency(world, pool);
    const scale = currencyScale(world, curr);
    const interest = quantizeMoney(world, curr, owed * (cb.policy_rate + 0.005), "round").qty;
    if (interest > 0 && pool.cash >= interest) {
      transferMoney(world, pool, issuer, interest, "loan_interest", journal, `LOLRINT/${pool.id}`);
    }
    if (pool.liquidity_suspended) continue;
    const deposits = sumAmounts(pool.deposits_in);
    const minReserve = Math.max(pool.reserve_ratio, resolveMarketDecree(world, pool.market_zone_id).min_reserve_ratio, 0.15);
    const excessCash = Math.max(0, pool.cash - deposits * minReserve);
    const repay = quantizeMoney(world, curr, Math.min(owed, owed * 0.25, excessCash), "floor").qty;
    if (repay <= QUANTITY_EPSILON || repay > (issuer.issued_currency_liability ?? 0)) continue;
    postPoolAmount(pool, "cash", -repay);
    issuer.issued_currency_liability = (issuer.issued_currency_liability ?? 0) - repay;
    addAmount(issuer.public_bonds ??= {}, pool.id, -repay);
    addAmount(pool.public_debt ??= {}, issuer.id, -repay);
    const minorUnits = scale ? Math.round(repay * scale) : undefined;
    journal.push({
      type: "money", category: "lolr_repayment", payer: pool.id, payee: null, qty: repay,
      ...(minorUnits !== undefined ? { minor_units: minorUnits } : {}),
      reference: `LOLRREPAY/${pool.id}`, currency: pool.currency!,
      payer_liquid_delta: -repay, payee_liquid_delta: 0, base_delta: -repay,
    });
  }
}

export function initMarketTrackers(world: WorldState): Map<Id, MarketMonthlyReport> {
  const trackers = new Map<Id, MarketMonthlyReport>();
  if (world.economy_month === undefined) return trackers;
  const month = economicTick(world);
  for (const zone of orderedValues(world.market_zones)) {
    const decree = resolveMarketDecree(world, zone.id);
    trackers.set(zone.id, {
      zone_id: zone.id,
      month,
      unit_of_account: decree.unit_of_account,
      governance_status: decree.governance_status,
      assessed_tax: 0,
      collected_tax: 0,
      turnover_by_currency: {},
    });
  }
  return trackers;
}

function collectMarketTax(
  world: WorldState, taxpayer: Actor, zoneId: Id, assessedInUnit: number, ref: Id, journal: Journal,
  marketTrackers: Map<Id, MarketMonthlyReport> | undefined, fiscalTrackers: Map<Id, CountryFiscalSnapshot>,
  taxKind: "sales" | "corporate" | "wealth" | "inventory",
): number {
  if (assessedInUnit <= QUANTITY_EPSILON) return 0;
  const decree = resolveMarketDecree(world, zoneId);
  const fiscal = decree.fiscal_account_id ? world.actors[decree.fiscal_account_id] : undefined;
  if (!fiscal || taxpayer.id === fiscal.id) return 0;

  const mTracker = marketTrackers?.get(zoneId);
  if (mTracker) mTracker.assessed_tax += assessedInUnit;

  const unitCurr = decree.unit_of_account;
  let remainingInUnit = assessedInUnit;
  let paidInUnit = 0;

  if (!world.monetary) {
    paidInUnit = transferMoney(world, taxpayer, fiscal, assessedInUnit, "tax", journal, ref);
  } else {
    for (const taxCurr of decree.tax_currencies) {
      if (remainingInUnit <= QUANTITY_EPSILON) break;
      const dueInTaxCurr = exchange(world, remainingInUnit, unitCurr, taxCurr);
      if (dueInTaxCurr === undefined || dueInTaxCurr <= QUANTITY_EPSILON) continue;
      const avail = spendableMoneyInCurrency(taxpayer, taxCurr, world);
      if (avail <= QUANTITY_EPSILON) continue;
      const paid = transferCashInCurrency(world, taxpayer, fiscal, taxCurr, Math.min(dueInTaxCurr, avail), "tax", journal, ref);
      if (paid <= QUANTITY_EPSILON) continue;
      const equiv = exchange(world, paid, taxCurr, unitCurr) ?? 0;
      paidInUnit += equiv;
      remainingInUnit = Math.max(0, remainingInUnit - equiv);
    }
  }

  if (paidInUnit > QUANTITY_EPSILON) {
    const fiscalCurr = fiscal.currency;
    const fiscalCredit = world.monetary && fiscalCurr && fiscalCurr !== unitCurr
      ? (exchange(world, paidInUnit, unitCurr, fiscalCurr) ?? paidInUnit)
      : paidInUnit;
    fiscal.tick_claim_income += fiscalCredit;
    if (mTracker) mTracker.collected_tax += paidInUnit;
    const fTracker = fiscalTrackers.get(fiscal.country_id);
    if (fTracker) {
      if (taxKind === "sales") fTracker.tax_sales += fiscalCredit;
      else if (taxKind === "corporate") fTracker.tax_corporate += fiscalCredit;
      else if (taxKind === "wealth") fTracker.tax_wealth += fiscalCredit;
      else fTracker.tax_inventory += fiscalCredit;
    }
  }
  return paidInUnit;
}

/** Collect market-stage sales/excise taxes and record actual market spending on standing budget procurements. */
export function settleMarketFiscalEffects(
  world: WorldState, logistics: SeasonLogistics, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal,
  marketTrackers?: Map<Id, MarketMonthlyReport>, termsVersion:1|2 = 2, coverage?:BudgetCoverage[],
): void {
  if (world.economy_month === undefined) return;
  const regimes = world.state_economy ?? {};
  const hasDecrees = hasMarketDecrees(world);
  if (!orderedKeys(regimes).length && !hasDecrees) return;

  for (const [zoneId, amounts] of logistics.turnoverByZoneCurrency) {
    const mTracker = marketTrackers?.get(zoneId);
    if (!mTracker) continue;
    for (const curr of orderedKeys(amounts)) addAmount(mTracker.turnover_by_currency, curr, amount(amounts, curr));
  }

  for (const fill of logistics.filledOrders) {
    const buyer = world.actors[fill.bid.buyer_id];
    if (buyer) {
      if (termsVersion === 2 && fill.bid.purpose.startsWith("budget_")) {
        const budget = regimes[buyer.country_id]?.budget, index = fill.bid.intent_seq;
        const line = budget?.lines[index];
        if (line && budget?.treasury_id === buyer.id) {
          const suffix = budget.budget_id + "/" + index;
          const matches = line.kind === "public_works" ? fill.bid.purpose === "budget_works/"+suffix && line.good_id === fill.bid.good_id :
            line.kind === "procurement" ? fill.bid.purpose.startsWith("budget_procurement/"+suffix+"/") && line.good_id === fill.bid.good_id :
            line.kind === "military_upkeep" && fill.bid.purpose === "budget_military/"+suffix+"/"+fill.bid.good_id;
          if (matches) {
            const account = coverage?.find(row => row.treasury_id === buyer.id && row.month === world.economy_month)?.lines?.[index];
            if (account) account.procurement_paid += fill.paid;
            if (line.kind === "public_works" && line.target_link_id && (line.capacity_gain_per_unit ?? 0) > 0) {
              const link = lookup(world.transport_links,line.target_link_id);
              if (link) link.phys_capacity += fill.paid * line.capacity_gain_per_unit!;
            }
          }
        }
      }
      const bTracker = trackers.get(buyer.country_id);
      if (bTracker) {
        if (fill.bid.purpose.startsWith("budget_procurement/")) bTracker.spend_procurement += fill.paid;
        else if (fill.bid.purpose.startsWith("budget_works/")) bTracker.spend_public_works += fill.paid;
        else if (fill.bid.purpose.startsWith("budget_military/")) bTracker.spend_military += fill.paid;
      }
      // Move delivered reserve-tagged budget procurement into isolated_reserves if arrived locally
      if (!fill.physical && fill.bid.purpose.startsWith("budget_procurement/") && fill.bid.purpose.endsWith("/reserve")) {
        const moveQty = Math.min(fill.qty, amount(buyer.inventory, fill.bid.good_id));
        if (moveQty > QUANTITY_EPSILON) {
          const basis = withdrawInventoryCost(world, buyer, fill.bid.good_id, moveQty, "inventory");
          addAmount(buyer.inventory, fill.bid.good_id, -moveQty);
          receiveInventory(world, buyer, fill.bid.good_id, moveQty, "isolated_reserves", basis);
        }
      }
    }
  }
  for (const sale of logistics.saleReceipts) {
    const seller = world.actors[sale.seller_id];
    if (!seller) continue;
    const good = world.commodities[sale.good_id];
    if (!good) continue;
    const sellerZone = world.market_zones[seller.market_zone_id];
    if (sellerZone?.decree) {
      const rate = sellerZone.decree.tax_code.sales_tax_by_good?.[good.id] ?? sellerZone.decree.tax_code.sales_tax_by_tier?.[good.tier] ?? 0;
      if (rate > 0) {
        collectMarketTax(world, seller, sellerZone.id, sale.seller_received * rate, `SALES/${good.id}`,
          journal, marketTrackers, trackers, "sales");
      }
      continue;
    }
    const regime = regimes[seller.country_id];
    if (!regime) continue;
    const treasury = world.actors[regime.tax_code.treasury_id];
    if (!treasury || seller.id === treasury.id || !sameCurrency(world, seller, treasury)) continue;
    const rate = regime.tax_code.sales_tax_by_good?.[good.id] ?? regime.tax_code.sales_tax_by_tier?.[good.tier] ?? 0;
    if (!(rate > 0)) continue;
    const paid = transferMoney(world, seller, treasury, sale.seller_received * rate, "tax", journal, `SALES/${good.id}`);
    treasury.tick_claim_income += paid;
    const tracker = trackers.get(seller.country_id);
    if (tracker) tracker.tax_sales += paid;
  }
}

/** Collect corporate net-profit tax, excess household wealth tax, and commercial inventory hoarding tax. */
export function collectDirectStateTaxes(
  world: WorldState, production: readonly UnitProduction[], logistics: SeasonLogistics,
  trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal, marketTrackers?: Map<Id, MarketMonthlyReport>,
): void {
  if (world.economy_month === undefined) return;
  const regimes = world.state_economy ?? {};
  const hasDecrees = hasMarketDecrees(world);
  if (!orderedKeys(regimes).length && !hasDecrees) return;

  const revenueByOperator = new Map<Id, number>();
  for (const sale of logistics.saleReceipts) {
    revenueByOperator.set(sale.seller_id, (revenueByOperator.get(sale.seller_id) ?? 0) + sale.seller_received);
  }
  const costByOperator = new Map<Id, number>();
  for (const row of production) {
    costByOperator.set(row.operator, (costByOperator.get(row.operator) ?? 0) +
      (row.historical_input_cost ?? row.intermediate_value) + row.wages_accrued);
  }

  for (const zone of orderedValues(world.market_zones)) {
    const decree = zone.decree;
    if (!decree) continue;
    const corpRate = decree.tax_code.corporate_profit_tax;
    const wealthRate = decree.tax_code.wealth_tax_rate ?? 0;
    const invTaxRate = decree.tax_code.inventory_tax_rate ?? 0;
    const unitCurr = decree.unit_of_account;
    for (const actor of orderedValues(world.actors)) {
      if (actor.market_zone_id !== zone.id) continue;
      if (actor.actor_type === "organization" && corpRate > 0) {
        if (["state", "issuer", "fx_reserve", "foreign_wallet"].includes(actor.org_kind)) continue;
        const grossRev = revenueByOperator.get(actor.id) ??
          (world.monetary && actor.currency && actor.currency !== unitCurr
            ? (exchange(world, actor.tick_operating_income, actor.currency, unitCurr) ?? actor.tick_operating_income)
            : actor.tick_operating_income);
        const netProfit = Math.max(0, grossRev - (costByOperator.get(actor.id) ?? 0));
        if (netProfit > QUANTITY_EPSILON) {
          collectMarketTax(world, actor, zone.id, netProfit * corpRate, `CORP/${actor.id}`,
            journal, marketTrackers, trackers, "corporate");
        }
      } else if (actor.actor_type === "pop") {
        if (wealthRate > 0) {
          const { surplus } = householdRiskSurplus(world, actor);
          if (surplus > QUANTITY_EPSILON) {
            const ownedCapital = orderedValues(world.funds)
              .filter(f => f.owner_id === actor.id && f.capacity > 0)
              .reduce((s, f) => s + f.capacity * f.valuation_per_unit, 0);
            const bondWealth = sumAmounts(actor.public_bonds ?? {});
            const rawNative = Math.min(surplus, (surplus + ownedCapital + bondWealth) * wealthRate);
            const dueInUnit = world.monetary && actor.currency && actor.currency !== unitCurr
              ? (exchange(world, rawNative, actor.currency, unitCurr) ?? rawNative)
              : rawNative;
            collectMarketTax(world, actor, zone.id, dueInUnit, `WEALTH/${actor.id}`,
              journal, marketTrackers, trackers, "wealth");
          }
        }
        if (invTaxRate > 0) {
          for (const goodId of orderedKeys(actor.trading_inventory ?? {})) {
            const val = amount(actor.trading_inventory ?? {}, goodId) * referencePrice(world, zone.id, goodId);
            if (val <= QUANTITY_EPSILON) continue;
            collectMarketTax(world, actor, zone.id, val * invTaxRate, `HOARD/${goodId}`,
              journal, marketTrackers, trackers, "inventory");
          }
        }
      }
    }
  }

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const treasury = world.actors[regime.tax_code.treasury_id];
    const tracker = trackers.get(countryId);
    if (!treasury) continue;

    // 1. Corporate net profit tax
    const corpRate = regime.tax_code.corporate_profit_tax;
    if (corpRate > 0) {
      for (const actor of orderedValues(world.actors)) {
        if (world.market_zones[actor.market_zone_id]?.decree) continue;
        if (actor.country_id !== countryId || actor.actor_type !== "organization" || actor.id === treasury.id) continue;
        if (["state", "issuer", "fx_reserve", "foreign_wallet"].includes(actor.org_kind)) continue;
        if (!sameCurrency(world, actor, treasury)) continue;
        const grossRev = Math.max(revenueByOperator.get(actor.id) ?? 0, actor.tick_operating_income);
        const netProfit = Math.max(0, grossRev - (costByOperator.get(actor.id) ?? 0));
        if (netProfit <= QUANTITY_EPSILON) continue;
        const available = Math.max(0, spendableMoney(actor, world) - (actor.tax_cash_buffer ?? 0));
        const due = Math.min(available, netProfit * corpRate);
        const paid = transferMoney(world, actor, treasury, due, "tax", journal, `CORP/${actor.id}`);
        treasury.tick_claim_income += paid;
        if (tracker) tracker.tax_corporate += paid;
      }
    }

    // 2. Progressive wealth tax on surplus-holding households only
    const wealthRate = regime.tax_code.wealth_tax_rate ?? 0;
    const invTaxRate = regime.tax_code.inventory_tax_rate ?? 0;
    for (const actor of orderedValues(world.actors)) {
      if (world.market_zones[actor.market_zone_id]?.decree) continue;
      if (actor.country_id !== countryId || actor.actor_type !== "pop" || !sameCurrency(world, actor, treasury)) continue;
      if (wealthRate > 0) {
        const { surplus } = householdRiskSurplus(world, actor);
        if (surplus > QUANTITY_EPSILON) {
          const ownedCapital = orderedValues(world.funds)
            .filter(f => f.owner_id === actor.id && f.capacity > 0)
            .reduce((s, f) => s + f.capacity * f.valuation_per_unit, 0);
          const bondWealth = sumAmounts(actor.public_bonds ?? {});
          const taxDue = Math.min(surplus, (surplus + ownedCapital + bondWealth) * wealthRate);
          const paid = transferMoney(world, actor, treasury, taxDue, "tax", journal, `WEALTH/${actor.id}`);
          treasury.tick_claim_income += paid;
          if (tracker) tracker.tax_wealth += paid;
        }
      }
      if (invTaxRate > 0) {
        for (const goodId of orderedKeys(actor.trading_inventory ?? {})) {
          const val = amount(actor.trading_inventory ?? {}, goodId) * referencePrice(world, actor.market_zone_id, goodId);
          if (val <= QUANTITY_EPSILON) continue;
          const paid = transferMoney(world, actor, treasury, val * invTaxRate, "tax", journal, `HOARD/${goodId}`);
          treasury.tick_claim_income += paid;
          if (tracker) tracker.tax_inventory += paid;
        }
      }
    }
  }
}

/** Finalize monthly fiscal & macro-political feedback snapshots and store them in `world.fiscal_reports`. */
export function finalizeFiscalSnapshots(
  world: WorldState, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal,
  marketTrackers?: Map<Id, MarketMonthlyReport>,
  sovereignVersion: 1 | 2 = 2,
): void {
  if (world.economy_month === undefined) return;
  if (marketTrackers?.size && hasMarketDecrees(world)) {
    const mReports = world.market_reports ??= [];
    for (const zoneId of orderedKeys(world.market_zones)) {
      const mt = marketTrackers.get(zoneId);
      if (mt) mReports.push({ ...mt, turnover_by_currency: { ...mt.turnover_by_currency } });
    }
  }
  const regimes = world.state_economy;
  if (!regimes || !trackers.size) return;
  for (const event of journal) {
    if (event.type !== "money" || event.category !== "tariff" || !event.payee) continue;
    const recipient = world.actors[event.payee];
    const tracker = recipient ? trackers.get(recipient.country_id) : undefined;
    if (tracker) tracker.tax_tariff += event.qty;
  }
  const reports = world.fiscal_reports ??= [];
  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const t = trackers.get(countryId)!;
    t.tax_total = t.tax_sales + t.tax_corporate + t.tax_wealth + t.tax_inventory + t.tax_tariff;
    t.spend_total = t.spend_military + t.spend_public_service + t.spend_social_transfer +
      t.spend_procurement + t.spend_public_works + t.spend_local_grant + t.spend_debt_interest;
    t.fiscal_balance = t.tax_total - t.spend_total;
    const bonds = orderedValues(regime.sovereign_bonds);
    if (sovereignVersion === 1) {
      t.sovereign_debt_outstanding = bonds.reduce((s, b) => s + b.principal, 0) +
        amount(world.actors[regime.tax_code.treasury_id]?.public_debt ?? {}, regime.central_bank.issuer_org_id);
    } else {
      // 逐券发行与直接发行都已过入国库负债。每一国库只汇总一次，持有人镜像由守恒审计核对。
      const treasuries = new Set([regime.tax_code.treasury_id, ...bonds.map(b => b.issuer_treasury_id)]);
      if (regime.budget) treasuries.add(regime.budget.treasury_id);
      for (const id of treasuries) t.sovereign_debt_outstanding += sumAmounts(world.actors[id]?.public_debt ?? {});
    }
    t.suspended_banks = orderedValues(world.actors).filter(a => a.actor_type === "credit_pool" && a.country_id === countryId && a.liquidity_suspended).length;

    const pops = orderedValues(world.actors).filter((a): a is Pop => a.actor_type === "pop" && a.country_id === countryId);
    const totalPop = pops.reduce((s, p) => s + population(p), 0);
    t.avg_l1_satisfaction = totalPop > 0 ? pops.reduce((s, p) => s + population(p) * p.l1_satisfaction, 0) / totalPop : 1;
    t.avg_l2_satisfaction = totalPop > 0
      ? pops.reduce((s, p) => s + population(p) * (p.l2_satisfaction ?? p.l1_satisfaction), 0) / totalPop
      : 1;
    t.avg_public_satisfaction = totalPop > 0
      ? pops.reduce((s, p) => s + population(p) * (p.public_satisfaction ?? p.l1_satisfaction), 0) / totalPop
      : 1;
    t.avg_unrest = totalPop > 0 ? pops.reduce((s, p) => s + population(p) * p.unrest, 0) / totalPop : 0;

    const laborPops = pops.filter(p => p.participation_rate > QUANTITY_EPSILON);
    const active = laborPops.reduce((s, p) => s + sumAmounts(p.alloc_active_labor), 0);
    const laborForce = laborPops.reduce(
      (s, p) => s + (sumAmounts(p.alloc_active_labor) + sumAmounts(p.alloc_idle_domestic)) * p.participation_rate,
      0,
    );
    t.unemployment_rate = laborForce > QUANTITY_EPSILON ? Math.max(0, 1 - active / laborForce) : 0;

    const zones = orderedValues(world.market_zones).filter(z => z.country_id === countryId);
    let ratioSum = 0;
    let ratioCount = 0;
    const zoneSat: Record<Id, ZoneSatisfactionSnapshot> = {};
    for (const z of zones) {
      const opening = z.price_history[0] ?? z.prices;
      let zRatioSum = 0;
      let zRatioCount = 0;
      for (const goodId of orderedKeys(z.prices)) {
        const openP = amount(opening, goodId);
        const curP = amount(z.prices, goodId);
        if (openP > QUANTITY_EPSILON && curP > QUANTITY_EPSILON) {
          const ratio = curP / openP;
          ratioSum += ratio;
          ratioCount++;
          zRatioSum += ratio;
          zRatioCount++;
        }
      }
      const zPops = pops.filter(p => p.market_zone_id === z.id);
      const zPopTotal = zPops.reduce((s, p) => s + population(p), 0);
      const zL1 = zPopTotal > 0 ? zPops.reduce((s, p) => s + population(p) * p.l1_satisfaction, 0) / zPopTotal : 1;
      const zL2 = zPopTotal > 0
        ? zPops.reduce((s, p) => s + population(p) * (p.l2_satisfaction ?? p.l1_satisfaction), 0) / zPopTotal
        : 1;
      const zPub = zPopTotal > 0
        ? zPops.reduce((s, p) => s + population(p) * (p.public_satisfaction ?? p.l1_satisfaction), 0) / zPopTotal
        : 1;
      const zUnrest = zPopTotal > 0 ? zPops.reduce((s, p) => s + population(p) * p.unrest, 0) / zPopTotal : 0;
      const zLaborPops = zPops.filter(p => p.participation_rate > QUANTITY_EPSILON);
      const zActive = zLaborPops.reduce((s, p) => s + sumAmounts(p.alloc_active_labor), 0);
      const zLf = zLaborPops.reduce(
        (s, p) => s + (sumAmounts(p.alloc_active_labor) + sumAmounts(p.alloc_idle_domestic)) * p.participation_rate,
        0,
      );
      const zUnemp = zLf > QUANTITY_EPSILON ? Math.max(0, 1 - zActive / zLf) : 0;
      const zPriceIdx = zRatioCount > 0 ? zRatioSum / zRatioCount : 1;

      const driverPairs: [string, number][] = zPopTotal > 0 ? [
        ["l1_subsistence", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.l1 ?? p.l1_satisfaction), 0) / zPopTotal],
        ["l2_consumption", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.l2 ?? p.l2_satisfaction ?? p.l1_satisfaction), 0) / zPopTotal],
        ["unemployment", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.employment ?? 1), 0) / zPopTotal],
        ["purchasing_power", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.purchasing_power ?? 1), 0) / zPopTotal],
        ["financial_stability", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.financial_stability ?? 1), 0) / zPopTotal],
      ] : [];
      driverPairs.sort((a, b) => a[1] - b[1]);
      const primaryDrag = driverPairs[0] && driverPairs[0][1] < 0.78 ? driverPairs[0][0] : "stable";

      z.public_satisfaction = Number(zPub.toFixed(4));
      z.l2_satisfaction = Number(zL2.toFixed(4));
      z.unemployment_rate = Number(zUnemp.toFixed(4));
      z.unrest = Number(zUnrest.toFixed(4));
      zoneSat[z.id] = {
        public_satisfaction: z.public_satisfaction,
        l1_satisfaction: Number(zL1.toFixed(4)),
        l2_satisfaction: z.l2_satisfaction,
        unemployment_rate: z.unemployment_rate,
        price_index: Number(zPriceIdx.toFixed(4)),
        unrest: z.unrest,
        primary_drag: primaryDrag,
      };
    }
    t.zone_satisfaction = zoneSat;
    t.avg_price_index = ratioCount > 0 ? ratioSum / ratioCount : 1;
    reports.push({ ...t });
  }
}
