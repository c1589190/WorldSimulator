import { implementationFollowups, supportReview, canonicalizeJson, type CommandRejection, type TurnPreview, type WorldCommand } from "@worldsim/core";
import type { z } from "zod";
import type { DecisionIntent, FrozenSubmission, SkillUse, SubmissionItem, TimelineNode, TurnBundle, TurnRules } from "./contracts.js";
import { checklistSchema, confirmationSchema, reviewSchema } from "./adjudication-schema.js";
import { AdjudicationDocket, summarizeConfig, type AdjudicationEvidence, type MatterSource } from "./adjudication-docket.js";
import { CampaignStore, digest, type Row } from "./store.js";
import { RuntimeError } from "./visibility.js";
import { explicitRateHold } from "./decision-intent.js";

export type PrepareChecklist = z.output<typeof checklistSchema>;
export type ConfirmChecklist = z.output<typeof confirmationSchema>;
export type ReviewTurn = z.output<typeof reviewSchema>;

interface Context {
  head: TimelineNode;
  round_id: string;
  context_hash: string;
  submissions: readonly FrozenSubmission[];
}

export interface Checklist {
  checklist_digest: string;
  branch: string;
  stage: PrepareChecklist["stage"];
  actor_id: string;
  skills: { name: string; version: string; content_hash: string; content: string }[];
  materials: unknown;
  input_hash: string;
  skill_uses?: SkillUse[];
}

export interface Decision {
  branch: string;
  review_digest: string;
  decision: ReviewTurn["decision"];
  reason: string;
  at: string;
  actor_id: string;
  skill_uses: SkillUse[];
  request_hash: string;
}

function readChecklist(row: Row): Checklist {
  return { ...JSON.parse(String(row.material_json)),
    ...(row.confirmation_json ? { skill_uses: JSON.parse(String(row.confirmation_json)) } : {}) };
}

function inspectItem(intent: SubmissionItem, source: MatterSource, bundle: TurnBundle,
  preview: TurnPreview, evidence: AdjudicationEvidence, head: TimelineNode) {
  const ruling = bundle.rulings.find(row => row.source_type === "seat_item" && row.source_ref === source.item_id &&
    (!row.source_seat_id || row.source_seat_id === source.seat_id))!;
  const commands = bundle.commands.filter(command => ruling.command_ids.includes(command.cmd_id));
  const receipts = preview.receipts.filter(receipt => ruling.command_ids.includes(receipt.cmd_id));
  const issues: string[] = [];
  const original = source.intent ?? source.suggestion!;
  const classification: DecisionIntent = ruling.intent ?? original;
  const { disposition, outcome, quantity_cap, requested_qty, quantity_unit } = ruling;
  const approved = outcome === "approved" || outcome === "approved_capped";
  const kind = classification.kind;
  const explicit = original.kind === "unclear" ? source.suggestion!.kind : original.kind;
  const negative = (value: string) => value === "stance" || value === "maintain";
  const action = (value: string) => ["case", "report", "execute"].includes(value);
  const itemCase = evidence.cases.find(row => row.action !== "link" && row.sources.some(s => s.source_id === source.source_id));
  if (disposition && (!itemCase || itemCase.stale || disposition.case_id !== itemCase.case_id ||
    disposition.version !== itemCase.version || disposition.source_id !== source.source_id)) {
    issues.push("办理记录版本、分支或原单来源不符");
  }
  if (approved) {
    if (kind === "unclear" || classification.ambiguity) issues.push("需主持核实原意并记录依据");
    if (explicit !== "unclear" && kind !== explicit && !(negative(explicit) && negative(kind))) {
      issues.push("裁定与原单意图冲突");
    }
    if (negative(kind)) {
      // 旧版冻结记录可能把包含“利率”的维持请求标作执行。保留旧提示，重新核对原单和裁定的完整引文。
      const verifiedHold = source.suggestion?.kind === "execute" && source.intent?.kind === "maintain" &&
        kind === "maintain" && classification.basis === intent.raw_order.trim() && explicitRateHold(intent);
      if (!intent.raw_order.includes(classification.basis) || (action(source.suggestion!.kind) && !verifiedHold)) {
        issues.push("缺少维持现状或立场的原文依据");
      }
      if (commands.length || disposition) issues.push("纯表态不得生成执行命令或冒用办理依据");
    } else if (kind === "case" || kind === "report") {
      const target = original.target_id ?? classification.target_id;
      if (original.target_id && classification.target_id && original.target_id !== classification.target_id) {
        issues.push("不得变更原单指定的办理对象");
      }
      if (!disposition || commands.length) issues.push("办理请求须逐项关联受理凭据");
      if (kind === "case") {
        const agenda = evidence.agendas.find(row => row.matter === itemCase?.matter);
        const procedure = itemCase?.procedure;
        const linked = [itemCase?.matter, itemCase?.government_case_id, ...(procedure?.record.effects.flatMap(effect =>
          effect.kind === "assign" ? [effect.appointment.person, effect.appointment.office] : []) ?? [])];
        if (target && !linked.includes(target)) issues.push("议案、任免对象或政府程序与请求不符");
        if (itemCase?.action !== "open" || (!agenda && !procedure) ||
          (agenda && (agenda.deadline < head.sim_date || ["rejected", "enacted"].includes(agenda.phase))) ||
          (procedure && ["expired", "rejected", "applied"].includes(procedure.status))) issues.push("缺少有效的已受理事项");
      } else if (itemCase?.action !== "refer" || !itemCase.assignee || !itemCase.revisit ||
        (target && itemCase.assignee !== target) || !evidence.roster.some(seat =>
          seat.seat_id === itemCase.assignee && seat.live && seat.participant_id === itemCase.participant_id) ||
        !itemCase.delivery?.message_id || itemCase.delivery.participant !== itemCase.participant_id ||
        itemCase.delivery.state !== "delivered") issues.push("转询未向指定经办席实发");
    } else {
      if (!commands.length || disposition) issues.push("执行请求缺少对应命令");
      if (intent.structured) {
        const expected = intent.structured;
        const { qty: _quantity, ...payload } = expected.payload as Record<string, unknown>;
        const actual = commands[0];
        if (commands.length !== 1 || !actual || expected.op_type !== actual.op_type || expected.target_id !== actual.authority_claim.target_id ||
          (expected.mandate_id && expected.mandate_id !== actual.authority_claim.mandate_id) ||
          Object.entries(payload).some(([key, value]) => canonicalizeJson(value) !== canonicalizeJson(
            (actual.payload as Record<string, unknown>)[key] ?? null))) issues.push("命令对象或参数与原单不符");
        if ("qty" in expected.payload && expected.payload.qty !== undefined &&
          (outcome === "approved_capped" ? requested_qty :
            actual && "qty" in actual.payload ? actual.payload.qty : undefined) !== expected.payload.qty) issues.push("申请数量与原单不符");
      }
      if (commands.some(command => !receipts.some(receipt => receipt.cmd_id === command.cmd_id))) issues.push("缺少执行回执");
    }
  }
  if (commands.length && (negative(explicit) || negative(source.suggestion!.kind))) issues.push("不得将否决或维持原状转为执行");
  if (outcome === "approved_capped") {
    const unit = intent.structured?.unit ?? intent.structured?.currency;
    if (!quantity_cap || !requested_qty || requested_qty <= quantity_cap || !quantity_unit || (unit && quantity_unit !== unit) ||
      !commands.length || commands.some(command => !("qty" in command.payload) || typeof command.payload.qty !== "number" ||
        command.payload.qty <= 0) ||
      receipts.reduce((total, receipt) => total + receipt.applied_qty, 0) > quantity_cap + 1e-9) {
      issues.push("限批须核对申请量、上限、单位和实际支付");
    }
  } else if (quantity_cap !== undefined) issues.push("限批上限与裁定状态不一致");
  return { source, intent, classification, ruling, commands, receipts, depends_on: intent.depends_on ?? [], issues };
}

interface Review {
  branch: string;
  round_id: string;
  base_node_hash: string;
  review_digest: string;
  bundle_digest: string;
  evidence_digest: string;
  preview_digest: string;
  conservation: TurnPreview["conservation"];
  months: NonNullable<TurnPreview["months"]>;
  diagnostics: ValidationDiagnostic[];
  support?: ReturnType<typeof supportReview>;
  administration?: TurnPreview["snapshot"]["administration"];
  followups?: ReturnType<typeof implementationFollowups>;
  bundle: TurnBundle;
  rules: TurnRules;
  items: ReturnType<typeof inspectItem>[];
  evidence: AdjudicationEvidence;
  issues: string[];
  initial_checklist: string | null;
}

export interface ValidationDiagnostic {
  code: string;
  message: string;
  command_id: string;
  affected: readonly WorldCommand[];
  removed: readonly string[];
}

export class AdjudicationReview {
  constructor(private readonly store: CampaignStore, private readonly docket: AdjudicationDocket,
    private readonly now: () => string) {}

  private materials(context: Context) {
    const { head, round_id, context_hash, submissions } = context;
    const config = this.docket.config(head.branch)!;
    return { branch: head.branch, base_node_hash: head.node_hash, round_id, context_hash, submissions,
      config: summarizeConfig(config), evidence: this.docket.evidence(head) };
  }

  private latest(round: string) {
    const row = this.store.row("SELECT review_json FROM adjudication_reviews WHERE round_id=? ORDER BY rowid DESC LIMIT 1", round);
    if (!row) return null;
    const review = JSON.parse(String(row.review_json)) as Review;
    const result = this.store.row("SELECT decision_json FROM adjudication_decisions WHERE review_digest=? ORDER BY rowid DESC LIMIT 1",
      review.review_digest);
    return { ...review, ...(result ? { decision: JSON.parse(String(result.decision_json)) as Decision } : {}) };
  }

  current(context: Context) {
    const review = this.latest(context.round_id);
    return review && { ...review, stale: review.evidence_digest !== digest(this.materials(context)) ||
      digest(review.diagnostics ?? []) !== digest(this.diagnostics(context.round_id, review.bundle)) ||
      review.initial_checklist !== (this.active(context.round_id, "initial")?.checklist_digest ?? null) };
  }

  rejected(round: string, bundle: TurnBundle, error: CommandRejection) {
    const rejected = new Set([error.commandId]);
    let previous = 0;
    while (previous !== rejected.size) {
      previous = rejected.size;
      for (const command of bundle.commands) {
        if (command.requires_commands?.some(id => rejected.has(id))) rejected.add(command.cmd_id);
      }
    }
    const diagnostic = { command_id: error.commandId, code: error.code, message: error.message,
      affected: bundle.commands.filter(command => rejected.has(command.cmd_id)) };
    this.store.run("INSERT OR IGNORE INTO adjudication_diagnostics VALUES(?,?,?)",
      digest([round, diagnostic]), round, canonicalizeJson(diagnostic));
  }

  private diagnostics(round: string, bundle: TurnBundle): ValidationDiagnostic[] {
    const remaining = new Set(bundle.commands.map(item => item.cmd_id));
    return this.store.rows("SELECT detail_json FROM adjudication_diagnostics WHERE round_id=? ORDER BY rowid", round).map(row => {
      const diagnostic = JSON.parse(String(row.detail_json)) as ValidationDiagnostic;
      return { ...diagnostic, removed: diagnostic.affected.map(cmd => cmd.cmd_id).filter(id => !remaining.has(id)) };
    });
  }

  private active(round: string, stage: string) {
    const row = this.store.row("SELECT * FROM adjudication_checklists WHERE round_id=? AND stage=? ORDER BY rowid DESC LIMIT 1", round, stage);
    return row && readChecklist(row);
  }

  checklists(context: Context, review: ReturnType<AdjudicationReview["current"]>) {
    return ["initial", "final"].flatMap(stage => {
      const active = this.active(context.round_id, stage);
      if (!active) return [];
      const { materials, skills, ...other } = active;
      const stale = stage === "initial" ? digest(materials) !== digest(this.materials(context))
        : !review || review.stale || (materials as Review).review_digest !== review.review_digest;
      return [{ ...other, stale, skills: skills.map(({ content: _content, ...skill }) => skill) }];
    });
  }

  prepare(context: Context, request: PrepareChecklist) {
    const parsed = checklistSchema.safeParse(request);
    if (!parsed.success) throw new RuntimeError("ERR_INVALID_INPUT");
    const { branch, actor_id, stage, skills: names } = parsed.data;
    const config = this.docket.config(branch);
    if (!config?.confirmed || !names.includes("gm-turn-adjudication") || new Set(names).size !== names.length) {
      throw new RuntimeError("ERR_WORKFLOW", "需使用总主持规程");
    }
    const skills = names.map(name => {
      const definition = config.skills.find(skill => skill.name === name && name.startsWith("gm-"));
      if (!definition) throw new RuntimeError("ERR_WORKFLOW", "未载入规程 " + name);
      return definition;
    });
    const review = stage === "final" ? this.current(context) : null;
    if (stage === "final" && (!review || review.stale)) throw new RuntimeError("ERR_STALE_DRAFT", "请按最新材料试算");
    const { decision: _decision, ...unsigned } = review ?? {};
    const materials = review ? unsigned : this.materials(context);
    const input = { branch, stage, actor_id, skills, materials };
    const input_hash = digest(input);
    const last = this.active(context.round_id, stage);
    if (last?.input_hash === input_hash) return last;
    const checklist_digest = digest(["checklist", context.round_id, input_hash, last?.checklist_digest ?? null]);
    const entry: Checklist = { ...input, input_hash, checklist_digest };
    this.store.run("INSERT INTO adjudication_checklists VALUES(?,?,?,?,NULL)",
      checklist_digest, context.round_id, stage, canonicalizeJson(entry));
    return entry;
  }

  confirm(context: Context, request: ConfirmChecklist) {
    if (!confirmationSchema.safeParse(request).success) throw new RuntimeError("ERR_INVALID_INPUT");
    const row = this.store.row("SELECT * FROM adjudication_checklists WHERE round_id=? AND checklist_digest=?",
      context.round_id, request.checklist_digest);
    if (!row) throw new RuntimeError("ERR_STALE_DRAFT");
    const entry = readChecklist(row);
    const current = this.prepare(context, { branch: request.branch, actor_id: entry.actor_id,
      stage: entry.stage, skills: entry.skills.map(skill => skill.name) });
    if (entry.checklist_digest !== current.checklist_digest) throw new RuntimeError("ERR_STALE_DRAFT");
    if (entry.skill_uses) {
      if (entry.skill_uses.some(use => use.reference !== request.reference)) throw new RuntimeError("ERR_STALE_DRAFT");
      return entry;
    }
    const skill_uses: SkillUse[] = entry.skills.map(({ content: _content, ...skill }) => ({ ...skill, stage: entry.stage,
      actor_id: entry.actor_id, method: "checklist", reference: request.reference, input_hash: entry.input_hash }));
    this.store.run("UPDATE adjudication_checklists SET confirmation_json=? WHERE checklist_digest=?",
      canonicalizeJson(skill_uses), entry.checklist_digest);
    return { ...entry, skill_uses };
  }

  trial(context: Context, bundle: TurnBundle, bundle_digest: string, rules: TurnRules, preview: TurnPreview) {
    const materials = this.materials(context);
    const { branch, round_id, base_node_hash, config, evidence, submissions } = materials;
    const checklist = this.active(round_id, "initial");
    const issues: string[] = [];
    const evidence_digest = digest(materials);
    const expected = checklist?.skill_uses?.map(use => use.name + "@" + use.version);
    if (!checklist?.skill_uses || digest(checklist.materials) !== evidence_digest ||
      digest(checklist.skill_uses) !== digest(bundle.skill_uses ?? []) ||
      digest(expected?.sort() ?? []) !== digest([...bundle.loaded_skills].sort())) issues.push("初裁规程、内容或确认版本与提交包不符");
    if (config.gm_mode && config.gm_mode !== bundle.gm_mode) issues.push("主持方式与配置不符");
    if (context.head.snapshot.economy_month !== undefined && bundle.rules_version !== "dynamic-market-v2") issues.push("经济规则版本不符");
    const current = evidence.cases.filter(record => !record.stale && record.action !== "link");
    const sources = current.flatMap(record => record.sources).filter(source => source.round_id === round_id);
    for (const record of current) if (record.action === "pending" && record.sources.some(source => source.phase === "activity")) {
      issues.push("活动动议待分流 " + record.case_id);
    }
    const items = submissions.flatMap(({ decision, content_hash }) => decision.items.map(item => {
      const source = sources.find(entry => entry.item_id === item.item_id && entry.seat_id === decision.seat_id && entry.content_hash === content_hash);
      if (!source) throw new RuntimeError("ERR_STALE_ROUND", "缺少冻结原单来源");
      const material = inspectItem(item, source, bundle, preview, evidence, context.head);
      issues.push(...material.issues.map(issue => source.seat_id + "/" + source.item_id + " " + issue));
      return material;
    }));
    const support = preview.snapshot.support && supportReview(preview.snapshot);
    const followups = implementationFollowups(preview.snapshot);
    for (const p of support?.pending ?? []) {
      if (p.reason === "review_due" && support?.positions.some(r => r.id === p.position && r.origin === "opening"))
        issues.push("请复核到期的支持估计并按 estimate_reviews 重算 " + p.position);
    }
    const body = { branch, round_id, base_node_hash, bundle_digest, evidence_digest, preview_digest: preview.preview_digest,
      conservation: preview.conservation, months: preview.months ?? [],
      diagnostics: this.diagnostics(round_id, bundle),
      ...(preview.snapshot.administration && { administration: preview.snapshot.administration }),
      ...(followups.length && { followups }),
      ...(support && { support }),
      bundle, rules, items, evidence, issues, initial_checklist: checklist?.checklist_digest ?? null };
    const last = this.latest(round_id);
    if (last && last.bundle_digest === bundle_digest && last.evidence_digest === evidence_digest &&
      last.preview_digest === preview.preview_digest &&
      last.initial_checklist === body.initial_checklist && last.decision?.decision !== "return" &&
      digest(last.diagnostics ?? []) === digest(body.diagnostics) && digest(last.issues) === digest(issues)) {
      return { review_digest: last.review_digest, issues };
    }
    const review_digest = digest(["review-v1", last?.review_digest ?? null, body]);
    this.store.run("INSERT INTO adjudication_reviews VALUES(?,?,?,?)", review_digest, round_id, bundle_digest,
      canonicalizeJson({ ...body, review_digest }));
    return { review_digest, issues };
  }

  decide(context: Context, request: ReviewTurn) {
    const parsed = reviewSchema.safeParse(request);
    if (!parsed.success) throw new RuntimeError("ERR_INVALID_INPUT");
    const { branch, decision, review_digest, reason, checklist_digest, reference, skill_uses } = parsed.data;
    const review = this.current(context);
    const request_hash = digest(parsed.data);
    if (!review || review.review_digest !== review_digest || review.stale) throw new RuntimeError("ERR_STALE_DRAFT");
    if (review.decision?.request_hash === request_hash) return review.decision;
    if (review.decision && review.decision.decision !== "pending") throw new RuntimeError("ERR_STALE_DRAFT", "已审签，请重新试算");
    let final = this.active(context.round_id, "final");
    if (checklist_digest && reference) final = this.confirm(context, { branch, checklist_digest, reference });
    if (decision === "approve") {
      if (review.issues.length) throw new RuntimeError("ERR_WORKFLOW", review.issues.join("，"));
      const initial = this.active(context.round_id, "initial");
      if (!final?.skill_uses || initial?.checklist_digest !== review.initial_checklist || initial?.actor_id !== final.actor_id ||
        (checklist_digest && final.checklist_digest !== checklist_digest) ||
        (final.materials as Review).review_digest !== review_digest || (skill_uses && digest(skill_uses) !== digest(final.skill_uses))) {
        throw new RuntimeError("ERR_REVIEW_REQUIRED", "请核实本次试算和主持规程");
      }
    }
    const result: Decision = { branch, decision, review_digest, reason, request_hash, at: this.now(),
      actor_id: final?.actor_id ?? "host", skill_uses: (final?.materials as Review | undefined)?.review_digest === review_digest ?
        final?.skill_uses ?? [] : [] };
    this.store.run("INSERT INTO adjudication_decisions VALUES(?,?)", review_digest, canonicalizeJson(result));
    return result;
  }

  approved(context: Context, bundleDigest: string) {
    const review = this.current(context);
    if (!review || review.stale || review.bundle_digest !== bundleDigest ||
      review.initial_checklist !== this.active(context.round_id, "initial")?.checklist_digest) throw new RuntimeError("ERR_STALE_DRAFT");
    if (review.decision?.decision !== "approve" || review.issues.length) throw new RuntimeError("ERR_REVIEW_REQUIRED", "试算尚未获准发布");
    const final = this.active(context.round_id, "final");
    if (!final?.skill_uses || (final.materials as Review).review_digest !== review.review_digest ||
      digest(final.skill_uses) !== digest(review.decision.skill_uses)) throw new RuntimeError("ERR_STALE_DRAFT");
    return { review_digest: review.review_digest, decision: review.decision, initial_checklist: review.initial_checklist,
      final_checklist: final.checklist_digest, ...(review.support && { support: review.support }), evidence: review.evidence, items: review.items, diagnostics: review.diagnostics };
  }
}
