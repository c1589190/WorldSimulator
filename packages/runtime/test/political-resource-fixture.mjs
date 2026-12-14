// 合成局使用通用建局器，政治资料、具名代表和授权都由主持 MCP 录入。
import assert from "node:assert/strict";
import { once } from "node:events";
import { CampaignRuntime, createRuntimeServer, gridSubstrate, loadScenario, RuntimeMcpClient,
  runtimeMcpUrl, scenarioAtlas, ScenarioWorkspace } from "../dist/index.js";
import { scenarioChange } from "../dist/scenario-data.js";

const start = "1912-01-01", country = "U", branch = "main";
const evidence = { source:"合成选区与代表委托", status:"estimated" };
export const firm = "town/industry/food", households = "town/households", treasury = "U/treasury";
const provider = "town/industry/books", party = "U/party/league", issue = "works";
const terms = { recipient:provider, purpose:"print", currency:"u", issue, revocable:true, until_month:3 };
const people = [
  ["manager",firm,"manager"], ["delegate",households,"delegate"], ["chair",treasury,"delegate"],
];
const officeId = name => "U/office/" + name;
const personId = name => "U/person/" + name;

async function opening() {
  const maps = [scenarioAtlas("grid",gridSubstrate())];
  const db = new ScenarioWorkspace(":memory:",maps);
  try {
    const { preview } = db.preview(scenarioChange.parse({ base_version:0, scenario:{map:"grid",date:start,title:"河谷工事"},
      evidence, upsert:{
        countries:[{id:country,name:"河谷",system:"parliament",chamber_size:1,currency:"u",exchange_rate:1}],
        zones:[{id:"town",country,name:"城镇",state_ids:[1,2,3],population:20000,
          industries:[{good:"food",monthly_output:100},{good:"books",monthly_output:100}]}],
        parties:[{id:"league",name:"工联党",country,seats:1}],
        offices:people.map(([id],i)=>({ id, country, title:["厂长","住户代表","议长"][i], person:["程甲","苏乙","张丙"][i] })),
      } }));
    db.commit(preview);
    const checked = await db.validate(1);
    assert.ok(checked.publishable, JSON.stringify(checked));
    return loadScenario(db.publication(checked.validation),maps).opening;
  } finally { db.close(); }
}

function government() {
  const operations = people.map(([name,subject,kind])=>({kind:"edit_node",node:officeId(name),
    access:{mode:"human",actor_ids:[subject],mandate_ids:[],query_views:["accounts","mandates"],
      representation:{seat_id:name,appointment:"U/term/"+name,kind,subject,from:start,source:evidence.source}}}));
  const chair = officeId("chair");
  operations.push({kind:"require_person_seats"},
    ...["propose","approve"].map(role=>({kind:"put_power",power:{id:role,node:chair,role,subject:"delegation",evidence}})),
    {kind:"put_procedure",procedure:{id:"appoint",subject:"delegation",evidence,
      steps:[{id:"sign",role:"approve",body:chair,quorum:1,threshold:1}]}});
  return operations;
}
function authority() {
  return people.flatMap(([name,subject]) => ["record_support", ...(subject!==treasury?["political_commitment"]:[]),
    ...(subject===firm?["record_outreach"]:[])]
    .map(action=>({ kind:"issue_mandate", office:officeId(name), mandate:{
      id:name+"/"+action, principal_id:subject, agent_id:subject, target_ref:subject, action,
      active:true, starts_at_tick:1, ends_before_tick:null, priority:1, fee_rate:0, params:{},
      ...(action==="political_commitment" && { commitment_terms:terms, params:{maximum:100} }),
    }})));
}

export const resources = {
  estimates:[{id:"guess",subject:firm,issue,beneficiary:party,stance:"support",visibility:"public",strength:4,
    review_month:1,until_month:6,evidence:"主持内部访谈原文"}],
  resources:[
    {id:"team",kind:"hours",month:2,subjects:[firm],capacity:5,source:"具名排班表"},
    {id:"press",kind:"print",month:2,subjects:[firm],capacity:5000,source:"承印能力",contacts_per_hour:1000,provider},
  ],
};
const election = { id:"poll",title:"河谷选举",jurisdiction:country,target:{kind:"chamber",id:"U/chamber"},
  election_day:"1912-03-01",nominations_close:"1912-02-01",takes_office:"1912-04-01",
  rule:{id:"local",kind:"plurality",tie:"manual"}, districts:[{id:country,name:"本地",electorate:20000,seats:["U/bloc/league/1"]}],
  candidates:["A","B"].map((id,i)=>({id,name:id,person:personId(i?"delegate":"manager"),district:country,list:id,rank:1,
    ...(!i && {actor:party,caucus:"U/bloc/league"})})),
  groups:[1000,700].map((A,i)=>({id:"g"+i,district:country,eligible:10000,turnout_bp:6500,preferences:{A,B:2000-A}})),
  reach:{version:"reach/v2",issue,cutoff_month:2,responses:[{group:"g0",list:"A",turnout_bp:200,preference:500}]},
  seed:"1936",coverage:"complete",signals:[],ballots:[],
};

export async function resourceSession(cleanup, saved) {
  const rt = new CampaignRuntime(":memory:");
  const data = !saved && await opening();
  const host = saved ? rt.importNode(saved) : rt.initialize(data.settings,data.world,data.date);
  const observer = rt.grantSpectator(host);
  const api = createRuntimeServer(rt,{observerToken:observer});
  api.server.listen(0,"127.0.0.1");
  await once(api.server,"listening");
  const url = "http://127.0.0.1:"+api.server.address().port;
  const clients = [];
  cleanup(async()=>{ await Promise.all(clients.map(client=>client.close())); await api.close(); rt.close(); });
  async function connect(token,name) {
    const client = new RuntimeMcpClient(runtimeMcpUrl(url),token,name);
    await client.connect();
    clients.push(client);
    return client;
  }
  const gm = await connect(host,"gm");
  async function preview(change) {
    const {draft_id,version} = await gm.call("gm_save_government_draft",{branch,change:{
      country,date:start,reason:"复核资源与议题",evidence,mode:"procedure",operations:[],...change,
    }});
    return gm.call("gm_preview_government_change",{draft_id,version});
  }
  async function publish(change) {
    const {draft:{draft_id,version},digest,blockers,delta} = await preview(change);
    assert.deepEqual(blockers,[]);
    await gm.call("gm_commit_government_change",{draft_id,version,digest});
    return delta;
  }
  if (!saved) {
    const delta = await publish({mode:"correction",operations:government(),political:[
      {kind:"configure",support:resources},{kind:"announce",election}]});
    assert.equal(delta.filter(change=>change.path.startsWith("support/")).length,3);
    const effects = authority(), chair = {office:officeId("chair"),person:personId("chair")};
    await publish({operations:[
      {kind:"open_case",id:"grants",procedure:"appoint",title:"代表权限",effects,...chair},
      {kind:"record_step",case_id:"grants",step:"sign",mode:"vote",votes:[{...chair,choice:"yes"}]},
    ]});
    await publish({mode:"enact",case_id:"grants",operations:effects});
  }
  const seats = {}, tokens = {};
  for (const [name] of people) {
    const session = await gm.call("bind_seat",{seat_id:name,operator_id:"operator/"+name,operator_type:"human"});
    tokens[name] = session.active_session_token;
    seats[name] = await connect(tokens[name],name);
  }
  return {rt,host,observer,gm,seats,tokens,url,preview,publish};
}

export function position(name,id,extra={}) {
  return {op_type:"RecordSupport",target_id:people.find(p=>p[0]===name)[1],mandate_id:name+"/record_support",
    payload:{id,issue,beneficiary:party,stance:"support",visibility:"public",evidence:"决议/"+id,review_month:4,until_month:6,...extra}};
}
const grant = "manager/political_commitment";
const draw = {commitment_id:"printing",currency:terms.currency,purpose:terms.purpose,recipient:terms.recipient};
const first = {
  manager:[position("manager","offer",{contribute:true}),
    {op_type:"ReserveCommitment",target_id:firm,mandate_id:grant,payload:{...terms,...draw,request_id:"reserve",qty:100,position:"offer"}},
    {op_type:"PayCommitment",target_id:firm,mandate_id:grant,payload:{...draw,request_id:"pay",qty:60}}],
  delegate:[position("delegate","proposal",{contribute:true,visibility:"subject"}),
    {op_type:"ReserveCommitment",target_id:households,mandate_id:"delegate/political_commitment",payload:{
      ...terms,commitment_id:"household",request_id:"no-surplus",qty:100,position:"proposal"}}],
  chair:[position("chair","private",{beneficiary:personId("delegate"),visibility:"subject",contribute:false})],
};
export const second = {
  manager:[{op_type:"RecordOutreach",target_id:firm,mandate_id:"manager/record_outreach",payload:{
    id:"dispatch",position:"offer",issue,election:"poll",district:country,group:"g0",list:"A",channel:"press",crew:"team",
    payment_request:"pay",service_record:"printed",work_record:"roster",delivery_record:"delivered",hours:5,supplied:5000,
    contacts:5000,unique:5000,offset:0,outcome:"delivered",evidence:"分发回执",
  }}],
  delegate:[position("delegate","response",{previous:"proposal",responds_to:"offer",stance:"oppose",contribute:false})],
  chair:[position("chair","bloc",{issue:"caucus",beneficiary:"U/bloc/league",contribute:false})],
};

export async function resourceTurn({gm,seats}, before, extra = {}) {
  const {round_id} = await gm.call("gm_prepare_round",{seat_ids:Object.keys(seats)});
  await gm.call("gm_lock_round_base",{round_id});
  const deliver = async () => {
    const drafts = await gm.call("gm_list_delivery_drafts");
    const versions = drafts.filter(row=>row.state==="draft").map(({draft_id,version,digest})=>({draft_id,version,digest}));
    if (versions.length) await gm.call("gm_publish_deliveries",{versions});
  };
  await deliver();
  const anchor = await gm.call("gm_open_intake",{round_id,deadline:"2099-01-01T00:00:00.000Z"});
  const commands = [],rulings = [];
  for (const [seat_id,client] of Object.entries(seats)) {
    const briefing = await client.call("seat_get_briefing");
    const submission = {...anchor,seat_id,submission_id:"decision/"+seat_id+"/"+anchor.turn,political_identity:briefing.political_identity};
    if (before) await before(client,briefing,submission);
    const requests = [...(anchor.turn===1 ? first : second)[seat_id], ...(extra[seat_id] ?? [])];
    const items = requests.map((structured,i)=>{
      const {op_type,mandate_id,target_id,payload} = structured;
      const id = seat_id+"/"+anchor.turn+"/"+i;
      commands.push({cmd_id:id,source_ruling_id:id,source_type:"seat_item",op_type,payload,apply_phase:"pre_stage1",
        authority_claim:{seat_id,operator_id:"operator/"+seat_id,principal_id:target_id,actor_id:target_id,
          mandate_id,target_id,effective_tick:anchor.turn},quantity_policy:payload.request_id==="no-surplus"?"best_effort":"strict"});
      rulings.push({ruling_id:id,source_ref:id,source_seat_id:seat_id,source_type:"seat_item",outcome:"approved",
        authority_basis:mandate_id,evidence:"本席原单",command_ids:[id]});
      return {item_id:id,raw_order:payload.contribute===false?"登记决定，拒绝投入":"办理 "+id,structured};
    });
    await client.call("seat_submit_decision",{decision:{...submission,submission_status:items.length?"submitted":"abstained",items}});
  }
  const frozen = await gm.call("freeze_round");
  const bundle = {...anchor,bundle_id:"bundle/"+anchor.turn,gm_mode:"human",rules_version:"dynamic-market-v2",
    loaded_skills:[],commands,rulings,frozen_submission_hashes:frozen.map(row=>row.content_hash)};
  const trial = await gm.call("simulate_turn",{bundle});
  assert.equal(trial.kind,"valid",trial.message);
  const result = await gm.call("commit_turn",{bundle_digest:trial.bundle_digest});
  assert.equal((await gm.call("commit_turn",{bundle_digest:trial.bundle_digest})).state_hash,result.state_hash);
  await deliver();
  return result;
}
export const certify = {date:"1912-03-01",political:["freeze_election","certify_election"].map(kind=>({kind,election:"poll"}))};
