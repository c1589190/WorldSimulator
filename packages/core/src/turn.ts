import { settleScheduled } from "./scheduled-payments.js";
import { recordAccounts } from "./accounts.js";
import { auditTreaties, settleTreaties } from "./treaty-payments.js";
import { reviewEstimates, type EstimateReview, pruneSupportReviews, resolveSupportReviews, type SupportReviewDecision } from "./political-support.js";
import { activateFiscalChanges, compactWorld } from "./period-state.js";
import { expireCommitments, auditCommitments } from "./commitments.js";
import { investInCapacity, payPlantMaintenance } from "./capital-accumulation.js";
import { takeBalances, verifyTurn } from "./audit.js";
import { settleClaims } from "./claims.js";
import { commodityPositions } from "./commodity-positions.js";
import { CommandGate, CommandRejection, executeCommand, orderWorldCommands, type ApplyPhase, type CommandContext, type CommandReceipt, type WorldCommand } from "./commands.js";
import { applyProvinceMarkets, bindRailwayPaths } from "./control.js";
import type { Amounts, Id } from "./domain.js";
import { resolveDebts } from "./debt.js";
import { allocateHouseholdCapital, consumeTradingStock, distributeBatchIncome, drawHouseholdStock,
  refreshIndustryControl, updateIndustryResults } from "./dynamic-capital.js";
import { carryInventoryAccounts, withdrawInventoryCost } from "./inventory-accounts.js";
import { processBankRuns, serviceLoans } from "./finance.js";
import type { Journal, LedgerEntry } from "./ledger.js";
import { SeasonLogistics, type LogisticsPolicy, type LogisticsResult } from "./logistics.js";
import { initializeMarketQuotas, type MarketClearing } from "./market.js";
import { offerDistressCredit, releaseAdaptiveReserves, settleOperatingTaxes, settleTreasuryMoney, startAdaptiveExpansions,
  type EconomyPolicies } from "./policies.js";
import { allocateAndPayLabor, creditOutput, produce } from "./production.js";
import { applyFxPolicy, clearedCurrencySales, exchangePortfolioBalances, updateFxQuotes, type FxPressure } from "./portfolio-exchange.js";
import { changeProjects, placeServices } from "./projects.js";
import { consumeAndSave, demographicRollover, deriveClasses, graduateCohorts, trainCohorts } from "./reproduction.js";
import { runMarketRounds } from "./rounds.js";
import { canonicalStateHash, hashCanonicalJson, type CanonicalWorldSnapshot, type JsonObject } from "./snapshot.js";
import { resolveMarketDecree } from "./market-decree.js";
import {
  collectDirectStateTaxes, executeStandingBudgets, closeBudgetMonth, finalizeFiscalSnapshots, fundTreasuryDeficits, initFiscalTrackers,
  initMarketTrackers, resolveDynamicPolicies, serviceLolrAdvances, serviceSovereignBonds, settleMarketFiscalEffects,
  updateBankInterestRates, type BudgetCoverage,
} from "./state-economy.js";
import type { MapTopology } from "./spatial.js";
import { addAmount, amount, copyWorld, orderedKeys, orderedValues } from "./state.js";
import { validateOpening } from "./validate.js";
import { freightDayMonth } from "./waterborne.js";
import { berthRecords, transportCommitments } from "./transport-records.js";
import { useUnitSupply } from "./military-supply.js";

export interface TurnOptions {
  readonly production_version?: 1 | 2;
  readonly signal_version?: "window-v1" | "weighted-v1";
  readonly estimate_reviews?: readonly EstimateReview[];
  readonly support_reviews?: readonly SupportReviewDecision[];
  readonly commands?: readonly WorldCommand[];
  readonly authority?: CommandContext;
  readonly substrate?: MapTopology;
  readonly logisticsPolicy?: LogisticsPolicy;
  readonly demographics?: boolean;
  readonly policies?: EconomyPolicies;
  readonly recordRouteFlows?: boolean;
  readonly transport_record_version?: 1 | 2;
  readonly unit_supply?: "accounted" | "network-v1";
  readonly next_date?: string;
  readonly economy_version?: "dynamic-market-v2";
  readonly start_date?: string;
  /** 开局日，短月截断日期后仍按原日历回到下一个月末。 */
  readonly calendar_day?: number;
  readonly months?: 1 | 2 | 3;
  readonly trade_agreements?: readonly import("./trade-agreement.js").EffectiveTradeAgreement[];
  readonly fiscal_command_version?: 2;
  readonly fiscal_terms_version?: 1 | 2;
  readonly allocation_version?: 1 | 2;
  readonly sovereign_accounting_version?: 1 | 2 | 3;
  readonly fiscal_accounting_version?: 2;
  readonly pool_accounting_version?: 1 | 2;
}

export interface TurnPreview {
  readonly scheduled_payments?: ReturnType<typeof settleScheduled>;
  /** 同期较早各月的核算结果。末月数据直接引用节点。 */
  readonly period_reports?: Pick<CanonicalWorldSnapshot, "sna_actor_logs" | "sna_unit_logs" |
    "l1_breakdown_logs" | "fiscal_reports" | "market_reports" | "sam_snapshots"> & { rate_history: Amounts[] };
  readonly operations?: CanonicalWorldSnapshot["op_log"];
  readonly snapshot: CanonicalWorldSnapshot;
  readonly state_hash: string;
  readonly preview_digest: string;
  readonly receipts: readonly CommandReceipt[];
  readonly journal: readonly LedgerEntry[];
  readonly budget_coverage?: readonly BudgetCoverage[];
  readonly conservation: Readonly<Amounts>;
  readonly months?: readonly { month: number; date: string; state_hash: string; conservation: Readonly<Amounts> }[];
  readonly markets: readonly MarketClearing[];
  readonly logistics: LogisticsResult;
  readonly accounts: {
    readonly units: readonly JsonObject[];
    readonly actors: readonly JsonObject[];
    readonly sam: Readonly<Record<Id, Amounts>>;
  };
}

export function nextMonth(date: string, months: number, calendarDay?: number): string {
  const value = new Date(date);
  const day = calendarDay ?? value.getUTCDate();
  value.setUTCMonth(value.getUTCMonth() + months, 1);
  const end = new Date(value);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  value.setUTCDate(Math.min(day, end.getUTCDate()));
  return value.toISOString().slice(0, 10);
}

export async function simulateTurn(base: CanonicalWorldSnapshot, options: TurnOptions = {}): Promise<TurnPreview> {
  const productionVersion = options.production_version ?? base.production_version;
  if (productionVersion !== undefined) {
    if (![1, 2].includes(productionVersion) || options.economy_version !== "dynamic-market-v2") {
      throw new Error("生产版本须为动态月结的第 1 或 2 版");
    }
    base = { ...base, production_version: productionVersion };
  }
  if (options.signal_version !== undefined) {
    if (!["window-v1","weighted-v1"].includes(options.signal_version)) throw new Error("未知价格与收入指标版本");
    base = { ...base, signal_version: options.signal_version };
  }
  if (options.support_reviews?.length) {
    const reviewed = copyWorld(base);
    resolveSupportReviews(reviewed, options.support_reviews);
    base = reviewed;
  }
  let result = await settlePeriods(base, options);
  if (options.estimate_reviews?.length || result.snapshot.support?.positions.some(p => p.cash_trigger)) {
    const revised = copyWorld(result.snapshot);
    reviewEstimates(base, revised, options.estimate_reviews ?? []);
    const state_hash = await canonicalStateHash(revised);
    if (state_hash !== result.state_hash) {
      result = { ...result, snapshot: revised, state_hash,
        ...(result.months && { months: result.months.map((m,i,all) => i === all.length - 1 ? { ...m, state_hash } : m) }),
        preview_digest: await hashCanonicalJson([result.preview_digest, state_hash]) };
    }
  }
  if (!base.period_state) return result;
  const snapshot = compactWorld(result.snapshot);
  const state_hash = await canonicalStateHash(snapshot);
  const months = result.months?.map((entry, i, list) => i === list.length - 1 ? { ...entry, state_hash } : entry);
  const full = result.snapshot;
  const previous = (row: CanonicalWorldSnapshot["sna_actor_logs"][number]) => row.tick === full.tick && row.month !== full.economy_month;
  const period_reports = months && months.length > 1 ? {
    sna_actor_logs: full.sna_actor_logs.filter(previous),
    sna_unit_logs: full.sna_unit_logs.filter(previous),
    l1_breakdown_logs: full.l1_breakdown_logs.filter(previous),
    sam_snapshots: full.sam_snapshots.slice(-months.length, -1),
    fiscal_reports: full.fiscal_reports?.filter(row => months.some(m => m.month === row.month) && row.month !== full.economy_month) ?? [],
    market_reports: full.market_reports?.filter(row => months.some(m => m.month === row.month) && row.month !== full.economy_month) ?? [],
    rate_history: full.monetary?.rate_history?.slice(-months.length, -2) ?? [],
  } : undefined;
  return { ...result, operations: full.op_log, snapshot, state_hash, ...(months && { months }),
    ...(period_reports && { period_reports }),
    preview_digest: await hashCanonicalJson([result.preview_digest, state_hash]) };
}

async function settlePeriods(base: CanonicalWorldSnapshot, options: TurnOptions): Promise<TurnPreview> {
  if (![1, 2].includes(options.allocation_version ?? 2) || ![1, 2, 3].includes(options.sovereign_accounting_version ?? 3)) {
    throw new Error("未知拨款或国债核算版本");
  }
  const version = options.transport_record_version;
  if (![1,2].includes(options.fiscal_terms_version ?? 2)) throw new Error("未知预算期限版本");
  if (options.pool_accounting_version !== undefined && ![1, 2].includes(options.pool_accounting_version)) {
    throw new Error("未知银行记账版本");
  }
  if (version !== undefined && version !== 1 && version !== 2) throw new Error("未知运输记录版本");
  if (options.unit_supply !== undefined && options.unit_supply !== "accounted" && options.unit_supply !== "network-v1") {
    throw new Error("未知部队补给规则");
  }
  if (options.unit_supply && options.economy_version !== "dynamic-market-v2") throw new Error("部队补给须使用自然月动态经济");
  const proposed = options.commands ?? [];
  const commands = proposed.some(command => command.requires_commands?.length) ? orderWorldCommands(proposed) : proposed;
  if (options.economy_version !== "dynamic-market-v2") {
    if (Object.values(base.state_economy ?? {}).some(regime => regime.pending_fiscal?.length)) {
      throw new Error("待生效财政制度须使用自然月动态经济");
    }
    if (base.freight_network) throw new Error("实体货运须在自然月动态结算中运行");
    if (base.economy_month !== undefined) throw new Error("月度经济节点须沿用动态规则版本");
    if (commands.some(command => command.economic_substep !== undefined)) throw new Error("月度生效期须使用动态经济规则");
    return simulatePeriod(base, commands === proposed ? options : { ...options, commands });
  }
  if (!options.start_date) throw new Error("动态经济缺少期初日期");
  if (options.calendar_day !== undefined && (!Number.isInteger(options.calendar_day) || options.calendar_day < 1 ||
    options.calendar_day > 31 || nextMonth(options.start_date, 0, options.calendar_day) !== options.start_date)) {
    throw new Error("经济期初日期与开局日不符");
  }
  if (base.waterborne) {
    const month = (base.economy_month ?? base.tick * 3) + 1;
    const openingDay = Date.parse(options.start_date + "T00:00:00Z") / 86_400_000;
    if (freightDayMonth(base.waterborne.epoch_day, openingDay) !== month) throw new Error("航次日历与经济结算日期不一致");
  }
  const periodCount = options.months ?? 3;
  const seen = new Set<Id>();
  for (const command of commands) {
    const substep = command.economic_substep ?? 1;
    if (!Number.isInteger(substep) || substep < 1 || substep > periodCount || seen.has(command.cmd_id)) {
      throw new CommandRejection(command.cmd_id, "invalid_input", "命令的月度生效期无效或编号重复");
    }
    seen.add(command.cmd_id);
  }
  const periods: TurnPreview[] = [];
  const priorReceipts = new Map<Id, CommandReceipt>();
  const months: NonNullable<TurnPreview["months"]>[number][] = [];
  let snapshot = base;
  for (let index = 0; index < periodCount; index++) {
    const date = nextMonth(options.start_date, index + 1, options.calendar_day);
    try {
      const period = await simulatePeriod(snapshot, {
        ...options, next_date: date, commands: commands.filter(command => (command.economic_substep ?? 1) === index + 1),
        demographics: index === periodCount - 1 && (options.demographics ?? false),
      }, index === 0, priorReceipts);
      snapshot = period.snapshot;
      for (const receipt of period.receipts) priorReceipts.set(receipt.cmd_id, receipt);
      periods.push(period);
      months.push({ date, month: snapshot.economy_month!, state_hash: period.state_hash, conservation: period.conservation });
    } catch (error) {
      if (error instanceof CommandRejection) throw error;
      throw new Error(`月度子步 ${index + 1}（${date}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  const last = periods.at(-1)!;
  const conservation = { tick: last.snapshot.tick };
  const metrics: Amounts = conservation;
  for (const period of periods) for (const [key, delta] of Object.entries(period.conservation)) {
    if (key !== "tick") metrics[key] = Math.max(metrics[key] ?? 0, delta);
  }
  const facilityLoads = periods.flatMap(period => period.logistics.facility_loads ?? []);
  const journeyEvents = periods.flatMap(period => period.logistics.journey_events ?? []);
  const reservations = periods.flatMap(period => period.logistics.reservations ?? []);
  const voyageEvents = periods.flatMap(period => period.logistics.voyage_events ?? []);
  const supplyReceipts = periods.flatMap(period => period.logistics.supply_receipts ?? []);
  const logistics: LogisticsResult = {
    dispatches: periods.flatMap(period => period.logistics.dispatches),
    arrivals: periods.flatMap(period => period.logistics.arrivals),
    diagnostics: periods.flatMap(period => period.logistics.diagnostics),
    candidates_examined: periods.reduce((sum, period) => sum + (period.logistics.candidates_examined ?? 0), 0),
    ...(options.recordRouteFlows && { route_flows: periods.flatMap(period => period.logistics.route_flows ?? []) }),
    ...(facilityLoads.length ? { facility_loads: facilityLoads } : {}),
    ...(journeyEvents.length ? { journey_events: journeyEvents } : {}),
    ...(reservations.length ? { reservations } : {}),
    ...(voyageEvents.length ? { voyage_events: voyageEvents } : {}),
    ...(version === 2 ? { transport_operations: periods.flatMap(period => period.logistics.transport_operations ?? []),
      transport_commitments: last.logistics.transport_commitments ?? [] } : {}),
    ...(supplyReceipts.length ? { supply_receipts: supplyReceipts } : {}),
    ...(options.unit_supply ? { unit_supply: periods.flatMap(period => period.logistics.unit_supply ?? []) } : {}),
    ...(base.monetary && { settlements: periods.flatMap(period => period.logistics.settlements ?? []) }),
  };
  const scheduled = periods.flatMap(p=>p.scheduled_payments??[]);
  const preview_digest = await hashCanonicalJson({ months, periods: periods.map(period => period.preview_digest) });
  return {
    ...last,...(scheduled.length&&{scheduled_payments:scheduled}), preview_digest, months, conservation, logistics, receipts: periods.flatMap(period => period.receipts),
    journal: periods.flatMap(period => period.journal.map(entry => ({ ...entry, month: period.snapshot.economy_month! }))),
    ...(options.fiscal_accounting_version === 2 && {
      budget_coverage: periods.flatMap(period => period.budget_coverage ?? []),
    }),
    markets: periods.flatMap(period => options.fiscal_command_version === 2
      ? period.markets.map(row => ({ ...row, economy_month: period.snapshot.economy_month! })) : period.markets),
  };
}

async function simulatePeriod(base: CanonicalWorldSnapshot, options: TurnOptions, first = true,
  priorReceipts: ReadonlyMap<Id, CommandReceipt> = new Map()): Promise<TurnPreview> {
  const opening = copyWorld(base);
  validateOpening(opening);
  const world = copyWorld(opening);
  // 条约只在期初装入。随后各月须沿用前一子步的放款与还款实绩。
  if (first && options.trade_agreements) {
    if (options.trade_agreements.length) world.trade_agreements = [...options.trade_agreements];
    else delete world.trade_agreements;
    auditTreaties(world);
  }
  const baseline = takeBalances(opening);
  const journal: Journal = [];
  const receipts: CommandReceipt[] = [];
  const commandIds = new Set([...(world.period_state?.command_ids ?? []), ...world.op_log.map(op => op.op_id)]);
  const commands = options.commands ?? [];
  for (const command of commands) {
    if (commandIds.has(command.cmd_id) || !["pre_stage1", "stage4_logistics", "post_stage6"].includes(command.apply_phase)) {
      throw new CommandRejection(command.cmd_id, "invalid_input", "命令编号重复或生效阶段无效");
    }
    commandIds.add(command.cmd_id);
  }

  const commandFxPressures: FxPressure[] = [];
  const executed = new Map<Id, CommandReceipt>();
  function execute(phase: ApplyPhase, logistics?: SeasonLogistics) {
    for (const command of commands) {
      if (command.apply_phase !== phase) continue;
      const dependencyFailed = command.requires_commands?.some(id =>
        (executed.get(id) ?? priorReceipts.get(id))?.status !== "applied");
      const authority = options.authority ?? { seats: {} };
      let receipt: CommandReceipt;
      if (dependencyFailed) {
        CommandGate.validate(world, command, authority, options.allocation_version);
        receipt = { cmd_id: command.cmd_id, source_ruling_id: command.source_ruling_id, apply_phase: phase,
          effective_tick: world.tick, requested_qty: "qty" in command.payload && typeof command.payload.qty === "number" ? command.payload.qty : 1,
          approved_qty: 0, applied_qty: 0, status: "no_effect", details: { reason: "dependency_not_fulfilled" } };
      } else {
        receipt = executeCommand(world, command, authority, journal, options.substrate, logistics, commandFxPressures,
          options.fiscal_command_version, options.allocation_version,options.fiscal_terms_version);
      }
      executed.set(command.cmd_id, receipt);
      receipts.push(world.economy_month === undefined ? receipt : { ...receipt, economy_month: world.economy_month });
    }
  }
  const dynamic = options.economy_version === "dynamic-market-v2";
  if (first) world.tick++;
  if (dynamic) {
    world.economy_month = (opening.economy_month ?? opening.tick * 3) + 1;
    activateFiscalChanges(world);
    for (const zone of orderedValues(world.market_zones)) {
      if (!zone.price_history.length) zone.price_history.push({ ...zone.prices });
    }
    if (world.monetary && !world.monetary.rate_history?.length) {
      world.monetary.rate_history = [Object.fromEntries(Object.entries(world.monetary.rates)
        .map(([currency, quote]) => [currency, quote.rate]))];
    }
  }
  if (world.political_effects) for (const id of orderedKeys(world.political_effects)) {
    if (world.political_effects[id]!.ends_before_tick <= world.tick) delete world.political_effects[id];
  }
  for (const actor of orderedValues(world.actors)) {
    if (dynamic && actor.actor_type === "credit_pool") {
      if (options.pool_accounting_version === 1) {
        if (actor.posting_residual) throw new Error("含银行尾差的快照不能降级记账");
      } else actor.posting_residual ??= { cash: 0, capital_equity: 0 };
    }
    actor.tick_claim_income = 0;
    actor.tick_operating_income = 0;
    actor.tick_wage_income = 0;
  }
  bindRailwayPaths(world, options.substrate);
  applyProvinceMarkets(world, journal);
  carryInventoryAccounts(world);
  if (dynamic) expireCommitments(world);
  execute("pre_stage1");
  if (dynamic && world.trade_agreements?.length) {
    const date = new Date(Date.parse(options.next_date!) - 86_400_000).toISOString().slice(0,10);
    settleTreaties(world,journal,date);
    auditTreaties(world);
  }
  const effectivePolicies = dynamic ? resolveDynamicPolicies(world, options.policies) : options.policies;
  const sovereignVersion = options.sovereign_accounting_version ?? 3;
  // 第 3 版仅细分拍卖前后的缺口，沿用第 2 版直接发行、回笼与存量核算。
  const debtVersion = sovereignVersion === 1 ? 1 : 2;
  const priorReserveRatios = new Map<Id, number>();
  if (dynamic && effectivePolicies) {
    if (first) settleTreasuryMoney(world, effectivePolicies, journal, debtVersion);
    for (const [id, ratio] of Object.entries(effectivePolicies.minimum_reserve_ratio ?? {})) {
      const pool = world.actors[id];
      if (pool?.actor_type !== "credit_pool" || !(ratio >= 0 && ratio < 1)) throw new Error("银行准备金参数无效 " + id);
      priorReserveRatios.set(id, pool.reserve_ratio);
      pool.reserve_ratio = Math.max(pool.reserve_ratio, ratio);
    }
  }
  const fiscalTrackers = dynamic ? initFiscalTrackers(world) : new Map();
  const marketTrackers = dynamic ? initMarketTrackers(world) : new Map();
  if (dynamic) {
    updateBankInterestRates(world);
    processBankRuns(world, effectivePolicies ?? {}, journal, fiscalTrackers, false);
  }
  const transportV2 = options.transport_record_version === 2;
  const earlyLogistics = dynamic ? new SeasonLogistics(world, journal,
    options.logisticsPolicy ?? "net_margin", options.recordRouteFlows, transportV2,
    options.unit_supply !== undefined, options.unit_supply === "network-v1") : undefined;
  earlyLogistics?.arrive();
  if (dynamic) {
    // next_date 是下月期界，首个经济月未必是一月。
    const calendarMonth = (new Date(options.next_date!).getUTCMonth() + 11) % 12;
    const quarterStart = world.economy_month! - calendarMonth % 3;
    fundTreasuryDeficits(world, fiscalTrackers, journal, options.allocation_version,
      sovereignVersion === 1 ? null : quarterStart, sovereignVersion);
  }
  const budgetCoverage: BudgetCoverage[] | undefined = options.fiscal_accounting_version === 2 ? [] : undefined;
  const budgetBids = dynamic ? executeStandingBudgets(world, fiscalTrackers, journal, budgetCoverage, options.allocation_version,
    new Date(Date.parse(options.next_date!) - 86_400_000).toISOString().slice(0, 10), options.fiscal_terms_version) : [];
  allocateAndPayLabor(world, journal, effectivePolicies?.labor_market ?? (dynamic ? {} : undefined));

  const production = produce(world, journal, (unit, recipe, scale) => trainCohorts(world, unit, recipe, scale, journal),
    dynamic || options.policies?.local_market !== undefined || options.policies?.capital !== undefined);

  for (const output of production.direct) creditOutput(world, output, journal);
  placeServices(world, production.services, journal);
  settleClaims(world, orderedValues(world.claims).filter(claim => claim.asset !== "money"), journal);
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "organization") continue;
    for (const good of orderedKeys(actor.isolated_reserves)) {
      const spoil = amount(actor.isolated_reserves, good) * actor.reserve_spoilage_rate;
      if (spoil <= 0) continue;
      withdrawInventoryCost(world, actor, good, spoil, "isolated_reserves");
      addAmount(actor.isolated_reserves, good, -spoil);
      journal.push({
        type: "flow", category: "spoilage", good, from_zone: actor.market_zone_id, to_zone: null,
        qty: spoil, reference: actor.id,
      });
    }
  }

  initializeMarketQuotas(world);
  const logistics = earlyLogistics ?? new SeasonLogistics(world, journal,
    options.logisticsPolicy ?? "net_margin", options.recordRouteFlows, transportV2);
  execute("stage4_logistics", logistics);
  if (!dynamic) logistics.arrive();
  releaseAdaptiveReserves(world, effectivePolicies?.reserves ?? [], journal, logistics);
  const portfolio = effectivePolicies?.portfolio_exchange ?? [];
  const fx = effectivePolicies?.fx_market ?? (dynamic && world.monetary ? { regime: "floating" as const } : undefined);
  if (dynamic && fx) applyFxPolicy(world, fx, journal, first);
  const positions = effectivePolicies?.commodity_positions;
  const allocation = dynamic ? allocateHouseholdCapital(world, effectivePolicies ?? {}, journal) : undefined;
  let fxPressure: FxPressure[] = [];
  const marketPolicy = dynamic ? { ...effectivePolicies?.local_market, mode: "strategic" as const } : effectivePolicies?.local_market;
  const markets = runMarketRounds(world, logistics, journal, marketPolicy, production.units,
    portfolio.length || fx ? projected => { fxPressure = exchangePortfolioBalances(world, portfolio, projected, journal); } : undefined,
    allocation ?? (positions?.length ? commodityPositions(world, positions, journal) : undefined), effectivePolicies?.procurement,
    effectivePolicies?.open_offer, budgetBids);
  logistics.finishWaterborneMonth();
  if (transportV2) {
    const month = world.economy_month ?? world.tick;
    const berths = berthRecords(world, month);
    logistics.result.transport_operations!.push(...berths.used);
    logistics.result.transport_commitments = [...transportCommitments(world, month), ...berths.committed];
  }
  if (dynamic) settleMarketFiscalEffects(world, logistics, fiscalTrackers, journal, marketTrackers, options.fiscal_terms_version, budgetCoverage);
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "organization" || !actor.stock_spoilage_rates) continue;
    for (const good of orderedKeys(actor.stock_spoilage_rates)) {
      const loss = amount(actor.inventory, good) * amount(actor.stock_spoilage_rates, good);
      if (loss <= 0) continue;
      withdrawInventoryCost(world, actor, good, loss);
      addAmount(actor.inventory, good, -loss);
      journal.push({ type: "flow", category: "spoilage", good, from_zone: actor.market_zone_id, to_zone: null,
        qty: loss, reference: actor.id });
    }
  }

  const capital = effectivePolicies?.capital;
  const moneyClaims = orderedValues(world.claims).filter(claim => claim.asset === "money");
  const wageZones = new Set(effectivePolicies?.labor_market?.wage_priority_zones ?? []);
  const protectedWages = new Set(moneyClaims.filter(claim => {
    const payerZone = world.actors[claim.payer_id]!.market_zone_id;
    return (claim.rule_type === "wage_post_sale" || claim.rule_type === "wage_prepaid") &&
      (wageZones.has(payerZone) || resolveMarketDecree(world, payerZone).wage_priority);
  }));
  if (protectedWages.size) settleClaims(world, [...protectedWages], journal);
  const maintenance = capital && payPlantMaintenance(world, capital, journal);
  if (dynamic) {
    updateIndustryResults(world, production.units, logistics, journal);
    consumeTradingStock(world, journal);
  }
  serviceLoans(world, journal);
  if (dynamic) {
    serviceSovereignBonds(world, fiscalTrackers, journal);
    serviceLolrAdvances(world, journal);
  }
  settleClaims(world, moneyClaims.filter(claim => !protectedWages.has(claim)), journal);
  settleOperatingTaxes(world, journal);
  if (dynamic) {
    collectDirectStateTaxes(world, production.units, logistics, fiscalTrackers, journal, marketTrackers);
    distributeBatchIncome(world, journal);
    drawHouseholdStock(world, journal);
  }
  consumeAndSave(world, markets, journal);
  logistics.releaseLateWarehouseReceipts();
  if (options.unit_supply) logistics.result.unit_supply = useUnitSupply(world, opening, logistics.result.supply_receipts ?? [],
    journal, options.unit_supply === "network-v1");
  if (effectivePolicies?.distress_credit) offerDistressCredit(world, journal);

  resolveDebts(world, journal);
  if (dynamic) processBankRuns(world, effectivePolicies ?? {}, journal, fiscalTrackers);
  changeProjects(world, journal);
  if (dynamic) refreshIndustryControl(world);
  graduateCohorts(world);
  if (options.demographics) demographicRollover(world, journal);
  execute("post_stage6");
  if (!dynamic) {
    startAdaptiveExpansions(world, options.policies?.expansion ?? [], journal);
    if (capital && maintenance) investInCapacity(world, capital, production.units, maintenance, journal);
  }
  deriveClasses(world);
  carryInventoryAccounts(world);
  for (const zone of orderedValues(world.market_zones)) zone.price_history.push({ ...zone.prices });
  if (dynamic) {
    // 常设拨款在预算执行时计入，显式命令在所有阶段结束后按本月实付计入一次。
    if (options.allocation_version !== 1) for (const command of commands) {
      if (command.op_type !== "TransferMoney" || !command.authority_claim.mandate_id?.startsWith("allocation/")) continue;
      const payer = world.actors[command.authority_claim.target_id];
      const tracker = payer && fiscalTrackers.get(payer.country_id);
      if (tracker) tracker.spend_local_grant += executed.get(command.cmd_id)?.applied_qty ?? 0;
    }
    finalizeFiscalSnapshots(world, fiscalTrackers, journal, marketTrackers, debtVersion);
    closeBudgetMonth(world);
    for (const gov of Object.values(world.government?.countries ?? {})) {
      if (!gov.office_load) continue;
      delete gov.office_load[world.economy_month!];
      if (!Object.keys(gov.office_load).length) delete gov.office_load;
    }
  }

  auditCommitments(world);
  let payments:ReturnType<typeof settleScheduled>=[];
  if(world.chronology && options.next_date){
    const end=options.next_date+"T00:00:00.000";
    if(world.chronology.at<end){payments=settleScheduled(world,end,journal);world.chronology.at=end;}
  }
  const conservation = verifyTurn(world, baseline, journal);
  for (const [id, ratio] of priorReserveRatios) {
    const pool = world.actors[id];
    if (pool?.actor_type === "credit_pool") pool.reserve_ratio = ratio;
  }
  world.conservation_reports.push(conservation);
  const accounts = recordAccounts(world, opening, production.units, journal, dynamic ? logistics : undefined);
  if (fx && (dynamic || fx.regime !== "fixed")) {
    if (!options.next_date || !/^\d{4}-\d{2}-\d{2}$/u.test(options.next_date)) throw new Error("浮动报价缺少下期生效日");
    if (dynamic && world.monetary) (world.monetary.rate_history ??= []).push(Object.fromEntries(
      Object.entries(world.monetary.rates).map(([currency, quote]) => [currency, quote.rate])));
    updateFxQuotes(world, fx, [...commandFxPressures, ...fxPressure, ...(allocation?.fx ?? []), ...(dynamic ? clearedCurrencySales(logistics.result) : [])], options.next_date);
  }
  pruneSupportReviews(world);
  const snapshot: CanonicalWorldSnapshot = world;
  const state_hash = await canonicalStateHash(snapshot);
  const preview_digest = await hashCanonicalJson({
    ...(payments.length&&{scheduled_payments:payments}),state_hash, commands, receipts, conservation, markets, logistics: logistics.result, accounts,
    demographics: options.demographics ?? false, policies: options.policies ?? null, logistics_policy: options.logisticsPolicy ?? "net_margin",
  });
  return { snapshot, state_hash, preview_digest,...(payments.length&&{scheduled_payments:payments}), receipts, journal, conservation, markets, logistics: logistics.result, accounts,
    ...(budgetCoverage ? { budget_coverage: budgetCoverage } : {}) };
}
