import { requireRule } from "./government-rules.js";
import type { CentralBankState, CountryEconomicRegime, MarketRegulation, StandingBudget, TaxCode } from "./state-economy.js";
import { copyWorld } from "./state.js";
import type { CanonicalWorldSnapshot, JsonObject, WorldState } from "./snapshot.js";

export type FiscalChange = { month: number } & (
  { kind: "budget"; value: StandingBudget | null } | { kind: "tax"; value: TaxCode } |
  { kind: "bank"; value: CentralBankState } | { kind: "regulation"; value: MarketRegulation } |
  { kind: "holding"; value: string | null }
);

/** 制度按模拟月份生效。政府节点的日期可能在季度中，经济月仍停在上期末。 */
export function effectiveFiscalMonth(world: Pick<WorldState,"economy_month"|"tick">, start: string, date: string) {
  const month = (s: string) => Number(s.slice(0,4)) * 12 + Number(s.slice(5,7));
  return (world.economy_month ?? world.tick * 3) + 1 + month(date) - month(start);
}

function activate(regime: CountryEconomicRegime, change: FiscalChange) {
  if (change.kind === "budget") regime.budget = change.value;
  else if (change.kind === "tax") regime.tax_code = change.value;
  else if (change.kind === "bank") regime.central_bank = change.value;
  else if (change.kind === "regulation") regime.regulation = change.value;
  else if (change.value === null) delete regime.state_holding_org_id;
  else regime.state_holding_org_id = change.value;
}

export function scheduleFiscalChange(regime: CountryEconomicRegime, first: number, next: number, change: FiscalChange) {
  requireRule(Number.isSafeInteger(change.month) && change.month >= first,
    "state_economy/budget", "财政制度不得追溯至批准月以前");
  if (change.kind === "budget" && change.value && change.value.expires_after_month !== null) {
    requireRule(change.value.expires_after_month >= change.month, "state_economy/budget", "预算到期月不得早于生效月");
  }
  // 同一生效月以后签发的版本取代先前版本。更晚的已排期法案保留。
  const pending = (regime.pending_fiscal ?? []).filter(row => row.kind !== change.kind || row.month !== change.month);
  if (change.month === next) activate(regime, change);
  else pending.push(change);
  if (pending.length) regime.pending_fiscal = pending.sort((a, b) => a.month - b.month);
  else delete regime.pending_fiscal;
}

export function activateFiscalChanges(world: WorldState) {
  for (const regime of Object.values(world.state_economy ?? {})) {
    const pending = regime.pending_fiscal;
    if (!pending) continue;
    while (pending.length && pending[0]!.month <= world.economy_month!) activate(regime, pending.shift()!);
    if (!pending.length) delete regime.pending_fiscal;
  }
}

/** 一次公开结算可以含多个月。只有全部子步结束后才能折算，期内额度仍共用本次工作账。 */
export interface PeriodBalances {
  version: 1;
  sequence: number;
  command_ids: string[];
  requests: string[];
  allocations: Record<string, number>;
  print_payments: Record<string, string>;
  bond_usage: { issuer: string; month: number; amount: number }[];
  reporting_rates: Record<string, number>;
}

export function compactWorld(snapshot: CanonicalWorldSnapshot): WorldState {
  const world = copyWorld(snapshot);
  const state: PeriodBalances = world.period_state ?? {
    version: 1, sequence: 0, allocations: {}, command_ids: [], requests: [], print_payments: {}, bond_usage: [], reporting_rates: {},
  };
  if (state.version !== 1 || !Number.isSafeInteger(state.sequence) || state.sequence < 0) throw new Error("未知当期余额格式");
  const commands = new Set(state.command_ids), requests = new Set(state.requests);
  const payments = new Map(Object.entries(state.print_payments));
  const print = new Set(world.support?.commitments?.filter(c => c.purpose === "print").map(c => c.id));
  const month = world.economy_month ?? world.tick;
  for (const op of world.op_log) {
    const p = op.payload;
    // 自动分录按持续递增的序号生成。外部命令另存编号，防止跨节点重放。
    if (typeof p.source_ruling_id === "string") commands.add(op.op_id);
    if (op.op_type === "TransferMoney" && op.mandate_id?.startsWith("allocation/")) {
      const id = op.mandate_id;
      state.allocations[id] = (state.allocations[id] ?? 0) + Number(p.applied_qty ?? 0);
    }
    if (typeof p.request_id === "string" && ["ReserveCommitment", "PayCommitment", "ReleaseCommitment"].includes(op.op_type)) {
      requests.add(p.request_id);
      if (op.op_type === "PayCommitment" && Number(p.applied_qty) > 0 &&
          typeof p.commitment_id === "string" && print.has(p.commitment_id)) payments.set(p.request_id, p.commitment_id);
    }
    if (op.op_type === "CentralBankBondPurchase" && Number(p.month) >= month - 1) {
      state.bond_usage.push({ issuer: op.actor_id, month: Number(p.month), amount: Number(p.amount) });
    }
  }
  for (const row of world.support?.outreach ?? []) if (row.payment_request) payments.delete(row.payment_request);
  // 已结月份的名册可从原节点查询。续推按未结名册和实做凭据办理。
  if (world.support?.resources?.some(row => row.requires_position && row.month <= month)) {
    world.support.resources = world.support.resources.filter(row => !row.requires_position || row.month > month);
    if (!world.support.resources.length) delete world.support.resources;
  }
  state.print_payments = Object.fromEntries(payments);
  state.requests = [...requests].sort();
  state.command_ids = [...commands].sort();
  state.bond_usage = state.bond_usage.filter(row => row.month >= month - 1);
  state.sequence += world.op_log.length;
  world.op_log = [];
  world.period_state = state;
  // 计价使用基期、最近三次观察及最近的核算汇率。展示只保留最近一期公报。
  for (const zone of Object.values(world.market_zones)) {
    const samples = zone.price_history;
    if (samples.length > 4) zone.price_history = [samples[0]!, ...samples.slice(-3)];
  }
  if (world.monetary?.rate_history) world.monetary.rate_history = world.monetary.rate_history.slice(-2);
  const active = (row: JsonObject) => row.tick === world.tick && (row.month === undefined || row.month === month);
  world.sna_actor_logs = world.sna_actor_logs.filter(active);
  world.sna_unit_logs = world.sna_unit_logs.filter(active);
  world.l1_breakdown_logs = world.l1_breakdown_logs.filter(active);
  state.reporting_rates = Object.fromEntries(world.sna_actor_logs.flatMap(row =>
    typeof row.actor_id === "string" && typeof row.reporting_rate === "number" ? [[row.actor_id, row.reporting_rate]] : []));
  if (world.fiscal_reports) world.fiscal_reports = world.fiscal_reports.filter(row => row.month === month);
  if (world.market_reports) world.market_reports = world.market_reports.filter(row => row.month === month);
  world.sam_snapshots = world.sam_snapshots.slice(-1);
  world.conservation_reports = world.conservation_reports.slice(-1);
  return world;
}
