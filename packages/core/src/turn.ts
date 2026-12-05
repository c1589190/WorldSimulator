import { recordAccounts } from "./accounts.js";
import { takeBalances, verifyTurn } from "./audit.js";
import { settleClaims } from "./claims.js";
import { CommandRejection, executeCommand, type ApplyPhase, type CommandContext, type CommandReceipt, type WorldCommand } from "./commands.js";
import { applyProvinceMarkets, bindRailwayPaths } from "./control.js";
import type { Amounts, Id } from "./domain.js";
import { resolveDebts } from "./debt.js";
import { serviceLoans } from "./finance.js";
import type { Journal, LedgerEntry } from "./ledger.js";
import { SeasonLogistics, type LogisticsPolicy, type LogisticsResult } from "./logistics.js";
import { initializeMarketQuotas, type MarketClearing } from "./market.js";
import { offerDistressCredit, releaseAdaptiveReserves, settleOperatingTaxes, startAdaptiveExpansions,
  type EconomyPolicies } from "./policies.js";
import { allocateAndPayLabor, creditOutput, produce } from "./production.js";
import { changeProjects, placeServices } from "./projects.js";
import { consumeAndSave, demographicRollover, deriveClasses, graduateCohorts, trainCohorts } from "./reproduction.js";
import { runMarketRounds } from "./rounds.js";
import { canonicalStateHash, hashCanonicalJson, type CanonicalWorldSnapshot, type JsonObject } from "./snapshot.js";
import type { MapTopology } from "./spatial.js";
import { addAmount, amount, copyWorld, orderedKeys, orderedValues } from "./state.js";
import { validateOpening } from "./validate.js";

export interface TurnOptions {
  readonly commands?: readonly WorldCommand[];
  readonly authority?: CommandContext;
  readonly substrate?: MapTopology;
  readonly logisticsPolicy?: LogisticsPolicy;
  readonly demographics?: boolean;
  readonly policies?: EconomyPolicies;
  readonly recordRouteFlows?: boolean;
}

export interface TurnPreview {
  readonly snapshot: CanonicalWorldSnapshot;
  readonly state_hash: string;
  readonly preview_digest: string;
  readonly receipts: readonly CommandReceipt[];
  readonly journal: readonly LedgerEntry[];
  readonly conservation: Readonly<Amounts>;
  readonly markets: readonly MarketClearing[];
  readonly logistics: LogisticsResult;
  readonly accounts: {
    readonly units: readonly JsonObject[];
    readonly actors: readonly JsonObject[];
    readonly sam: Readonly<Record<Id, Amounts>>;
  };
}

export async function simulateTurn(base: CanonicalWorldSnapshot, options: TurnOptions = {}): Promise<TurnPreview> {
  const opening = copyWorld(base);
  validateOpening(opening);
  const world = copyWorld(opening);
  const baseline = takeBalances(opening);
  const journal: Journal = [];
  const receipts: CommandReceipt[] = [];
  const commandIds = new Set(world.op_log.map(op => op.op_id));
  const commands = options.commands ?? [];
  for (const command of commands) {
    if (commandIds.has(command.cmd_id) || !["pre_stage1", "stage4_logistics", "post_stage6"].includes(command.apply_phase)) {
      throw new CommandRejection(command.cmd_id, "invalid_input", "命令编号重复或生效阶段无效");
    }
    commandIds.add(command.cmd_id);
  }

  function execute(phase: ApplyPhase, logistics?: SeasonLogistics) {
    for (const command of commands) {
      if (command.apply_phase !== phase) continue;
      receipts.push(executeCommand(world, command, options.authority ?? { seats: {} }, journal, options.substrate, logistics));
    }
  }
  world.tick++;
  if (world.political_effects) for (const id of orderedKeys(world.political_effects)) {
    if (world.political_effects[id]!.ends_before_tick <= world.tick) delete world.political_effects[id];
  }
  for (const actor of orderedValues(world.actors)) {
    actor.tick_claim_income = 0;
    actor.tick_operating_income = 0;
    actor.tick_wage_income = 0;
  }
  bindRailwayPaths(world, options.substrate);
  applyProvinceMarkets(world, journal);
  execute("pre_stage1");
  allocateAndPayLabor(world, journal);

  const production = produce(world, journal, (unit, recipe, scale) => trainCohorts(world, unit, recipe, scale, journal));

  for (const output of production.direct) creditOutput(world, output, journal);
  placeServices(world, production.services, journal);
  settleClaims(world, orderedValues(world.claims).filter(claim => claim.asset !== "money"), journal);
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "organization") continue;
    for (const good of orderedKeys(actor.isolated_reserves)) {
      const spoil = amount(actor.isolated_reserves, good) * actor.reserve_spoilage_rate;
      if (spoil <= 0) continue;
      addAmount(actor.isolated_reserves, good, -spoil);
      journal.push({
        type: "flow", category: "spoilage", good, from_zone: actor.market_zone_id, to_zone: null,
        qty: spoil, reference: actor.id,
      });
    }
  }

  initializeMarketQuotas(world);
  const logistics = new SeasonLogistics(world, journal, options.logisticsPolicy ?? "net_margin", options.recordRouteFlows);
  execute("stage4_logistics", logistics);
  logistics.arrive();
  releaseAdaptiveReserves(world, options.policies?.reserves ?? [], journal, logistics);
  const markets = runMarketRounds(world, logistics, journal);

  serviceLoans(world, journal);
  settleClaims(world, orderedValues(world.claims).filter(claim => claim.asset === "money"), journal);
  settleOperatingTaxes(world, journal);
  consumeAndSave(world, markets, journal);
  if (options.policies?.distress_credit) offerDistressCredit(world, journal);

  resolveDebts(world, journal);
  changeProjects(world, journal);
  graduateCohorts(world);
  if (options.demographics) demographicRollover(world, journal);
  execute("post_stage6");
  startAdaptiveExpansions(world, options.policies?.expansion ?? [], journal);
  deriveClasses(world);
  for (const zone of orderedValues(world.market_zones)) zone.price_history.push({ ...zone.prices });

  const conservation = verifyTurn(world, baseline, journal);
  world.conservation_reports.push(conservation);
  const accounts = recordAccounts(world, opening, production.units, journal);
  const snapshot: CanonicalWorldSnapshot = world;
  const state_hash = await canonicalStateHash(snapshot);
  const preview_digest = await hashCanonicalJson({
    state_hash, commands, receipts, conservation, markets, logistics: logistics.result, accounts,
    demographics: options.demographics ?? false, policies: options.policies ?? null, logistics_policy: options.logisticsPolicy ?? "net_margin",
  });
  return { snapshot, state_hash, preview_digest, receipts, journal, conservation, markets, logistics: logistics.result, accounts };
}
