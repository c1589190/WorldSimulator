import { applyGovernmentChange, newClaim, newWorld } from "@worldsim/core";
import { commodity, household, mandate, organization, plant, zone } from "../economy-crises/fixtures.mjs";

const date = "1936-01-01";
const source = "合成开局代表范围，供程序对照";
const seats = (country, roles) => roles.map(([role,trigger],i) => ({
  seat_id: "regional:" + country + "/" + (i+1), rank: i < 3 ? "standing" : "reserve",
  role, wake: "before_activity", trigger, offline_behavior: i === 4 ? "defer" : "hold",
}));

export function regionalFixture() {
  let world = newWorld();
  commodity(world,"parts",1,"industrial");
  const regions = [];
  const fixed = [];
  const profiles = {};
  for (const country of ["SU","US"]) {
    const su = country === "SU";
    const areas = su ? ["Volga","Urals"] : ["Michigan","Ohio"];
    for (const area of areas) zone(world,area,country,"b",{ parts: 1 });
    const slots = seats(country, su ? [
      ["地方党政领导集团","投资或干部议题"],["工业管理集团","工业投资"],["地方内务机关","机构争议"],
      ["农业管理集团","重大征购"],["独立地方派系","人事分歧"],
    ] : [
      ["地方执政集团","州政议题"],["大工业资本集团","产业协调"],["产业工人组织","工资争议"],
      ["地方反对党","选举争议"],["独立资本派系","劳资协议分歧"],
    ]);
    const tasks = [];
    const add = (subject,area,issue,eligible,action = "record_support",extra = {}) => {
      if (!world.actors[subject]) organization(world,subject,area,120);
      const id = subject + "/" + issue;
      mandate(world,id,subject,action,subject);
      tasks.push({ id, subject, issue, source, eligible: eligible.map(i => slots[i-1].seat_id), mandate_ids: [id], ...extra });
    };
    if (su) {
      add("party",areas[1],"investment",[1]);
      add("party",areas[1],"appointment",[1]);
      add("factory",areas[1],"investment",[2]);
      add("office",areas[1],"oversight",[3]);
      add("farms",areas[0],"procurement",[4]);
      add("faction",areas[1],"appointment",[5],"record_support",{ independent: true });
    } else {
      add("state-MI",areas[0],"election",[1]);
      add("GM-auto",areas[0],"contract",[2],"transfer_money");
      add("Ford",areas[0],"contract",[2,5],"transfer_money",{ pending: ["contract-review"] });
      add("Chrysler",areas[0],"contract",[2],"transfer_money");
      add("union",areas[0],"contract",[3]);
      add("opposition",areas[1],"election",[4]);
      add("parts-association",areas[1],"investment",[5]);
      // 单独保留乙州合法委托，不给甲州代表。
      organization(world,"state-OH",areas[1],100);
      mandate(world,"state-OH/election","state-OH","record_support","state-OH");
    }
    const producer = su ? "factory" : "GM-auto";
    const workers = su ? "Urals-workers" : "Flint-workers";
    household(world,workers,world.actors[producer].node_id,2,0);
    plant(world,world.actors[producer],"parts",2,{ pop_id: workers, requested_workers: 2, wage_per_hour: 1 });
    const central = country + "-treasury";
    organization(world,central,areas[0],50,{ org_kind: "state" });
    const claim = newClaim(country + "-due",producer,central,"fixed");
    world.claims[claim.id] = { ...claim, rate_or_amount: 1 };
    const seat_id = "central:" + country + "/head";
    fixed.push({ seat_id,tier: 2,actor_ids: [central],mandate_ids: [],offline_behavior: "hold" });
    profiles[seat_id] = { role: country + " 中央代表", objective: "维持经济活动并听取地方意见" };
    const id = su ? "volga-urals" : "great-lakes";
    regions.push({ id, country, name: su ? "伏尔加与乌拉尔" : "五大湖工业区", areas, slots, tasks });
    // 辖区、议席和经济节点先存在，名册只引用它们。
    world = applyGovernmentChange(world,{ country, date, mode:"initialize", operations: [], evidence: {status:"estimated",source},
      reason: source, political:[{ kind:"configure",
        jurisdictions: [{ id:country, country, name:country, parent:null, treasury:central },
          ...areas.map(area=>({ id:area, country,name:area,parent:country }))],
        chambers:areas.map(area=>({ id:area,name:area,jurisdiction:area,capacity:1 })),
        seats:areas.map(area=>({ id:area+"/one",chamber:area,district:area })),
      }] });
  }
  return { date,world,profiles,settings:{ regions, spectators_enabled:true, months_per_turn:1, economy_rules_version:"dynamic-market-v2",
    seats:fixed, scopes:fixed.map(s=>({ scope_id:s.seat_id,seat_id:s.seat_id,owned_actor_ids:s.actor_ids,
      allowed_query_views:["accounts","mandates"],intel_channels:[] })) } };
}

export function regionalSelection(state, mode = "demand") {
  const { turn, branch, base_node_hash, tasks } = state;
  const phases = ["日常经营","投资、任免与劳资争议","企业诉求分化","恢复共同代表"];
  const reason = phases[turn-1] ?? phases[0];
  const assignments = tasks.map(t => {
    const split = t.subject === "Ford" && turn === 3;
    const su = t.region === "volga-urals";
    const involved = su ? turn === 2 && ["party","factory","faction"].includes(t.subject) :
      (turn === 2 || turn === 3 || turn === 4) && t.issue === "contract" && (turn !== 4 || t.subject !== "union");
    const seat_id = mode === "full" || involved ? t.eligible[split ? 1 : 0] : null;
    return { task: t.id, seat_id, reason: split ? "福特要求单独核对劳资协议" : reason,
      ...(seat_id ? {} : { custody: { choice:"hold", evidence:["opening/" + t.id] } }),
      ...(turn === 2 && t.independent && { pending:["appointment-review"] }) };
  });
  return { branch,turn,base_node_hash,enabled:true,reason,assignments };
}

export function regionalOrders(briefing) {
  const { turn, regional_tasks = [] } = briefing;
  const items = regional_tasks.flatMap(t => {
    const { subject, issue, task } = t;
    const structured = { target_id: subject, mandate_id: t.mandate_ids[0] };
    if (turn === 2 && ["factory","party","faction"].includes(subject)) {
      const stance = subject === "party" && issue === "appointment" ? "oppose" : "support";
      return [{ item_id: task, raw_order: "登记本组织的正式意见 " + task, structured: {
        ...structured,op_type:"RecordSupport",payload:{ id:task,issue,stance,beneficiary:"factory",
          evidence:"minutes/" + task,visibility:"subject",review_month:3,until_month:6 } } }];
    }
    if (turn >= 2 && turn <= 4 && ["Ford","GM-auto"].includes(subject)) {
      return [{ item_id:task, raw_order:"按劳资协议支付本企业当期款项",execution:"atomic",structured:{
        ...structured,op_type:"TransferMoney",payload:{recipient:"union",qty:subject === "Ford" ? 3 : 2} } }];
    }
    return [];
  });
  return { submission_status: items.length ? "submitted" : "abstained", items };
}

export function regionalActivity(briefing) {
  const tasks = briefing.regional_tasks ?? [];
  const who = tasks[0]?.subject;
  const detail = briefing.turn === 2 && who === "party" ? "支持扩建，反对本次人事安排。" :
    briefing.turn === 2 && who === "factory" ? "要求保留扩建计划。" :
    briefing.turn === 2 && who === "faction" ? "支持该项人事安排，正式同意仍需独立程序。" :
    briefing.turn === 3 && tasks.some(t => t.subject === "Ford") ? "福特要求独立核对工资协议。" :
    "维持已生效的安排。";
  return { activity_status:"active", summary:detail, items:[
    { item_id:"opinion",kind:"public_statement",title:"当期意见",detail,visibility:"public" }] };
}
