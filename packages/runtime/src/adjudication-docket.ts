import { createHash } from "node:crypto";
import { canonicalizeJson, politicalCaseStatus } from "@worldsim/core";
import type { z } from "zod";
import type { ActivitySubmission, AdjudicationRuling, DecisionIntent, DecisionModelSource, FrozenSubmission, SkillUse, TimelineNode } from "./contracts.js";
import type { CommandReceipt } from "@worldsim/core";
import { configureSchema, modelSourceSchema, routeSchema } from "./adjudication-schema.js";
import { audience, matchesBinding, type Communications } from "./communications.js";
import { suggestDecisionIntent } from "./decision-intent.js";
import { actorFromSeat, politicalSeats, representedGrants } from "./government-seats.js";
import { agendaFor, type PoliticalWorkspace } from "./political-workspace.js";
import { CampaignStore, digest } from "./store.js";
import { regionalIds } from "./regions.js";
import { RuntimeError } from "./visibility.js";

export type ConfigureAdjudication = z.output<typeof configureSchema>;
export type RouteCase = z.output<typeof routeSchema>;
type Config = ConfigureAdjudication & {
  skills: NonNullable<ConfigureAdjudication["skills"]>;
  base_node_hash: string;
  rules_version: string;
  roster: ReturnType<AdjudicationDocket["roster"]>;
};

export interface MatterSource {
  source_id: string;
  branch: string;
  base_node_hash: string;
  phase: "activity" | "decision";
  round_id: string;
  submission_id: string;
  seat_id: string;
  item_id: string;
  turn: number;
  text: string;
  visibility: string;
  target_seat_id?: string;
  content_hash: string;
  intent?: DecisionIntent;
  suggestion?: DecisionIntent;
}

export interface MatterCase extends Omit<RouteCase, "reason" | "action"> {
  action: RouteCase["action"] | "received" | "pending";
  reason?: string;
  sources: MatterSource[];
  at: string;
  base_node_hash: string;
  draft_id?: string;
  participant_id?: string;
}

export interface MatterResult {
  source_id: string;
  node_hash: string;
  review_digest: string;
  ruling: AdjudicationRuling;
  receipts: readonly CommandReceipt[];
}

function governmentCase(head: TimelineNode, id: string) {
  const entries = Object.values(head.snapshot.government?.countries ?? {}).flatMap(government => {
    const record = Object.hasOwn(government.cases, id) && government.cases[id];
    return record ? [{ country: government.country, record, status: politicalCaseStatus(record, head.sim_date) }] : [];
  });
  if (entries.length === 1) return entries[0];
}

function matterAt(head: TimelineNode, id: string) {
  const matters = head.snapshot.politics?.matters;
  return matters && Object.hasOwn(matters, id) ? matters[id] : undefined;
}

function unique(names: string[]) {
  if (new Set(names).size !== names.length) throw new RuntimeError("ERR_INVALID_INPUT", "重复登记");
}

export function summarizeConfig(config: Config) {
  return { ...config, skills: config.skills.map(({ content: _content, ...rest }) => rest) };
}

// All writes participate in the runtime transaction that accepts the corresponding source fact.
export class AdjudicationDocket {
  constructor(private readonly store: CampaignStore, private readonly communication: Communications,
    private readonly politics: PoliticalWorkspace, private readonly now: () => string) {}

  config(branch: string): Config | null {
    const row = this.store.row("SELECT config_json FROM adjudication_config WHERE branch=?", branch);
    return row ? JSON.parse(String(row.config_json)) : null;
  }

  roster(head: TimelineNode) {
    const settings = this.store.settings(head);
    const offices = politicalSeats(head);
    const local = regionalIds(settings);
    const selected = local.size ? this.store.currentRegion(head.branch, head.node_hash)?.active : undefined;
    return settings.seats.filter(seat => seat.tier === 2 || local.has(seat.seat_id)).map(seat => {
      const binding = this.communication.binding(head.branch, seat.seat_id);
      const actor = actorFromSeat(head, seat.seat_id);
      const office = offices.find(item => item.seat.seat_id === seat.seat_id);
      const live = Boolean(binding && matchesBinding(binding, office, settings.identity_policy === "person"));
      const scope = settings.scopes.find(item => item.seat_id === seat.seat_id);
      return { seat_id: seat.seat_id, operator_id: binding ? String(binding.operator_id) : null,
        participant_id: binding ? audience(binding).participant : null,
        operator_type: binding ? String(binding.operator_type) : null, live, active: live && (!local.has(seat.seat_id) || !!selected?.includes(seat.seat_id)),
        actor_ids: seat.actor_ids, allowed_query_views: scope?.allowed_query_views ?? [],
        mandate_ids: seat.mandate_ids.filter(id => {
          const m = head.snapshot.mandates[id];
          return m?.active && m.starts_at_tick <= head.snapshot.tick + 1 &&
            (m.ends_before_tick === null || m.ends_before_tick > head.snapshot.tick + 1);
        }), grants: actor ? representedGrants(head, actor.id).map(grant => grant.id) : [],
        ...(office ? { office: office.office, person: office.person, appointment: office.appointment,
          visible_nodes: office.visible_nodes } : {}) };
    });
  }

  configure(head: TimelineNode, request: ConfigureAdjudication) {
    const parsed = configureSchema.safeParse(request);
    if (!parsed.success) throw new RuntimeError("ERR_INVALID_INPUT");
    const { branch, participants, confirmed } = parsed.data;
    const prior = this.config(branch);
    const skills = parsed.data.skills ?? prior?.skills ?? [];
    const mode = parsed.data.gm_mode ?? prior?.gm_mode;
    unique(participants.map(row => row.seat_id));
    unique(skills.map(skill => skill.name));
    for (const skill of skills) {
      const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(skill.content);
      if (!header || !skill.content.slice(header[0].length).trim() ||
        /^name: ([\w-]+)$/mu.exec(header[1]!)?.[1] !== skill.name ||
        /^metadata:\r?\n  version: (\d+\.\d+\.\d+)$/mu.exec(header[1]!)?.[1] !== skill.version ||
        "sha256:" + createHash("sha256").update(skill.content).digest("hex") !== skill.content_hash) {
        throw new RuntimeError("ERR_INVALID_INPUT", "规程内容摘要不符 " + skill.name);
      }
    }
    const roster = this.roster(head).filter(row => participants.some(person => person.seat_id === row.seat_id));
    const config: Config = { branch, confirmed, participants, skills, ...(mode ? { gm_mode: mode } : {}),
      rules_version: "political-adjudication-v1", base_node_hash: head.node_hash, roster };
    if (prior) {
      if (digest({ ...prior, confirmed }) !== digest({ ...config, roster: prior.roster, base_node_hash: prior.base_node_hash }) ||
        (prior.confirmed && !confirmed)) throw new RuntimeError("ERR_WORKFLOW", "分支政治审签配置冲突");
      if (prior.confirmed === confirmed) return summarizeConfig(prior);
      if (digest(prior.roster) !== digest(roster) || prior.base_node_hash !== head.node_hash) {
        throw new RuntimeError("ERR_STALE_DRAFT", "参演名单或基点已变更");
      }
    }
    if (this.store.row("SELECT 1 FROM round_preparations WHERE branch=? UNION ALL SELECT 1 FROM activity_rounds WHERE branch=?", branch, branch)) {
      throw new RuntimeError("ERR_WORKFLOW", "请在新对局或新分支开局前选择审签规则");
    }
    for (const entry of participants) {
      const seat = roster.find(row => row.seat_id === entry.seat_id);
      if (!seat?.live || (seat.operator_type === "caretaker" ? entry.custodian !== seat.operator_id : !!entry.custodian)) {
        throw new RuntimeError("ERR_SCOPE", "席位或代管人不符 " + entry.seat_id);
      }
    }
    this.store.run("INSERT INTO adjudication_config VALUES(?,?) ON CONFLICT(branch) DO UPDATE SET config_json=excluded.config_json",
      branch, canonicalizeJson(config));
    return summarizeConfig(config);
  }

  participants(branch: string): string[] | undefined {
    const config = this.config(branch);
    if (!config) return;
    if (!config.confirmed) throw new RuntimeError("ERR_WORKFLOW", "待主持确认参演清单");
    const list = config.participants.map(row => row.seat_id);
    const settings = this.store.settings();
    if (!settings.regions) return list;
    const head = this.store.head(branch)!;
    const current = this.store.currentRegion(branch,head.node_hash);
    const local = regionalIds(settings);
    return list.filter(seat => !local.has(seat) || current?.active.includes(seat));
  }

  recordUses(head: TimelineNode, seat: string, stage: "activity" | "decision" | "political",
    id: string, model: DecisionModelSource | undefined) {
    const config = this.config(head.branch);
    // Scripted and human submissions have no model request to attest.
    if (!config || !model) return;
    const uses = model.skill_uses ?? [];
    if (!modelSourceSchema.safeParse(model).success || uses.length !== 1 || uses[0]?.name !== "decision-seat-play" ||
      uses.some(use => use.actor_id !== seat || use.stage !== stage || use.method !== "model" ||
        use.input_hash !== "sha256:" + model.prompt_version || (model.request_id && model.request_id !== use.reference) ||
        !config.skills.some(skill => skill.name === use.name && skill.version === use.version && skill.content_hash === use.content_hash))) {
      throw new RuntimeError("ERR_INVALID_INPUT", "席位规程使用记录与实际输入不符");
    }
    const source = digest([stage, seat, id]);
    const prior = this.store.row("SELECT uses_json FROM adjudication_skills WHERE branch=? AND source_id=?", head.branch, source);
    if (prior && prior.uses_json !== canonicalizeJson(uses)) throw new RuntimeError("ERR_INVALID_INPUT");
    if (!prior) this.store.run("INSERT INTO adjudication_skills VALUES(?,?,?,?,?)", head.branch, source,
      head.node_hash, head.snapshot.tick + 1, canonicalizeJson(uses));
  }

  uses(head: TimelineNode): SkillUse[] {
    return this.store.rows("SELECT * FROM adjudication_skills WHERE branch=? AND turn=? ORDER BY rowid", head.branch, head.snapshot.tick + 1)
      .filter(row => this.store.hasAncestor(head.node_hash, String(row.base_hash)))
      .flatMap(row => JSON.parse(String(row.uses_json)) as SkillUse[]);
  }

  private append(record: MatterCase, requestHash: string) {
    this.store.run("INSERT INTO adjudication_cases VALUES(?,?,?,?,?)", record.branch, record.case_id, record.version,
      canonicalizeJson(record), requestHash);
    return record;
  }

  private collect(source: Omit<MatterSource, "source_id">, pending: boolean) {
    const { branch, base_node_hash, phase, round_id, submission_id, seat_id, item_id } = source;
    const source_id = digest([branch, base_node_hash, phase, round_id, seat_id, submission_id, item_id]);
    const case_id = digest(["case", source_id]);
    const hash = digest(source);
    const prior = this.store.row("SELECT request_hash FROM adjudication_cases WHERE branch=? AND case_id=? AND version=1", branch, case_id);
    if (prior) {
      if (prior.request_hash !== hash) throw new RuntimeError("ERR_INVALID_INPUT");
      return;
    }
    this.append({ branch, case_id, version: 1, base_node_hash, sources: [{ source_id, ...source }],
      action: pending ? "pending" : "received", at: this.now() }, hash);
  }

  collectActivity(submission: ActivitySubmission, content_hash: string) {
    const { branch, base_node_hash, turn, seat_id, submission_id, activity_round_id: round_id } = submission;
    if (!this.config(branch)) return;
    for (const item of submission.items) {
      // 经办单走专门签审。内部研判随本人原单保留，不把个人备忘转换成待分流公务。
      if (item.kind === "office_work" || item.kind === "internal_prep") continue;
      if (item.kind !== "policy_initiative" && item.kind !== "local_petition" && item.visibility !== "gm_only") continue;
      this.collect({ branch, base_node_hash, turn, seat_id, submission_id, round_id, phase: "activity", item_id: item.item_id,
        content_hash, text: item.title + "\n" + item.detail, visibility: item.visibility,
        ...(item.target_seat_id ? { target_seat_id: item.target_seat_id } : {}) }, true);
    }
  }

  collectFrozen(branch: string, submissions: readonly FrozenSubmission[]) {
    if (!this.config(branch)) return;
    for (const { decision, content_hash } of submissions) for (const item of decision.items) {
      const { base_node_hash, turn, seat_id, submission_id } = decision;
      const suggestion = suggestDecisionIntent(item);
      this.collect({ branch, base_node_hash, turn, seat_id, submission_id, round_id: decision.round_id!, phase: "decision",
        item_id: item.item_id, content_hash, text: item.raw_order, visibility: "gm_only",
        ...(item.intent ? { intent: item.intent } : {}), suggestion },
      ["case", "report"].includes(item.intent?.kind ?? suggestion.kind));
    }
  }

  cases(branch: string): MatterCase[] {
    return this.store.rows(`SELECT record_json FROM adjudication_cases a WHERE branch=? AND version=(
      SELECT MAX(version) FROM adjudication_cases b WHERE a.branch=b.branch AND a.case_id=b.case_id) ORDER BY rowid`, branch)
      .map(row => JSON.parse(String(row.record_json)));
  }

  route(head: TimelineNode, request: RouteCase) {
    const parsed = routeSchema.safeParse(request);
    if (!parsed.success) throw new RuntimeError("ERR_INVALID_INPUT");
    const input = parsed.data;
    const { branch, action, case_id, version, assignee, revisit, target_case_id, matter, government_case_id } = input;
    const participants = this.participants(branch);
    if (!participants) throw new RuntimeError("ERR_WORKFLOW");
    const hash = digest(input);
    const retry = this.store.row("SELECT * FROM adjudication_cases WHERE branch=? AND case_id=? AND version=?", branch, case_id, version + 1);
    if (retry?.request_hash === hash) return JSON.parse(String(retry.record_json)) as MatterCase;
    const cases = this.cases(branch);
    const current = cases.find(record => record.case_id === case_id);
    if (!current || current.version !== version || current.action === "link" || !this.store.hasAncestor(head.node_hash, current.base_node_hash)) {
      throw new RuntimeError("ERR_STALE_DRAFT");
    }
    const transfer = action === "defer" || action === "refer";
    const topic = transfer ? matter ?? current.matter : matter;
    if (topic && (transfer || action === "open")) {
      if (!matterAt(head, topic) || (current.matter && current.matter !== topic))
        throw new RuntimeError("ERR_SCOPE", "请沿用本案已登记的议案");
      const prior = cases.find(c => c.case_id !== case_id && c.matter === topic &&
        ["defer", "refer", "open"].includes(c.action) && this.store.hasAncestor(head.node_hash, c.base_node_hash));
      if (prior) throw new RuntimeError("ERR_WORKFLOW", "已有同议案公务，请将新来源合入旧案后续办 " + prior.case_id);
    }
    const next: MatterCase = { ...input, ...(topic && { matter: topic }),
      ...(transfer && current.government_case_id && { government_case_id: current.government_case_id }), version: version + 1, sources: current.sources,
      base_node_hash: head.node_hash, at: this.now() };
    if (current.draft_id) {
      this.communication.invalidate("draft_id=?", current.draft_id);
      const sent = this.communication.messages(branch).find(item => item.draft_id === current.draft_id);
      if (sent) this.communication.correct(sent);
    }
    if (action !== "link" && target_case_id || action !== "open" && ((!transfer && matter) || government_case_id) ||
      !["refer", "defer"].includes(action) && (assignee || revisit)) throw new RuntimeError("ERR_INVALID_INPUT");
    if (action === "link") {
      const target = cases.find(record => record.case_id === target_case_id);
      if (!target || (current.matter && current.matter !== target.matter) || target.case_id === case_id || target.action === "link" ||
        !this.store.hasAncestor(head.node_hash, target.base_node_hash)) throw new RuntimeError("ERR_SCOPE");
      this.append({ ...target, version: target.version + 1, sources: [...target.sources, ...current.sources],
        at: this.now(), base_node_hash: head.node_hash }, hash);
    } else if (action === "open") {
      const agenda = matter && matterAt(head, matter);
      const proceeding = government_case_id && governmentCase(head, government_case_id);
      if ((!matter && !government_case_id) || (matter && (!agenda || head.sim_date > agenda.deadline)) ||
        (government_case_id && (!proceeding || proceeding.status === "expired")) ||
        (agenda && proceeding && head.snapshot.politics?.jurisdictions[agenda.jurisdiction]?.country !== proceeding.country)) {
        throw new RuntimeError("ERR_SCOPE", "请指定已受理且有效的议案或政府程序");
      }
    } else if (action === "refer" || action === "defer") {
      if (!assignee || !revisit || !participants.includes(assignee)) throw new RuntimeError("ERR_INVALID_INPUT", "需指定经办席和复议条件");
      const binding = this.communication.binding(branch, assignee);
      if (!binding || !this.roster(head).some(item => item.seat_id === assignee && item.live)) throw new RuntimeError("ERR_SCOPE");
      const recipient = audience(binding);
      const draft = this.communication.add({ ...recipient, base: head.node_hash, kind: "narrative",
        series: digest(["case-notice", branch, case_id, next.version]), payload: {
          case_notice: { case_id, version: next.version, action, revisit },
          note: [action === "refer" ? "转询" : "暂缓", case_id, input.reason, "复核条件 " + revisit].join("\n") } });
      next.draft_id = draft.draft_id;
      next.participant_id = recipient.participant;
    }
    return this.append(next, hash);
  }

  recordResult(branch: string, result: MatterResult) {
    this.store.run("INSERT INTO adjudication_results VALUES(?,?,?,?)", branch,
      result.source_id, result.node_hash, canonicalizeJson(result));
  }

  evidence(head: TimelineNode) {
    const config = this.config(head.branch);
    const results = this.store.rows("SELECT * FROM adjudication_results WHERE branch=? ORDER BY rowid", head.branch)
      .filter(row => this.store.hasAncestor(head.node_hash, String(row.node_hash)))
      .map(row => JSON.parse(String(row.result_json)) as MatterResult);
    const invalidated = new Set(this.store.rows(`SELECT p.round_id FROM round_preparations p WHERE p.branch=? AND
      (p.state='void' OR EXISTS (SELECT 1 FROM timeline_nodes n JOIN withdrawals w USING(node_hash)
        WHERE w.branch=p.branch AND json_extract(n.bundle_json,'$.round_id')=p.round_id))`, head.branch).map(row => row.round_id));
    const cases = this.cases(head.branch).map(record => {
      const { government_case_id, draft_id } = record;
      const procedure = government_case_id && governmentCase(head, government_case_id);
      const delivery = draft_id && this.store.row(`SELECT d.state,d.digest,d.participant,m.message_id FROM delivery_drafts d
        LEFT JOIN deliveries m USING(draft_id,version) WHERE d.branch=? AND d.draft_id=? ORDER BY d.version DESC LIMIT 1`, head.branch, draft_id);
      const history = results.filter(row => record.sources.some(source => source.source_id === row.source_id));
      return { ...record, ...(procedure ? { procedure } : {}), ...(delivery ? { delivery } : {}),
        ...(history.length ? { results: history } : {}),
        stale: !this.store.hasAncestor(head.node_hash, record.base_node_hash) ||
          record.sources.every(source => invalidated.has(source.round_id)) };
    });
    const agendas = [...new Set(cases.flatMap(record => !record.stale && record.action === "open" && record.matter ? [record.matter] : []))].flatMap(matter => {
      const current = matterAt(head, matter);
      if (!current) return [];
      const seat_ids = (config?.participants ?? []).flatMap(({ seat_id }) => {
        const actor = actorFromSeat(head, seat_id);
        return actor && agendaFor(head, actor.id, matter) ? [seat_id] : [];
      });
      return [{ matter, seat_ids, phase: current.phase, deadline: current.deadline, revision: current.revision,
        title: current.title, requests: this.politics.pending(head, matter) }];
    });
    return { cases, agendas, roster: this.roster(head), skill_uses: this.uses(head) };
  }
}

export type AdjudicationEvidence = ReturnType<AdjudicationDocket["evidence"]>;
