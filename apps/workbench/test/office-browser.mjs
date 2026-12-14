// 在已安装欧洲底图的环境运行。无连接配置，四席均为隔离的本地会话。
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdir} from "node:fs/promises";
import {resolve} from "node:path";
import {createServer} from "vite";
import {CampaignRuntime,createRuntimeServer,readMapSubstrate} from "@worldsim/runtime";
import {readBaseline} from "../../../scenarios/default/baseline.mjs";
import {personnelTrial,auditSeat} from "../../../scenarios/default/personnel-trial.mjs";
import {POLITICAL_FIXTURE as f} from "../../../scenarios/default/political-fixture.mjs";

const {chromium}=await import(process.env.PLAYWRIGHT_MODULE??"playwright-core");
const directory=resolve(import.meta.dirname,"../../../.local/b06-browser");
await mkdir(directory,{recursive:true,mode:0o700});
const b=await readBaseline(), world=personnelTrial(b.world,true,true,true);
process.env.WORLDSIM_MAP_DIR=resolve(import.meta.dirname,"../../../local_maps/compiled/europe");
const rt=new CampaignRuntime(":memory:",undefined,undefined,readMapSubstrate(process.env.WORLDSIM_MAP_DIR+"/substrate.json"));
const host=rt.initialize({...b.settings,spectators_enabled:true,months_per_turn:1,economy_rules_version:"dynamic-market-v2",identity_policy:"person"},world,b.date);
const others=["actor:"+f.dissenter,"actor:"+f.nominator,f.seat];
const seats=[auditSeat,...others];
const tokens=Object.fromEntries(seats.map(id=>[id,rt.bindSeat(host,"main",id,"human-"+id,"human").active_session_token]));
const api=createRuntimeServer(rt,{observerToken:rt.grantSpectator(host)});
api.server.listen(0,"127.0.0.1");
await once(api.server,"listening");
process.env.WORLDSIM_RUNTIME_URL="http://127.0.0.1:"+api.server.address().port;
const ui=await createServer({root:resolve(import.meta.dirname,".."),server:{port:0,open:false},logLevel:"error"});
const errors=[];
let browser,page;
async function visit(token,role,mobile=false) {
  await page?.close();
  page=await browser.newPage({viewport:mobile?{width:390,height:830}:{width:1440,height:920}});
  page.setDefaultTimeout(12000);
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto(ui.resolvedUrls.local[0]);
  await page.locator("#connection-status").filter({hasText:"观战"}).waitFor();
  await page.locator("#open-connection").click();
  await page.locator('input[name="token"]').fill(token);
  await page.locator('#connection button[type="submit"]').click();
  await page.locator("#connection-status").filter({hasText:role}).waitFor();
  await page.locator("#connection-window").waitFor({state:"hidden"});
  if(role==="席位"){
    if (await page.locator("#decisions-window").isHidden()) await page.locator("#open-decisions").click();
    return page.locator("#seat-workflow");
  }
  if (await page.locator("#adjudication-window").isHidden()) await page.locator("#open-adjudication").click();
  return page.locator("#political-adjudication");
}
const open=()=>rt.openActivityRound(host,"main",{seat_ids:seats,deadline:"2099-01-01T00:00:00.000Z",auto_deliver:true});
const close=()=>rt.closeActivityRound(host,"main",{});
try {
  await ui.listen();
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  open();
  let panel=await visit(tokens[auditSeat],"席位",true);
  await panel.getByLabel("经办选择").selectOption("file");
  await panel.getByLabel("经办理由").fill("本人按在手申请核对并签收。");
  assert.match(await panel.textContent(),/480000/);
  await page.screenshot({path:directory+"/01-original.png"});
  await panel.getByRole("button",{name:"提交活动原单"}).click();
  await panel.getByText(/活动原单已提交/).waitFor();
  panel=await visit(tokens[others[0]],"席位");
  assert.equal(await panel.locator(".office-work").count(),0);
  close();
  const verify=async reason=>{
    const box=await visit(host,"主持");
    await box.getByRole("button",{name:/核对经办原单/}).click();
    const work=box.locator(".office-work");
    await work.locator('input[type="checkbox"]').check();
    if(reason) await work.getByLabel(/退件理由/).fill(reason);
    await work.getByRole("button",{name:"预览选中原单"}).click();
    await work.getByRole("button",{name:"审签经办结果"}).waitFor();
    await page.screenshot({path:directory+(reason?"/02-return.png":"/03-verify.png")});
    await work.getByRole("button",{name:"审签经办结果"}).click();
    await box.getByText(/经办结果已发布/).waitFor();
  };
  await verify("请逐笔复核清单");
  assert.equal(rt.worldView(host,"main").snapshot.government.countries.SU.office_load,undefined);
  open();
  panel=await visit(tokens[auditSeat],"席位");
  await panel.getByText(/上次退件理由/).waitFor();
  await panel.getByLabel("经办选择").selectOption("file");
  await panel.getByLabel("经办理由").fill("复核过全部在办申请。");
  await panel.getByRole("button",{name:"提交活动原单"}).click();
  await panel.getByText(/活动原单已提交/).waitFor();
  close();
  await verify();
  const accepted=rt.officeWork(host,"main","SU");
  assert.equal(accepted.status.find(x=>x.task==="inventory").done,false);
  assert.equal(rt.worldView(host,"main").snapshot.government.countries.SU.office_load[1].offices["SU/audit"],16);
  assert.deepEqual(errors,[]);
  console.log({browser:browser.version(),pending:accepted.responses.length,verifiedHours:16});
} catch(e) {
  if(page) await page.screenshot({path:directory+"/failure.png"}).catch(()=>{});
  if(errors.length) console.error(errors);
  throw e;
} finally {
  await browser?.close();
  await ui.close();
  await api.close();
  rt.close();
}
