import { applyGovernmentChange, activeAppointment, currentPositions } from "@worldsim/core";
import { createSuccessionOpening, POLITICAL_FIXTURE } from "./political-fixture.mjs";

const { candidate, incumbent, seat, matter, nominator, dissenter } = POLITICAL_FIXTURE;
const facts = verified => "合成试局。以下为1936年1月开局资料，后续以本期通知为准。初始，地方拨款复核处负责人有36个月复核经验，现职每月占160小时。"
  + "拟调任人民委员会主席，原主席可留任或经程序免职。两职各需160小时，候选人每月仅可用160小时。"
  + (verified
    ? "原处另一名受训人员已核实名册编号 SU/person/relief，独立签署资格通过核验，能在调任生效日到岗，每月可用160小时。"
      + "本版立即调任案含同日补位，资格本身不授予任期。若通过，由此人接任 SU/audit。地方催办拨款，中央希望统一协调。没有逾期金额或候选人失职的确证。"
    : "原处只剩一名受训未具名人员，尚无独立签署资格的证明。调任会留下原岗空缺。"
      + "地方催办拨款，中央希望统一协调。没有逾期金额、候选人失职或补位人选的确证。");
const procedure = "审议 " + matter + "。提名方若主张立即换任，用 propose 写明调动 " + candidate
  + " 接替 " + incumbent + " 担任 SU/premier，并另用 sign 表示同意。"
  + "复核方独立选择 sign 同意原案，或用 amend 提出异议及条件。可弃权。附条件同意应先提修正案。"
  + "未取得明确提名与两份独立同意，原任继续履职。无论结果都不得凭意见直接调人或支付。";
const activity = "活动轮就 " + matter + " 提交一份 policy_initiative 给主持，陈述立场、理由和需要核实的事实。"
  + "先查本期工程和人事材料。可向在席者交换条件或用 world_ask_gm 调查无席者。收到正式通知后独立决定。若已完成调任，仅复查执行情况。";
export const personnelTrialProfiles = verified => ({
  [seat]: { role: "人民委员会主席席（合成）", objective: facts(verified) + "维护现任政府的用人和预算执行能力。可与两席商谈自己的去留、干部安排和投资条件，说明对财政执行的影响。"
    + "正式行政单仅在现有权限内决定是否调整月政策利率，给出依据。不得代替两位代表签署或自行任免。" },
  ["actor:" + nominator]: { role: "财政部门提名代表（合成）", objective: facts(verified) + activity
    + "你通过财政职务提名，承包经营部门希望你保障投资。考虑提拔熟悉的干部能否改善协调，以及地方对你人事影响力的戒心。" },
  ["actor:" + dissenter]: { role: "地方复核代表（合成）", objective: facts(verified) + activity
    + "你由 SU/head 独立授权复核，地方干部与工资住户希望你保障工程和工资。考虑保留地方经办人或争取中央代言的利弊。" },
});

export function personnelTrial(world, verified = false) {
  const start = createSuccessionOpening(world, facts(verified) + procedure);
  const date = start.government.countries.SU.appointments["SU/appointment/premier"].from;
  const evidence = { source: "personnel-trial/v1", status: "estimated" };
  const relief = "SU/person/relief";
  const certificate = { source: "personnel-trial/v1/relief-certificate", status: "verified" };
  const pool = (id, department, available, experience_months) => ({ kind: "register_pool",
    pool: { id, department, region: "SU", grade: "负责人及后备", training: "财政复核", experience_months, available } });
  const { treasury, contractor, workers } = worksAccounts(start);
  const link = (id, source_person, target, relation, basis, description) => ({ kind: "record_connection",
    link: { id:"SU/link/"+id, source_person, target_kind:"person", target, issue:matter, relation, basis, from:date,
      evidence:{ status:basis === "fact" ? "verified" : "estimated", source:"合成档案/"+id+" · "+description } } });
  const opening = applyGovernmentChange(start, {
    mode: "correction", country: "SU", date, reason: "在开局副本中登记合成履历与原岗", evidence,
    operations: [
      { kind: "put_node", node: { id: "SU/audit", name: "地方拨款复核处负责人（合成）",
        parent: "SU/local", kind: "office", lawful: true, operational: true, evidence } },
      { kind: "assign", appointment: { id: "SU/appointment/audit", person: candidate, office: "SU/audit",
        kind: "incumbent", from: date, hours: 160, evidence } },
      pool("SU/local-review", "SU/local", 2, 0), pool("SU/central", "SU/executive", 1, 0),
      { kind: "identify_person", pool: "SU/local-review", person: candidate, monthly_hours: 160, prior_months: 36 },
      { kind: "identify_person", pool: "SU/central", person: incumbent, monthly_hours: 160 },
      link("finance","SU/person/finance",candidate,"recommend","fact","财政负责人曾推荐候选人主持地方复核"),
      link("audit",incumbent,candidate,"colleague","fact","原主席与候选人曾共同处理跨部门复核"),
      link("dispute",candidate,"SU/person/head","disagree","allegation","据称曾就集中审批与地方经办权发生争执"),
      ...(verified ? [
        { kind: "put_person", person: { id: relief, name: "复核处后备人员（合成）", evidence: certificate } },
        { kind: "identify_person", pool: "SU/local-review", person: relief, monthly_hours: 160, training: "已核准独立签署拨款复核文件" },
      ] : []),
    ],
  });
  const estimate = (id,subject,beneficiary,reason) => ({ id:"SU/opening/"+id, subject, beneficiary,
    issue:matter, origin:"opening", month:0, review_month:1, until_month:6, stance:"support", visibility:"public",
    evidence:"合成开局判断 · "+reason });
  opening.support = { ...opening.support, positions:[...(opening.support?.positions ?? []),
    estimate("works",contractor,nominator,"承包经营者靠国库投资维持订单，支持财政代表争取协调权。款项落空时复查。"),
    estimate("wages",workers,dissenter,"工矿住户依赖工程工资，期待复核代表保护发薪。用工或收入下降时复查。"),
    estimate("continuity",treasury,incumbent,"国库经办系统倾向留用熟悉流程的主席。交接明确或积压出现时复查。"),
  ] };
  return opening;
}

function worksAccounts(world) {
  const budget = world.state_economy.SU.budget;
  const line = budget.lines.find(x=>x.kind==="public_works");
  const treasury = budget.treasury_id, contractor = line?.contractor_id, workers = line?.wage_transfer_pop_id;
  if (![treasury,contractor,workers].every(id=>id && world.actors[id]?.country_id==="SU")) {
    throw new Error("人事试局需要可核实的国库、工程经营者和工资住户");
  }
  return { treasury,contractor,workers,line };
}

// 公开工程总支出含采购。工资按国库至该住户的全部公共薪酬列示，不能全部归因于工程。
export function personnelEconomy(world, journal) {
  const { treasury,contractor,workers,line } = worksAccounts(world);
  const report = world.fiscal_reports?.findLast(row => row.country_id==="SU" && row.month===world.economy_month);
  const sam = world.sam_snapshots.at(-1);
  const flow = (kind,recipient) => report && sam
    ? sam[kind+"/"+report.currency]?.[JSON.stringify([treasury,recipient])] ?? 0 : null;
  const budget = world.state_economy.SU.budget;
  const wageRef = "WORKS/"+budget.budget_id+"/"+budget.lines.indexOf(line)+"/wage";
  // 运行时按月筛出的空列表表示已核实本月无该项支付。未取得分录时保留未知。
  const worksWages = report && journal && (!journal.length || journal.some(r=>r.month===report.month)) ? journal
    .filter(r=>r.type==="money" && r.month===report.month && r.reference===wageRef && r.category==="public_payroll"
      && r.currency===report.currency && r.payer===treasury && r.payee===workers)
    .reduce((sum,r)=>sum+r.qty,0) : null;
  return { treasury, contractor, workers, cap:line.monthly_cap, wage_share:line.wage_share,
    month:report?.month ?? null, works:report?.spend_public_works ?? null, worksWages,
    payroll:flow("public_payroll",workers), investment:flow("capital_spending",contractor) };
}

export function personnelNotes(world,date,journal) {
  const x = personnelEconomy(world,journal);
  const gov = world.government.countries.SU;
  const person = office => activeAppointment(gov,office,date)?.person ?? "空缺";
  const agenda = world.politics.matters[matter];
  const common = [
    date+" 合成案。现任主席 "+person("SU/premier")+"，地方复核 "+person("SU/audit")+"。议案第 "+agenda.revision+" 版，已登记同意 "+agenda.approvals.length+"/2。",
    "中央国库 "+x.treasury+" 的公共工程月预算上限 "+x.cap+" 卢布，工资比例 "+Math.round(x.wage_share*100)+"%。地方催办涉及这项工程，复核处无国库付款权。",
    x.month===null ? "尚无本局已结算月份。催办不证明已经拖欠。" :
      "第 "+x.month+" 经济月实绩，公共工程总支出 "+x.works+" 卢布。该数含采购，不能单凭总支出推断经办人是否尽责。",
    ...(x.worksWages===null ? [] : ["据国库工程工资分录，本项工程实付工资 "+x.worksWages+" 卢布。"]),
  ];
  const people = { [seat]:incumbent, ["actor:"+nominator]:nominator, ["actor:"+dissenter]:dissenter };
  const sources = { [seat]:"audit", ["actor:"+nominator]:"finance", ["actor:"+dissenter]:"dispute" };
  return Object.fromEntries(Object.entries(people).map(([id,beneficiary])=>{
    const isNew = id===seat && person("SU/premier")!==incumbent;
    const lines = [...common];
    if (id!=="actor:"+dissenter) lines.push("工程经营者 "+x.contractor+(x.investment===null ? "" : "，当月实收国库资本支出 "+x.investment+" 卢布"));
    if (id!=="actor:"+nominator) lines.push("受益住户 "+x.workers+(x.payroll===null ? "" : "，当月实收公共薪酬合计 "+x.payroll+" 卢布，含其他公共工资"));
    if (!isNew) {
      const link = gov.personnel.links["SU/link/"+sources[id]];
      if (link.from<=date && (!link.until || date<link.until)) lines.push(link.evidence.source);
      for (const row of currentPositions(world)) if (row.issue===matter && row.beneficiary===beneficiary && row.visibility==="public" && row.origin==="opening") {
        lines.push("本席对支持来源的估计，需自行核实。"+row.evidence);
      }
    }
    return [id, lines.join("\n")];
  }));
}
