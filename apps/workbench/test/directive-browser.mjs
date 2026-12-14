import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "vite";
import { session } from "../../../packages/runtime/test/directive-session.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const directory = resolve(import.meta.dirname, "../../../.local/b03-browser");
await mkdir(directory, { recursive: true });
const s = await session();
process.env.WORLDSIM_RUNTIME_URL = s.url;
const workbench = await createServer({ root: resolve(import.meta.dirname, ".."), server: { port: 0, open: false }, logLevel: "error" });
let browser, page;
const errors = [];
try {
  await workbench.listen();
  const base = workbench.resolvedUrls.local[0];
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  async function visit(token, role, mobile = false) {
    await page?.close();
    page = await browser.newPage({ viewport: mobile ? { width: 390, height: 830 } : { width: 1440, height: 920 } });
    page.setDefaultTimeout(7000);
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    await page.goto(base + (role === "席位" ? "" : "?country=A&tab=military&force=east"));
    await page.locator("#connection-status").filter({ hasText: "观战" }).waitFor();
    if (token) {
      await page.locator("#open-connection").click();
      await page.locator('input[name="token"]').fill(token);
      await page.locator('#connection button[type="submit"]').click();
      await page.locator("#connection-status").filter({ hasText: role }).waitFor();
      await page.locator("#connection-window").waitFor({ state: "hidden" });
    }
    if (role === "席位") {
      if (await page.locator("#decisions-window").isHidden()) await page.locator("#open-decisions").click();
      await page.locator("#seat-workflow .directive-compose").waitFor();
    } else await page.locator("#country-military").waitFor();
  }
  const screenshot = name => page.screenshot({ path: resolve(directory, name + ".png") });
  const submit = async () => {
    const response = page.waitForResponse(row => row.url().endsWith("/seat_submit_decision"));
    await page.locator("#seat-workflow").getByRole("button", { name: "交单", exact: true }).click();
    assert.equal((await response).status(), 200);
  };
  const ledger = async () => {
    const panel = page.locator("#country-military");
    await panel.getByRole("button", { name: "本国职权与回应", exact: true }).click();
    const card = panel.locator(".directive-ledger .directive-record").filter({hasText: "本周核对名册"});
    await card.waitFor();
    return card;
  };
  await s.begin(["finance"]);
  await visit(s.tokens.finance, "席位");
  const seat = page.locator("#seat-workflow");
  await seat.locator("summary").filter({ hasText: "组织公务与回应" }).click();
  await seat.getByLabel("本项职务").selectOption("chief");
  const contact = seat.getByLabel("收件人");
  const chosen = await contact.locator("option").filter({ hasText: "first-term" }).getAttribute("value");
  await contact.selectOption(chosen);
  await seat.getByLabel("公务原文").fill("本周核对名册");
  await seat.getByRole("button", { name: "加入公务" }).click();
  await seat.getByLabel("公务类型").selectOption("negotiation");
  await seat.getByLabel("公务原文").fill("若同意，另请议会审查");
  await seat.getByRole("button", { name: "加入公务" }).click();
  assert.equal(await seat.getByRole("button", { name: "移除", exact: true }).count(), 2);
  await screenshot("01-instructions");
  await submit();
  await s.publish();
  const records = (await s.query()).records;
  assert.equal(records.length, 2);
  const order = records.find(r => r.kind === "order");
  assert.equal(order.actor.office, "chief");
  assert.equal(order.status, "undelivered");
  await visit(s.host, "主持");
  assert.match(await (await ledger()).innerText(), /未送达/);
  await s.begin(["first"]);
  await visit(s.tokens.first, "席位", true);
  const first = page.locator("#seat-workflow .directive-record").filter({ hasText: "本周核对名册" });
  await first.getByLabel("我的回应").selectOption("object");
  await first.getByLabel("回应依据").fill("拟提出异议，尚未交单");
  await first.getByRole("button", { name: "加入回应" }).click();
  await first.getByLabel("我的回应").selectOption("unable");
  await first.getByLabel("申请量").fill("5");
  await first.getByLabel("可办量").fill("6");
  await first.getByLabel("单位").fill("份");
  await first.getByLabel("回应依据").fill("登记人员不足，尚有三份未办");
  await first.getByRole("button", { name: "加入回应" }).click();
  await first.getByText("请核对申请量", { exact: false }).waitFor();
  await first.getByLabel("可办量").fill("2");
  await first.getByRole("button", { name: "加入回应" }).click();
  assert.equal(await page.locator("#seat-workflow").getByRole("button", { name: "移除", exact: true }).count(), 1);
  assert.ok(await first.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await screenshot("02-response");
  await submit();
  await s.publish();
  await visit(s.host, "主持");
  const row = await ledger();
  const current = (await s.query(s.gm, { directive_id: order.directive_id })).records[0];
  const visible = await row.innerText();
  assert.equal(current.status,"unable");
  assert.equal(current.responses.length, 1);
  assert.ok(visible.includes("无力履行") && visible.includes("可办 2 / 申请 5 份") && visible.includes(current.responses[0].text));
  assert.ok(visible.includes(current.actor.appointment) && visible.includes(current.recipient.appointment));
  await page.getByLabel("筛选办理状态").selectOption("unable");
  await screenshot("03-ledger");
  await visit(null,"观战");
  assert.equal(await page.getByRole("button", { name:"本国职权与回应" }).count(), 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ version: browser.version(), records: records.length, result: current.status, errors }));
} catch (error) {
  if (page) {
    await page.screenshot({ path: resolve(directory, "failure.png") });
    console.error((await page.locator("body").innerText()).slice(-1300));
  }
  throw error;
} finally {
  await browser?.close();
  await workbench.close();
  await s.close();
}
