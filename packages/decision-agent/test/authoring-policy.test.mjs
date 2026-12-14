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
      fiscal:{corporate_profit_tax:0.1,policy_rate:0.006}}],
      offices:[{id:"head",title:"主席",person:"李乙",country:"LY",authority:["fiscal"]}],
      zones:[{id:"valley",name:"流域",country:"LY",state_ids:[1],population:3000,industries:[{good:"grain",monthly_output:5000}]}]}}));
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
  assert.match(checks[0].warnings.join(" "),/零值/);
  assert.deepEqual(checks[0].current,allowRead?{policy_rate:0.006}:undefined);
  assert.deepEqual(checks[1].current,allowRead?{corporate_profit_tax:0.1}:undefined);
  rt.submit(token,{branch:"main",turn,base_node_hash,round_id,political_identity,submission_id:"policy",
    seat_id:seat,submission_status:"submitted",items});
  rt.freeze(host,"main");
  const input=rt.adjudicationInput(host,"main");
  return {rt,host,params:{world,input,seatOperators:{[seat]:"operator"},bundleId:"check-policy"}};
}

test("A05 明示维持与零值冲突时三个模式暂缓，直接绕过转译也无法下调",async t=>{
  const {rt,host,params}=await prepared(t,holds);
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
  assert.equal(policyHold({...explicit[1],raw_order:"下调政策利率，所得税率保持不变"}),true);
});
