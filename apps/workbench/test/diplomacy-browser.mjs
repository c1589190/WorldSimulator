// 先执行 npm run build。Playwright 只在手工验收时加载，工作台和运行时不依赖浏览器包。
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { preview } from "vite";
import { gridSubstrate } from "@worldsim/runtime";
import { advance, diplomacySession, offices, riverTreaty } from "../../../packages/runtime/test/diplomatic-fixture.mjs";

test("工作台双签、主持审签与发布后四种访问身份",async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core");
  const session = await diplomacySession(t);
  const {gm,seats,host,baseUrl} = session;
  const server = await preview({
    root:resolve("apps/workbench"),configFile:false,logLevel:"error",
    plugins:[{name:"diplomatic-test-map",configurePreviewServer(server) {
      server.middlewares.use("/map/substrate.json",(_,res)=>{
        res.setHeader("Content-Type","application/json");
        res.end(JSON.stringify(gridSubstrate().substrate));
      });
    }}],
    preview:{host:"127.0.0.1",port:0,proxy:{
      "/api/":{target:baseUrl},"/observe/":{target:baseUrl},"/events":{target:baseUrl,ws:true},
    }},
  });
  t.after(()=>server.close());
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1380,height:920}});
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("dialog",dialog=>dialog.accept());
  const target = page.locator("#country-diplomacy");
  const status = page.locator("#connection-status");
  const title = page.locator("#country-window");
  async function connected(token,role) {
    await page.locator("#open-connection").click();
    if (token) {
      await page.locator('#connection [name="token"]').fill(token);
      await page.locator('#connection [type="submit"]').click();
    } else await page.locator("#disconnect").click();
    await status.filter({hasText:role}).waitFor();
    if (!await title.isVisible()) await page.locator("#open-country").click();
    await page.locator("#tab-diplomacy").click();
    await target.locator(".pact").first().waitFor();
  }
  async function click(label,method) {
    const response = page.waitForResponse(r=>r.url().endsWith("/api/"+method));
    await target.getByRole("button",{name:label}).click();
    assert.equal((await response).status(),200);
  }
  const hidden = /hidden-credit|hidden-ban|河口过桥贷款|逾期暂停|treaty_payment/;
  async function publicOnly() {
    await target.getByText("山地援助",{exact:true}).waitFor();
    assert.doesNotMatch(await page.locator("body").textContent(),hidden);
    assert.equal(await target.locator("article button").count(),0);
    assert.equal(await target.locator(".pact-fact").count(),1);
  }
  await session.start();
  const {agreement_id} = await seats.a("seat_propose_trade_agreement",{request_id:"pact",recipient:offices.b,terms:riverTreaty()});
  const url = "http://127.0.0.1:" + server.httpServer.address().port + "/?country=XA&tab=diplomacy";
  await page.goto(url);
  await target.getByText("本节点没有可查阅的协议。").waitFor();
  for (const call of [seats.a,seats.b]) {
    await connected(call.token,"席位");
    await target.getByText("河口过桥贷款",{exact:true}).waitFor();
    await click("签署本约","seat_sign_trade_agreement");
  }
  await connected(host,"主持");
  await click("审签生效","gm_approve_trade_agreement");
  assert.equal((await gm("list_trade_agreements"))[0].agreement_id,agreement_id);
  await advance(session);
  await session.start();
  await connected(seats.a.token,"席位");
  await target.getByText("支出 100 A · 入账 50 B").waitFor();
  assert.equal(await target.locator(".pact-fact").count(),2);
  await target.locator("summary").click();
  assert.match(await target.innerText(),/XA\/treaty_payment/);
  assert.doesNotMatch(await title.innerText(),/伪地区|伪双向/);
  await mkdir(".local/b08",{recursive:true});
  await title.screenshot({path:".local/b08/party.png"});
  await connected(seats.c.token,"席位");
  await publicOnly();
  await title.screenshot({path:".local/b08/other.png"});
  await connected(null,"观战");
  await publicOnly();
  assert.match(await target.innerText(),/山地 ↔ 河口/);
  await page.setViewportSize({width:390,height:820});
  await title.screenshot({path:".local/b08/public.png"});
  assert.ok(await target.evaluate(panel=>panel.scrollWidth<=panel.clientWidth+1));
  assert.deepEqual(errors,[]);
  t.diagnostic("Chromium " + browser.version() + "，两席签署、主持审签、非当事席与观战隔离通过");
});
