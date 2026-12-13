import { recentMean } from "./economic-signal.js";
import { isEffective } from "./authority.js";
import { SKILL_ORDER, type Id, type Pop, type ProductionUnit, type Recipe } from "./domain.js";
import { depositCash, requirePool, spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { withdrawInventoryCost } from "./inventory-accounts.js";
import { applyRecruitment, requirePop } from "./manpower.js";
import type { MarketClearing } from "./market.js";
import { inputRetention, referencePrice } from "./rounds.js";
import { compareIds, type WorldState } from "./snapshot.js";
import { addAmount, amount, economicTick, orderedKeys, orderedValues, population, QUANTITY_EPSILON, requireEntry, sumAmounts } from "./state.js";

function basketCost(world: WorldState, pop: Pop, includeL2 = false): number {
  const baskets = includeL2 ? [pop.l1_per_capita, pop.l2_per_capita] : [pop.l1_per_capita];
  return population(pop) * baskets.reduce((total, basket) =>
    total + orderedKeys(basket).reduce((sum, good) =>
      sum + amount(basket, good) * referencePrice(world, pop.market_zone_id, good), 0), 0);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

function zonePriceRatio(world: WorldState, zoneId: Id): number {
  const zone = world.market_zones[zoneId];
  if (!zone) return 1;
  const opening = zone.price_history[0] ?? zone.prices;
  let ratioSum = 0;
  let count = 0;
  for (const goodId of orderedKeys(zone.prices)) {
    const openP = amount(opening, goodId);
    const curP = amount(zone.prices, goodId);
    if (openP > QUANTITY_EPSILON && curP > QUANTITY_EPSILON) {
      ratioSum += curP / openP;
      count++;
    }
  }
  return count > 0 ? ratioSum / count : 1;
}

export function trainCohorts(world: WorldState, unit: ProductionUnit, recipe: Recipe, seats: number, journal: Journal): void {
  const course = recipe.education;
  if (!course) return;
  const existing = orderedValues(world.school_reservoirs).filter(cohort => cohort.inst_unit_id === unit.id);
  const enrolled = existing.reduce((sum, cohort) => sum + cohort.headcount, 0);
  if (enrolled > 0) {
    const advancement = Math.min(1, seats / enrolled);
    for (const cohort of existing) cohort.completed_ticks += advancement;
  }
  let free = Math.max(0, seats - enrolled);
  if (free <= 0) return;
  const operator = requireEntry(world.actors, unit.operator_id, "学校经营者");
  const candidates = orderedValues(world.actors).filter((actor): actor is Pop =>
    actor.actor_type === "pop" && actor.country_id === unit.country_id);
  if (!unit.is_public_education) candidates.sort((a, b) =>
    spendableMoney(b, world) / Math.max(1, population(b)) - spendableMoney(a, world) / Math.max(1, population(a)) || compareIds(a.id, b.id));

  for (const pop of candidates) {
    if (free <= 0) break;
    const fromYouth = course.source_tier === null;
    const tuition = unit.is_public_education || operator.id === pop.id ? 0 : course.tuition_per_student;
    const already = fromYouth ? orderedValues(world.school_reservoirs)
      .filter(cohort => cohort.pop_id === pop.id && cohort.from_youth).reduce((sum, cohort) => sum + cohort.headcount, 0) : 0;
    const fromPool = course.source_tier === null ? Math.max(0, pop.youth * 0.25 - already) :
      pop.alloc_idle_domestic[course.source_tier] * 0.5;
    const canAfford = !unit.is_public_education && pop.l1_satisfaction < 0.9 ? 0 :
      tuition > 0 ? Math.max(0, spendableMoney(pop, world) - basketCost(world, pop) * 1.2) / tuition : free;
    const enrolledNow = Math.min(free, fromPool, canAfford);
    if (enrolledNow <= 0) continue;
    if (tuition > 0) transferMoney(world, pop, operator, enrolledNow * tuition, "tuition", journal, unit.id);
    if (course.source_tier !== null) {
      pop.alloc_idle_domestic[course.source_tier] -= enrolledNow;
      pop.alloc_in_training[course.source_tier] += enrolledNow;
    }
    const id = "COHORT/" + [String(economicTick(world)), unit.id, pop.id].map(encodeURIComponent).join("/");
    world.school_reservoirs[id] = {
      id, inst_unit_id: unit.id, pop_id: pop.id, from_youth: fromYouth, source_tier: course.source_tier,
      target_tier: course.target_tier, grad_tick: economicTick(world) + course.duration - 1, headcount: enrolledNow,
      military_branch: course.military_branch, required_ticks: course.duration, completed_ticks: 1,
    };
    free -= enrolledNow;
  }
}

export function graduateCohorts(world: WorldState): void {
  for (const cohort of orderedValues(world.school_reservoirs)) {
    if (cohort.completed_ticks + QUANTITY_EPSILON < cohort.required_ticks || economicTick(world) < cohort.grad_tick) continue;
    const pop = requirePop(world, cohort.pop_id);
    if (cohort.from_youth) pop.youth -= cohort.headcount;
    else {
      const from = cohort.source_tier!;
      pop.working_age_by_tier[from] -= cohort.headcount;
      pop.alloc_in_training[from] -= cohort.headcount;
    }
    pop.working_age_by_tier[cohort.target_tier] += cohort.headcount;
    pop.alloc_idle_domestic[cohort.target_tier] += cohort.headcount;
    if (cohort.military_branch) {
      const unit = requireEntry(world.units, cohort.inst_unit_id, "军训单位");
      applyRecruitment(world, { country_id: pop.country_id, skill_tier: cohort.target_tier, headcount: cohort.headcount },
        unit.operator_id, cohort.military_branch, [{ pop_id: pop.id, from: "alloc_idle_domestic", headcount: cohort.headcount }]);
    }
    delete world.school_reservoirs[cohort.id];
  }
}

export function consumeAndSave(world: WorldState, reports: readonly MarketClearing[], journal: Journal): void {
  const hiredPopIds = new Set<Id>();
  for (const unit of orderedValues(world.units)) {
    for (const binding of unit.labor_bindings) hiredPopIds.add(binding.pop_id);
  }
  const suspendedZones = new Set<Id>();
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type === "credit_pool" && actor.liquidity_suspended) suspendedZones.add(actor.market_zone_id);
  }
  const zonePrices = new Map<Id, number>();

  for (const pop of orderedValues(world.actors)) {
    if (pop.actor_type !== "pop") continue;
    let minimum = 1;
    let l2WeightedConsumed = 0;
    let l2WeightedNeed = 0;
    let popRationed = false;
    for (const basket of [pop.l1_per_capita, pop.l2_per_capita, pop.l3_per_capita]) {
      for (const good of orderedKeys(basket)) {
        const need = population(pop) * amount(basket, good);
        if (need <= 0) continue;
        const have = amount(pop.inventory, good);
        const first = basket === pop.l1_per_capita;
        const second = basket === pop.l2_per_capita;
        const protectedInput = first ? Math.min(have, inputRetention(world, pop, good)) : 0;
        const consumed = Math.min(need, have - protectedInput);
        if (consumed > 0) {
          withdrawInventoryCost(world, pop, good, consumed);
          addAmount(pop.inventory, good, -consumed);
          journal.push({ type: "flow", category: "consumption", good, from_zone: pop.market_zone_id,
            to_zone: null, qty: consumed, reference: pop.id });
        }
        if (second) {
          const refP = Math.max(QUANTITY_EPSILON, referencePrice(world, pop.market_zone_id, good));
          l2WeightedConsumed += Math.min(need, consumed) * refP;
          l2WeightedNeed += need * refP;
        }
        if (!first) continue;
        const coverage = consumed / need;
        minimum = Math.min(minimum, coverage);
        const market = reports.find(record => record.zone_id === pop.market_zone_id && record.good_id === good);
        const fills = market?.buys.filter(fill => fill.purpose === "subsistence" && fill.buyer_id === pop.id) ?? [];
        const desired = fills.reduce((sum, fill) => sum + fill.desired_qty, 0);
        const affordable = fills.reduce((sum, fill) => sum + fill.affordable_qty, 0);
        const purchased = fills.reduce((sum, fill) => sum + fill.bought_qty, 0);
        let cause = "ok";
        if (coverage < 1 - QUANTITY_EPSILON) {
          if (have >= need && protectedInput > 0) cause = "seed_protected";
          else if (affordable < Math.max(desired, need - have) && (market?.supply ?? 0) > 0) cause = "purchasing_power_shortage";
          else if (purchased < affordable && (market?.supply ?? 0) > 0) {
            cause = "rationed_out";
            popRationed = true;
          }
          else cause = "physical_zone_shortage";
        }
        world.l1_breakdown_logs.push({
          tick: world.tick, country_id: pop.country_id, pop_id: pop.id, zone_id: pop.market_zone_id, good_id: good,
          need_qty: need, consumed_qty: consumed, desired_buy: Math.max(desired, need - have), affordable_demand: affordable,
          bought_qty: purchased, paid_money: fills.reduce((sum, fill) => sum + fill.paid_money, 0), seed_protected: protectedInput,
          satisfaction_ratio: coverage, zone_sellable_supply: market?.supply ?? 0,
          clearing_price: referencePrice(world, pop.market_zone_id, good), shortage_cause: cause,
          ...(world.economy_month !== undefined && { month: world.economy_month }),
        });
      }
    }
    const l2Sat = l2WeightedNeed > QUANTITY_EPSILON ? clamp01(l2WeightedConsumed / l2WeightedNeed) : 1;
    pop.l1_satisfaction = minimum;
    pop.l2_satisfaction = l2Sat;

    // Comprehensive socio-economic satisfaction (pop -> market zone / province -> country).
    let empScore = 1;
    if (pop.participation_rate <= QUANTITY_EPSILON || !hiredPopIds.has(pop.id)) {
      const cashIncome = pop.tick_claim_income + pop.tick_operating_income;
      empScore = cashIncome > QUANTITY_EPSILON ? 1 : clamp01((pop.cash_endurance_ticks || 6) / 6);
    } else {
      const active = sumAmounts(pop.alloc_active_labor);
      const idle = sumAmounts(pop.alloc_idle_domestic);
      const lf = (active + idle) * pop.participation_rate;
      const localUnemp = lf > QUANTITY_EPSILON ? Math.max(0, 1 - active / lf) : 0;
      empScore = clamp01(1 - localUnemp * 1.4);
    }

    const totalCost = basketCost(world, pop, true);
    const periodIncome = pop.tick_wage_income + pop.tick_claim_income + pop.tick_operating_income;
    const incomeRatio = totalCost > QUANTITY_EPSILON ? clamp01(periodIncome / totalCost) : 1;
    const bufferScore = clamp01((pop.cash_endurance_ticks || (totalCost > QUANTITY_EPSILON ? spendableMoney(pop, world) / totalCost : 6)) / 6);
    let priceIdx = zonePrices.get(pop.market_zone_id);
    if (priceIdx === undefined) {
      priceIdx = zonePriceRatio(world, pop.market_zone_id);
      zonePrices.set(pop.market_zone_id, priceIdx);
    }
    const inflationPenalty = clamp01(Math.max(0, (priceIdx - 1.05) * 0.45));
    const deflationPenalty = clamp01(Math.max(0, (0.70 - priceIdx) * 0.35));
    const ppScore = clamp01(0.55 * incomeRatio + 0.45 * bufferScore - inflationPenalty - deflationPenalty);

    const prefPool = pop.preferred_credit_pool_id ? world.actors[pop.preferred_credit_pool_id] : undefined;
    const bankSuspended = suspendedZones.has(pop.market_zone_id) ||
      Boolean(prefPool?.actor_type === "credit_pool" && prefPool.liquidity_suspended);
    const regime = world.state_economy?.[pop.country_id];
    const recentDefault = Boolean(
      regime?.sovereign_default_month !== undefined &&
      world.economy_month !== undefined &&
      world.economy_month - regime.sovereign_default_month <= 6,
    );
    const finScore = clamp01(
      1 - (bankSuspended ? 0.35 : 0) - (popRationed ? 0.20 : 0) - (recentDefault ? 0.20 : 0),
    );

    const l1Mult = minimum >= 0.95 ? 1 : Math.pow(Math.max(0, minimum / 0.95), 1.5);
    const econBlend = 0.30 * l2Sat + 0.30 * empScore + 0.25 * ppScore + 0.15 * finScore;
    const rawSat = clamp01(l1Mult * (0.15 * minimum + 0.85 * econBlend));
    const prevSat = pop.public_satisfaction;
    pop.public_satisfaction = prevSat === undefined ? rawSat : clamp01(0.65 * rawSat + 0.35 * prevSat);
    pop.satisfaction_drivers = {
      l1: Number(minimum.toFixed(4)),
      l2: Number(l2Sat.toFixed(4)),
      employment: Number(empScore.toFixed(4)),
      purchasing_power: Number(ppScore.toFixed(4)),
      financial_stability: Number(finScore.toFixed(4)),
    };

    if (world.economy_month === undefined) {
      if (minimum < 0.95) {
        pop.labor_efficiency_mod = Math.max(0.45, pop.labor_efficiency_mod - 0.35 * (1 - minimum));
        pop.unrest = Math.min(1, pop.unrest + 0.4 * (1 - minimum));
      } else {
        pop.labor_efficiency_mod = Math.min(1, pop.labor_efficiency_mod + 0.1);
        pop.unrest = Math.max(0, pop.unrest - 0.05);
      }
    } else {
      if (minimum < 0.95) {
        pop.labor_efficiency_mod = Math.max(0.45, pop.labor_efficiency_mod - 0.35 * (1 - minimum));
        pop.unrest = Math.min(1, pop.unrest + 0.4 * (1 - minimum));
      } else if (pop.public_satisfaction < 0.72) {
        pop.unrest = Math.min(1, pop.unrest + 0.22 * (0.72 - pop.public_satisfaction));
        if (pop.public_satisfaction < 0.55) {
          pop.labor_efficiency_mod = Math.max(0.60, pop.labor_efficiency_mod - 0.15 * (0.55 - pop.public_satisfaction));
        } else {
          pop.labor_efficiency_mod = Math.min(1, pop.labor_efficiency_mod + 0.05);
        }
      } else {
        pop.labor_efficiency_mod = Math.min(1, pop.labor_efficiency_mod + 0.1);
        pop.unrest = Math.max(0, pop.unrest - 0.05);
      }
    }
    if (world.economy_month === undefined && pop.preferred_credit_pool_id && pop.savings_propensity > 0) {
      depositCash(pop, requirePool(world, pop.preferred_credit_pool_id),
        Math.max(0, pop.cash - 2 * basketCost(world, pop)) * pop.savings_propensity, journal);
    }
  }
}

export function demographicRollover(world: WorldState, journal: Journal): void {
  const enrolled = new Map<Id, number>();
  for (const cohort of orderedValues(world.school_reservoirs)) {
    if (cohort.from_youth) enrolled.set(cohort.pop_id, (enrolled.get(cohort.pop_id) ?? 0) + cohort.headcount);
  }
  for (const pop of orderedValues(world.actors)) {
    if (pop.actor_type !== "pop") continue;
    const availableYouth = Math.max(0, pop.youth - (enrolled.get(pop.id) ?? 0));
    const matured = availableYouth * 0.01;
    pop.youth -= matured;
    pop.working_age_by_tier.T0 += matured;
    pop.alloc_idle_domestic.T0 += matured;
    for (const tier of SKILL_ORDER) {
      const retired = pop.alloc_idle_domestic[tier] * 0.005;
      pop.alloc_idle_domestic[tier] -= retired;
      pop.working_age_by_tier[tier] -= retired;
      pop.elderly_disabled += retired;
    }
    const births = sumAmounts(pop.working_age_by_tier) * 0.004 * pop.l1_satisfaction;
    const deathRate = 0.02 * Math.max(0, 0.5 - pop.l1_satisfaction);
    const youthDeaths = (availableYouth - matured) * deathRate;
    const elderDeaths = pop.elderly_disabled * (0.012 + deathRate);
    pop.youth += births - youthDeaths;
    pop.elderly_disabled -= elderDeaths;
    journal.push({ type: "population", pop: pop.id, delta: births - youthDeaths - elderDeaths, reference: "人口结转" });
  }
}

export function deriveClasses(world: WorldState): void {
  const funds = orderedValues(world.funds);
  const claims = orderedValues(world.claims);
  const mandates = orderedValues(world.mandates).filter(mandate => isEffective(mandate, world.tick));
  const units = orderedValues(world.units);
  for (const pop of orderedValues(world.actors)) {
    if (pop.actor_type !== "pop") continue;
    const minimum = Math.max(1, basketCost(world, pop));
    pop.cash_endurance_ticks = spendableMoney(pop, world) / minimum;
    pop.income_history = [...pop.income_history, {
      claim_income: pop.tick_claim_income, wage_income: pop.tick_wage_income, operating_income: pop.tick_operating_income,
    }].slice(-4);
    const n = pop.income_history.length;
    const weighted = world.signal_version === "weighted-v1";
    const income = weighted ? n * recentMean(pop.income_history.map(r => r.claim_income + r.wage_income + r.operating_income), world.signal_version)
      : pop.income_history.reduce((sum, row) => sum + row.claim_income + row.wage_income + row.operating_income, 0);
    const wages = weighted ? n * recentMean(pop.income_history.map(r => r.wage_income), world.signal_version)
      : pop.income_history.reduce((sum, row) => sum + row.wage_income, 0);
    const claimsIncome = weighted ? n * recentMean(pop.income_history.map(r => r.claim_income), world.signal_version)
      : pop.income_history.reduce((sum, row) => sum + row.claim_income, 0);
    const rentsOut = funds.some(fund => fund.capacity > 0 && fund.owner_id === pop.id && fund.operator_id !== pop.id);
    const own = funds.filter(fund => fund.owner_id === pop.id && fund.capacity > 0)
      .reduce((sum, fund) => sum + fund.capacity * fund.valuation_per_unit, 0);
    const operates = funds.filter(fund => fund.operator_id === pop.id && fund.capacity > 0)
      .reduce((sum, fund) => sum + fund.capacity * fund.valuation_per_unit, 0);
    const hires = units.some(unit => unit.operator_id === pop.id &&
      unit.labor_bindings.some(binding => binding.pop_id !== pop.id && binding.requested_workers > 0));
    const ownsPool = mandates.some(mandate => mandate.action === "own_pool" && mandate.principal_id === pop.id);
    const claimsSurplus = claims.some(claim => claim.active && claim.payee_id === pop.id &&
      !["pension", "wage_prepaid", "wage_post_sale"].includes(claim.rule_type));
    const rentier = (ownsPool || claimsSurplus) && (income <= QUANTITY_EPSILON ||
      claimsIncome / income >= 0.45 && claimsIncome / pop.income_history.length >= minimum * 0.35);
    if (rentsOut || hires || rentier) {
      pop.derived_class = "地主/资产所有者阶级";
      pop.derived_stratum = "食利地主/资本控制者";
    } else if (operates > 0) {
      const dependsOnWages = income > 0 && wages / income >= 0.4;
      pop.derived_class = dependsOnWages ? "半无产阶级" : "小资产阶级/独立生产者";
      pop.derived_stratum = dependsOnWages ? "兼业半自耕/半佃农" : own >= operates * 0.5 ? "自耕/自主经营户" : "独立承租佃户";
    } else if (mandates.some(mandate => mandate.agent_id === pop.id && mandate.principal_id !== pop.id)) {
      pop.derived_class = "中间代理阶层";
      pop.derived_stratum = "管事/受托管理人";
    } else {
      pop.derived_class = "无产阶级";
      const employed = sumAmounts(pop.alloc_active_labor) + sumAmounts(pop.alloc_military);
      const workers = Math.max(1, sumAmounts(pop.working_age_by_tier));
      if (employed < workers * 0.25 && pop.tick_wage_income <= QUANTITY_EPSILON) pop.derived_stratum = "失地待工/流民阶层";
      else if (pop.working_age_by_tier.T2 + pop.working_age_by_tier.T3 > workers * 0.35) pop.derived_stratum = "专业技术/工程师工薪阶层";
      else if (pop.working_age_by_tier.T1 > workers * 0.35) pop.derived_stratum = "熟练产业技工阶层";
      else pop.derived_stratum = "普通雇工/农工阶层";
    }
  }
}
