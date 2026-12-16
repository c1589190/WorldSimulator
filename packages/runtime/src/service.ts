import { initializeExecutionAudit } from "./execution-audit.js";
import { WaitTriggers } from "./wait-triggers.js";
import { auditOperation, initializeAudit } from "./operation-audit.js";
import { validateMeasurements, validateSettings } from "./input-validation.js";
import { historyAt } from "./history/lookup.js";
import { HistoryWorkspace } from "./history/workspace.js";
import { TradeWorkspace } from "./trade-workspace.js";
import { statSync } from "node:fs";
import { type CanonicalWorldSnapshot } from "@worldsim/core";
import type { CampaignSettings, WorkbenchMeasurements } from "./contracts.js";
import { registerRegions } from "./regions.js";
import { AdjudicationDocket } from "./adjudication-docket.js";
import { AdjudicationReview } from "./adjudication-review.js";
import { exportFormations } from "./formation-workspace.js";
import { RuntimeError } from "./visibility.js";
import { CampaignStore, digest, newToken } from "./store.js";
import { Communications } from "./communications.js";
import { GovernmentWorkspace } from "./government-workspace.js";
import { PoliticalWorkspace } from "./political-workspace.js";
import type { MountedMapSubstrate } from "./map-substrate.js";
import { MapWorkspace } from "./map-workspace.js";
import { ActivityWorkspace } from "./activity-workspace.js";
import { CommunicationChannels } from "./communication/channels.js";
import { BriefingMessages } from "./briefing/messages.js";
import { IdentityAccess } from "./identity/access.js";
import { AuditOperations } from "./audit/operations.js";
import { SettlementCalendar } from "./settlement/calendar.js";
import { AdministrationAgenda } from "./administration/agenda.js";
import { DecisionBudget } from "./decision/budget.js";
import { HistoryLedger } from "./history/ledger.js";
import { SettlementSources } from "./settlement/sources.js";
import { HistoryHandover } from "./history/handover.js";
import { CommunicationWindows } from "./communication/windows.js";
import { CommunicationQuestions } from "./communication/questions.js";
import { DecisionPreflight } from "./decision/preflight.js";
import { QueryTransport } from "./query/transport.js";
import { SettlementContext } from "./settlement/context.js";
import { BriefingBuilder } from "./briefing/builder.js";
import { BriefingAccess } from "./briefing/access.js";
import { AdjudicationWorkflow } from "./adjudication/review.js";
import { DecisionCapabilities } from "./decision/capabilities.js";
import { QueryEconomy } from "./query/economy.js";
import { HistorySeatArchive } from "./history/seat-archive.js";
import { SettlementPreview } from "./settlement/preview.js";
import { SettlementCommit } from "./settlement/commit.js";
import { SessionHost } from "./session/host.js";
import { QueryWorld } from "./query/world.js";
import { DecisionRoundStatus } from "./decision/round-status.js";
import { DecisionPreparation } from "./decision/preparation.js";
import { AdministrationMap } from "./administration/map.js";
import { AdministrationGovernment } from "./administration/government.js";
import { CommunicationDelivery } from "./communication/delivery.js";
import { DecisionOffers } from "./decision/offers.js";
import { HistoryBranches } from "./history/branches.js";
import { SessionRoundWait } from "./session/round-wait.js";
import { IdentityAssignments } from "./identity/assignments.js";
import { QueryGovernment } from "./query/government.js";
import { Assistance } from './decision/assistance.js';
import { DecisionIntake } from "./decision/intake.js";

export class CampaignRuntime {
  readonly #store: CampaignStore;
  readonly #trade: TradeWorkspace;
  readonly #activity: ActivityWorkspace;
  readonly #events: HistoryWorkspace;
  readonly #clock: () => Date;
  readonly #communication: Communications;
  readonly #government: GovernmentWorkspace;
  readonly #politics: PoliticalWorkspace;
  readonly #docket: AdjudicationDocket;
  readonly #review: AdjudicationReview;
  readonly #mapWorkspace: MapWorkspace;
  readonly #triggers: WaitTriggers;
  readonly #saveIdentity: string;
  #closed = false;
  readonly #communicationChannels: CommunicationChannels;
  readonly #briefingMessages: BriefingMessages;
  readonly #identityAccess: IdentityAccess;
  readonly #auditOperations: AuditOperations;
  readonly #settlementCalendar: SettlementCalendar;
  readonly #administrationAgenda: AdministrationAgenda;
  readonly #decisionBudget: DecisionBudget;
  readonly #historyLedger: HistoryLedger;
  readonly #settlementSources: SettlementSources;
  readonly #historyHandover: HistoryHandover;
  readonly #communicationWindows: CommunicationWindows;
  readonly #communicationQuestions: CommunicationQuestions;
  readonly #decisionPreflight: DecisionPreflight;
  readonly #queryTransport: QueryTransport;
  readonly #settlementContext: SettlementContext;
  readonly #briefingBuilder: BriefingBuilder;
  readonly #briefingAccess: BriefingAccess;
  readonly #adjudicationWorkflow: AdjudicationWorkflow;
  readonly #decisionCapabilities: DecisionCapabilities;
  readonly #queryEconomy: QueryEconomy;
  readonly #historySeatArchive: HistorySeatArchive;
  readonly #settlementPreview: SettlementPreview;
  readonly #settlementCommit: SettlementCommit;
  readonly #sessionHost: SessionHost;
  readonly #queryWorld: QueryWorld;
  readonly #decisionRoundStatus: DecisionRoundStatus;
  readonly #decisionPreparation: DecisionPreparation;
  readonly #administrationMap: AdministrationMap;
  readonly #administrationGovernment: AdministrationGovernment;
  readonly #communicationDelivery: CommunicationDelivery;
  readonly #decisionOffers: DecisionOffers;
  readonly #historyBranches: HistoryBranches;
  readonly #sessionRoundWait: SessionRoundWait;
  readonly #identityAssignments: IdentityAssignments;
  readonly #queryGovernment: QueryGovernment;
  readonly #assistance: Assistance;
  readonly #decisionIntake: DecisionIntake;

  constructor(path: string, clock = () => new Date(), private readonly legacyMeasurements?: WorkbenchMeasurements,
    mapSubstrate?: MountedMapSubstrate, options: { separateSessions?: boolean } = {}) {
    validateMeasurements(legacyMeasurements);
    this.#store = new CampaignStore(path, options.separateSessions);
    initializeAudit(this.#store);
    initializeExecutionAudit(this.#store);
    this.#trade = new TradeWorkspace(this.#store, {
      mustHead: branch => this.#identityAccess.mustHead(branch),
      publishedNode: audience => this.#briefingMessages.publishedNode(audience),
      economicWindow: node => this.#settlementCalendar.economicWindow(node),
      binding: (branch, seat) => this.#communication.binding(branch, seat),
      liveBinding: binding => this.#identityAccess.liveBinding(binding),
      mailWindow: branch => this.#communicationWindows.mailWindow(branch),
      politicalWindow: branch => this.#communicationChannels.politicalWindow(branch),
      now: () => this.#now(),
    });
    this.#events = new HistoryWorkspace(this.#store, {
      mustHead: branch => this.#identityAccess.mustHead(branch),
      readAncestor: (branch,key) => this.#historyLedger.readAncestor(branch,key),
      plan: branch => this.#settlementSources.plan(branch),
      economicWindow: base => this.#settlementCalendar.economicWindow(base),
      carry: (base,branch,key,world) => this.#historyHandover.carry(base,branch,key,undefined,undefined,world),
      now: () => this.#now(),
    });
    if (path === ":memory:") this.#saveIdentity = newToken();
    else {
      const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
      this.#saveIdentity = stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : digest(path);
    }
    this.#clock = clock;
    this.#triggers = new WaitTriggers(clock);
    this.#communication = new Communications(this.#store, () => this.#now());
    this.#government = new GovernmentWorkspace(this.#store);
    this.#politics = new PoliticalWorkspace(this.#store);
    this.#docket = new AdjudicationDocket(this.#store, this.#communication, this.#politics, () => this.#now());
    this.#review = new AdjudicationReview(this.#store, this.#docket, () => this.#now());
    this.#activity = new ActivityWorkspace({
      store: this.#store,
      communication: this.#communication,
      docket: this.#docket,
      host: (...args) => this.#identityAccess.host(...args),
      now: this.#now.bind(this),
      notifyWaiters: this.#notifyWaiters.bind(this),
      currentMessages: (...args) => this.#briefingMessages.currentMessages(...args),
      mustHead: (...args) => this.#identityAccess.mustHead(...args),
      liveBinding: (...args) => this.#identityAccess.liveBinding(...args),
      economicWindow: (...args) => this.#settlementCalendar.economicWindow(...args),
      pendingCases: (...args) => this.#briefingBuilder.pendingCases(...args),
      politicalIdentity: (...args) => this.#briefingBuilder.politicalIdentity(...args),
      politicalWindow: (...args) => this.#communicationChannels.politicalWindow(...args),
      regionalCycle: (...args) => this.#adjudicationWorkflow.regionalCycle(...args),
      withSeat: (...args) => this.#identityAccess.withSeat(...args),
    });
    this.#mapWorkspace = new MapWorkspace(this.#store, mapSubstrate);

    this.#communicationChannels = new CommunicationChannels({
      store: this.#store,
      now: this.#now.bind(this),
    });
    this.#briefingMessages = new BriefingMessages({
      communication: this.#communication,
      store: this.#store,
    });
    this.#identityAccess = new IdentityAccess({
      store: this.#store,
    });
    this.#auditOperations = new AuditOperations({
      store: this.#store,
      identityAccess: this.#identityAccess,
    });
    this.#settlementCalendar = new SettlementCalendar({
      store: this.#store,
    });
    this.#administrationAgenda = new AdministrationAgenda({
      mutate: this.#mutate.bind(this),
      docket: this.#docket,
      store: this.#store,
      communication: this.#communication,
      politics: this.#politics,
      government: this.#government,
      now: this.#now.bind(this),
      notifyWaiters: this.#notifyWaiters.bind(this),
      identityAccess: this.#identityAccess,
      communicationChannels: this.#communicationChannels,
      briefingMessages: this.#briefingMessages,
      settlementCalendar: this.#settlementCalendar,
    });
    this.#decisionBudget = new DecisionBudget({
      store: this.#store,
      communication: this.#communication,
      government: this.#government,
      now: this.#now.bind(this),
      identityAccess: this.#identityAccess,
      communicationChannels: this.#communicationChannels,
    });
    this.#historyLedger = new HistoryLedger({
      store: this.#store,
      identityAccess: this.#identityAccess,
    });
    this.#settlementSources = new SettlementSources({
      store: this.#store,
      now: this.#now.bind(this),
      identityAccess: this.#identityAccess,
    });
    this.#historyHandover = new HistoryHandover({
      store: this.#store,
      docket: this.#docket,
      now: this.#now.bind(this),
      historyLedger: this.#historyLedger,
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      settlementCalendar: this.#settlementCalendar,
    });
    this.#communicationWindows = new CommunicationWindows({
      mutate: this.#mutate.bind(this),
      now: this.#now.bind(this),
      store: this.#store,
      communication: this.#communication,
      politics: this.#politics,
      notifyWaiters: this.#notifyWaiters.bind(this),
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      briefingMessages: this.#briefingMessages,
      communicationChannels: this.#communicationChannels,
    });
    this.#communicationQuestions = new CommunicationQuestions({
      store: this.#store,
      communication: this.#communication,
      now: this.#now.bind(this),
      notifyWaiters: this.#notifyWaiters.bind(this),
      waitWithTrigger: this.#waitWithTrigger.bind(this),
      closed: () => this.#closed,
      identityAccess: this.#identityAccess,
      communicationChannels: this.#communicationChannels,
      communicationWindows: this.#communicationWindows,
      briefingMessages: this.#briefingMessages,
    });
    this.#decisionPreflight = new DecisionPreflight({
      measurements: this.#measurements.bind(this),
      store: this.#store,
      identityAccess: this.#identityAccess,
      communicationWindows: this.#communicationWindows,
      briefingMessages: this.#briefingMessages,
    });
    this.#queryTransport = new QueryTransport({
      store: this.#store,
      communication: this.#communication,
      mapSubstrate: mapSubstrate,
      settlementSources: this.#settlementSources,
      identityAccess: this.#identityAccess,
      historyLedger: this.#historyLedger,
    });
    this.#settlementContext = new SettlementContext({
      store: this.#store,
      communication: this.#communication,
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      settlementCalendar: this.#settlementCalendar,
    });
    this.#briefingBuilder = new BriefingBuilder({
      docket: this.#docket,
      communication: this.#communication,
      store: this.#store,
      briefingMessages: this.#briefingMessages,
      settlementSources: this.#settlementSources,
      queryTransport: this.#queryTransport,
      settlementCalendar: this.#settlementCalendar,
    });
    this.#briefingAccess = new BriefingAccess({
      store: this.#store,
      communication: this.#communication,
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      queryTransport: this.#queryTransport,
    });
    this.#adjudicationWorkflow = new AdjudicationWorkflow({
      docket: this.#docket,
      store: this.#store,
      mutate: this.#mutate.bind(this),
      now: this.#now.bind(this),
      communication: this.#communication,
      review: this.#review,
      waitWithTrigger: this.#waitWithTrigger.bind(this),
      closed: () => this.#closed,
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      settlementContext: this.#settlementContext,
      administrationAgenda: this.#administrationAgenda,
      communicationChannels: this.#communicationChannels,
    });
    this.#decisionCapabilities = new DecisionCapabilities({
      store: this.#store,
      activity: this.#activity,
      communication: this.#communication,
      seatActivityStatus: this.seatActivityStatus.bind(this),
      identityAccess: this.#identityAccess,
      briefingMessages: this.#briefingMessages,
      briefingAccess: this.#briefingAccess,
      communicationWindows: this.#communicationWindows,
      queryTransport: this.#queryTransport,
      communicationChannels: this.#communicationChannels,
    });
    this.#queryEconomy = new QueryEconomy({
      store: this.#store,
      measurements: this.#measurements.bind(this),
      identityAccess: this.#identityAccess,
      historyLedger: this.#historyLedger,
      briefingAccess: this.#briefingAccess,
      settlementSources: this.#settlementSources,
      historyHandover: this.#historyHandover,
      queryTransport: this.#queryTransport,
    });
    this.#historySeatArchive = new HistorySeatArchive({
      store: this.#store,
      communication: this.#communication,
      measurements: this.#measurements.bind(this),
      identityAccess: this.#identityAccess,
      briefingAccess: this.#briefingAccess,
      briefingMessages: this.#briefingMessages,
      settlementSources: this.#settlementSources,
    });
    this.#settlementPreview = new SettlementPreview({
      store: this.#store,
      docket: this.#docket,
      mutate: this.#mutate.bind(this),
      review: this.#review,
      now: this.#now.bind(this),
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      settlementContext: this.#settlementContext,
      settlementCalendar: this.#settlementCalendar,
      adjudicationWorkflow: this.#adjudicationWorkflow,
    });
    this.#settlementCommit = new SettlementCommit({
      store: this.#store,
      docket: this.#docket,
      review: this.#review,
      now: this.#now.bind(this),
      measurements: this.#measurements.bind(this),
      communication: this.#communication,
      notifyWaiters: this.#notifyWaiters.bind(this),
      identityAccess: this.#identityAccess,
      historyLedger: this.#historyLedger,
      settlementSources: this.#settlementSources,
      settlementContext: this.#settlementContext,
      adjudicationWorkflow: this.#adjudicationWorkflow,
      settlementCalendar: this.#settlementCalendar,
      historyHandover: this.#historyHandover,
      briefingMessages: this.#briefingMessages,
      briefingBuilder: this.#briefingBuilder,
    });
    this.#sessionHost = new SessionHost({
      store: this.#store,
      saveIdentity: this.#saveIdentity,
      waitWithTrigger: this.#waitWithTrigger.bind(this),
      closed: () => this.#closed,
      clock: this.#clock,
      identityAccess: this.#identityAccess,
      adjudicationWorkflow: this.#adjudicationWorkflow,
      communicationChannels: this.#communicationChannels,
    });
    this.#queryWorld = new QueryWorld({
      store: this.#store,
      communication: this.#communication,
      measurements: this.#measurements.bind(this),
      identityAccess: this.#identityAccess,
      briefingAccess: this.#briefingAccess,
      queryTransport: this.#queryTransport,
      queryEconomy: this.#queryEconomy,
      briefingMessages: this.#briefingMessages,
      settlementSources: this.#settlementSources,
    });
    this.#decisionRoundStatus = new DecisionRoundStatus({
      store: this.#store,
      communication: this.#communication,
      identityAccess: this.#identityAccess,
      briefingAccess: this.#briefingAccess,
      queryTransport: this.#queryTransport,
      communicationWindows: this.#communicationWindows,
      briefingMessages: this.#briefingMessages,
    });
    this.#decisionPreparation = new DecisionPreparation({
      store: this.#store,
      communication: this.#communication,
      mutate: this.#mutate.bind(this),
      docket: this.#docket,
      now: this.#now.bind(this),
      notifyWaiters: this.#notifyWaiters.bind(this),
      identityAccess: this.#identityAccess,
      briefingBuilder: this.#briefingBuilder,
      settlementSources: this.#settlementSources,
      communicationChannels: this.#communicationChannels,
      adjudicationWorkflow: this.#adjudicationWorkflow,
      settlementCalendar: this.#settlementCalendar,
      historyHandover: this.#historyHandover,
    });
    this.#administrationMap = new AdministrationMap({
      mapWorkspace: this.#mapWorkspace,
      store: this.#store,
      now: this.#now.bind(this),
      mutate: this.#mutate.bind(this),
      communication: this.#communication,
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      decisionPreparation: this.#decisionPreparation,
      settlementCalendar: this.#settlementCalendar,
      historyHandover: this.#historyHandover,
      queryEconomy: this.#queryEconomy,
      historyLedger: this.#historyLedger,
      communicationChannels: this.#communicationChannels,
    });
    this.#administrationGovernment = new AdministrationGovernment({
      government: this.#government,
      docket: this.#docket,
      politics: this.#politics,
      store: this.#store,
      mutate: this.#mutate.bind(this),
      now: this.#now.bind(this),
      communication: this.#communication,
      identityAccess: this.#identityAccess,
      administrationAgenda: this.#administrationAgenda,
      settlementCalendar: this.#settlementCalendar,
      settlementSources: this.#settlementSources,
      decisionPreparation: this.#decisionPreparation,
      historyHandover: this.#historyHandover,
      briefingBuilder: this.#briefingBuilder,
    });
    this.#communicationDelivery = new CommunicationDelivery({
      communication: this.#communication,
      store: this.#store,
      mutate: this.#mutate.bind(this),
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      decisionPreparation: this.#decisionPreparation,
      briefingBuilder: this.#briefingBuilder,
    });
    this.#decisionOffers = new DecisionOffers({
      trade: this.#trade,
      store: this.#store,
      communication: this.#communication,
      identityAccess: this.#identityAccess,
      queryEconomy: this.#queryEconomy,
      briefingMessages: this.#briefingMessages,
      settlementSources: this.#settlementSources,
      settlementCalendar: this.#settlementCalendar,
    });
    this.#historyBranches = new HistoryBranches({
      store: this.#store,
      communication: this.#communication,
      now: this.#now.bind(this),
      notifyWaiters: this.#notifyWaiters.bind(this),
      events: this.#events,
      mapWorkspace: this.#mapWorkspace,
      mutate: this.#mutate.bind(this),
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      decisionPreparation: this.#decisionPreparation,
    });
    this.#sessionRoundWait = new SessionRoundWait({
      waitWithTrigger: this.#waitWithTrigger.bind(this),
      closed: () => this.#closed,
      communication: this.#communication,
      store: this.#store,
      clock: this.#clock,
      activity: this.#activity,
      identityAccess: this.#identityAccess,
      communicationWindows: this.#communicationWindows,
      communicationQuestions: this.#communicationQuestions,
      decisionRoundStatus: this.#decisionRoundStatus,
    });
    this.#identityAssignments = new IdentityAssignments({
      mutate: this.#mutate.bind(this),
      store: this.#store,
      communication: this.#communication,
      now: this.#now.bind(this),
      identityAccess: this.#identityAccess,
      briefingBuilder: this.#briefingBuilder,
      settlementSources: this.#settlementSources,
      decisionPreparation: this.#decisionPreparation,
    });
    this.#queryGovernment = new QueryGovernment({
      store: this.#store,
      communication: this.#communication,
      government: this.#government,
      docket: this.#docket,
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      briefingMessages: this.#briefingMessages,
      historyLedger: this.#historyLedger,
      settlementContext: this.#settlementContext,
      communicationDelivery: this.#communicationDelivery,
      historyHandover: this.#historyHandover,
    });
    this.#decisionIntake = new DecisionIntake({
      store: this.#store,
      now: this.#now.bind(this),
      communication: this.#communication,
      notifyWaiters: this.#notifyWaiters.bind(this),
      docket: this.#docket,
      identityAccess: this.#identityAccess,
      settlementSources: this.#settlementSources,
      briefingMessages: this.#briefingMessages,
      communicationDelivery: this.#communicationDelivery,
      briefingBuilder: this.#briefingBuilder,
      briefingAccess: this.#briefingAccess,
      historySeatArchive: this.#historySeatArchive,
      settlementContext: this.#settlementContext,
      identityAssignments: this.#identityAssignments,
    });
    this.#assistance = new Assistance(this.#store, this.#identityAccess, this.#communication, this.#briefingMessages,
      this.#decisionPreflight, this.#decisionIntake, () => this.#now(), () => this.#notifyWaiters());
  }

  requireIntakeReview(...args: Parameters<Assistance['requireReview']>) { return this.#assistance.requireReview(...args); }
  intakeProgress(...args: Parameters<Assistance['progress']>) { return this.#assistance.progress(...args); }
  pendingReview(...args: Parameters<SettlementContext['pendingReview']>) { return this.#settlementContext.pendingReview(...args); }
  approveTrial(...args: Parameters<SettlementCommit['approveTrial']>) { return this.#settlementCommit.approveTrial(...args); }
  grantAssistant(...args: Parameters<Assistance['grant']>) { return this.#assistance.grant(...args); }
  askAssistant(...args: Parameters<Assistance['send']>) { return this.#assistance.send(...args); }
  assistanceHistory(...args: Parameters<Assistance['read']>) { return this.#assistance.read(...args); }
  confirmAssistance(...args: Parameters<Assistance['confirm']>) { return this.#assistance.confirm(...args); }

  close(): void {
    this.#closed = true;
    this.#notifyWaiters();
    this.#store.close();
  }
  #notifyWaiters(): void {
    this.#triggers.notify();
  }
  #mutate<T>(callback: () => T): T {
    const result = this.#store.transaction(callback);
    this.#notifyWaiters();
    return result;
  }
  #now(): string { return this.#clock().toISOString(); }
  #measurements() { return this.#store.settings().measurements ?? this.legacyMeasurements; }
  initialize(config: CampaignSettings, opening: CanonicalWorldSnapshot, simDate: string): string {
    config = registerRegions(config, opening);
    validateSettings(config, opening);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(simDate) || Number.isNaN(Date.parse(simDate)) ||
      new Date(simDate).toISOString().slice(0, 10) !== simDate) throw new RuntimeError("ERR_INVALID_INPUT");
    return this.#store.initialize(config, opening, simDate, this.#now());
  }
  readSettlementOperations(...args: Parameters<HistoryHandover["readSettlementOperations"]>): ReturnType<HistoryHandover["readSettlementOperations"]> { return this.#historyHandover.readSettlementOperations(...args); }
  exportNode(...args: Parameters<HistoryHandover["exportNode"]>): ReturnType<HistoryHandover["exportNode"]> { return this.#historyHandover.exportNode(...args); }
  importNode(...args: Parameters<HistoryHandover["importNode"]>): ReturnType<HistoryHandover["importNode"]> { return this.#historyHandover.importNode(...args); }
  grantSpectator(...args: Parameters<IdentityAccess["grantSpectator"]>): ReturnType<IdentityAccess["grantSpectator"]> { return this.#identityAccess.grantSpectator(...args); }
  campaignOpening(...args: Parameters<QueryWorld["campaignOpening"]>): ReturnType<QueryWorld["campaignOpening"]> { return this.#queryWorld.campaignOpening(...args); }
  worldView(...args: Parameters<QueryWorld["worldView"]>): ReturnType<QueryWorld["worldView"]> { return this.#queryWorld.worldView(...args); }
  auditOperation(...args: Parameters<AuditOperations["auditOperation"]>): ReturnType<AuditOperations["auditOperation"]> { return this.#auditOperations.auditOperation(...args); }
  executionLog(...args: Parameters<AuditOperations["executionLog"]>): ReturnType<AuditOperations["executionLog"]> { return this.#auditOperations.executionLog(...args); }
  operationLog(...args: Parameters<AuditOperations["operationLog"]>): ReturnType<AuditOperations["operationLog"]> { return this.#auditOperations.operationLog(...args); }
  credentialRole(...args: Parameters<IdentityAccess["credentialRole"]>): ReturnType<IdentityAccess["credentialRole"]> { return this.#identityAccess.credentialRole(...args); }
  roundStatus(...args: Parameters<DecisionRoundStatus["roundStatus"]>): ReturnType<DecisionRoundStatus["roundStatus"]> { return this.#decisionRoundStatus.roundStatus(...args); }
  bindSeat(...args: Parameters<IdentityAssignments["bindSeat"]>): ReturnType<IdentityAssignments["bindSeat"]> { return this.#identityAssignments.bindSeat(...args); }
  preparation(...args: Parameters<SettlementSources["preparation"]>): ReturnType<SettlementSources["preparation"]> { return this.#settlementSources.preparation(...args); }
  prepareRound(...args: Parameters<DecisionPreparation["prepareRound"]>): ReturnType<DecisionPreparation["prepareRound"]> { return this.#decisionPreparation.prepareRound(...args); }
  lockRoundBase(...args: Parameters<DecisionPreparation["lockRoundBase"]>): ReturnType<DecisionPreparation["lockRoundBase"]> { return this.#decisionPreparation.lockRoundBase(...args); }
  cancelRoundPlan(...args: Parameters<DecisionPreparation["cancelRoundPlan"]>): ReturnType<DecisionPreparation["cancelRoundPlan"]> { return this.#decisionPreparation.cancelRoundPlan(...args); }
  previewPreparationAmendment(...args: Parameters<DecisionPreparation["previewPreparationAmendment"]>): ReturnType<DecisionPreparation["previewPreparationAmendment"]> { return this.#decisionPreparation.previewPreparationAmendment(...args); }
  commitPreparationAmendment(...args: Parameters<DecisionPreparation["commitPreparationAmendment"]>): ReturnType<DecisionPreparation["commitPreparationAmendment"]> { return this.#decisionPreparation.commitPreparationAmendment(...args); }
  querySeatIdentities(...args: Parameters<QueryGovernment["querySeatIdentities"]>): ReturnType<QueryGovernment["querySeatIdentities"]> { return this.#queryGovernment.querySeatIdentities(...args); }
  queryDirectives(...args: Parameters<QueryGovernment["queryDirectives"]>): ReturnType<QueryGovernment["queryDirectives"]> { return this.#queryGovernment.queryDirectives(...args); }
  queryGovernment(...args: Parameters<QueryGovernment["queryGovernment"]>): ReturnType<QueryGovernment["queryGovernment"]> { return this.#queryGovernment.queryGovernment(...args); }
  queryPersonnel(...args: Parameters<QueryGovernment["queryPersonnel"]>): ReturnType<QueryGovernment["queryPersonnel"]> { return this.#queryGovernment.queryPersonnel(...args); }
  searchGovernmentNodes(...args: Parameters<QueryGovernment["searchGovernmentNodes"]>): ReturnType<QueryGovernment["searchGovernmentNodes"]> { return this.#queryGovernment.searchGovernmentNodes(...args); }
  politicalCase(...args: Parameters<QueryGovernment["politicalCase"]>): ReturnType<QueryGovernment["politicalCase"]> { return this.#queryGovernment.politicalCase(...args); }
  queryMatter(...args: Parameters<QueryGovernment["queryMatter"]>): ReturnType<QueryGovernment["queryMatter"]> { return this.#queryGovernment.queryMatter(...args); }
  queryPolitics(...args: Parameters<QueryGovernment["queryPolitics"]>): ReturnType<QueryGovernment["queryPolitics"]> { return this.#queryGovernment.queryPolitics(...args); }
  adjudicationSkills(...args: Parameters<AdjudicationWorkflow["adjudicationSkills"]>): ReturnType<AdjudicationWorkflow["adjudicationSkills"]> { return this.#adjudicationWorkflow.adjudicationSkills(...args); }
  confirmRegionalPlan(...args: Parameters<AdjudicationWorkflow["confirmRegionalPlan"]>): ReturnType<AdjudicationWorkflow["confirmRegionalPlan"]> { return this.#adjudicationWorkflow.confirmRegionalPlan(...args); }
  configureAdjudication(...args: Parameters<AdjudicationWorkflow["configureAdjudication"]>): ReturnType<AdjudicationWorkflow["configureAdjudication"]> { return this.#adjudicationWorkflow.configureAdjudication(...args); }
  routeCase(...args: Parameters<AdjudicationWorkflow["routeCase"]>): ReturnType<AdjudicationWorkflow["routeCase"]> { return this.#adjudicationWorkflow.routeCase(...args); }
  routeCases(...args: Parameters<AdjudicationWorkflow["routeCases"]>): ReturnType<AdjudicationWorkflow["routeCases"]> { return this.#adjudicationWorkflow.routeCases(...args); }
  prepareChecklist(...args: Parameters<AdjudicationWorkflow["prepareChecklist"]>): ReturnType<AdjudicationWorkflow["prepareChecklist"]> { return this.#adjudicationWorkflow.prepareChecklist(...args); }
  confirmChecklist(...args: Parameters<AdjudicationWorkflow["confirmChecklist"]>): ReturnType<AdjudicationWorkflow["confirmChecklist"]> { return this.#adjudicationWorkflow.confirmChecklist(...args); }
  reviewTurn(...args: Parameters<AdjudicationWorkflow["reviewTurn"]>): ReturnType<AdjudicationWorkflow["reviewTurn"]> { return this.#adjudicationWorkflow.reviewTurn(...args); }
  adjudicationStatus(...args: Parameters<AdjudicationWorkflow["adjudicationStatus"]>): ReturnType<AdjudicationWorkflow["adjudicationStatus"]> { return this.#adjudicationWorkflow.adjudicationStatus(...args); }
  waitForAdjudication(...args: Parameters<AdjudicationWorkflow["waitForAdjudication"]>): ReturnType<AdjudicationWorkflow["waitForAdjudication"]> { return this.#adjudicationWorkflow.waitForAdjudication(...args); }
  stagePoliticalAgenda(...args: Parameters<AdministrationAgenda["stagePoliticalAgenda"]>): ReturnType<AdministrationAgenda["stagePoliticalAgenda"]> { return this.#administrationAgenda.stagePoliticalAgenda(...args); }
  politicalRequests(...args: Parameters<AdministrationAgenda["politicalRequests"]>): ReturnType<AdministrationAgenda["politicalRequests"]> { return this.#administrationAgenda.politicalRequests(...args); }
  savePoliticalIntake(...args: Parameters<AdministrationAgenda["savePoliticalIntake"]>): ReturnType<AdministrationAgenda["savePoliticalIntake"]> { return this.#administrationAgenda.savePoliticalIntake(...args); }
  seatPoliticalInbox(...args: Parameters<AdministrationAgenda["seatPoliticalInbox"]>): ReturnType<AdministrationAgenda["seatPoliticalInbox"]> { return this.#administrationAgenda.seatPoliticalInbox(...args); }
  submitPolitical(...args: Parameters<AdministrationAgenda["submitPolitical"]>): ReturnType<AdministrationAgenda["submitPolitical"]> { return this.#administrationAgenda.submitPolitical(...args); }
  governmentDrafts(...args: Parameters<AdministrationAgenda["governmentDrafts"]>): ReturnType<AdministrationAgenda["governmentDrafts"]> { return this.#administrationAgenda.governmentDrafts(...args); }
  governmentDraft(...args: Parameters<AdministrationAgenda["governmentDraft"]>): ReturnType<AdministrationAgenda["governmentDraft"]> { return this.#administrationAgenda.governmentDraft(...args); }
  officeWork(...args: Parameters<AdministrationAgenda["officeWork"]>): ReturnType<AdministrationAgenda["officeWork"]> { return this.#administrationAgenda.officeWork(...args); }
  saveOfficeWork(...args: Parameters<AdministrationAgenda["saveOfficeWork"]>): ReturnType<AdministrationAgenda["saveOfficeWork"]> { return this.#administrationAgenda.saveOfficeWork(...args); }
  saveGovernmentDraft(...args: Parameters<AdministrationAgenda["saveGovernmentDraft"]>): ReturnType<AdministrationAgenda["saveGovernmentDraft"]> { return this.#administrationAgenda.saveGovernmentDraft(...args); }
  cancelGovernmentDraft(...args: Parameters<AdministrationAgenda["cancelGovernmentDraft"]>): ReturnType<AdministrationAgenda["cancelGovernmentDraft"]> { return this.#administrationAgenda.cancelGovernmentDraft(...args); }
  mapImage(...args: Parameters<AdministrationMap["mapImage"]>): ReturnType<AdministrationMap["mapImage"]> { return this.#administrationMap.mapImage(...args); }
  mapSummary(...args: Parameters<AdministrationMap["mapSummary"]>): ReturnType<AdministrationMap["mapSummary"]> { return this.#administrationMap.mapSummary(...args); }
  queryMapRegion(...args: Parameters<AdministrationMap["queryMapRegion"]>): ReturnType<AdministrationMap["queryMapRegion"]> { return this.#administrationMap.queryMapRegion(...args); }
  auditMap(...args: Parameters<AdministrationMap["auditMap"]>): ReturnType<AdministrationMap["auditMap"]> { return this.#administrationMap.auditMap(...args); }
  findMapPath(...args: Parameters<AdministrationMap["findMapPath"]>): ReturnType<AdministrationMap["findMapPath"]> { return this.#administrationMap.findMapPath(...args); }
  queryMapInfrastructure(...args: Parameters<AdministrationMap["queryMapInfrastructure"]>): ReturnType<AdministrationMap["queryMapInfrastructure"]> { return this.#administrationMap.queryMapInfrastructure(...args); }
  mapDrafts(...args: Parameters<AdministrationMap["mapDrafts"]>): ReturnType<AdministrationMap["mapDrafts"]> { return this.#administrationMap.mapDrafts(...args); }
  mapDraft(...args: Parameters<AdministrationMap["mapDraft"]>): ReturnType<AdministrationMap["mapDraft"]> { return this.#administrationMap.mapDraft(...args); }
  saveMapDraft(...args: Parameters<AdministrationMap["saveMapDraft"]>): ReturnType<AdministrationMap["saveMapDraft"]> { return this.#administrationMap.saveMapDraft(...args); }
  cancelMapDraft(...args: Parameters<AdministrationMap["cancelMapDraft"]>): ReturnType<AdministrationMap["cancelMapDraft"]> { return this.#administrationMap.cancelMapDraft(...args); }
  previewMapChange(...args: Parameters<AdministrationMap["previewMapChange"]>): ReturnType<AdministrationMap["previewMapChange"]> { return this.#administrationMap.previewMapChange(...args); }
  commitMapChange(...args: Parameters<AdministrationMap["commitMapChange"]>): ReturnType<AdministrationMap["commitMapChange"]> { return this.#administrationMap.commitMapChange(...args); }
  exportMapOverlay(...args: Parameters<AdministrationMap["exportMapOverlay"]>): ReturnType<AdministrationMap["exportMapOverlay"]> { return this.#administrationMap.exportMapOverlay(...args); }
  previewGovernmentChange(...args: Parameters<AdministrationGovernment["previewGovernmentChange"]>): ReturnType<AdministrationGovernment["previewGovernmentChange"]> { return this.#administrationGovernment.previewGovernmentChange(...args); }
  commitGovernmentChange(...args: Parameters<AdministrationGovernment["commitGovernmentChange"]>): ReturnType<AdministrationGovernment["commitGovernmentChange"]> { return this.#administrationGovernment.commitGovernmentChange(...args); }
  restrictSeatViews(...args: Parameters<IdentityAssignments["restrictSeatViews"]>): ReturnType<IdentityAssignments["restrictSeatViews"]> { return this.#identityAssignments.restrictSeatViews(...args); }
  setTransportRead(...args: Parameters<IdentityAssignments["setTransportRead"]>): ReturnType<IdentityAssignments["setTransportRead"]> { return this.#identityAssignments.setTransportRead(...args); }
  deliveryDrafts(...args: Parameters<CommunicationDelivery["deliveryDrafts"]>): ReturnType<CommunicationDelivery["deliveryDrafts"]> { return this.#communicationDelivery.deliveryDrafts(...args); }
  deliveries(...args: Parameters<CommunicationDelivery["deliveries"]>): ReturnType<CommunicationDelivery["deliveries"]> { return this.#communicationDelivery.deliveries(...args); }
  regenerateRoundDrafts(...args: Parameters<CommunicationDelivery["regenerateRoundDrafts"]>): ReturnType<CommunicationDelivery["regenerateRoundDrafts"]> { return this.#communicationDelivery.regenerateRoundDrafts(...args); }
  reviseDelivery(...args: Parameters<CommunicationDelivery["reviseDelivery"]>): ReturnType<CommunicationDelivery["reviseDelivery"]> { return this.#communicationDelivery.reviseDelivery(...args); }
  cancelDelivery(...args: Parameters<CommunicationDelivery["cancelDelivery"]>): ReturnType<CommunicationDelivery["cancelDelivery"]> { return this.#communicationDelivery.cancelDelivery(...args); }
  approveDeliveries(...args: Parameters<CommunicationDelivery["approveDeliveries"]>): ReturnType<CommunicationDelivery["approveDeliveries"]> { return this.#communicationDelivery.approveDeliveries(...args); }
  publishDeliveries(...args: Parameters<CommunicationDelivery["publishDeliveries"]>): ReturnType<CommunicationDelivery["publishDeliveries"]> { return this.#communicationDelivery.publishDeliveries(...args); }
  deliver(...args: Parameters<CommunicationDelivery["deliver"]>): ReturnType<CommunicationDelivery["deliver"]> { return this.#communicationDelivery.deliver(...args); }
  seatContext(...args: Parameters<CommunicationDelivery["seatContext"]>): ReturnType<CommunicationDelivery["seatContext"]> { return this.#communicationDelivery.seatContext(...args); }
  seatMessages(...args: Parameters<CommunicationDelivery["seatMessages"]>): ReturnType<CommunicationDelivery["seatMessages"]> { return this.#communicationDelivery.seatMessages(...args); }
  seatMessage(...args: Parameters<CommunicationDelivery["seatMessage"]>): ReturnType<CommunicationDelivery["seatMessage"]> { return this.#communicationDelivery.seatMessage(...args); }
  openPoliticalMail(...args: Parameters<CommunicationWindows["openPoliticalMail"]>): ReturnType<CommunicationWindows["openPoliticalMail"]> { return this.#communicationWindows.openPoliticalMail(...args); }
  closePoliticalMail(...args: Parameters<CommunicationWindows["closePoliticalMail"]>): ReturnType<CommunicationWindows["closePoliticalMail"]> { return this.#communicationWindows.closePoliticalMail(...args); }
  announceMailCutoff(...args: Parameters<CommunicationWindows["announceMailCutoff"]>): ReturnType<CommunicationWindows["announceMailCutoff"]> { return this.#communicationWindows.announceMailCutoff(...args); }
  askGm(...args: Parameters<CommunicationQuestions["askGm"]>): ReturnType<CommunicationQuestions["askGm"]> { return this.#communicationQuestions.askGm(...args); }
  stageBudgetProposal(...args: Parameters<DecisionBudget["stageBudgetProposal"]>): ReturnType<DecisionBudget["stageBudgetProposal"]> { return this.#decisionBudget.stageBudgetProposal(...args); }
  seatQuestions(...args: Parameters<CommunicationQuestions["seatQuestions"]>): ReturnType<CommunicationQuestions["seatQuestions"]> { return this.#communicationQuestions.seatQuestions(...args); }
  consultationContext(...args: Parameters<CommunicationQuestions["consultationContext"]>): ReturnType<CommunicationQuestions["consultationContext"]> { return this.#communicationQuestions.consultationContext(...args); }
  confirmAnswers(...args: Parameters<CommunicationQuestions["confirmAnswers"]>): ReturnType<CommunicationQuestions["confirmAnswers"]> { return this.#communicationQuestions.confirmAnswers(...args); }
  waitForGmAnswer(...args: Parameters<CommunicationQuestions["waitForGmAnswer"]>): ReturnType<CommunicationQuestions["waitForGmAnswer"]> { return this.#communicationQuestions.waitForGmAnswer(...args); }
  seatModelInbox(...args: Parameters<CommunicationQuestions["seatModelInbox"]>): ReturnType<CommunicationQuestions["seatModelInbox"]> { return this.#communicationQuestions.seatModelInbox(...args); }
  gmAnswerTiming(...args: Parameters<CommunicationQuestions["gmAnswerTiming"]>): ReturnType<CommunicationQuestions["gmAnswerTiming"]> { return this.#communicationQuestions.gmAnswerTiming(...args); }
  gmQuestions(...args: Parameters<CommunicationQuestions["gmQuestions"]>): ReturnType<CommunicationQuestions["gmQuestions"]> { return this.#communicationQuestions.gmQuestions(...args); }
  resolveGmQuestion(...args: Parameters<CommunicationQuestions["resolveGmQuestion"]>): ReturnType<CommunicationQuestions["resolveGmQuestion"]> { return this.#communicationQuestions.resolveGmQuestion(...args); }
  seatLetterStatus(...args: Parameters<CommunicationWindows["seatLetterStatus"]>): ReturnType<CommunicationWindows["seatLetterStatus"]> { return this.#communicationWindows.seatLetterStatus(...args); }
  proposeTradeAgreement(...args: Parameters<DecisionOffers["proposeTradeAgreement"]>): ReturnType<DecisionOffers["proposeTradeAgreement"]> { return this.#decisionOffers.proposeTradeAgreement(...args); }
  tradeAgreements(...args: Parameters<DecisionOffers["tradeAgreements"]>): ReturnType<DecisionOffers["tradeAgreements"]> { return this.#decisionOffers.tradeAgreements(...args); }
  signTradeAgreement(...args: Parameters<DecisionOffers["signTradeAgreement"]>): ReturnType<DecisionOffers["signTradeAgreement"]> { return this.#decisionOffers.signTradeAgreement(...args); }
  approveTradeAgreement(...args: Parameters<DecisionOffers["approveTradeAgreement"]>): ReturnType<DecisionOffers["approveTradeAgreement"]> { return this.#decisionOffers.approveTradeAgreement(...args); }
  seatCapabilities(...args: Parameters<DecisionCapabilities["seatCapabilities"]>): ReturnType<DecisionCapabilities["seatCapabilities"]> { return this.#decisionCapabilities.seatCapabilities(...args); }
  seatPublicActivity(...args: Parameters<DecisionCapabilities["seatPublicActivity"]>): ReturnType<DecisionCapabilities["seatPublicActivity"]> { return this.#decisionCapabilities.seatPublicActivity(...args); }
  preflightDecision(...args: Parameters<DecisionPreflight["preflightDecision"]>): ReturnType<DecisionPreflight["preflightDecision"]> { return this.#decisionPreflight.preflightDecision(...args); }
  seatLetters(...args: Parameters<CommunicationWindows["seatLetters"]>): ReturnType<CommunicationWindows["seatLetters"]> { return this.#communicationWindows.seatLetters(...args); }
  readSeatLetter(...args: Parameters<CommunicationWindows["readSeatLetter"]>): ReturnType<CommunicationWindows["readSeatLetter"]> { return this.#communicationWindows.readSeatLetter(...args); }
  sendSeatLetter(...args: Parameters<CommunicationWindows["sendSeatLetter"]>): ReturnType<CommunicationWindows["sendSeatLetter"]> { return this.#communicationWindows.sendSeatLetter(...args); }
  openRound(...args: Parameters<DecisionIntake["openRound"]>): ReturnType<DecisionIntake["openRound"]> { return this.#decisionIntake.openRound(...args); }
  openIntake(...args: Parameters<DecisionIntake["openIntake"]>): ReturnType<DecisionIntake["openIntake"]> { return this.#decisionIntake.openIntake(...args); }
  getBriefing(...args: Parameters<BriefingAccess["getBriefing"]>): ReturnType<BriefingAccess["getBriefing"]> { return this.#briefingAccess.getBriefing(...args); }
  offer(...args: Parameters<DecisionOffers["offer"]>): ReturnType<DecisionOffers["offer"]> { return this.#decisionOffers.offer(...args); }
  respond(...args: Parameters<DecisionOffers["respond"]>): ReturnType<DecisionOffers["respond"]> { return this.#decisionOffers.respond(...args); }
  getOffers(...args: Parameters<DecisionOffers["getOffers"]>): ReturnType<DecisionOffers["getOffers"]> { return this.#decisionOffers.getOffers(...args); }
  registerScenarioEvent(...args: Parameters<DecisionOffers["registerScenarioEvent"]>): ReturnType<DecisionOffers["registerScenarioEvent"]> { return this.#decisionOffers.registerScenarioEvent(...args); }
  queryView(...args: Parameters<QueryWorld["queryView"]>): ReturnType<QueryWorld["queryView"]> { return this.#queryWorld.queryView(...args); }
  mapView(...args: Parameters<QueryWorld["mapView"]>): ReturnType<QueryWorld["mapView"]> { return this.#queryWorld.mapView(...args); }
  atlasTimeline(...args: Parameters<QueryWorld["atlasTimeline"]>): ReturnType<QueryWorld["atlasTimeline"]> { return this.#queryWorld.atlasTimeline(...args); }
  freightView(...args: Parameters<QueryTransport["freightView"]>): ReturnType<QueryTransport["freightView"]> { return this.#queryTransport.freightView(...args); }
  transportView(...args: Parameters<QueryTransport["transportView"]>): ReturnType<QueryTransport["transportView"]> { return this.#queryTransport.transportView(...args); }
  estimateTransport(...args: Parameters<QueryTransport["estimateTransport"]>): ReturnType<QueryTransport["estimateTransport"]> { return this.#queryTransport.estimateTransport(...args); }
  transportMap(...args: Parameters<QueryTransport["transportMap"]>): ReturnType<QueryTransport["transportMap"]> { return this.#queryTransport.transportMap(...args); }
  supplyMap(...args: Parameters<QueryTransport["supplyMap"]>): ReturnType<QueryTransport["supplyMap"]> { return this.#queryTransport.supplyMap(...args); }
  atlasView(...args: Parameters<QueryWorld["atlasView"]>): ReturnType<QueryWorld["atlasView"]> { return this.#queryWorld.atlasView(...args); }
  queryFormations(...args: Parameters<AdministrationMap["queryFormations"]>): ReturnType<AdministrationMap["queryFormations"]> { return this.#administrationMap.queryFormations(...args); }
  exportFormations(...args: Parameters<AdministrationMap["exportFormations"]>): ReturnType<AdministrationMap["exportFormations"]> { return this.#administrationMap.exportFormations(...args); }
  previewFormationChange(...args: Parameters<AdministrationMap["previewFormationChange"]>): ReturnType<AdministrationMap["previewFormationChange"]> { return this.#administrationMap.previewFormationChange(...args); }
  commitFormationChange(...args: Parameters<AdministrationMap["commitFormationChange"]>): ReturnType<AdministrationMap["commitFormationChange"]> { return this.#administrationMap.commitFormationChange(...args); }
  populationView(...args: Parameters<QueryWorld["populationView"]>): ReturnType<QueryWorld["populationView"]> { return this.#queryWorld.populationView(...args); }
  ledgerView(...args: Parameters<QueryEconomy["ledgerView"]>): ReturnType<QueryEconomy["ledgerView"]> { return this.#queryEconomy.ledgerView(...args); }
  countryEconomyView(...args: Parameters<QueryEconomy["countryEconomyView"]>): ReturnType<QueryEconomy["countryEconomyView"]> { return this.#queryEconomy.countryEconomyView(...args); }
  marketDetailView(...args: Parameters<QueryEconomy["marketDetailView"]>): ReturnType<QueryEconomy["marketDetailView"]> { return this.#queryEconomy.marketDetailView(...args); }
  capacityView(...args: Parameters<QueryEconomy["capacityView"]>): ReturnType<QueryEconomy["capacityView"]> { return this.#queryEconomy.capacityView(...args); }
  exportSeatArchive(...args: Parameters<HistorySeatArchive["exportSeatArchive"]>): ReturnType<HistorySeatArchive["exportSeatArchive"]> { return this.#historySeatArchive.exportSeatArchive(...args); }
  intakeReview(...args: Parameters<DecisionIntake["intakeReview"]>) { return this.#decisionIntake.intakeReview(...args); }
  withdrawSubmission(...args: Parameters<DecisionIntake['withdrawSubmission']>) { return this.#decisionIntake.withdrawSubmission(...args); }
  returnSubmission(...args: Parameters<DecisionIntake["returnSubmission"]>) { return this.#decisionIntake.returnSubmission(...args); }
  checkReferences(...args: Parameters<DecisionIntake['checkReferences']>) { return this.#decisionIntake.checkReferences(...args); }
  returnedSubmissions(...args: Parameters<DecisionIntake["returnedSubmissions"]>) { return this.#decisionIntake.returnedSubmissions(...args); }
  ownSubmission(...args: Parameters<DecisionIntake["ownSubmission"]>): ReturnType<DecisionIntake["ownSubmission"]> { return this.#decisionIntake.ownSubmission(...args); }
  submit(...args: Parameters<DecisionIntake["submit"]>): ReturnType<DecisionIntake["submit"]> { return this.#decisionIntake.submit(...args); }
  freeze(...args: Parameters<DecisionIntake["freeze"]>): ReturnType<DecisionIntake["freeze"]> { return this.#decisionIntake.freeze(...args); }
  recordSeatAttemptFailure(...args: Parameters<DecisionIntake["recordSeatAttemptFailure"]>): ReturnType<DecisionIntake["recordSeatAttemptFailure"]> { return this.#decisionIntake.recordSeatAttemptFailure(...args); }
  adjudicationInput(...args: Parameters<SettlementContext["adjudicationInput"]>): ReturnType<SettlementContext["adjudicationInput"]> { return this.#settlementContext.adjudicationInput(...args); }
  validateRulingCommand(...args: Parameters<SettlementContext["validateRulingCommand"]>): ReturnType<SettlementContext["validateRulingCommand"]> { return this.#settlementContext.validateRulingCommand(...args); }
  trialLedger(...args: Parameters<SettlementContext["trialLedger"]>): ReturnType<SettlementContext["trialLedger"]> { return this.#settlementContext.trialLedger(...args); }
  previewTurn(...args: Parameters<SettlementPreview["previewTurn"]>): ReturnType<SettlementPreview["previewTurn"]> { return this.#settlementPreview.previewTurn(...args); }
  commitTurn(...args: Parameters<SettlementCommit["commitTurn"]>): ReturnType<SettlementCommit["commitTurn"]> { return this.#settlementCommit.commitTurn(...args); }
  readArchivedNode(...args: Parameters<HistoryLedger["readArchivedNode"]>): ReturnType<HistoryLedger["readArchivedNode"]> { return this.#historyLedger.readArchivedNode(...args); }
  worksPayments(...args: Parameters<HistoryLedger["worksPayments"]>): ReturnType<HistoryLedger["worksPayments"]> { return this.#historyLedger.worksPayments(...args); }
  readSettlementJournal(...args: Parameters<HistoryLedger["readSettlementJournal"]>): ReturnType<HistoryLedger["readSettlementJournal"]> { return this.#historyLedger.readSettlementJournal(...args); }
  readReceipt(...args: Parameters<HistorySeatArchive["readReceipt"]>): ReturnType<HistorySeatArchive["readReceipt"]> { return this.#historySeatArchive.readReceipt(...args); }
  modelReceiptPage(...args: Parameters<HistorySeatArchive["modelReceiptPage"]>): ReturnType<HistorySeatArchive["modelReceiptPage"]> { return this.#historySeatArchive.modelReceiptPage(...args); }
  modelDocument(...args: Parameters<HistorySeatArchive["modelDocument"]>): ReturnType<HistorySeatArchive["modelDocument"]> { return this.#historySeatArchive.modelDocument(...args); }
  modelHistory(...args: Parameters<HistorySeatArchive["modelHistory"]>): ReturnType<HistorySeatArchive["modelHistory"]> { return this.#historySeatArchive.modelHistory(...args); }
  seatCarryItems(...args: Parameters<HistorySeatArchive["seatCarryItems"]>): ReturnType<HistorySeatArchive["seatCarryItems"]> { return this.#historySeatArchive.seatCarryItems(...args); }
  history(...args: Parameters<HistorySeatArchive["history"]>): ReturnType<HistorySeatArchive["history"]> { return this.#historySeatArchive.history(...args); }
  undoTurn(...args: Parameters<HistoryBranches["undoTurn"]>): ReturnType<HistoryBranches["undoTurn"]> { return this.#historyBranches.undoTurn(...args); }
  forkBranch(...args: Parameters<HistoryBranches["forkBranch"]>): ReturnType<HistoryBranches["forkBranch"]> { return this.#historyBranches.forkBranch(...args); }
  timeline(...args: Parameters<HistoryBranches["timeline"]>): ReturnType<HistoryBranches["timeline"]> { return this.#historyBranches.timeline(...args); }
  signHistory(...args: Parameters<HistoryBranches["signHistory"]>): ReturnType<HistoryBranches["signHistory"]> { return this.#historyBranches.signHistory(...args); }
  documents(...args: Parameters<HistoryBranches["documents"]>): ReturnType<HistoryBranches["documents"]> { return this.#historyBranches.documents(...args); }
  seatDocuments(...args: Parameters<HistoryBranches["seatDocuments"]>): ReturnType<HistoryBranches["seatDocuments"]> { return this.#historyBranches.seatDocuments(...args); }
  seatEvents(...args: Parameters<HistoryBranches["seatEvents"]>): ReturnType<HistoryBranches["seatEvents"]> { return this.#historyBranches.seatEvents(...args); }
  previewHistory(...args: Parameters<HistoryBranches["previewHistory"]>): ReturnType<HistoryBranches["previewHistory"]> { return this.#historyBranches.previewHistory(...args); }
  commitHistory(...args: Parameters<HistoryBranches["commitHistory"]>): ReturnType<HistoryBranches["commitHistory"]> { return this.#historyBranches.commitHistory(...args); }
  historyAt(...args: Parameters<HistoryBranches["historyAt"]>): ReturnType<HistoryBranches["historyAt"]> { return this.#historyBranches.historyAt(...args); }
  readHistory(...args: Parameters<HistoryBranches["readHistory"]>): ReturnType<HistoryBranches["readHistory"]> { return this.#historyBranches.readHistory(...args); }
  replay(...args: Parameters<HistoryBranches["replay"]>): ReturnType<HistoryBranches["replay"]> { return this.#historyBranches.replay(...args); }
  chronicle(...args: Parameters<HistoryBranches["chronicle"]>): ReturnType<HistoryBranches["chronicle"]> { return this.#historyBranches.chronicle(...args); }
  previewFailure(...args: Parameters<SettlementPreview["previewFailure"]>): ReturnType<SettlementPreview["previewFailure"]> { return this.#settlementPreview.previewFailure(...args); }
  saveNarrative(...args: Parameters<HistoryBranches["saveNarrative"]>): ReturnType<HistoryBranches["saveNarrative"]> { return this.#historyBranches.saveNarrative(...args); }
  readNarrative(...args: Parameters<HistoryBranches["readNarrative"]>): ReturnType<HistoryBranches["readNarrative"]> { return this.#historyBranches.readNarrative(...args); }
  openActivityRound(...args: Parameters<ActivityWorkspace["openActivityRound"]>) {
    return this.#activity.openActivityRound(...args);
  }
  seatActivityStatus(...args: Parameters<ActivityWorkspace["seatActivityStatus"]>) {
    return this.#activity.seatActivityStatus(...args);
  }
  submitActivity(...args: Parameters<ActivityWorkspace["submitActivity"]>) {
    return this.#activity.submitActivity(...args);
  }
  closeActivityRound(...args: Parameters<ActivityWorkspace["closeActivityRound"]>) {
    return this.#activity.closeActivityRound(...args);
  }
  listActivityRounds(...args: Parameters<ActivityWorkspace["listActivityRounds"]>) {
    return this.#activity.listActivityRounds(...args);
  }
  seatActivityFeed(...args: Parameters<ActivityWorkspace["seatActivityFeed"]>) {
    return this.#activity.seatActivityFeed(...args);
  }
  #waitWithTrigger<T>(
    authorize: () => void,
    options: Parameters<WaitTriggers["wait"]>[1],
    evaluate: (startedAt: number, timeoutMs: number) => { readonly result: T } | { readonly deadlineMs: number | null },
  ): Promise<T> {
    return this.#triggers.wait(() => this.#store.transaction(authorize), options, evaluate);
  }
  startHostRun(...args: Parameters<SessionHost["startHostRun"]>): ReturnType<SessionHost["startHostRun"]> { return this.#sessionHost.startHostRun(...args); }
  hostInboxState(...args: Parameters<SessionHost["hostInboxState"]>): ReturnType<SessionHost["hostInboxState"]> { return this.#sessionHost.hostInboxState(...args); }
  waitForHostEvents(...args: Parameters<SessionHost["waitForHostEvents"]>): ReturnType<SessionHost["waitForHostEvents"]> { return this.#sessionHost.waitForHostEvents(...args); }
  waitForSeatLetters(...args: Parameters<SessionRoundWait["waitForSeatLetters"]>): ReturnType<SessionRoundWait["waitForSeatLetters"]> { return this.#sessionRoundWait.waitForSeatLetters(...args); }
  waitForOwnLetters(...args: Parameters<SessionRoundWait["waitForOwnLetters"]>): ReturnType<SessionRoundWait["waitForOwnLetters"]> { return this.#sessionRoundWait.waitForOwnLetters(...args); }
  waitForRound(...args: Parameters<SessionRoundWait["waitForRound"]>): ReturnType<SessionRoundWait["waitForRound"]> { return this.#sessionRoundWait.waitForRound(...args); }
  waitForActivityRound(...args: Parameters<SessionRoundWait["waitForActivityRound"]>): ReturnType<SessionRoundWait["waitForActivityRound"]> { return this.#sessionRoundWait.waitForActivityRound(...args); }
}
