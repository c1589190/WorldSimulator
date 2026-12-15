import { activeAppointment, personnelHistory, politicalCaseStatus, staffingReport, type CanonicalWorldSnapshot, type Id } from "@worldsim/core";
import { supportAccounts, supportShortfalls } from "../support-briefing.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { directiveHostView, organizationalBriefing } from "../directive-round.js";
import type { DirectiveQuery } from "../directive-schema.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience, matchesBinding } from "../communications.js";
import { actorFromSeat, actorSeatId, politicalSeats, representedGrants } from "../government-seats.js";
import { GovernmentWorkspace, type GovernmentPosition } from "../government-workspace.js";
import { agendaFor } from "../political-workspace.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { HistoryLedger } from "../history/ledger.js";
import type { SettlementContext } from "../settlement/context.js";
import type { CommunicationDelivery } from "../communication/delivery.js";
import type { HistoryHandover } from "../history/handover.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly government: GovernmentWorkspace;
  readonly docket: AdjudicationDocket;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead" | "credentialRole" | "branchBinding" | "liveBinding">;
  readonly settlementSources: Pick<SettlementSources, "plan" | "decodePreparation">;
  readonly briefingMessages: Pick<BriefingMessages, "notice" | "effectivePayloads" | "currentMessages">;
  readonly historyLedger: Pick<HistoryLedger, "readAncestor">;
  readonly settlementContext: Pick<SettlementContext, "briefings">;
  readonly communicationDelivery: Pick<CommunicationDelivery, "inboxAudience">;
  readonly historyHandover: Pick<HistoryHandover, "operations">;
}

export class QueryGovernment {
  constructor(private readonly deps: Dependencies) {}

  /** 主持核对当前分支。旧档的原始席号只用于提示仍需登记的代表。 */
  querySeatIdentities(host: string, branch: Id) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const head = this.deps.identityAccess.mustHead(branch);
      const settings = this.deps.store.settings(head);
      const strict = settings.identity_policy === "person";
      const seats = politicalSeats(head, strict).map(item => {
        const government = head.snapshot.government!.countries[item.country]!;
        const term = government.appointments[item.appointment]!;
        const seat = item.seat;
        const binding = this.deps.communication.binding(branch, seat.seat_id);
        const operator = binding && matchesBinding(binding, item, strict)
          ? { id: String(binding.operator_id), type: String(binding.operator_type) } : null;
        const actor = actorFromSeat(head, seat.seat_id);
        return {
          seat_id: seat.seat_id, mode:item.mode, country: item.country, office: item.office, title: government.nodes[item.office]!.name,
          person: item.person, name: government.people[item.person]!.name, appointment: term.id, kind: term.kind,
          from: term.from, until: term.until ?? null, powers: term.powers ?? [], representation: item.representation ?? null,
          read_actor_ids: item.scope.owned_actor_ids, query_views: item.scope.allowed_query_views, actor_ids: seat.actor_ids,
          mandate_ids: seat.mandate_ids, mandates: seat.mandate_ids.map(id => {
            const { principal_id, agent_id, action, target_ref } = head.snapshot.mandates[id]!;
            return { id, principal_id, agent_id, action, target_ref };
          }),
          political_grant_ids: actor ? representedGrants(head, actor.id).map(grant => grant.id) : [],
          operator,
        };
      }).sort((a, b) => a.seat_id.localeCompare(b.seat_id));
      const missing = new Set(this.deps.store.settings().seats.filter(seat => seat.tier === 2).map(seat => seat.seat_id));
      for (const actor of Object.values(head.snapshot.politics?.actors ?? {})) {
        if (actor.mode !== "rule") missing.add(actorSeatId(actor.id));
      }
      for (const government of Object.values(head.snapshot.government?.countries ?? {})) {
        for (const office of Object.values(government.nodes)) {
          if (!office.retired && office.access?.representation) missing.add(office.access.representation.seat_id);
        }
      }
      for (const row of seats) missing.delete(row.seat_id);
      return { branch, node_hash: head.node_hash, date: head.sim_date, policy: strict ? "person" as const : "legacy" as const,
        seats, unrepresented: [...missing].sort() };
    });
  }

  publicGovernment(g: NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string]) {
    const { directives: _directives, ...rest } = g;
    const nodes = Object.fromEntries<(typeof g.nodes)[string]>(Object.entries(g.nodes).map(([id, node]) => {
      if (!node.access?.combined_offices) return [id, node] as const;
      const { combined_offices: _combined, ...access } = node.access;
      return [id, { ...node, access }] as const;
    }));
    const cases = Object.fromEntries(Object.entries(g.cases).map(([id, record]) => [id, {
      ...record, effects: record.effects.filter(item =>
        !(item.kind === "put_power" && item.power.role === "command") &&
        !(item.kind === "remove_power" && g.powers[item.power]?.role === "command") &&
        !(item.kind === "edit_node" && item.access?.combined_offices) &&
        !(item.kind === "put_node" && item.node.access?.combined_offices)),
    }]));
    return { ...rest, nodes, cases, powers: Object.fromEntries(Object.entries(g.powers).filter(([,p]) => p.role !== "command")) };
  }

  queryDirectives(token: string, { branch, country_id, node_hash, directive_id }: DirectiveQuery) {
    return this.deps.store.transaction(() => {
      const plan = this.deps.settlementSources.plan(branch);
      const role = this.deps.identityAccess.credentialRole(token);
      if (role === "seat") {
        const binding = this.deps.identityAccess.branchBinding(token, branch);
        const packet = plan && this.deps.briefingMessages.notice(binding, String(plan.round_id))?.payload.packet;
        const supplied = packet?.organization;
        const head = this.deps.identityAccess.mustHead(branch);
        const seat = politicalSeats(head).find(row => row.seat.seat_id === binding.seat);
        if (!seat || !supplied || packet.base_node_hash !== head.node_hash || (country_id && country_id !== supplied.country) ||
          (node_hash && node_hash !== head.node_hash) || digest(supplied) !== digest(organizationalBriefing(head, seat) ?? null)) {
          throw new RuntimeError("ERR_SCOPE");
        }
        const records = supplied.records.filter(row => !directive_id || row.directive_id === directive_id);
        if (directive_id && !records.length) throw new RuntimeError("ERR_SCOPE");
        return { audience: "seat" as const, node_hash: head.node_hash, sim_date: head.sim_date, ...supplied, records };
      }
      this.deps.identityAccess.host(token);
      const node = node_hash ? this.deps.historyLedger.readAncestor(branch, node_hash) : this.deps.identityAccess.mustHead(branch);
      const packets = plan?.base_hash !== node.node_hash ? [] : plan.state === "accepting" || plan.state === "frozen" ?
        this.deps.settlementContext.briefings(String(plan.round_id)) : this.deps.settlementSources.decodePreparation(plan).seats.flatMap(seat => {
          const binding = this.deps.communication.binding(branch, seat);
          const packet = binding && this.deps.briefingMessages.notice(binding, String(plan.round_id))?.payload.packet;
          return packet ? [packet] : [];
        });
      return directiveHostView(node, country_id, directive_id, packets);
    });
  }

  queryGovernment(token: string, position: GovernmentPosition) {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.credentialRole(token);
      if (role === "seat") {
        const binding = this.deps.identityAccess.branchBinding(token, position.branch);
        const observed = this.deps.briefingMessages.effectivePayloads(bindingAudience(binding)).flatMap(item => {
          const contents = item.payload.government ?? item.payload.packet?.government;
          return contents ? [contents] : [];
        });
        const item = observed.find(view => (position.country === undefined || view.country === position.country) &&
          (position.node_hash === undefined || view.node_hash === position.node_hash) &&
          (position.date === undefined || view.date <= position.date));
        if (!item) throw new RuntimeError("ERR_SCOPE");
        return { branch: position.branch, node_hash: item.node_hash, sim_date: item.date,
          as_of_date: item.date, countries: [item.country], government: item.government, templates: [] };
      }
      const at = this.deps.government.at(position);
      const governments = at.snapshot.government?.countries ?? {};
      const countries = new Set(Object.values(at.snapshot.actors).map(actor => actor.country_id));
      for (const country of Object.keys(governments)) countries.add(country);
      if (position.country !== undefined && !countries.has(position.country)) throw new RuntimeError("ERR_SCOPE");
      const selected = position.country && Object.hasOwn(governments, position.country) ? governments[position.country]! : null;
      const government = role === "spectator" && selected ? this.publicGovernment(selected) : selected;
      const until = this.deps.identityAccess.mustHead(position.branch).sim_date;
      const date = position.node_hash || !position.date ? at.sim_date : position.date < until ? position.date : until;
      const effectiveAppointments = government
        ? Object.values(government.nodes).filter(node => !node.retired && node.operational && node.kind === "office")
          .flatMap(node => {
            const incumbent = activeAppointment(government, node.id, date);
            return incumbent ? [[node.id, incumbent] as const] : [];
          })
        : [];
      return { branch: position.branch, node_hash: at.node_hash, sim_date: at.sim_date,
        as_of_date: date, world_tick: at.snapshot.tick, countries: [...countries].sort(), government,
        effective_appointments: Object.fromEntries(effectiveAppointments),
        templates: Object.values(at.snapshot.government?.templates ?? {}) };
    });
  }

  queryPersonnel(host: string, position: GovernmentPosition & { country: Id; person?: Id | undefined; issue?: Id | undefined }) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const at = this.deps.government.at(position);
      const government = at.snapshot.government?.countries[position.country];
      if (!government || !Object.hasOwn(at.snapshot.government!.countries,position.country)) throw new RuntimeError("ERR_SCOPE");
      if (position.person && !Object.hasOwn(government.people,position.person)) throw new RuntimeError("ERR_SCOPE");
      if (position.issue && !position.person) throw new RuntimeError("ERR_INVALID_INPUT","按议题查关系须指定人物");
      const current = this.deps.identityAccess.mustHead(position.branch).sim_date;
      const date = !position.date || position.node_hash ? at.sim_date : position.date < current ? position.date : current;
      return { node_hash: at.node_hash, branch: position.branch, country: position.country,
        ...staffingReport(government,date),
        ...(position.person && { history: personnelHistory(at.snapshot,position.country,position.person,date,position.issue) }) };
    });
  }

  searchGovernmentNodes(token: string, position: GovernmentPosition, query: string) {
    const state = this.queryGovernment(token, position).government;
    const needle = query.trim().toLowerCase();
    return [...Object.values(state?.nodes ?? {}).map(item => ({ id: item.id, name: item.name, kind: item.kind })),
      ...Object.values(state?.people ?? {}).map(item => ({ id: item.id, name: item.name, kind: "person" as const })),
      ...Object.values(state?.cases ?? {}).map(item => ({ id: item.id, name: item.title, kind: "case" as const }))]
      .filter(item => (item.id + "\n" + item.name).toLowerCase().includes(needle)).slice(0, 100);
  }

  politicalCase(host: string, position: GovernmentPosition, id: Id) {
    this.deps.identityAccess.host(host);
    const query = this.queryGovernment(host, position);
    const cases = query.government?.cases;
    if (!cases || !Object.hasOwn(cases, id)) throw new RuntimeError("ERR_SCOPE");
    const record = cases[id]!;
    return { ...record, status: politicalCaseStatus(record, query.as_of_date), as_of_date: query.as_of_date };
  }

  queryMatter(host: string, position: GovernmentPosition, id: Id) {
    this.deps.identityAccess.host(host);
    const at=this.deps.government.at(position);
    const politics=at.snapshot.politics;
    if (!politics || !Object.hasOwn(politics.matters,id)) throw new RuntimeError("ERR_SCOPE");
    const matter=politics.matters[id]!;
    const country=politics.jurisdictions[matter.jurisdiction]?.country;
    if (position.country && country!==position.country) throw new RuntimeError("ERR_SCOPE");
    const rights=Object.keys(politics.actors).flatMap(actor=>{
      const agenda=agendaFor(at,actor,id);
      return agenda ? [{actor,identity:agenda.identity,grants:agenda.grants}] : [];
    });
    return {node_hash:at.node_hash,branch:position.branch,date:at.sim_date,country,matter,rights};
  }

  queryPolitics(token: string, position: GovernmentPosition) {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.credentialRole(token);
      if (role === "seat") {
        const target = this.deps.communicationDelivery.inboxAudience(token);
        if (target.branch !== position.branch) throw new RuntimeError("ERR_SCOPE");
        return { audience: role, branch: target.branch, agendas: this.deps.briefingMessages.currentMessages(target).filter(message =>
          message.payload.political && (!position.node_hash || position.node_hash === message.base_node_hash) &&
          (!position.country || message.payload.political.country === position.country) &&
          (!position.date || (this.deps.store.lookupNode(message.base_node_hash)?.sim_date ?? "") <= position.date)) };
      }
      if (role === "spectator" && !this.deps.store.settings().spectators_enabled) throw new RuntimeError("ERR_SCOPE");
      const at = this.deps.government.at(position);
      const state = at.snapshot.politics;
      const visible = role === "spectator" && state ? { ...state,
        elections: Object.fromEntries(Object.entries(state.elections).map(([id, { frozen_reach: _private, ...election }]) =>
          [id, { ...election, evidence: election.evidence.map(({ frozen_reach: _records, ...published }) => published) }])),
        matters: Object.fromEntries(Object.values(state.matters).map(({filings:_private,certificates:_sources,...matter}) =>
        [matter.id, { ...matter, records: [], ...(matter.phase === "enacted" ? {} : { offers: [], amendments: [], approvals: [] }),
          votes: matter.votes.map(vote => vote.result ? vote : { ...vote, ballots: {} }),
          ...(matter.history ? { history: matter.history.map(revision => ({ ...revision,
            offers: matter.phase === "enacted" ? revision.offers : [], approvals: [],
            votes: revision.votes.map(vote => vote.result ? vote : { ...vote, ballots: {} }) })) } : {}),
        }])) } : state;
      const memberNames = new Map<Id, Map<Id, string>>();
      for (const term of Object.values(state?.terms ?? {})) {
        const seat = state?.seats[term.seat];
        const chamber = seat && state?.chambers[seat.chamber];
        const country = chamber && state?.jurisdictions[chamber.jurisdiction]?.country;
        if (!country) continue;
        const name = at.snapshot.government?.countries[country]?.people[term.person]?.name;
        if (!name) continue;
        const entries = memberNames.get(country) ?? new Map<Id, string>();
        entries.set(term.person, name);
        memberNames.set(country, entries);
      }
      for (const election of Object.values(state?.elections ?? {})) {
        const country = state?.jurisdictions[election.jurisdiction]?.country;
        if (!country) continue;
        const entries = memberNames.get(country) ?? new Map<Id, string>();
        for (const candidate of election.candidates) if (candidate.name && !entries.has(candidate.person)) {
          entries.set(candidate.person, candidate.name);
        }
        memberNames.set(country, entries);
      }
      const head = this.deps.identityAccess.mustHead(position.branch);
      const settings = this.deps.store.settings({ ...head, branch: position.branch });
      const operations = this.deps.historyHandover.operations(at);
      return { audience: role, branch: position.branch, node_hash: at.node_hash, date: at.sim_date,
        ...(role === "host" && at.snapshot.support && { support: at.snapshot.support, support_accounts: supportAccounts(at.snapshot),
          support_shortfalls: supportShortfalls(operations,at.snapshot.tick) }),
        member_names: Object.fromEntries([...memberNames].map(([id, entries]) => [id, Object.fromEntries(entries)])),
        head: head.node_hash === at.node_hash, politics: visible ?? null, payments: operations.flatMap(entry => {
          if (!entry.mandate_id?.startsWith("allocation/") || entry.op_type !== "TransferMoney") return [];
          return [{ id: entry.op_id, mandate: entry.mandate_id, recipient: String(entry.payload.recipient),
            amount: Number(entry.payload.applied_qty), tick: entry.tick }];
        }),
        ...(role === "host" ? { adjudication_enabled: Boolean(this.deps.docket.config(position.branch)), bound_actors: Object.values(state?.actors ?? {}).filter(actor => {
          const binding = this.deps.communication.binding(position.branch, actorSeatId(actor.id));
          return binding && this.deps.identityAccess.liveBinding(binding, head, settings);
        }).map(actor => actor.id) } : {}) };
    });
  }
}
