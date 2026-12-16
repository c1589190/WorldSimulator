import assert from "node:assert/strict";
import { test } from "node:test";
import { CampaignRuntime, gridSubstrate, loadScenario, scenarioAtlas, ScenarioWorkspace } from "@worldsim/runtime";
import { scenarioChange } from "../../runtime/dist/scenario-data.js";
import { policyHold } from "@worldsim/runtime/decision-intent";
import { adjudicateFrozenRound } from "../dist/gm-translator.js";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";

const seat = "government:LY/LY/office/head";
const holds = [
  {item_id:"rate-hold-1907-03",effective_month:"1907-03",mode_hint:"strict",
    raw_order:"本月不调整政策利率：维持现行政策利率水平（预检命令将 policy_rate 置为 0，即零息、不收紧），授权执行主体 LY/treasury，适用月份 1907-03 至 1907-03 末。",
    structured:{op_type:"SetPolicyRate",mandate_id:"LY/set_policy_rate",target_id:"LY",currency:"LYD",unit:"monthly_decimal",payload:{policy_rate:0}}},
  {item_id:"tax-hold-1907-03",effective_month:"1907-03",mode_hint:"strict",
    raw_order:"本月不调整所得税：维持现行税负水平（预检命令仅将所得税率设为现行档位，不作变动），授权执行主体 LY/treasury，适用月份 1907-03。",
    structured:{op_type:"SetTaxRates",mandate_id:"LY/set_tax_rates",target_id:"LY",currency:"LYD",unit:"rate",payload:{corporate_profit_tax:0}}},
];
const explicit = [{...holds[0],raw_order:"为维持就业将本月政策利率明确降为零。"},
  {...holds[1],raw_order:"本月企业所得税率从 0.1 下调至 0。"}];

async function prepared(t,items,allowRead=true) {
  const maps=[scenarioAtlas("grid",gridSubstrate())];
  const studio = new ScenarioWorkspace(":memory:",maps);
  t.after(() => studio.close());
  const trial = studio.preview(scenarioChange.parse({base_version:0,scenario:{map:"grid",date:"1907-03-01",title:"预检对照"},
    evidence:{source:"A05 合成对照",status:"estimated"},
    upsert:{countries:[{id:"LY",name:"河谷",system:"executive",currency:"LYD",exchange_rate:1,
      fiscal:{corporate_profit_tax:0.1,policy_rate:0.006,monthly_budget:2400,treasury_cash:156800}}],
      offices:[{id:"head",title:"主席",person:"李乙",country:"LY",authority:["fiscal"]}],
      zones:[{id:"valley",name:"流域",country:"LY",state_ids:[1],population:6700,industries:[{good:"grain",monthly_output:5000}]}]}}));
  studio.commit(trial.preview);
  const {validation}=await studio.validate(1);
  const {opening:{world,settings,date}} = loadScenario(studio.publication(validation),maps);
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  if (!allowRead) world.government.countries.LY.nodes["LY/office/head"].access.query_views=["mandates"];
  const host = rt.initialize(settings,world,date);
  const token=rt.bindSeat(host,"main",seat,"operator","ai_agent").active_session_token;
  const { turn,base_node_hash,round_id }=openReviewedFixture(rt,host,"main","2099-01-01T00:00:00.000Z",[seat]);
  const {political_identity}=rt.getBriefing(token);
  const checks=items.map(({structured:{currency,...command}})=>rt.preflightDecision(token,base_node_hash,allowRead?{currency,...command}:command));
  assert.equal(checks[0].status,"ready_for_review");
  if (items[0].structured.op_type==="UpdateBudgetLine") {
    assert.match(checks[0].warnings.join(" "),/上限/);
    assert.deepEqual(checks[0].current,allowRead?{monthly_cap:2400,priority:1,per_capita_amount:2400/6700,max_l1_satisfaction:1}:undefined);
  } else {
    assert.match(checks[0].warnings.join(" "),/零值/);
    assert.deepEqual(checks[0].current,allowRead?{policy_rate:0.006}:undefined);
    assert.deepEqual(checks[1].current,allowRead?{corporate_profit_tax:0.1}:undefined);
  }
  rt.submit(token,{branch:"main",turn,base_node_hash,round_id,political_identity,submission_id:"policy",
    seat_id:seat,submission_status:"submitted",items});
  rt.freeze(host,"main");
  const input=rt.adjudicationInput(host,"main");
  return {rt,host,token,params:{world,input,seatOperators:{[seat]:"operator"},bundleId:"check-policy"}};
}

test("A05 明示维持与零值冲突时三个模式暂缓，直接绕过转译也无法下调",async t=>{
  const {rt,host,params}=await prepared(t,holds.map(item=>({...item,intent:{kind:"maintain",basis:item.raw_order}})));
  for (const mode of ["hybrid","deterministic","llm"]) {
    for(const politicalAdjudication of [true,false]){
      const {bundle}=await adjudicateFrozenRound({...params,mode,politicalAdjudication,
        llm:{baseUrl:"https://unused.invalid",apiKey:"fixture",model:"local",fetchImpl:()=>assert.fail("矛盾的结构化指令不应交给模型猜测")}});
      assert.deepEqual(bundle.commands,[]);
      assert.deepEqual(bundle.rulings.map(r=>r.outcome),["deferred","deferred"]);
    }
  }
  const copy=structuredClone(params);
  copy.input.submissions[0].decision.items=explicit;
  const {bundle:bad}=await adjudicateFrozenRound({...copy,mode:"deterministic"});
  assert.equal(bad.commands.length,2);
  const rejection=await rt.previewTurn(host,bad);
  assert.equal(rejection.kind,"validation");
  assert.equal(rejection.code,"ERR_WORKFLOW");
  assert.match(rejection.message,/维持/);
  const {bundle}=await adjudicateFrozenRound({...params,mode:"deterministic"});
  const result=await rt.previewTurn(host,bundle);
  assert.equal(result.kind,"valid");
  rt.commitTurn(host,"main",result.bundle_digest);
  const regime=rt.worldView(host,"main").snapshot.state_economy.LY;
  assert.equal(regime.central_bank.policy_rate,0.006);
  assert.equal(regime.tax_code.corporate_profit_tax,0.1);
});

test("有意归零可执行，不能因未实发账目而从预检探知原税率",async t=>{
  const {rt,host,params}=await prepared(t,explicit,false);
  const {bundle}=await adjudicateFrozenRound({...params,mode:"hybrid"});
  assert.equal(bundle.commands.length,2);
  const trial=await rt.previewTurn(host,bundle);
  assert.equal(trial.kind,"valid");
  rt.commitTurn(host,"main",trial.bundle_digest);
  const regime=rt.worldView(host,"main").snapshot.state_economy.LY;
  assert.equal(regime.central_bank.policy_rate,0);
  assert.equal(regime.tax_code.corporate_profit_tax,0);
  assert.equal(policyHold({...explicit[0],raw_order:"维持税率不变，同时下调政策利率至零"}),false);
  assert.equal(policyHold({...explicit[1],raw_order:"下调政策利率，所得税率保持不变"}),false);
});

const budget = {
  item_id:"cap",raw_order:"修订 LY/budget 预算行，月度上限由 2400 提高至 3600，执行月份为 1907-03 至 1907-03（春汛月，自 1907-04-01 结算日恢复原额）。",
  structured:{op_type:"UpdateBudgetLine",mandate_id:"LY/update_budget_line",target_id:"LY",currency:"LYD",
    payload:{kind:"social_transfer",monthly_cap:3600,duration_months:1}}
};
test("A05 春汛月提高上限不提高人均标准，三月实付 2400，四月开局已恢复",async t=>{
  const {rt,host,params}=await prepared(t,[budget]);
  const {bundle}=await adjudicateFrozenRound({...params,mode:"deterministic"});
  assert.equal(bundle.commands.length,1);
  assert.equal(bundle.commands[0].payload.duration_months,1);
  const trial=await rt.previewTurn(host,bundle);
  assert.equal(trial.kind,"valid");
  const line=trial.preview.budget_coverage[0].lines[0];
  assert.deepEqual(line,{index:0,kind:"social_transfer",cap:3600,direct_paid:2400,procurement_paid:0,last_month:1,restore_cap:2400});
  rt.commitTurn(host,"main",trial.bundle_digest);
  const closing=rt.worldView(host,"main");
  assert.equal(closing.sim_date,"1907-04-01");
  assert.equal(closing.snapshot.state_economy.LY.budget.lines[0].monthly_cap,2400);
  assert.equal(closing.snapshot.state_economy.LY.budget.lines[0].cap_term,undefined);
  assert.equal((await rt.replay(host,"main")).at(-1).state_hash,closing.state_hash);
});

test("A05 临时上限不能变成常设或延长期限，原单核对不依赖转译器",async t=>{
  for (const duration of [undefined,2]) {
    const {rt,host,params}=await prepared(t,[budget],false);
    const copy=structuredClone(params);
    const item=copy.input.submissions[0].decision.items[0];
    if (duration) item.structured.payload.duration_months=duration;
    else delete item.structured.payload.duration_months;
    const {bundle:bad}=await adjudicateFrozenRound({...copy,mode:"deterministic"});
    assert.equal(bad.commands.length,1);
    const rejected=await rt.previewTurn(host,bad);
    assert.equal(rejected.kind,"validation");
    assert.match(rejected.message,/期限/);
  }
});

test("独立节点只带剩余恢复义务，两个月临时额度在不同操作者手里同月到期",async t=>{
  const temporary=structuredClone(budget);
  temporary.structured.payload.duration_months=2;
  temporary.raw_order="社会转移预算月度上限提高到 3600，执行月份 1907-03 至 1907-04。";
  const {rt,host,token,params}=await prepared(t,[temporary]);
  const {bundle}=await adjudicateFrozenRound({...params,mode:"deterministic"});
  const trial=await rt.previewTurn(host,bundle);
  assert.equal(trial.kind,"valid");
  rt.commitTurn(host,"main",trial.bundle_digest);
  const node=rt.exportNode(host,"main");
  assert.deepEqual(node.snapshot.state_economy.LY.budget.lines[0].cap_term,{last_month:2,restore_cap:2400});
  const other=new CampaignRuntime(":memory:");
  t.after(()=>other.close());
  const gm=other.importNode(node);
  const successor=other.bindSeat(gm,"main",seat,"new-operator","human").active_session_token;
  const advance=async (runtime,manager,credential,operator) => {
    const {turn,base_node_hash,round_id}=openReviewedFixture(runtime,manager,"main","2099-01-01T00:00:00.000Z",[seat]);
    const {political_identity} = runtime.getBriefing(credential);
    runtime.submit(credential,{branch:"main",turn,base_node_hash,round_id,political_identity,submission_id:"no-order",
      seat_id:seat,submission_status:"abstained",items:[]});
    runtime.freeze(manager,"main");
    const {bundle}=await adjudicateFrozenRound({world:node.snapshot,input:runtime.adjudicationInput(manager,"main"),
      mode:"deterministic",seatOperators:{[seat]:operator},bundleId:"continue"});
    const out=await runtime.previewTurn(manager,bundle);
    assert.equal(out.kind,"valid");
    const line=out.preview.snapshot.state_economy.LY.budget.lines[0];
    assert.equal(line.monthly_cap,2400);
    assert.equal(line.cap_term,undefined);
    runtime.commitTurn(manager,"main",out.bundle_digest);
    return (await runtime.replay(manager,"main")).at(-1).state_hash;
  };
  assert.equal(await advance(rt,host,token,"operator"),await advance(other,gm,successor,"new-operator"));
});
test("立场原单中解释动机的 basis 保持不变，主持依据逐字引用立场", async t=>{
  const {params}=await prepared(t,holds.map(item=>({...item,intent:{kind:"maintain",basis:item.raw_order}})));
  const item={item_id:"opinion",raw_order:"不否决该项安排，待补齐凭据。",intent:{kind:"stance",basis:"前期已有磋商"}};
  params.input.submissions[0].decision.items=[item];
  const {bundle}=await adjudicateFrozenRound({...params,mode:"deterministic",politicalAdjudication:true});
  assert.equal(item.intent.basis,"前期已有磋商");
  assert.equal(bundle.rulings[0].intent.basis,item.raw_order);
  assert.deepEqual(bundle.commands,[]);
});

test("德国原单回归，其他税率不变不会阻止公司利润税调整，原文不决定生效月",async t=>{
  const tax={...explicit[1],raw_order:"自1936年1月起，将德国公司利润税率由8%调整为10%；其他税率不变。",
    structured:{...explicit[1].structured,payload:{corporate_profit_tax:0.1}}};
  delete tax.effective_month;
  const {rt,host,params}=await prepared(t,[explicit[0],tax]);
  const {bundle}=await adjudicateFrozenRound({...params,mode:"hybrid",politicalAdjudication:true});
  assert.equal(bundle.rulings[1].outcome,"approved");
  assert.deepEqual(bundle.commands[1].payload,tax.structured.payload);
  assert.equal((await rt.previewTurn(host,bundle)).kind,"valid");
});

test("模型主持逐项复核结构化命令，拒绝、重复和替换都不能执行，日志区分试算与发布",async t=>{
  const {rt,host,params}=await prepared(t,explicit);
  const approved={item_id:explicit[1].item_id,mapped:true,outcome:"approved",authority_basis:"批准原参数"};
  const deferred={item_id:explicit[0].item_id,mapped:false,outcome:"deferred",unmapped_reason:"退回核对"};
  const review=translations=>{
    let requests=0;
    return adjudicateFrozenRound({...params,mode:"llm",llm:{
    baseUrl:"https://fixture.invalid",apiKey:"fixture",model:"fixture",stream:false,
    fetchImpl:async (_url,init)=>{
      const {items}=JSON.parse(JSON.parse(init.body).messages.at(-1).content);
      // Missing and duplicate IDs get exactly one targeted repair pass.
      assert.ok(++requests<=2);
      const expected = requests===1 ? explicit : explicit.filter(item=>translations.filter(row=>row.item_id===item.item_id).length!==1);
      assert.deepEqual(items,expected);
      return Response.json({choices:[{message:{content:JSON.stringify({translations})}}]});
    }
  }});
  };
  for(const rows of [[],[approved,approved],[{...approved,command:{op_type:"SetTaxRates",payload:{corporate_profit_tax:0.6}}}]]) {
    assert.deepEqual((await review(rows)).bundle.commands,[]);
  }
  const {bundle}=await review([deferred,approved]);
  assert.deepEqual(bundle.rulings.map(r=>r.outcome),["deferred","approved"]);
  assert.equal(bundle.rulings[1].authority_basis,"批准原参数");
  assert.deepEqual(bundle.commands.map(c=>c.payload),[explicit[1].structured.payload]);
  const trial=await rt.previewTurn(host,bundle);
  assert.equal(trial.kind,"valid");
  const before=rt.executionLog(host,0,20,trial.bundle_digest);
  assert.deepEqual(before.map(r=>[r.phase,r.outcome]),[["preview","deferred"],["preview","approved"]]);
  assert.throws(()=>rt.commitTurn(host,"main","sha256:"+"0".repeat(64)));
  assert.deepEqual(rt.executionLog(host,0,20),before);
  const node=rt.commitTurn(host,"main",trial.bundle_digest);
  const after=rt.executionLog(host,before.at(-1).sequence,20);
  assert.deepEqual(after.map(r=>r.phase),["commit","commit"]);
  assert.equal(after[1].node_hash,node.node_hash);
  assert.equal(after[1].operation,"SetTaxRates");
  assert.equal(after[1].status,"applied");
  assert.equal(after[1].command_digest,before[1].command_digest);
  assert.throws(()=>rt.executionLog(rt.grantSpectator(host),0,10));
  assert.doesNotMatch(JSON.stringify(after),/批准原参数|退回核对|tax-hold|corporate_profit_tax/);
});
