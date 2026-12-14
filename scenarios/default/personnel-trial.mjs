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
const conditions = "财政压力试局。调任前须复核岗提供交接清单、财政岗确认工程工资排期及至少20万卢布支付能力。调任时主席和复核岗同日足额补位，调任后由财政复查工程支付。缺件则暂缓。";
export const auditSeat="government:SU/SU/audit";
export const personnelTrialProfiles = (verified, pressure = false, office = false) => ({
  ...(office && { [auditSeat]:{ role:"地方拨款复核处负责人（合成）",
    objective:facts(verified)+conditions+"交接关系到本人去留。独立核对本人获发的未结申请数额，依本人的意愿决定是否签收、拒绝或延期。你无权代签任免或调动国库。"} }),
  [seat]: { role: "人民委员会主席席（合成）", objective: facts(verified) + "维护现任政府的用人和预算执行能力。可与两席商谈自己的去留、干部安排和投资条件，说明对财政执行的影响。"
    + (pressure ? conditions + "可提请按程序调整人员配置。正式行政单可在有效委托内调整工程投资、民生支出、税率或月利率，也可维持。工程投资用 UpdateBudgetLine，kind=public_works，good_id=steel，明确 monthly_cap 和 wage_share。给出取舍与依据。不得代签或自行任免。"
      : "正式行政单仅在现有权限内决定是否调整月政策利率，给出依据。不得代替两位代表签署或自行任免。") },
  ["actor:" + nominator]: { role: "财政部门提名代表（合成）", objective: facts(verified) + activity
    + "你通过财政职务提名，承包经营部门希望你保障投资。考虑提拔熟悉的干部能否改善协调，以及地方对你人事影响力的戒心。" },
  ["actor:" + dissenter]: { role: "地方复核代表（合成）", objective: facts(verified) + activity
    + "你由 SU/head 独立授权复核，地方干部与工资住户希望你保障工程和工资。考虑保留地方经办人或争取中央代言的利弊。" },
});

export function personnelTrial(world, verified = false, pressure = false, office = false) {
  if (office && !pressure) throw new Error("经办试局需有压力事项");
  if (pressure && !verified) throw new Error("财政压力试局需要具名后备");
  const start = createSuccessionOpening(world, facts(verified) + (pressure ? conditions : "") + procedure);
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
  if (pressure) {
    const budget = opening.state_economy.SU.budget;
    const works = budget.lines.find(line => line.kind === "public_works");
    const payer = opening.actors[treasury];
    // 合成冲击仅改变开局分配，保持全国同币现金总量。
    const local = opening.actors["SU-CENTER/local"];
    local.cash += payer.cash - 220000;
    payer.cash = 220000;
    opening.state_economy.SU.tax_code.corporate_profit_tax = 0.015;
    works.monthly_cap = 380000;
    works.wage_share = 0.55;
    opening.market_zones["SU-CENTER"].prices.steel *= 1.5;
    const application = { id: "SU/works/backlog", office: "SU/audit", subject: "SU/works/approval",
      amount: 480000, amount_per_hour: 400 };
    budget.lines.push({ kind: "public_works", contractor_id: contractor, priority: 3, monthly_cap: 60000, application });
    const gov = opening.government.countries.SU;
    gov.powers["SU/works/review"] = { id: "SU/works/review", node: "SU/audit", subject: application.subject, role: "execute", evidence };
    for (const pos of opening.support.positions) if (pos.issue === matter) pos.cash_trigger = 0.2;
    opening.politics.matters[matter].implementation = { procedure: matter, tasks: [
      { id: "inventory", stage: "before", office: "SU/audit", requirement: "未结事项与双方签收清单" },
      { id: "payroll", stage: "before", office: "SU/finance", requirement: "财政确认工资排期",
        payroll: { budget: budget.budget_id, line: budget.lines.indexOf(works), amount: 200000 } },
      { id: "chair", stage: "together", office: "SU/premier", person: candidate, hours: 160 },
      { id: "relief", stage: "together", office: "SU/audit", person: relief, hours: 160 },
      { id: "review", stage: "after", office: "SU/finance", requirement: "复核国库工程实付", due_month: 4 },
    ] };
  }
  if (office) {
    const gov=opening.government.countries.SU;
    opening.government.identity_policy="person";
    const basic=()=>({mode:"ai_agent",actor_ids:[],mandate_ids:[],query_views:[]});
    gov.nodes["SU/audit"].access=basic();
    for (const [actor,name] of [[nominator,"finance"],[dissenter,"head"]]) {
      const grant=opening.politics.grants[matter+"/"+actor.split("/")[1]];
      const term=gov.appointments["SU/appointment/"+name];
      term.hours=160;
      gov.nodes["SU/"+name].access={...basic(),representation:{kind:"political",
        seat_id:"actor:"+actor,subject:actor,appointment:term.id,from:date,
        political_grant_ids:[grant.id],source:"财政压力试局，限本人任期的独立职务委托"}};
    }
    const work=opening.state_economy.SU.budget.lines.find(line=>line.application)?.application;
    if (!work) throw new Error("经办试局缺少待复核的项目");
    work.learning={training:"拨款复核实务",hours_to_standard:320,start_fraction:0.4};
    gov.personnel.profiles[candidate].training=work.learning.training;
    for (const task of opening.politics.matters[matter].implementation.tasks) {
      if (task.id==="inventory") task.filing={hours:16,applications:[work.id],cosigners:["SU/premier"]};
      if (task.id==="payroll") task.filing={hours:8};
      if (task.id==="review") task.filing={hours:8,applications:[work.id]};
    }
  }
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
  const backlog = world.administration?.["SU/works/backlog"];
  const common = [
    ...(agenda.implementation ? [conditions,
      "合成开局中央国库现金22万，地方留存增加，企业利润税率1.5%，中心区钢材开价上调50%。另有48万元待复核旧工程，每工时可核400，每月最多付6万。工程总支出含旧工程，工资分录仅指主工程。",
      "旧工程待复核 " + (backlog?.pending ?? 480000) + "，已准未付 " + (backlog?.payable ?? 0) +
      "。人员配置可提请主持办理。关键疑问可用 world_ask_gm 并设 wait_ms=45000。",
      "已核验材料 " + (agenda.certificates?.map(c => c.task).join("、") || "无")] : []),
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
      for (const row of currentPositions(world)) if (row.stance!=="withdraw" && row.issue===matter && row.beneficiary===beneficiary && row.visibility==="public" && row.origin==="opening") {
        lines.push("本席对支持来源的估计，需自行核实。"+(row.strength ? "强度 "+row.strength+"/5。" : "")+row.evidence);
      }
    }
    return [id, lines.join("\n")];
  }));
}
