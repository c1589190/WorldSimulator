import { activeAppointment, applyGovernmentChange, canonicalizeJson, effectiveGrants, politicalCaseStatus } from "@worldsim/core";

// 仅供显式选择的合成对照使用。党内意见、政府提案和两名任职者的独立签署分别留证。
export const POLITICAL_FIXTURE = {
  nominator: "SU/nominator", dissenter: "SU/dissenter",
  incumbent: "SU/person/premier", candidate: "SU/person/candidate", office: "SU/premier",
  seat: "government:SU/SU/premier", matter: "SU/succession", procedure: "SU/succession", case_id: "SU/appointment-review",
  profiles: {
    "actor:SU/nominator": { role: "联共（布）提名代表（合成）", objective: "向主持提出人民委员会主席继任议案，取得正式通知后按本案文本独立提案并决定是否签署。" },
    "actor:SU/dissenter": { role: "联共（布）复核代表（合成）", objective: "向主持提出留任异议，核实人选资格后独立决定是否同意换任，保留不同意见。" },
  },
};

const { nominator, dissenter, office, seat, matter, procedure, case_id, incumbent, candidate } = POLITICAL_FIXTURE;
const jurisdiction = "SU/personnel";
const evidence = { source: "scenario:default:political-fixture/v1", status: "estimated" };
const title = "人民委员会主席继任复核（合成）";
const nomination = `提名 ${candidate} 接替 ${incumbent} 担任 ${office}。`;
const objection = "否决本次换任，候选人资历证明不足，原任留任。";
const instructions = `本案仅审议以下提名。提名方用 propose 原文提交「${nomination}」。两席各自以 sign 明确同意本案。复核方如否决请用 amend 提交「${objection}」。沉默不构成同意。`;
const mandate = actor => matter + "/" + actor.split("/")[1];
const appointment = "SU/appointment/premier";
const successor = "SU/appointment/successor";
const voters = [
  { actor: nominator, office: "SU/finance", appointment: "SU/appointment/finance", role: "countersign", permissions: ["propose", "sign"] },
  { actor: dissenter, office: "SU/head", appointment: "SU/appointment/head", role: "approve", permissions: ["amend", "sign"] },
];

export function createPoliticalFixture(world) {
  return createSuccessionOpening(world, instructions);
}

// 共享任职、权限和独立复核程序。试局自行给出议事材料，离线答案不参与开局。
export function createSuccessionOpening(world, agendaText) {
  const government = world.government?.countries.SU;
  const from = government?.appointments[appointment]?.from;
  if (!from || world.tick !== 0 || activeAppointment(government, office, from)?.person !== incumbent ||
    voters.some(row => activeAppointment(government, row.office, from)?.id !== row.appointment) ||
    new Set(voters.map(row => government.appointments[row.appointment].person)).size !== 2) {
    throw new Error("合成任免需要默认苏联开局的原任和两名独立签署人");
  }
  const power = (node, role) => ({ kind: "put_power", power: { id: procedure + "/" + role, node, role, subject: procedure, evidence } });
  // applyGovernmentChange 深拷贝开局。此处只添加制度与待议文本，任何实际换任都必须另行走 enact。
  return applyGovernmentChange(world, {
    country: "SU", date: from, mode: "correction", reason: title, evidence,
    operations: [
      { kind: "put_person", person: { id: candidate, name: "继任候选人（合成）", evidence } },
      power(voters[0].office, "propose"), ...voters.map(row => power(row.office, row.role)),
      { kind: "put_procedure", procedure: { id: procedure, subject: procedure, evidence, steps: voters.map((row, i) => ({
        id: row.role, role: row.role, body: row.office, quorum: 1, threshold: 1, ...(i ? { independent_of: [voters[0].role] } : {}),
      })) } },
    ],
    political: [
      { kind: "configure", jurisdictions: [{ id: jurisdiction, name: "合成人事议事范围", parent: "SU", country: "SU" }],
        actors: voters.map(({ actor }) => ({ id: actor, kind: "party", party: "VKP_b", jurisdiction: "SU", mode: "ai_agent",
          name: POLITICAL_FIXTURE.profiles["actor:" + actor].role })),
        grants: voters.map(row => ({ id: mandate(row.actor), actor: row.actor, jurisdiction, matter, from, source: evidence.source,
          permissions: row.permissions, target: { kind: "office", id: row.office, appointment: row.appointment } })),
      },
      { kind: "open_matter", matter: { id: matter, title, text: agendaText, kind: "bill", jurisdiction, proposer: nominator,
        steps: [], signers: [nominator, dissenter], deadline: "1936-12-31" } },
    ],
  });
}

export function fixtureInitiative(briefing) {
  if (!Object.hasOwn(POLITICAL_FIXTURE.profiles, briefing.seat_id)) return undefined;
  if (briefing.turn > 1) return { activity_status: "quiet", items: [], summary: "继续观察已提交事项。" };
  const proposer = briefing.seat_id === "actor:" + nominator;
  const detail = proposer ? nomination : "候选人资历证明不足，主张留任，请同案复核。";
  return { activity_status: "active", items: [{ item_id: "succession", kind: "policy_initiative",
    title: proposer ? "请求办理主席继任" : "主席继任异议", detail: matter + " · " + detail,
    visibility: "direct", target_seat_id: seat }], summary: detail };
}

// 仅由离线模型替身使用。正式办理只读实际收到的原单，不读取对照组别。
export function fixturePoliticalReply(docket, appoint) {
  const actions = [];
  for (const grant of docket.grants) {
    if (docket.id !== matter || grant.id !== mandate(docket.actor)) continue;
    const submit = input => actions.push({ grant: grant.id, input });
    if (docket.actor === nominator) {
      submit({ kind: "propose", text: nomination });
      submit({ kind: "sign" });
    } else if (docket.actor === dissenter) submit(appoint ? { kind: "sign" } : { kind: "amend", text: objection });
  }
  return { actions };
}

function publish(runtime, host, drafts) {
  if (!drafts.length) return [];
  runtime.approveDeliveries(host, drafts);
  return runtime.deliver(host, drafts);
}

export function stageFixtureAgenda(runtime, host, branch = "main") {
  const head = runtime.worldView(host, branch);
  const agenda = head.snapshot.politics.matters[matter];
  if (agenda?.phase !== "negotiation" || head.sim_date > agenda.deadline) return [];
  const sent = runtime.deliveries(host, branch);
  const needed = voters.filter(({ actor }) => effectiveGrants(head.snapshot, actor, head.sim_date).some(g => g.id === mandate(actor)) &&
    !sent.some(({ payload }) => payload.political?.id === matter && payload.political.actor === actor &&
      payload.political.revision === agenda.revision));
  return needed.length ? publish(runtime, host, runtime.stagePoliticalAgenda(host, branch, matter, needed.map(row => row.actor))) : [];
}

function effects(date) {
  return [{ kind: "end_appointment", appointment }, { kind: "assign", appointment: {
    id: successor, office, person: candidate, kind: "incumbent", from: date, evidence,
  } }];
}

export function resolveFixture(runtime, host, branch = "main") {
  let head = runtime.worldView(host, branch);
  const commit = draft => {
    const preview = runtime.previewGovernmentChange(host, draft);
    if (preview.blockers.length) throw new Error(preview.blockers.map(row => row.path + " " + row.message).join("，"));
    head = runtime.commitGovernmentChange(host, draft, preview.digest);
  };
  const requests = runtime.politicalRequests(host, branch, matter);
  const pending = requests.filter(row => row.state === "pending").map(row => row.record.id);
  if (pending.length) commit(runtime.savePoliticalIntake(host, branch, matter, pending));

  const agenda = head.snapshot.politics.matters[matter];
  if (agenda.text !== instructions || agenda.revision !== 1 || agenda.jurisdiction !== jurisdiction) {
    throw new Error("议案已修订，须另行核对提名与同意范围");
  }
  // 历史原单也必须能从本分支实发通知和受理记录反查。手填 register_actions 不能充作签名。
  const records = agenda.records.filter(record => requests.some(row => row.state !== "stale" &&
    canonicalizeJson(row.record) === canonicalizeJson(record)));
  const government = head.snapshot.government.countries.SU;
  const existing = government.cases[case_id];
  const result = (status, reason) => {
    const drafts = runtime.deliveryDrafts(host, branch).filter(row => row.kind === "authority" &&
      ["draft", "approved"].includes(row.state) && row.payload.authority.lost.some(g => g.matter === matter));
    const note = title + " · " + matter + " · " + reason;
    publish(runtime, host, drafts.map(row => row.payload.note === note ? row : runtime.reviseDelivery(host, row, note)));
    return { status, reason, matter, node_hash: head.node_hash, records: records.map(row => row.id),
      ...(head.snapshot.government.countries.SU.cases[case_id] ? { case_id } : {}) };
  };
  const success = () => result("appointed", "两名独立任职者已签署并完成法定程序，继任正式生效。");
  const reject = () => result("retained", objection);
  if (existing?.applied) return success();
  if (existing && politicalCaseStatus(existing, head.sim_date) === "rejected") return reject();

  const authorized = (actor, kind) => records.filter(record => record.actor === actor && record.input.kind === kind &&
    record.grant === mandate(actor) && effectiveGrants(head.snapshot, actor, head.sim_date)
      .some(grant => grant.id === record.grant && grant.permissions.includes(kind)));
  const proposals = authorized(nominator, "propose");
  const objections = authorized(dissenter, "amend");
  const yes = authorized(dissenter, "sign").length > 0;
  const no = objections.length === 1 && objections[0].input.text === objection;
  if (proposals.length !== 1 || proposals[0].input.text !== nomination || !authorized(nominator, "sign").length ||
    yes === no || (yes && objections.length) || agenda.deadline < head.sim_date) {
    return result("retained", "未取得明确提名和独立同意，原任继续履职，待主持复核。");
  }
  const date = head.sim_date;
  const change = { country: "SU", date, evidence: { status: "verified", source: [matter, ...records.map(row => row.id)].join("/") } };
  const close = voters.map(({ actor }) => ({ kind: "revoke", grant: mandate(actor) }));
  const actions = effects(date);
  if (!existing) {
    const opening = { kind: "open_case", id: case_id, title, office: voters[0].office,
      person: government.appointments[voters[0].appointment].person, procedure, effects: actions };
    const steps = voters.map(row => ({ kind: "record_step", case_id, step: row.role, mode: "vote",
      votes: [{ office: row.office, person: government.appointments[row.appointment].person,
        choice: row.actor === dissenter && no ? "no" : "yes" }] }));
    commit(runtime.saveGovernmentDraft(host, { branch }, { ...change, mode: "procedure",
      reason: no ? objection : "受理正式提名并登记独立签署", operations: [opening, ...steps],
      political: no ? close : [{ kind: "freeze_vote", matter }, { kind: "enact_matter", matter }] }));
    if (no) return reject();
  }
  const passed = head.snapshot.government.countries.SU.cases[case_id];
  if (!yes || agenda.phase === "rejected" || head.snapshot.politics.matters[matter].phase !== "enacted" ||
    passed.evidence.source !== change.evidence.source || passed.procedure.id !== procedure) {
    throw new Error("政府程序与本次议事原单不一致");
  }
  commit(runtime.saveGovernmentDraft(host, { branch }, { ...change, mode: "enact", case_id,
    reason: "依正式批准的提名办理交接", operations: actions, political: close }));
  return success();
}
