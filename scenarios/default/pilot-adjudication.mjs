import { regionalSelection } from "./regional-fixture.mjs";
import { join } from "node:path";
import { attachGmSkills, loadProjectSkills, verifyArchivedSkills, runDecisionAgents, SeatMailCoordinator } from "@worldsim/decision-agent";
import { POLITICAL_FIXTURE, resolveFixture, stageFixtureAgenda } from "./political-fixture.mjs";
import { readOptional, replaceFile } from "./pilot-settlement.mjs";

const branch = "main";
const pending = d => d.state === "draft" || d.state === "approved";
const ref = ({ draft_id, version, digest }) => ({ draft_id, version, digest });

export function pilotOptions(values) {
  const fixture = values["political-fixture"];
  if (fixture && (!["appoint", "retain"].includes(fixture) || !values["mock-llm"])) {
    throw new Error("--political-fixture 须为 appoint 或 retain，且只能配合 --mock-llm 使用");
  }
  const support = values["support-fixture"];
  if (support && (!["withdraw","missed","delivered"].includes(support) || !values["mock-llm"] || fixture ||
      values["enable-search"] || values["economy-version"] !== "dynamic-market-v2" || values.countries ||
      (values["months-per-turn"] && values["months-per-turn"] !== "2"))) {
    throw new Error("支持对照仅用于独立的离线两个月回合，须指定 --mock-llm --support-fixture withdraw|missed|delivered");
  }
  const regional = values["regional-fixture"];
  const roster = values["regional-config"];
  if ((regional || roster) && (fixture || support || (regional && (roster || !values["mock-llm"] ||
      !["full","demand"].includes(regional) || values.countries || values["enable-search"] ||
      values["economy-version"] !== "dynamic-market-v2" ||
      (values["months-per-turn"] && values["months-per-turn"] !== "1"))))) {
    throw new Error("大区样例仅用于独立的单月离线对照 --mock-llm --regional-fixture full|demand");
  }
  const office = Boolean(values["office-trial"]);
  const personnel = office || Boolean(values["personnel-trial"]);
  const verifiedDeputy = office || Boolean(values["verified-deputy"]);
  const pressure = office || Boolean(values["fiscal-pressure"]);
  if (pressure && !verifiedDeputy) throw new Error("--fiscal-pressure 须同时使用 --personnel-trial --verified-deputy");
  if (verifiedDeputy && !personnel) throw new Error("--verified-deputy 只适用于 --personnel-trial");
  if (personnel && (fixture || support || roster || regional || values["mock-llm"] ||
      (values.countries && values.countries.toUpperCase() !== "SU"))) {
    throw new Error("--personnel-trial 是独立的 SU 真人或模型主持试局，不可与离线替身或其他名册混用");
  }
  const offline = Boolean(fixture || support || regional);
  const enabled = values["political-review"] || offline || personnel || Boolean(roster);
  if (enabled && !values["activity-round"]) throw new Error("政治审签须启用活动轮");
  if (fixture && values.countries && values.countries.toUpperCase() !== "SU") throw new Error("合成任免对照仅适用于 SU");
  const gmMode = offline ? "hybrid" : values.reviewer ?? "human";
  if (!["human", "llm", "hybrid"].includes(gmMode)) throw new Error("--reviewer 须为 human、llm 或 hybrid");
  const interruptAt = values["mock-interrupt"];
  if (interruptAt && (!values["mock-llm"] || !["before-freeze","after-commit", "after-summary", "after-receipt",
    "after-government", "before-review"].includes(interruptAt))) throw new Error("中断测试仅适用于离线替身及已知检查点");
  return { interruptReceipt: interruptAt === "after-receipt", enabled, fixture, support, regional, personnel, verifiedDeputy, pressure, office, roster, offline, gmMode, live: enabled && !offline, actor: offline ? "offline-fixture" : values["gm-actor"] ?? "GM",
    interrupt(at) {
      if (interruptAt === at) throw new Error("离线中断测试 " + at);
    } };
}

// Keep the selected workflow immutable across restarts. Only public profile data is persisted.
export async function checkPilotConfig(directory, resuming, policy, seats, rulesVersion) {
  const file = join(directory, "pilot-policy.json");
  const prior = JSON.parse(await readOptional(file, "null"));
  const selected = {
    version: 1, enabled: policy.enabled, fixture: policy.fixture ?? null, ...(policy.support && { support: policy.support }), gm_mode: policy.gmMode,
    actor: policy.actor, rules: rulesVersion, ...(policy.personnel && { personnel_trial: 2 }),
    ...(policy.scenario && { scenario:policy.scenario }),
    ...(policy.pressure && { fiscal_pressure: true }),
    ...(policy.office && {office_trial:true}),
    ...(policy.verifiedDeputy && { verified_deputy: true }),
    ...(policy.regions && { regions: policy.regions, schedule: policy.regional ?? "host" }),
    seats: seats.map(s => [s.id, s.role, s.objective]).sort(([a], [b]) => a.localeCompare(b)),
  };
  if (resuming) {
    if (!prior && !policy.enabled && !policy.scenario) return;
    if (JSON.stringify(prior) !== JSON.stringify(selected)) throw new Error("续跑须沿用原分支的政治审签配置、角色目标和席位清单");
  } else if (policy.enabled || policy.scenario) {
    await replaceFile(file, JSON.stringify(selected) + "\n");
  }
}

export function createPilotHost({ runtime, host, gm, policy, seats, directory, timeoutMs, recordAttempts }) {
  const status = () => gm.call("gm_adjudication_status", { branch });
  const call = (name, args) => gm.call(name, { branch, ...args });
  const names = new Set(seats.map(s => s.id));
  const { fixture, live, interrupt } = policy;

  async function changed(state, description) {
    process.stderr.write("[pilot] 待主持处理 " + description + "\n");
    const result = await runtime.waitForAdjudication(host, branch, state.revision, Math.min(timeoutMs, 600_000));
    if (result.reason !== "changed") {
      const error = new Error("主持尚未完成" + description + "，保留待办，可用 --resume 接续");
      error.code = "PILOT_PAUSED";
      throw error;
    }
    return status();
  }

  async function schedule() {
    if (!policy.regions) return null;
    let state = await status();
    while (state.regional?.enabled && !state.regional.current) {
      if (policy.regional) return call("gm_confirm_regional_plan", regionalSelection(state.regional, policy.regional));
      state = await changed(state, "用 gm_confirm_regional_plan 核准本期代表及代管范围");
    }
    return state.regional?.current ?? null;
  }

  let confirmedSkills;
  async function configure() {
    const state = await status();
    if (!policy.enabled) {
      if (state.config) throw new Error("本分支已选择政治审签，禁止以自动模式续跑");
      return;
    }
    if (!state.config) {
      await call("gm_configure_adjudication", {
        confirmed: policy.offline, gm_mode: policy.gmMode, skills: loadProjectSkills(undefined, Boolean(policy.regions)),
        participants: seats.map(s => ({ seat_id: s.id, goal: s.objective ?? s.role })),
      });
    }
    let proposed = await status();
    while (!proposed.config?.confirmed) proposed = await changed(proposed, "确认参演配置");
    const config = proposed.config;
    if (config.gm_mode !== policy.gmMode || config.participants.length !== seats.length ||
        seats.some(s => !config.participants.some(p => p.seat_id === s.id && p.goal === (s.objective ?? s.role)))) {
      throw new Error("实际参演配置与已确认的主持选择不符");
    }
    confirmedSkills=verifyArchivedSkills(await call("gm_adjudication_skills"));
    for (const row of config.skills) {
      if (!confirmedSkills.some(s=>s.name===row.name&&s.version===row.version&&s.content_hash===row.content_hash))
        throw new Error("归档与已确认规程不符，尚未发起决策请求");
    }
  }

  // Delivery and signature are different operations. A cursor or a timeout is never a vote.
  async function drafts(filter, settlement = false) {
    for (;;) {
      const state = live ? await status() : undefined;
      const list = (await call("gm_list_delivery_drafts")).filter(d => pending(d) && names.has(d.seat_id) && filter(d));
      if (!list.length) return;
      if (live) {
        await changed(state, "审发 " + [...new Set(list.map(d => d.kind))].join("、"));
        continue;
      }
      if (!(settlement && policy.interruptReceipt) && list.every(d => ["invitation","activity","briefing","receipt"].includes(d.kind))) {
        for (let i = 0; i < list.length; i += 100) {
          const result = await call("gm_publish_deliveries", { versions: list.slice(i, i + 100).map(ref) });
          if (result.stale.length) throw new Error("常规材料已失效，请重核收件人或版本");
        }
        return;
      }
      const approval = list.filter(d => d.state === "draft").map(ref);
      if (approval.length) await gm.call("gm_approve_delivery", { versions: approval });
      if (settlement) {
        const first = list.find(d => d.kind === "receipt");
        if (first) {
          await gm.call("gm_deliver", { versions: [ref(first)] });
          interrupt("after-receipt");
          list.splice(list.indexOf(first), 1);
        }
      }
      if (list.length) await gm.call("gm_deliver", { versions: list.map(ref) });
      return;
    }
  }

  async function triage() {
    let state = await status();
    const active = c => !c.stale && c.action === "pending" && c.sources.some(s => s.phase === "activity");
    while (live && state.office_work?.length) {
      state = await changed(state,"按 gm_query_office_work 核对实收原单，用 gm_save_office_work 保存签办或退件草稿并审签发布");
    }
    while (state.cases.some(active)) {
      if (!fixture) {
        state = await changed(state, "动议分流");
        continue;
      }
      const row = state.cases.find(active);
      const related = state.cases.find(c => c.action === "open" && c.matter === POLITICAL_FIXTURE.matter);
      const nomination = row.sources.some(s => s.item_id === "succession" && Object.hasOwn(POLITICAL_FIXTURE.profiles, s.seat_id));
      const choice = !nomination ? { action: "defer", assignee: POLITICAL_FIXTURE.seat, revisit: "下一轮活动结束后",
        reason: "留待下一次核对民生供给资料" } :
        related ? { action: "link", target_case_id: related.case_id, reason: "同案保留两方关于资格的主张" } :
          { action: "open", matter: POLITICAL_FIXTURE.matter, reason: "召集有权席位审议同一继任事项" };
      await call("gm_route_case", { case_id: row.case_id, version: row.version, ...choice });
      state = await status();
    }
    return state;
  }

  async function politics(turn, options) {
    const state = await triage();
    const agendas = state.agendas;
    for (const agenda of agendas) {
      const { matter, seat_ids } = agenda;
      if (["enacted", "rejected", "expired"].includes(agenda.phase) || !seat_ids.length) continue;
      const voters = seats.filter(s => seat_ids.includes(s.id) && s.id.startsWith("actor:"));
      if (!voters.length) continue;
      if (fixture) stageFixtureAgenda(runtime, host);
      else {
        const before = runtime.deliveryDrafts(host, branch);
        const actors = voters.filter(s => !before.some(d => d.seat_id === s.id && d.base_node_hash === state.node_hash &&
          d.payload.political?.id === matter && (pending(d) || d.state === "delivered"))).map(s => s.id.slice(6));
        if (actors.length) await call("gm_stage_political_agenda", { matter, actors });
        await drafts(d => d.kind === "political" && d.payload.political?.id === matter);
      }
      const notified = voters.filter(s => runtime.seatPoliticalInbox(s.token)
        .some(row => row.message.payload.political?.id === matter));
      if (!notified.length) continue;
      const dispatch = (mail, recipients = notified) => runDecisionAgents({ ...options, mail, politicalAdjudication: true, seatSkill:confirmedSkills?.find(s=>s.name==="decision-seat-play"), politicalAgendaId: matter },
        recipients.map(s => ({ ...s, political_actor_id: s.id.slice(6) })));
      let results;
      if (live) {
        const window = await call("gm_open_political_mail", { matter,
          deadline: new Date(Date.now() + Math.max(timeoutMs * 4, 2_400_000)).toISOString() });
        try {
          const mail = new SeatMailCoordinator({ ...options, host: gm, phase: "decision", consultation: true,
            phaseId: window.phase_id, deadline: window.deadline }, seats);
          results = await mail.run(async () => {
            const first = await dispatch(mail);
            await recordAttempts("political", matter, 1, first);
            const missing = notified.filter(s=>first.some(r=>r.seat===s.id && r.status==="failed" &&
              ["timeout","transport_disconnect","provider_rate_limit"].includes(r.failure.category)));
            if (!missing.length || Date.now() >= mail.deadline) return first;
            const retry = await dispatch(mail, missing);
            await recordAttempts("political", matter, 2, retry);
            return first.map(r=>retry.find(s=>s.seat===r.seat) ?? r);
          });
        } finally {
          await call("gm_close_political_mail", { phase_id: window.phase_id });
        }
      } else results = await dispatch();
      if (!live) await recordAttempts("political", matter, 1, results);
      if (results.some(r => r.status === "failed")) throw new Error("议事原单未收齐，保留通知和已收原单，请核对席位记录");
    }
    if (fixture && turn === 1) {
      const result = resolveFixture(runtime, host);
      if (!result.case_id || result.status !== (fixture === "appoint" ? "appointed" : "retained")) {
        throw new Error("合成任免未按实际受理的独立意见完成程序");
      }
      const entry = (await status()).cases.find(c => c.action === "open" && c.matter === result.matter);
      if (!entry) throw new Error("未找到主持立案记录");
      if (!entry.government_case_id) await call("gm_route_case", {
        case_id: entry.case_id, version: entry.version, action: "open", matter: result.matter,
        government_case_id: result.case_id, reason: result.reason,
      });
      await replaceFile(join(directory, "political-result.json"), JSON.stringify(result) + "\n");
      interrupt("after-government");
    } else if (live) {
      let next = await status();
      while (next.agendas.some(a => a.requests.some(r => r.state === "pending"))) {
        next = await changed(next, "政治原单受理、预览与签发或延期");
      }
      // 受理议事原单不等于完成任免。等主持作出有据可查的处置后再锁定行政单。
      while (policy.personnel && next.cases.some(c => !c.stale && c.action === "open" &&
          c.matter === POLITICAL_FIXTURE.matter && !["applied", "rejected"].includes(c.procedure?.status))) {
        next = await changed(next, "关联已办结的任免程序，或明确登记暂缓或驳回的理由");
      }
    }
  }

  async function prepare(stage, skills) {
    const checklist = await call("gm_prepare_checklist", { stage, actor_id: policy.actor, skills });
    if (checklist.skill_uses?.length || stage === "final") return checklist;
    if (policy.offline) return call("gm_confirm_checklist", {
      checklist_digest: checklist.checklist_digest, reference: "offline-fixture/initial",
    });
    let current = await status();
    for (;;) {
      const item = current.checklists.find(c => c.checklist_digest === checklist.checklist_digest);
      if (!item || item.stale) return null;
      if (item.skill_uses?.length) return item;
      current = await changed(current, "确认初裁清单");
    }
  }

  async function sign(skills) {
    let state = await status();
    for (;;) {
      if (!state.review || state.review.stale) return null;
      const review = state.review;
      if (review.decision?.decision === "approve") return review.bundle_digest;
      // The offline referee returns the first proposal for a concrete reconsideration
      // condition. Exercise the same re-simulation and version checks as an edited GM trial.
      const reconsider = "下期收到对手方正式答复后复议";
      if (fixture && review.bundle.turn === 1 && review.bundle.rulings.some(r =>
        r.source_ref === "fx-coop" && r.outcome === "deferred" && !r.authority_basis.includes(reconsider))) {
        if (review.decision?.decision !== "return") {
          const checklist = await prepare("final", skills);
          await call("gm_review_turn", { review_digest: review.review_digest, decision: "return",
            reason: "外汇协作尚无对手方承诺，请补充复议条件", checklist_digest: checklist.checklist_digest,
            reference: "offline-fixture/return" });
        }
        const bundle = { ...review.bundle, rulings: review.bundle.rulings.map(r => r.source_ref === "fx-coop" ?
          { ...r, authority_basis: r.authority_basis + "。" + reconsider } : r) };
        const next = await gm.call("simulate_turn", { bundle, rules: review.rules }, undefined, 300_000);
        if (next.kind !== "valid" || next.review_digest === review.review_digest) throw new Error("改判未形成新的试算版本");
        state = await status();
        continue;
      }
      if (review.decision?.decision !== "return") {
        const checklist = await prepare("final", skills);
        interrupt("before-review");
        if (policy.offline) {
          if (policy.support && (!review.support || review.items.some(item => !item.commands.length))) {
            throw new Error("支持对照缺少实际审阅记录或合法命令");
          }
          if (review.issues.length) throw new Error("试算复核未通过 " + review.issues.join("，"));
          await call("gm_review_turn", { review_digest: review.review_digest, decision: "approve",
            reason: "离线对照核对独立议事记录、原单、暂缓项与试算实绩后同意发布",
            checklist_digest: checklist.checklist_digest, reference: "offline-fixture/final" });
          return review.bundle_digest;
        }
      }
      state = await changed(state, review.decision?.decision === "return" ? "修改后重新试算" : "试算复核与审签");
    }
  }

  return { configure, schedule, drafts, politics, status, prepare, sign,
    get seatSkill() { return confirmedSkills?.find(s=>s.name==="decision-seat-play"); },
    attach: (bundle, checklist) => attachGmSkills(bundle, checklist.skill_uses, policy.gmMode, Boolean(policy.regions),confirmedSkills) };
}
