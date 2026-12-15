import { validateSettings } from "../input-validation.js";
import { readHandover, retainHandover, sealNode, verifyNode, observe, type Handover, type IndependentNode } from "../independent-node.js";
import { compactWorld, type CanonicalWorldSnapshot, type Id, type TurnPreview } from "@worldsim/core";
import type { TimelineNode } from "../contracts.js";
import { registerRegions, regionalIds } from "../regions.js";
import { priorAllocations, settlementBase } from "../allocation-history.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { json } from "../runtime-json.js";
import type { HistoryLedger } from "./ledger.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { SettlementCalendar } from "../settlement/calendar.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly docket: AdjudicationDocket;
  readonly now: () => string;
  readonly historyLedger: Pick<HistoryLedger, "journalAt" | "readAncestor">;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead">;
  readonly settlementSources: Pick<SettlementSources, "effectiveTradeAgreements">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow">;
}

export class HistoryHandover {
  constructor(private readonly deps: Dependencies) {}

  private works(journal: TurnPreview["journal"] | undefined, month: number | undefined) {
    if (!journal || month === undefined || !journal.some(entry => "month" in entry && entry.month === month)) return;
    return journal.filter(entry => entry.type === "money" && "month" in entry && entry.month === month &&
      entry.reference?.startsWith("WORKS/") && entry.category === "public_payroll");
  }

  handover(node: TimelineNode, branch: Id): Handover {
    const stored = readHandover(this.deps.store, node);
    if (stored) return stored;
    // 旧库升级仅在第一次迁移时回溯，绝不带出源节点正文或通信。
    const settings = this.deps.store.settings();
    const depth = Math.max(0, ...settings.scopes.flatMap(s => s.intel_channels.map(c => c.delay_turns)));
    let observations: Handover["observations"] = [];
    if (depth) {
      const seen = new Set([node.snapshot.tick]);
      for (const prior of this.deps.store.ancestors(node.node_hash)) {
        if (node.snapshot.tick - prior.snapshot.tick > depth) break;
        if (seen.has(prior.snapshot.tick)) continue;
        seen.add(prior.snapshot.tick);
        observations = observe(settings, prior, observations, node.snapshot.tick);
      }
    }
    const works = node.snapshot.period_state ? undefined : this.works(this.deps.historyLedger.journalAt(node), node.snapshot.economy_month);
    return { observations, ...(works && { works }), region: settings.regions ? this.deps.store.priorRegion(node.node_hash) : null,
      agreements: [...node.snapshot.trade_agreements ?? []], requires_review: !!this.deps.docket.config(branch) };
  }

  /** 主持查档时才读当期执行记录。兼容旧档累计流水，按经济回合筛选。 */
  readSettlementOperations(host: string, branch: Id, hash: string): CanonicalWorldSnapshot["op_log"] {
    this.deps.identityAccess.host(host);
    const node = this.deps.historyLedger.readAncestor(branch, hash);
    if (!this.deps.store.row("SELECT 1 FROM timeline_nodes WHERE node_hash=? AND preview_json IS NOT NULL", hash)) return [];
    return this.operations(node).filter(row => row.tick === node.snapshot.tick);
  }

  operations(node: TimelineNode): CanonicalWorldSnapshot["op_log"] {
    if (!node.snapshot.period_state) return node.snapshot.op_log;
    const row = this.deps.store.row("SELECT json_extract(preview_json,'$.operations') AS ops FROM timeline_nodes WHERE node_hash=?", node.node_hash);
    return row?.ops ? json<CanonicalWorldSnapshot["op_log"]>(row, "ops") : [];
  }

  reportWorld(node: TimelineNode): CanonicalWorldSnapshot {
    const world = node.snapshot;
    if (!world.period_state) return world;
    const row = this.deps.store.row("SELECT json_extract(preview_json,'$.period_reports') AS reports FROM timeline_nodes WHERE node_hash=?", node.node_hash);
    if (!row?.reports) return world;
    const prior = json<NonNullable<TurnPreview["period_reports"]>>(row, "reports");
    return { ...world, sam_snapshots: [...prior.sam_snapshots, ...world.sam_snapshots],
      fiscal_reports: [...prior.fiscal_reports ?? [], ...world.fiscal_reports ?? []],
      market_reports: [...prior.market_reports ?? [], ...world.market_reports ?? []] };
  }

  publicDuties(node: TimelineNode, branch: Id) {
    if (!this.deps.docket.config(branch)?.confirmed) return readHandover(this.deps.store, node)?.cases ?? [];
    return this.deps.docket.evidence({ ...node, branch }).cases.flatMap(record => {
      if (record.stale || !["open","refer","defer","pending"].includes(record.action) ||
          record.procedure?.status === "applied" || record.procedure?.status === "rejected" ||
          record.procedure?.status === "expired" ||
          (record.results?.length && record.sources.every(source => record.results?.some(result =>
            result.source_id === source.source_id && result.ruling.outcome !== "deferred")))) return [];
      const { draft_id, participant_id, stale, results, delivery, procedure, ...formal } = record;
      return [formal];
    });
  }

  transportDuties(branch: string) {
    return this.deps.store.rows("SELECT seat,scope_json FROM transport_read_overrides WHERE branch=? ORDER BY seat", branch)
      .map(row => ({ seat: String(row.seat), scope: String(row.scope_json) }));
  }

  carry(base: TimelineNode, branch: Id, key: string, result?: TurnPreview, delta?: import("@worldsim/core").TopologyDelta, historical?:TimelineNode["snapshot"]) {
    this.deps.store.carryMap(base.node_hash, key, delta);
    const settled = result?.snapshot??historical;
    const previous = this.handover(base, branch);
    const settings = this.deps.store.settings();
    const agreements = settled ? [...settled.trade_agreements ?? []] : this.deps.settlementSources.effectiveTradeAgreements(base, branch);
    const region = settled && settings.regions ? this.deps.store.currentRegion(branch, base.node_hash) ?? previous.region : previous.region;
    const observations = settled ? observe(settings, base, previous.observations, settled.tick) : previous.observations;
    const works = result ? this.works(result.journal, settled?.economy_month) : previous.works;
    const cases = this.deps.docket.config(branch)?.confirmed
      ? this.publicDuties(this.deps.store.lookupNode(key)!, branch) : previous.cases ?? [];
    const transport = this.transportDuties(branch);
    retainHandover(this.deps.store, key, { region, observations, agreements,
      ...(works && { works }), ...(cases.length && { cases }), ...(transport.length && { transport }),
      requires_review: previous.requires_review || !!this.deps.docket.config(branch) });
  }

  /** 主持专用。历史节点只带发布时已经生效的事项，当前头另带截至导出时的正式签署。 */
  exportNode(host: string, branch: Id, hash?: string): IndependentNode {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const head = this.deps.identityAccess.mustHead(branch);
      const node = hash && hash !== head.node_hash ? this.deps.historyLedger.readAncestor(branch, hash) : head;
      if (digest(node.snapshot) !== node.state_hash) throw new RuntimeError("ERR_INVALID_INPUT", "节点状态摘要不一致");
      const config = this.deps.store.settings();
      const regional = regionalIds(config);
      const topology = this.deps.store.mapTopology(node.node_hash, config.topology);
      const settings = { ...config, seats: config.seats.filter(s => !regional.has(s.seat_id)),
        scopes: config.scopes.filter(s => !regional.has(s.seat_id)), ...(topology && { topology }) };
      const handover = this.handover(node, branch);
      if (node.node_hash === head.node_hash) {
        handover.agreements = this.deps.settlementSources.effectiveTradeAgreements(node, branch);
        handover.requires_review ||= !!this.deps.docket.config(branch);
        if (this.deps.docket.config(branch)) handover.cases = this.publicDuties(node, branch);
        handover.transport = this.transportDuties(branch);
      }
      const { start, calendarDay } = this.deps.settlementCalendar.economicWindow(node);
      const snapshot = compactWorld(settlementBase(node.snapshot, { prior_allocations: priorAllocations(this.deps.store, node) }));
      if (handover.agreements.length) snapshot.trade_agreements = handover.agreements;
      else delete snapshot.trade_agreements;
      return sealNode({ format: "world-node/1", source: node.node_hash, date: node.sim_date,
        start, calendarDay, settings, snapshot, handover });
    });
  }

  /** 与 initialize 一样只允许在空库调用。所有身份必须重新绑定。 */
  importNode(input: IndependentNode): string {
    const node = verifyNode(input);
    const config = registerRegions(node.settings, node.snapshot);
    validateSettings(config, node.snapshot);
    return this.deps.store.initialize(config, node.snapshot, node.date, this.deps.now(), key => {
      this.deps.store.run("UPDATE node_periods SET period_start=?, calendar_day=? WHERE node_hash=?", node.start, node.calendarDay, key);
      this.deps.store.run("INSERT INTO imported_node VALUES(?,?,?)", key, node.source, input.checksum);
      retainHandover(this.deps.store, key, node.handover);
      for (const row of node.handover.transport ?? []) {
        this.deps.store.run("INSERT INTO transport_read_overrides VALUES('main',?,?)", row.seat, row.scope);
      }
    }, input.checksum);
  }
}
