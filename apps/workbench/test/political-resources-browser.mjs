// 手动运行。Playwright 与 Chromium 由本机提供，截图仅留在被忽略的目录。
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "vite";
import { gridSubstrate } from "@worldsim/runtime";
import { resourceSession, resourceTurn, certify } from "../../../packages/runtime/test/political-resource-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const directory = resolve(import.meta.dirname,"../../../.local/b05-browser");
const cleanup = [];
let browser, workbench, page;
try {
  const session = await resourceSession(task=>cleanup.push(task));
  await resourceTurn(session);
  await resourceTurn(session);
  await session.publish(certify);
  const view = await session.gm.call("query_politics");
  await mkdir(resolve(directory,"public/map"),{recursive:true});
  await writeFile(resolve(directory,"public/map/substrate.json"),JSON.stringify(gridSubstrate().substrate));
  process.env.WORLDSIM_RUNTIME_URL = session.url;
  workbench = await createServer({root:resolve(import.meta.dirname,".."),publicDir:resolve(directory,"public"),
    server:{port:0,open:false},logLevel:"error"});
  await workbench.listen();
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || undefined});
  page = await browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto(workbench.resolvedUrls.local[0]+"?country=U&tab=legislature");
  const body = page.locator("#country-politics-editor");
  const panel = body.locator(".political-resources");
  await body.getByText("政治主体与委托",{exact:true}).waitFor();
  assert.equal(await panel.count(),0);
  await page.locator("#open-connection").click();
  await page.locator('input[name="token"]').fill(session.host);
  await page.locator('#connection button[type="submit"]').click();
  const open = async()=>panel.locator(":scope > summary").click();
  await open();
  const row = term=>panel.locator("tr").filter({hasText:term}).first();
  await row("GM 估计").waitFor();
  await row("反对").waitFor();
  assert.match(await row("反对").innerText(),/拒绝投入.*offer/);
  const funding = view.support.commitments[0];
  assert.deepEqual((await row("printing").locator("td").allInnerTexts()).slice(-6).map(Number),
    [funding.requested,funding.approved,funding.reserved,funding.paid,funding.released,funding.remaining]);
  await row("delivered").waitFor();
  assert.match(await row("delivered").innerText(),/5,000.*已核实/);
  assert.match(await row("g0").innerText(),/5,000 至 5,000.*100.*250/);
  await panel.locator("summary").filter({hasText:"offer"}).first().click();
  await panel.getByText(/委托 manager\/record_support/).waitFor();
  await page.screenshot({path:resolve(directory,"politics.png")});
  await page.locator("#timeline-prev").click();
  await body.getByText(/冻结响应/).waitFor({state:"detached"});
  await open();
  assert.match(await panel.innerText(),/实付/);
  await page.locator("#timeline-prev").click();
  await panel.locator(":scope > summary").filter({hasText:"0 批活动"}).waitFor();
  await open();
  await panel.getByText("待用工时和渠道",{exact:true}).click();
  await row("具名排班表").waitFor();
  await row("可处分资金不足").waitFor();
  await page.locator("#timeline-head").click();
  await panel.getByText(/冻结响应/).waitFor({state:"attached"});
  await page.locator("#tab-elections").click();
  await open();
  await row("g0").waitFor();
  await page.setViewportSize({width:390,height:830});
  assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.screenshot({path:resolve(directory,"mobile.png")});
  await page.setViewportSize({width:1440,height:940});
  await page.locator("#open-connection").click();
  await page.locator("#disconnect").click();
  await page.locator("#connection-status").filter({hasText:"观战"}).waitFor();
  await page.locator("#open-country").click();
  await page.locator("#tab-legislature").click();
  await body.getByText("政治主体与委托",{exact:true}).waitFor();
  assert.doesNotMatch(await body.textContent(),/打印|printing|主持内部访谈原文|冻结响应/);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({chromium:browser.version(),positions:view.support.positions.length,
    paid:funding.paid,contacts:view.support.outreach[0].verified_unique,page_errors:errors.length}));
} catch (error) {
  if (page) await page.screenshot({path:resolve(directory,"failed.png")});
  throw error;
} finally {
  await browser?.close();
  await workbench?.close();
  for (const f of cleanup) await f();
}
