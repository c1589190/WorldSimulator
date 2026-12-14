// 双政府合成资料。仅使用建局入口、公开运行时和临时的内存库。
import { once } from "node:events";
import { CampaignRuntime, createRuntimeServer, gridSubstrate, loadScenario, RuntimeMcpClient, scenarioAtlas,
  ScenarioWorkspace } from "../dist/index.js";
import { scenarioChange } from "../dist/scenario-data.js";

export const offices = { a: "government:XA/XA/office/head", b: "government:XB/XB/office/other", c: "government:XA/XA/office/civil" };
export const deadline = "2099-01-01T00:00:00.000Z";
export const evidence = { source:"河谷两国外交对照",status:"estimated" };

export async function diplomaticOpening({ payment = true, months = 1, deadlineB, treasury = 150, eastOutput = 1000 } = {}) {
  const maps = [scenarioAtlas("grid", gridSubstrate())];
  const db = new ScenarioWorkspace(":memory:", maps);
  try {
    const authority = ["trade", ...(payment ? ["treaty_payment"] : [])];
    const input = { base_version:0, scenario:{map:"grid",title:"河谷两国",date:"1901-01-01",months_per_turn:months},evidence,
      upsert:{
        countries:[{id:"XA",name:"山地",currency:"A",exchange_rate:1,system:"executive",fiscal:{treasury_cash:300}},
          {id:"XB",name:"河口",currency:"B",exchange_rate:2,system:"parliament",chamber_size:5,fiscal:{treasury_cash:treasury}}],
        zones:[{id:"West",name:"西",country:"XA",state_ids:[1,2],population:1000,industries:[{good:"grain",monthly_output:1000}]},
          {id:"East",name:"东",country:"XB",state_ids:[3],population:2000,industries:[{good:"grain",monthly_output:eastOutput}]}],
        links:[{id:"AX",from:"West",to:"East",capacity:100,freight:0.1}],
        offices:[
          {id:"head",country:"XA",title:"主席",person:"董甲",authority,proposer:true,approval_weight:1},
          {id:"civil",country:"XA",title:"民政",person:"岳丙",authority:[]},
          {id:"other",country:"XB",title:"首相",person:"孟乙",authority,proposer:true,approval_weight:3,
            ...(deadlineB && {until:deadlineB})},
        ],
      } };
    const draft = db.preview(scenarioChange.parse(input));
    db.commit(draft.preview);
    const audit = await db.validate(1);
    return loadScenario(db.publication(audit.validation),maps);
  } finally { db.close(); }
}

export async function diplomacySession(t, { saved, options, origins } = {}) {
  const runtime = new CampaignRuntime(":memory:");
  const generated = saved ? undefined : await diplomaticOpening(options);
  const host = saved ? runtime.importNode(saved) : runtime.initialize(generated.opening.settings, generated.opening.world, generated.opening.date);
  const observer = runtime.grantSpectator(host);
  const {server,close} = createRuntimeServer(runtime, { origins, observerToken:observer, substrate:generated?.mounted?.substrate });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    await close();
    runtime.close();
  });
  async function connect(token, name) {
    const client = new RuntimeMcpClient(new URL(baseUrl + "/mcp"),token,name);
    await client.connect();
    clients.push(client);
    return Object.assign(client.call.bind(client), { list:()=>client.list(),token });
  }
  const gm = await connect(host, "host");
  const watch = await connect(observer,"observer");
  async function bind(key, operator = key) {
    const {active_session_token} = await gm("bind_seat",{seat_id:offices[key],operator_id:"operator-"+operator,operator_type:"ai_agent"});
    return connect(active_session_token,key);
  }
  const seats = {};
  for (const key of Object.keys(offices)) seats[key] = await bind(key);
  async function publish() {
    const drafts = (await gm("gm_list_delivery_drafts")).filter(d=>d.state==="draft");
    for (const kind of ["invitation","handover","briefing","activity","receipt"]) {
      const versions = drafts.filter(d=>d.kind===kind).map(({draft_id,version,digest})=>({draft_id,version,digest}));
      if (versions.length) {
        await gm("gm_approve_delivery",{versions});
        await gm("gm_deliver",{versions});
      }
    }
  }
  async function start() {
    const { round_id } = await gm("gm_prepare_round");
    await gm("gm_lock_round_base",{round_id});
    await publish();
    return gm("gm_open_intake",{round_id,deadline});
  }
  async function submit(key,items=[]) {
    const seat = seats[key];
    const {branch,turn,base_node_hash,round_id,political_identity} = await seat("seat_get_briefing");
    return seat("seat_submit_decision",{decision:{branch,turn,base_node_hash,round_id,political_identity,
      submission_id:"submit-"+turn+"-"+key,seat_id:offices[key],submission_status:items.length?"submitted":"abstained",items}});
  }
  return {runtime,host,baseUrl,gm,watch,bind,seats,publish,start,submit};
}

export function riverTreaty() {
  return {countries:["XA","XB"],from_month:1,through_month:5,corridors:["AX"],visibility:"public",
    clauses:[
      {id:"grant",kind:"aid",text:"山地援助",due_month:1,payer:"XA",currency:"A",amount:10},
      {id:"hidden-credit",kind:"loan",text:"河口过桥贷款",secret:true,due_month:1,repay_month:2,payer:"XA",currency:"A",amount:100,interest:10},
      {id:"hidden-ban",kind:"sanction",text:"逾期暂停",secret:true,from_month:2,corridors:["AX"],if_breach:"hidden-credit"},
    ]};
}

export async function sign({gm,seats:{a,b}}, terms = riverTreaty(), request_id="pact") {
  const {agreement_id} = await a("seat_propose_trade_agreement",{request_id,recipient:offices.b,terms});
  await a("seat_sign_trade_agreement",{agreement_id});
  await b("seat_sign_trade_agreement",{agreement_id});
  return gm("gm_approve_trade_agreement",{agreement_id});
}

export async function advance({gm,submit,publish}) {
  for (const key of Object.keys(offices)) await submit(key);
  const frozen = await gm("freeze_round");
  const {anchor,economy_rules_version} = await gm("get_frozen_submissions");
  const bundle = {...anchor,bundle_id:"settle-"+anchor.turn,rules_version:economy_rules_version,
    gm_mode:"human",frozen_submission_hashes:frozen.map(f=>f.content_hash),loaded_skills:[],rulings:[],commands:[]};
  const trial = await gm("simulate_turn",{bundle});
  if (trial.kind !== "valid") throw new Error("试算失败 "+JSON.stringify(trial));
  const approved = {bundle_digest:trial.bundle_digest};
  const node = await gm("commit_turn",approved);
  if ((await gm("commit_turn",approved)).node_hash !== node.node_hash) throw new Error("重复发布产生了新节点");
  await publish();
  return {node,trial};
}

export async function political({gm}, date, id, person, effects) {
  const country = "XB",office = "XB/office/other";
  async function enact(mode,operations) {
    const change = {mode,country,date,evidence,reason:"河口人事表决与授权变更",operations,...(mode==="enact" && {case_id:id})};
    const {draft_id,version} = await gm("gm_save_government_draft",{change});
    const ref = {draft_id,version};
    const {blockers,digest} = await gm("gm_preview_government_change",ref);
    if (blockers.length) throw new Error(JSON.stringify(blockers));
    return gm("gm_commit_government_change",{...ref,digest});
  }
  await enact("procedure",[
    {kind:"open_case",id,title:"人事议案",procedure:"XB/personnel",office,person,effects},
    {kind:"record_step",case_id:id,step:"decide",mode:"vote",votes:[{office,person,choice:"yes"}]},
  ]);
  return enact("enact",effects);
}
