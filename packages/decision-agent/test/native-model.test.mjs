import assert from "node:assert/strict";
import test from "node:test";
import { callModel, discoverModelRoutes, loadLlmConfig, modelRoute, resolveSeatCredentials } from "../dist/decision-agents.js";
import { seatProcedure } from "../dist/project-skills.js";

const baseUrl = "https://proxy.invalid/prefix/v1", apiKey = "secret-fixture";
const defaults = { baseUrl, apiKey, model: "claude-test" };
const messages = [{role: "user", content: "查看本席预算"}];
const tools = [{ type:"function", function:{ name:"budget", description:"查询", parameters:{ type:"object", properties:{} } } }];

test("同一中转站按模型清单选协议，显式席位和模型设置优先，跨端点凭据隔离", async () => {
  const catalog = await discoverModelRoutes(defaults, async (url, init) => {
    assert.equal(url, baseUrl + "/models");
    assert.equal(init.redirect, "error");
    return Response.json({ data: [
      {id:"claude-test",supported_endpoint_types:["anthropic","openai"]},
      {id:"gpt-test",supported_endpoint_types:["openai","openai-response"]},
      {id:"gemini-test",supported_endpoint_types:["gemini"]},
      {id:"gpt-chat",supported_endpoint_types:["openai"]},
      {id:"unavailable",supported_endpoint_types:["embedding"]},
    ] });
  });
  for (const [model,format] of [["claude-test","anthropic"],["gpt-test","responses"],["gemini-test","gemini"],
    ["gpt-chat","chat_completions"],["legacy","chat_completions"]])
    assert.equal(modelRoute(model, {}, catalog).apiFormat,format);
  const config = { model_routes: { "claude-test": { api_format:"chat_completions",stream:true } } };
  assert.deepEqual(modelRoute("claude-test",config,catalog),{apiFormat:"chat_completions",stream:true});
  assert.deepEqual(modelRoute("claude-test",config,catalog,{apiFormat:"anthropic",stream:false}),{apiFormat:"anthropic",stream:false});
  assert.throws(() => modelRoute("unavailable",{},catalog));
  assert.throws(() => resolveSeatCredentials({id:"test",baseUrl:"https://other.invalid"},defaults));
  assert.throws(() => resolveSeatCredentials({id:"test",apiKeyEnv:"WORLDSIM_ROUTE_TEST_MISSING"},defaults));
  assert.throws(() => resolveSeatCredentials({id:"test",apiFormat:"typo"},defaults));
});

const anthropic = (content, stop_reason="end_turn") => ({ id:"msg-1", type:"message", role:"assistant", model:"claude-test",
  content, stop_reason, stop_sequence:null, usage:{ input_tokens:10,cache_read_input_tokens:5,output_tokens:2 } });
const gemini = parts => ({ responseId:"gem-1", candidates:[{ content:{ role:"model",parts },finishReason:"STOP" }],
  usageMetadata:{ promptTokenCount:15,cachedContentTokenCount:5,candidatesTokenCount:2,totalTokenCount:17 } });
for (const apiFormat of ["anthropic","gemini"]) test(apiFormat+" 使用原生工具、系统规程、缓存及重试时的新收件",async () => {
  const claude = apiFormat === "anthropic";
  const procedure = seatProcedure({id:"desk"},"decision");
  let prepares = 0;
  const conversation = [{role:"system",content:procedure.prompt("试验")},...messages];
  const seen = [];
  const call = () => callModel({baseUrl,apiKey,signal:AbortSignal.timeout(5000),
    beforeSend:async () => { prepares++; return [...conversation,{role:"user",content:"收件"+prepares}]; },
    request:{model:claude?"claude-test":"gemini-3-flash",apiFormat,tools,messages:conversation},
    observeInput:procedure.observeInput,
    fetchImpl:async (url,init) => {
      const body=JSON.parse(init.body);
      const headers = new Headers(init.headers);
      seen.push({url,body,headers,redirect:init.redirect});
      if (seen.length===1) return new Response(null,{status:429,headers:{"Retry-After":"0"}});
      const response = seen.length===2 ? claude
        ? anthropic([{type:"tool_use",id:"tool-1",name:"budget",input:{}}],"tool_use")
        : gemini([{functionCall:{name:"budget",args:{}},thoughtSignature:"signature"}])
        : claude ? anthropic([{type:"text",text:"完成"}]) : gemini([{text:"完成"}]);
      return Response.json(response);
    }});
  const reply=await call();
  assert.equal(reply.api_format,apiFormat);
  assert.deepEqual(reply.usage,{prompt_tokens:15,cached_tokens:5});
  assert.equal(procedure.evidence("req").skill_uses.length,1);
  assert.equal(reply.tool_calls[0].function.name,"budget");
  conversation.push({role:"assistant",content:null,tool_calls:reply.tool_calls},
    {role:"tool",tool_call_id:reply.tool_calls[0].id,content:"预算100"});
  assert.equal((await call()).content,"完成");
  assert.equal(prepares,3);
  for(const [i,{url,body,headers,redirect}] of seen.entries()){
    assert.equal(url,claude?baseUrl+"/messages":"https://proxy.invalid/prefix/v1beta/models/gemini-3-flash:generateContent");
    assert.equal(headers.get(claude?"x-api-key":"x-goog-api-key"),apiKey);
    assert.equal(redirect,"error");
    assert.ok(JSON.stringify(body).includes("收件"+(i+1)));
    assert.ok(!("prompt_cache_key" in body));
  }
  assert.match(JSON.stringify(seen[2].body),/预算100/);
  assert.match(JSON.stringify(seen[2].body),claude?/tool_result/:/signature/);
});

for (const apiFormat of ["anthropic","gemini"]) test(apiFormat+" 只接收正常完成的事件流，截断、错误和停滞均不得确认",async () => {
  const claude = apiFormat==="anthropic";
  const frames = claude ? [
    {type:"message_start",message:anthropic([],null)},
    {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
    {type:"content_block_delta",index:0,delta:{type:"text_delta",text:"结果"}},
    {type:"content_block_stop",index:0},
    {type:"message_delta",delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:2}},
    {type:"message_stop"},
  ] : [gemini([{text:"结果"}])];
  const call = response=>callModel({baseUrl,apiKey,signal:AbortSignal.timeout(3000),idleMs:60,
    request:{model:claude?"claude-test":"gemini-test",apiFormat,stream:true,messages},
    fetchImpl:async ()=>response});
  const sse = rows=>new Response(rows.map(r=>"data: "+ JSON.stringify(r)+"\n\n").join(""),
    {headers:{"Content-Type":"text/event-stream"}});
  assert.equal((await call(sse(frames))).content,"结果");
  await assert.rejects(call(sse(claude?frames.slice(0,-1):[{candidates:[{content:{role:"model",parts:[{text:"结果"}]}}]}])));
  await assert.rejects(call(Response.json({error:{message:apiKey}},{status:400})),e=>!e.message.includes(apiKey)&&/400/.test(e.message));
  await assert.rejects(call(new Response(new ReadableStream({}),{headers:{"Content-Type":"text/event-stream"}})),e=>e.category==="timeout");
});


test("仓库连接示例可读取，显式路由无需自动识别",async () => {
  const config = await loadLlmConfig(new URL("../../../scenarios/default/llm.example.json",import.meta.url).pathname);
  const empty = new Map();
  assert.equal(modelRoute("claude-sonnet-5-5",config,empty).apiFormat,"anthropic");
  assert.equal(modelRoute("gemini-3.8-flash",config,empty).apiFormat,"gemini");
  assert.deepEqual(modelRoute("gpt-6.1-terra",config,empty),{apiFormat:"responses",stream:true});
  assert.equal(modelRoute("deepseek-flash",config,empty).apiFormat,"chat_completions");
});
