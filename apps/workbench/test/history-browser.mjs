// 手动运行的端到端测试。Playwright 与 Chromium 可由本机现有安装提供。
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "vite";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";
import { campaign } from "../../../scenarios/default/campaign-opening.mjs";
import { crisis } from "../../../scenarios/default/trial-opening.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const directory = resolve(import.meta.dirname, "../../../.local/history-browser");
await mkdir(directory, { recursive: true });
const {
  opening: { world, settings, date },
} = await campaign();
const runtime = new CampaignRuntime(":memory:");
const host = runtime.initialize(settings, world, date);
const plan = { branch: "main", base: runtime.worldView(host, "main").node_hash, until: date, events: [crisis] };
await runtime.commitHistory(host, plan, (await runtime.previewHistory(host, plan)).digest);
const api = createRuntimeServer(runtime, { observerToken: runtime.grantSpectator(host) });
api.server.listen(0, "127.0.0.1");
await once(api.server, "listening");
const base = "http://127.0.0.1:" + api.server.address().port;
process.env.WORLDSIM_RUNTIME_URL = base;
const gm = new RuntimeMcpClient(runtimeMcpUrl(base), host, "browser-audit");
const workbench = await createServer({
  root: resolve(import.meta.dirname, ".."),
  server: { port: 0, open: false },
  logLevel: "error",
});
let browser;
try {
  await gm.connect();
  await workbench.listen();
  const url = workbench.resolvedUrls.local[0] + "?country=DE&tab=overview";
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  await page.goto(url);
  await page.locator("#connection-status").filter({ hasText: "观战" }).waitFor();
  await page.locator("#open-connection").click();
  await page.locator('input[name="token"]').fill(host);
  await page.locator('#connection button[type="submit"]').click();
  await page.locator("#connection-status").filter({ hasText: "主持" }).waitFor();
  console.log((await page.locator("#country-overview").textContent()).slice(0, 140));
  await page.locator("#country-overview").getByText(/交战/).first().waitFor();
  await page.locator("#open-adjudication").click();
  await page.getByText("历史事件与送达").click();
  await page.locator("#query-history").click();
  await page
    .locator("#history-result")
    .getByText(/架空欧洲危机/)
    .first()
    .waitFor();
  await page.screenshot({ path: resolve(directory, "history.png") });
  assert.deepEqual(errors, []);
  console.log("正式剧本关系及历史可见，0 页面异常");
} finally {
  await browser?.close();
  await gm.close();
  await workbench.close();
  await api.close();
  runtime.close();
}
