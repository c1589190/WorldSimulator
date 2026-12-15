import { idPattern, uniqueIds } from "./input-validation.js";
import { canonicalizeJson, type Id } from "@worldsim/core";
import type {
  CampaignSettings,
  TimelineNode,
  PoliticalIdentity,
  SeatMessage,
  SeatQuestionInput,
  ActivityBriefing,
  ActivityDigestPayload,
  ActivityFeedEntry,
  ActivityPublicOverview,
  ActivityRoundClosedResult,
  ActivityRoundSummary,
  ActivitySeatStatusResult,
  ActivitySubmission,
} from "./contracts.js";
import { regionalNotice } from "./regions.js";
import { AdjudicationDocket } from "./adjudication-docket.js";
import { RuntimeError } from "./visibility.js";
import { CampaignStore, digest, newToken, type Row } from "./store.js";
import {
  Communications,
  audience as bindingAudience,
  type Audience,
  type DraftVersion,
} from "./communications.js";
import { actorFromSeat, politicalSeats, type PoliticalSeat } from "./government-seats.js";
import { officeNotices, checkOfficeItem } from "./office-work.js";

import { json, clone } from "./runtime-json.js";
interface ActivityContext {
  store: CampaignStore;
  communication: Communications;
  docket: AdjudicationDocket;
  host(token: string): void;
  now(): string;
  notifyWaiters(): void;
  currentMessages(target: Audience): SeatMessage[];
  mustHead(branch: Id): TimelineNode;
  liveBinding(row: Row): boolean;
  economicWindow(
    node: TimelineNode,
    settings?: CampaignSettings,
  ): { start: string; end: string; version?: string | undefined };
  pendingCases(branch: Id, seat: Id, nodeHash: string): Pick<ActivityBriefing, "pending_cases">;
  politicalIdentity(seat: PoliticalSeat): PoliticalIdentity;
  politicalWindow(branch: Id): unknown;
  regionalCycle(branch: Id, head: TimelineNode): ReturnType<CampaignStore["currentRegion"]>;
  withSeat<T>(token: string, read: (binding: Row) => T): T;
}

export class ActivityWorkspace {
  constructor(private readonly context: ActivityContext) {}

  #seatCountryAndKind(
    node: TimelineNode,
    seatId: Id,
  ): {
    readonly country: Id | null;
    readonly seat_kind: ActivityBriefing["seat_kind"];
  } {
    const political = politicalSeats(node).find((item) => item.seat.seat_id === seatId);
    if (political) return { country: political.country, seat_kind: "executive" };
    const actor = actorFromSeat(node, seatId);
    if (actor) {
      const jurCountry = node.snapshot.politics?.jurisdictions[actor.jurisdiction]?.country;
      const inferred = jurCountry ?? (actor.id.includes("/") ? actor.id.split("/")[0] : actor.jurisdiction);
      return { country: inferred || null, seat_kind: "political_actor" };
    }
    const config = this.context.store.settings(node.branch).seats.find((item) => item.seat_id === seatId);
    const firstActorId = config?.actor_ids[0];
    const actorCountry = firstActorId ? node.snapshot.actors[firstActorId]?.country_id : undefined;
    return { country: actorCountry ?? null, seat_kind: "seat" };
  }

  #activityFeedFor(
    branch: Id,
    headHash: string,
    seatId: Id,
    limit = 40,
  ): { readonly publicStatements: ActivityFeedEntry[]; readonly directMessages: ActivityFeedEntry[] } {
    const withdrawn = new Set(
      this.context.store
        .rows("SELECT node_hash FROM withdrawals WHERE branch=?", branch)
        .map((row) => String(row.node_hash)),
    );
    if (this.context.docket.config(branch)) {
      // A private submission is not a publication. Consult this participant's actual mail, including corrections.
      const binding = this.context.communication.binding(branch, seatId);
      const delivered = binding
        ? this.context
            .currentMessages(bindingAudience(binding))
            .reverse()
            .flatMap((message) => {
              const data = message.payload.activity_digest;
              return data &&
                !withdrawn.has(message.base_node_hash) &&
                this.context.store.hasAncestor(headHash, message.base_node_hash)
                ? [data]
                : [];
            })
        : [];
      return {
        publicStatements: delivered.flatMap((data) => data.public_statements).slice(0, limit),
        directMessages: delivered.flatMap((data) => data.direct_messages).slice(0, limit),
      };
    }
    const rounds = this.context.store.rows(
      `SELECT activity_round_id, branch, base_hash, turn, sim_date
       FROM activity_rounds WHERE state='closed' ORDER BY created_at DESC, rowid DESC`,
    );
    const publicStatements: ActivityFeedEntry[] = [];
    const directMessages: ActivityFeedEntry[] = [];
    for (const roundRow of rounds) {
      const roundBranch = String(roundRow.branch);
      const baseHash = String(roundRow.base_hash);
      if (withdrawn.has(baseHash)) continue;
      if (!this.context.store.hasAncestor(headHash, baseHash)) continue;
      if (roundBranch !== branch && (baseHash === headHash || this.context.docket.config(roundBranch))) continue;

      const roundId = String(roundRow.activity_round_id);
      const turn = Number(roundRow.turn);
      const simDate = String(roundRow.sim_date);
      const node = this.context.store.lookupNode(baseHash);
      const subs = this.context.store.rows(
        "SELECT seat, submission_json, submitted_at FROM activity_submissions WHERE activity_round_id=? ORDER BY seat",
        roundId,
      );
      for (const subRow of subs) {
        const sub = json<ActivitySubmission>(subRow, "submission_json");
        const sender = sub.seat_id;
        const country = node ? this.#seatCountryAndKind(node, sender).country : null;
        const submittedAt = String(subRow.submitted_at);
        for (const item of sub.items) {
          const entry: ActivityFeedEntry = {
            activity_round_id: roundId,
            turn,
            sim_date: simDate,
            seat_id: sender,
            country,
            item,
            submitted_at: submittedAt,
          };
          if (item.visibility === "public" && publicStatements.length < limit) {
            publicStatements.push(entry);
          } else if (
            item.visibility === "direct" &&
            item.target_seat_id === seatId &&
            directMessages.length < limit
          ) {
            directMessages.push(entry);
          }
        }
      }
      if (publicStatements.length >= limit && directMessages.length >= limit) break;
    }
    return { publicStatements, directMessages };
  }

  #buildActivityBriefing(
    head: TimelineNode,
    branch: Id,
    activityRoundId: Id,
    deadline: string,
    seatId: Id,
  ): ActivityBriefing {
    const { country, seat_kind } = this.#seatCountryAndKind({ ...head, branch }, seatId);
    const settings = this.context.store.settings();
    const window = this.context.economicWindow(head, settings);
    const world = head.snapshot;
    const allowedCountries = new Set(
      country
        ? [country]
        : (
            this.context.store.settings(branch).scopes.find((scope) => scope.seat_id === seatId)
              ?.owned_actor_ids ?? []
          ).flatMap((id) => {
            const actor = world.actors[id];
            return actor ? [actor.country_id] : [];
          }),
    );
    const markets = Object.values(world.market_zones)
      .filter((zone) => allowedCountries.has(zone.country_id))
      .map((zone) => ({
        id: zone.id,
        name: zone.name,
        currency: zone.decree?.unit_of_account ?? zone.currency,
        prices: { ...zone.prices },
      }));
    const latestFiscal = country
      ? (world.fiscal_reports ?? []).filter((row) => row.country_id === country).at(-1)
      : undefined;
    const jurisdictions = new Set(
      Object.values(world.politics?.jurisdictions ?? {})
        .filter((j) => allowedCountries.has(j.country))
        .map((j) => j.id),
    );
    const activeMatters = Object.values(world.politics?.matters ?? {})
      .filter(
        (m) =>
          m.phase !== "enacted" &&
          m.phase !== "rejected" &&
          (jurisdictions.has(m.jurisdiction) || allowedCountries.has(m.jurisdiction)),
      )
      .map((m) => ({
        id: m.id,
        title: m.title,
        kind: m.kind,
        phase: m.phase,
        deadline: m.deadline,
      }));
    const feed = this.#activityFeedFor(branch, head.node_hash, seatId, 30);
    const publicOverview: ActivityPublicOverview = {
      country,
      markets,
      institutions: country
        ? Object.values(world.government?.countries[country]?.nodes ?? {})
            .filter(
              (node) =>
                node.kind === "institution" && !node.retired && node.lawful && node.evidence.status === "verified",
            )
            .map(({ id, name, kind }) => ({ id, name, kind }))
        : [],
      public_services: Object.values(world.waterborne?.voyages ?? {})
        .filter((voyage) => voyage.public_service && ["candidate", "committed"].includes(voyage.stage))
        .map((voyage) => ({
          corridor_id: voyage.link_id,
          departure_date: new Date(voyage.departure_day * 86_400_000).toISOString().slice(0, 10),
        })),
      ...(latestFiscal
        ? {
            macro: {
              month: Number(latestFiscal.month ?? 0),
              currency: typeof latestFiscal.currency === "string" ? latestFiscal.currency : null,
              unemployment_rate: Number(latestFiscal.unemployment_rate ?? 0),
              avg_l1_satisfaction: Number(latestFiscal.avg_l1_satisfaction ?? 0),
              ...(latestFiscal.avg_l2_satisfaction !== undefined
                ? { avg_l2_satisfaction: Number(latestFiscal.avg_l2_satisfaction) }
                : {}),
              ...(latestFiscal.avg_public_satisfaction !== undefined
                ? { avg_public_satisfaction: Number(latestFiscal.avg_public_satisfaction) }
                : {}),
              ...(latestFiscal.avg_unrest !== undefined ? { avg_unrest: Number(latestFiscal.avg_unrest) } : {}),
              avg_price_index: Number(latestFiscal.avg_price_index ?? 0),
              tax_total: Number(latestFiscal.tax_total ?? 0),
              spend_total: Number(latestFiscal.spend_total ?? 0),
              fiscal_balance: Number(latestFiscal.fiscal_balance ?? 0),
              sovereign_debt_outstanding: Number(latestFiscal.sovereign_debt_outstanding ?? 0),
              suspended_banks: Number(latestFiscal.suspended_banks ?? 0),
            },
          }
        : {}),
      active_matters: activeMatters,
      recent_public_activities: feed.publicStatements,
      direct_messages: feed.directMessages,
    };
    const local = regionalNotice(this.context.store.currentRegion(branch, head.node_hash), seatId);
    const office_work = officeNotices({ ...head, branch }, window.start, seatId);
    const speaker = politicalSeats({ ...head, branch }).find((p) => p.seat.seat_id === seatId);
    return {
      ...(speaker && { political_identity: this.context.politicalIdentity(speaker) }),
      ...(local.length && { regional_tasks: local }),
      ...(office_work.length && { office_work }),
      activity_round_id: activityRoundId,
      branch,
      base_node_hash: head.node_hash,
      turn: world.tick + 1,
      sim_date: head.sim_date,
      ...(settings.months_per_turn === undefined && !window.version ? {} : { settlement_date: window.end }),
      deadline,
      seat_id: seatId,
      seat_kind,
      country,
      ...this.context.pendingCases(branch, seatId, head.node_hash),
      public_overview: publicOverview,
    };
  }

  #ensurePreActivityInvitationsDelivered(branch: Id, seatId: Id, participant: Id): void {
    const pending = this.context.store.rows(
      `SELECT draft_id, version, digest, state FROM delivery_drafts
       WHERE branch=? AND seat=? AND participant=? AND kind IN ('invitation','handover') AND state IN ('draft','approved')
       ORDER BY version`,
      branch,
      seatId,
      participant,
    );
    for (const row of pending) {
      const ref: DraftVersion = {
        draft_id: String(row.draft_id),
        version: Number(row.version),
        digest: String(row.digest),
      };
      if (row.state === "draft") this.context.communication.approve(ref);
      this.context.communication.deliver(ref);
    }
  }

  activityRoundSummary(row: Row): ActivityRoundSummary {
    const roundId = String(row.activity_round_id);
    const subRows = this.context.store.rows(
      "SELECT seat, submission_json FROM activity_submissions WHERE activity_round_id=? ORDER BY seat",
      roundId,
    );
    const submittedSeats = subRows.map((item) => String(item.seat));
    let activeSeats = 0;
    let quietSeats = 0;
    let publicStatements = 0;
    let directMessages = 0;
    let gmInitiatives = 0;
    for (const subRow of subRows) {
      const sub = json<ActivitySubmission>(subRow, "submission_json");
      if (sub.activity_status === "quiet") quietSeats += 1;
      else activeSeats += 1;
      for (const item of sub.items) {
        if (item.visibility === "public") publicStatements += 1;
        else if (item.visibility === "direct") directMessages += 1;
        if (
          item.kind !== "internal_prep" &&
          item.kind !== "office_work" &&
          (item.visibility === "gm_only" || item.kind === "policy_initiative" || item.kind === "local_petition")
        ) {
          gmInitiatives += 1;
        }
      }
    }
    return {
      activity_round_id: roundId,
      branch: String(row.branch),
      base_node_hash: String(row.base_hash),
      turn: Number(row.turn),
      sim_date: String(row.sim_date),
      deadline: String(row.deadline),
      state: row.state === "closed" ? "closed" : "open",
      seats: json<Id[]>(row, "seats_json"),
      submitted_seats: submittedSeats,
      stats: {
        active_seats: activeSeats,
        quiet_seats: quietSeats,
        public_statements: publicStatements,
        direct_messages: directMessages,
        gm_initiatives: gmInitiatives,
      },
    };
  }

  openActivityRound(
    host: string,
    branch: Id,
    options: {
      readonly deadline: string;
      readonly seat_ids?: readonly Id[] | undefined;
      readonly include_political_actors?: boolean | undefined;
      readonly notes?: Record<Id, string> | undefined;
      readonly auto_deliver?: boolean | undefined;
    },
  ): ActivityRoundSummary {
    const summary = this.context.store.transaction(() => {
      this.context.host(host);
      const head = this.context.mustHead(branch);
      const participants = this.context.docket.participants(branch);
      const existingOpen = this.context.store.row(
        "SELECT 1 AS present FROM activity_rounds WHERE branch=? AND state='open'",
        branch,
      );
      if (existingOpen || this.context.politicalWindow(branch)) throw new RuntimeError("ERR_WORKFLOW");

      const parsed = new Date(options.deadline);
      if (!Number.isFinite(parsed.valueOf()) || !/Z$/u.test(options.deadline))
        throw new RuntimeError("ERR_INVALID_INPUT");
      const deadline = parsed.toISOString();
      if (deadline <= this.context.now()) throw new RuntimeError("ERR_WORKFLOW");

      const includePolitical = options.include_political_actors ?? true;
      const autoDeliver = options.auto_deliver ?? true;
      const allocation = this.context.regionalCycle(branch, head);
      const configuredSeats = this.context.store
        .settings(branch)
        .seats.filter((seat) => seat.tier === 2 || allocation?.active.includes(seat.seat_id));
      let selected: Id[];
      if (options.seat_ids !== undefined) {
        uniqueIds(options.seat_ids);
        const allowedSet = new Set(configuredSeats.map((s) => s.seat_id));
        if (!options.seat_ids.every((id) => allowedSet.has(id))) throw new RuntimeError("ERR_SCOPE");
        selected = [...options.seat_ids];
      } else {
        selected = configuredSeats
          .filter((seat) => {
            if (!includePolitical && actorFromSeat(head, seat.seat_id)) return false;
            const binding = this.context.communication.binding(branch, seat.seat_id);
            return Boolean(binding && this.context.liveBinding(binding));
          })
          .map((seat) => seat.seat_id);
      }
      if (participants) {
        if (options.seat_ids && digest([...participants].sort()) !== digest([...selected].sort()))
          throw new RuntimeError("ERR_SCOPE");
        selected = participants;
      }
      if (selected.length === 0 || allocation?.active.some((id) => !selected.includes(id)))
        throw new RuntimeError("ERR_SCOPE");

      if (options.notes && (autoDeliver || Object.keys(options.notes).some((id) => !selected.includes(id)))) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const boundList: Row[] = [];
      for (const seatId of selected) {
        const binding = this.context.communication.binding(branch, seatId);
        if (!binding || !this.context.liveBinding(binding)) throw new RuntimeError("ERR_WORKFLOW");
        boundList.push(binding);
      }

      const activityRoundId = digest(["activity", branch, head.node_hash, this.context.now(), newToken()]);
      const createdAt = this.context.now();
      this.context.store.run(
        "INSERT INTO activity_rounds VALUES(?,?,?,?,?,?,?,?,?,NULL)",
        activityRoundId,
        branch,
        head.node_hash,
        head.snapshot.tick + 1,
        head.sim_date,
        deadline,
        "open",
        canonicalizeJson(selected),
        createdAt,
      );

      for (const binding of boundList) {
        const target = bindingAudience(binding);
        const briefing = this.#buildActivityBriefing(head, branch, activityRoundId, deadline, target.seat);
        const draft = this.context.communication.add({
          ...target,
          kind: "activity",
          base: head.node_hash,
          round: activityRoundId,
          payload: {
            activity: briefing,
            ...(options.notes?.[target.seat] ? { note: options.notes[target.seat] } : {}),
          },
        });
        if (autoDeliver) {
          this.#ensurePreActivityInvitationsDelivered(branch, target.seat, target.participant);
          const ref: DraftVersion = { draft_id: draft.draft_id, version: draft.version, digest: draft.digest };
          this.context.communication.approve(ref);
          this.context.communication.deliver(ref);
        }
      }

      const created = this.context.store.row(
        "SELECT * FROM activity_rounds WHERE activity_round_id=?",
        activityRoundId,
      )!;
      return this.activityRoundSummary(created);
    });
    this.context.notifyWaiters();
    return summary;
  }

  seatActivityStatus(token: string, branch: Id): ActivitySeatStatusResult {
    return this.context.withSeat(token, (binding) => this.activityStatus(binding, branch));
  }

  activityStatus(binding: Row, branch: Id): ActivitySeatStatusResult {
    if (String(binding.branch) !== branch) throw new RuntimeError("ERR_SCOPE");
    const head = this.context.mustHead(branch);
    const row = this.context.store.row(
      "SELECT * FROM activity_rounds WHERE branch=? AND state='open' AND base_hash=?",
      branch,
      head.node_hash,
    );
    if (!row) return { round: null, briefing: null, submitted: false };

    const round = this.activityRoundSummary(row);
    const seatId = String(binding.seat);
    if (!round.seats.includes(seatId)) return { round: null, briefing: null, submitted: false };

    const target = bindingAudience(binding);
    const message = this.context
      .currentMessages(target)
      .reverse()
      .find(
        (entry) =>
          entry.kind === "activity" &&
          entry.round_id === round.activity_round_id &&
          entry.payload.activity?.seat_id === seatId,
      );
    const submitted = Boolean(
      this.context.store.row(
        "SELECT 1 AS present FROM activity_submissions WHERE activity_round_id=? AND seat=?",
        round.activity_round_id,
        seatId,
      ),
    );
    if (this.context.docket.config(branch)) {
      if (!message?.payload.activity) return { round: null, briefing: null, submitted: false };
      const { stats: _stats, ...own } = round;
      return {
        round: { ...own, seats: [seatId], submitted_seats: submitted ? [seatId] : [] },
        briefing: { ...message.payload.activity, deadline: round.deadline },
        submitted,
      };
    }
    return {
      round,
      briefing: message?.payload.activity ? { ...message.payload.activity, deadline: round.deadline } : null,
      submitted,
    };
  }

  submitActivity(token: string, submission: ActivitySubmission): { readonly content_hash: string } {
    const result = this.context.withSeat(token, (binding) => {
      const seatId = String(binding.seat);
      const branch = String(binding.branch);
      if (seatId !== submission.seat_id || branch !== submission.branch) throw new RuntimeError("ERR_SCOPE");
      if (!idPattern.test(submission.activity_round_id) || !idPattern.test(submission.submission_id)) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      if (!["active", "quiet"].includes(submission.activity_status) || !Array.isArray(submission.items)) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      if (
        (submission.activity_status === "quiet") !== (submission.items.length === 0) ||
        submission.items.length > 12
      ) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      const seenItemIds = new Set<string>();
      for (const item of submission.items) {
        if (!idPattern.test(item.item_id) || seenItemIds.has(item.item_id))
          throw new RuntimeError("ERR_INVALID_INPUT");
        seenItemIds.add(item.item_id);
        if (!item.title.trim() || !item.detail.trim()) throw new RuntimeError("ERR_INVALID_INPUT");
        if (
          ![
            "public_statement",
            "policy_initiative",
            "coalition_outreach",
            "local_petition",
            "diplomatic_note",
            "internal_prep",
            "office_work",
          ].includes(item.kind)
        ) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
        if (!["public", "direct", "gm_only"].includes(item.visibility))
          throw new RuntimeError("ERR_INVALID_INPUT");
        if (item.visibility === "direct" && (!item.target_seat_id || !idPattern.test(item.target_seat_id))) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
      }

      const head = this.context.mustHead(branch);
      const row = this.context.store.row(
        "SELECT * FROM activity_rounds WHERE activity_round_id=? AND branch=? AND state='open'",
        submission.activity_round_id,
        branch,
      );
      if (
        !row ||
        String(row.base_hash) !== submission.base_node_hash ||
        head.node_hash !== String(row.base_hash) ||
        Number(row.turn) !== submission.turn
      ) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const round = this.activityRoundSummary(row);
      if (
        !round.seats.includes(seatId) ||
        (this.context.docket.config(branch) && !this.activityStatus(binding, branch).briefing)
      ) {
        throw new RuntimeError("ERR_SCOPE");
      }
      if (this.context.now() >= String(row.deadline)) throw new RuntimeError("ERR_FROZEN");

      const work = submission.items.filter((i) => i.kind === "office_work" || i.office_work !== undefined);
      if (work.length) {
        const delivered = this.activityStatus(binding, branch).briefing?.office_work ?? [];
        const current = officeNotices({ ...head, branch }, this.context.economicWindow(head).start, seatId);
        const tasks = new Set<string>();
        for (const item of work) {
          const { notice } = checkOfficeItem(item, delivered);
          const id = digest(notice);
          if (tasks.has(id) || !current.some((n) => digest(n) === id))
            throw new RuntimeError("ERR_SCOPE", "同一待办不得重复或越权办理");
          tasks.add(id);
        }
      }
      const contentHash = digest(clone(submission));
      const target = bindingAudience(binding);
      const existing = this.context.store.row(
        "SELECT content_hash, participant FROM activity_submissions WHERE activity_round_id=? AND seat=?",
        submission.activity_round_id,
        seatId,
      );
      if (existing) {
        if (existing.participant === target.participant && existing.content_hash === contentHash) {
          return { content_hash: contentHash };
        }
        throw new RuntimeError("ERR_WORKFLOW");
      }

      this.context.docket.recordUses(
        { ...head, branch },
        seatId,
        "activity",
        submission.activity_round_id,
        submission.model_source,
      );
      this.context.store.run(
        "INSERT INTO activity_submissions VALUES(?,?,?,?,?,?,?)",
        submission.activity_round_id,
        seatId,
        target.participant,
        submission.submission_id,
        canonicalizeJson(submission),
        contentHash,
        this.context.now(),
      );
      // 保留交单原文。只有主持可见的动议进入问答提示，私人信件不作自动转询。
      if (this.context.docket.config(branch))
        for (const item of submission.items) {
          if (
            !["policy_initiative", "local_petition"].includes(item.kind) ||
            item.visibility === "direct" ||
            !/(?:请|需|请求|要求|提请|希望|恳请|待).{0,18}(?:核实|核对|查明|调查|调阅|复查|回告|访谈|转询|求证|确认|查证)|(?:主持|GM).{0,10}(?:问询|答复)/iu.test(
              item.detail,
            )
          )
            continue;
          const request_id = digest(["initiative", submission.activity_round_id, item.item_id]);
          const id = "gm-question/" + digest([branch, seatId, target.participant, request_id]);
          const question: SeatQuestionInput = {
            phase_id: submission.activity_round_id,
            request_id,
            category: "inquiry",
            text: ("动议求证 · " + item.item_id + " · " + item.title + "\n" + item.detail).slice(0, 8000),
          };
          this.context.store.ensureGmQuestionArrivals();
          this.context.store.run(
            "INSERT INTO gm_questions VALUES(?,?,?,?,?,?,?,?,?)",
            id,
            branch,
            question.phase_id,
            "activity",
            seatId,
            target.participant,
            head.node_hash,
            canonicalizeJson(question),
            this.context.now(),
          );
          this.context.store.run("INSERT INTO gm_question_arrivals(question_id) VALUES(?)", id);
        }
      return { content_hash: contentHash };
    });
    this.context.notifyWaiters();
    return result;
  }

  closeActivityRound(
    host: string,
    branch: Id,
    options: { readonly activity_round_id?: Id | undefined; readonly relay_to_inboxes?: boolean | undefined } = {},
  ): ActivityRoundClosedResult {
    const result = this.context.store.transaction(() => {
      this.context.host(host);
      const head = this.context.mustHead(branch);
      const row = options.activity_round_id
        ? this.context.store.row(
            "SELECT * FROM activity_rounds WHERE activity_round_id=? AND branch=?",
            options.activity_round_id,
            branch,
          )
        : this.context.store.row("SELECT * FROM activity_rounds WHERE branch=? AND state='open'", branch);
      if (!row || row.state !== "open") throw new RuntimeError("ERR_WORKFLOW");

      const activityRoundId = String(row.activity_round_id);
      const closedAt = this.context.now();
      this.context.store.run(
        "UPDATE activity_rounds SET state='closed', closed_at=? WHERE activity_round_id=?",
        closedAt,
        activityRoundId,
      );

      const subRows = this.context.store.rows(
        "SELECT seat, submission_json, content_hash, submitted_at FROM activity_submissions WHERE activity_round_id=? ORDER BY seat",
        activityRoundId,
      );
      const node = this.context.store.lookupNode(String(row.base_hash)) ?? head;
      const strict = !!this.context.docket.config(branch);
      const submissions: {
        readonly seat_id: Id;
        readonly content_hash: string;
        readonly submission: ActivitySubmission;
      }[] = [];
      const publicStatements: ActivityFeedEntry[] = [];
      const directMessages: ActivityFeedEntry[] = [];
      const gmInitiatives: ActivityFeedEntry[] = [];

      for (const subRow of subRows) {
        const submission = json<ActivitySubmission>(subRow, "submission_json");
        if (strict) this.context.docket.collectActivity(submission, String(subRow.content_hash));
        submissions.push({
          seat_id: String(subRow.seat),
          content_hash: String(subRow.content_hash),
          submission,
        });
        const country = this.#seatCountryAndKind(node, submission.seat_id).country;
        const submittedAt = String(subRow.submitted_at);
        for (const item of submission.items) {
          const entry: ActivityFeedEntry = {
            activity_round_id: activityRoundId,
            turn: Number(row.turn),
            sim_date: String(row.sim_date),
            seat_id: submission.seat_id,
            country,
            item,
            submitted_at: submittedAt,
          };
          if (item.visibility === "public") publicStatements.push(entry);
          else if (item.visibility === "direct") directMessages.push(entry);
          if (
            item.kind !== "internal_prep" &&
            item.kind !== "office_work" &&
            (item.visibility === "gm_only" || item.kind === "policy_initiative" || item.kind === "local_petition")
          ) {
            gmInitiatives.push(entry);
          }
        }
      }

      let relayedMessages = 0;
      const relayToInboxes = options.relay_to_inboxes ?? true;
      if (
        relayToInboxes &&
        (publicStatements.length > 0 || directMessages.length > 0 || gmInitiatives.length > 0)
      ) {
        const allBindings = this.context.store.rows(
          "SELECT seat FROM seat_operator_bindings WHERE branch=? ORDER BY seat",
          branch,
        );
        for (const rowBinding of allBindings) {
          const b = this.context.communication.binding(branch, String(rowBinding.seat));
          if (!b || !this.context.liveBinding(b)) continue;
          const target = bindingAudience(b);
          const seatMeta = this.#seatCountryAndKind(node, target.seat);
          const seatCountry = seatMeta.country;
          const seatDirect = directMessages.filter((e) => e.item.target_seat_id === target.seat);
          const relevantPublic = publicStatements.filter(
            (e) =>
              e.seat_id !== target.seat &&
              (e.country === seatCountry ||
                e.item.kind === "public_statement" ||
                e.item.kind === "diplomatic_note"),
          );
          const domesticInitiatives =
            seatMeta.seat_kind !== "political_actor"
              ? gmInitiatives.filter(
                  (e) =>
                    e.seat_id !== target.seat &&
                    seatCountry !== null &&
                    e.country === seatCountry &&
                    (!strict || e.item.visibility === "public"),
                )
              : [];
          if (seatDirect.length === 0 && relevantPublic.length === 0 && domesticInitiatives.length === 0) continue;

          const digestPayload: ActivityDigestPayload = {
            activity_round_id: activityRoundId,
            turn: Number(row.turn),
            sim_date: String(row.sim_date),
            public_statements: relevantPublic,
            direct_messages: seatDirect,
            ...(domesticInitiatives.length > 0 ? { domestic_initiatives: domesticInitiatives } : {}),
          };
          this.#ensurePreActivityInvitationsDelivered(branch, target.seat, target.participant);
          const draft = this.context.communication.add({
            ...target,
            kind: "activity",
            base: head.node_hash,
            payload: {
              note: `T${Number(row.turn)} (${String(row.sim_date)}) 常规活动轮汇总`,
              activity_digest: digestPayload,
            },
          });
          const ref: DraftVersion = { draft_id: draft.draft_id, version: draft.version, digest: draft.digest };
          this.context.communication.approve(ref);
          this.context.communication.deliver(ref);
          relayedMessages += 1;
        }
      }

      const closedRow = this.context.store.row(
        "SELECT * FROM activity_rounds WHERE activity_round_id=?",
        activityRoundId,
      )!;
      return {
        round: this.activityRoundSummary(closedRow),
        submissions,
        public_statements: publicStatements,
        direct_messages: directMessages,
        gm_initiatives: gmInitiatives,
        relayed_messages: relayedMessages,
      };
    });
    this.context.notifyWaiters();
    return result;
  }

  listActivityRounds(host: string, branch: Id): readonly ActivityRoundSummary[] {
    return this.context.store.transaction(() => {
      this.context.host(host);
      this.context.mustHead(branch);
      return this.context.store
        .rows("SELECT * FROM activity_rounds WHERE branch=? ORDER BY rowid DESC", branch)
        .map((row) => this.activityRoundSummary(row));
    });
  }

  seatActivityFeed(
    token: string,
    branch: Id,
    limit = 40,
  ): {
    readonly public_statements: readonly ActivityFeedEntry[];
    readonly direct_messages: readonly ActivityFeedEntry[];
  } {
    return this.context.withSeat(token, (binding) => {
      if (String(binding.branch) !== branch) throw new RuntimeError("ERR_SCOPE");
      const head = this.context.mustHead(branch);
      const { publicStatements, directMessages } = this.#activityFeedFor(
        branch,
        head.node_hash,
        String(binding.seat),
        limit,
      );
      return { public_statements: publicStatements, direct_messages: directMessages };
    });
  }
}
