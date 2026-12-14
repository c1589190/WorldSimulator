// 手动运行的端到端测试。Playwright 与 Chromium 可由本机现有安装提供。
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "vite";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";
import { entries, opening } from "../../../packages/runtime/test/formation-fixture.mjs";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const directory = resolve(import.meta.dirname, "../../../.local/b02-browser");
await mkdir(directory, { recursive: true });
const { world, settings } = opening();
const runtime = new CampaignRuntime(":memory:");
const host = runtime.initialize(settings, world, "1936-01-01");
const seat = runtime.bindSeat(host, "main", "east", "editor-test", "human").active_session_token;
const api = createRuntimeServer(runtime, { observerToken: runtime.grantSpectator(host) });
api.server.listen(0, "127.0.0.1");
await once(api.server, "listening");
const base = "http://127.0.0.1:" + api.server.address().port;
process.env.WORLDSIM_RUNTIME_URL = base;
const gm = new RuntimeMcpClient(runtimeMcpUrl(base), host, "browser-audit");
const workbench = await createServer({ root: resolve(import.meta.dirname, ".."), server: { port: 0, open: false }, logLevel: "error" });
let browser;
try {
  await gm.connect();
  await workbench.listen();
  const url = workbench.resolvedUrls.local[0] + "?country=A&tab=military&force=east";
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
  const panel = page.locator("#country-military");
  const screenshot = async name => page.screenshot({ path: resolve(directory, name + ".png") });
  const button = name => panel.getByRole("button", { name, exact: true });
  const label = name => panel.getByLabel(name, { exact: true });
  const see = async (target, value) => {
    await target.filter({ hasText: value }).first().waitFor({ state: "visible" });
  };
  async function login(token, role) {
    await page.locator("#open-connection").click();
    await page.locator('input[name="token"]').fill(token);
    await page.locator('#connection button[type="submit"]').click();
    await see(page.locator("#connection-status"), role);
  }
  async function review(reason) {
    await label("资料来源").fill("合成清点单");
    await label("变更原因").fill(reason);
    const response = page.waitForResponse(row => row.url().endsWith("/gm_preview_formation_change"));
    await button("预览变更").click();
    return (await response).json();
  }
  async function commit() {
    const response = page.waitForResponse(row => row.url().endsWith("/gm_commit_formation_change"));
    await button("确认提交").click();
    const saved = await (await response).json();
    await button("编辑编制").waitFor();
    return saved;
  }
  const upload = async values => panel.locator('input[type="file"]').setInputFiles({
    name: "two-units.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ entries: values })),
  });
  await page.goto(url);
  await see(panel, "旁观视角");
  assert.equal(await button("批量导入").count(), 0);
  await login(host, "主持");
  await button("批量导入").waitFor();
  const start = (await gm.call("round_status")).node_hash;
  await button("建立实编").click();
  await label("新增节点编号").fill("branch");
  await button("新增下级").click();
  await label("节点名称").fill("分组");
  await label("直属人数").fill("2");
  assert.equal((await review("检查重复计数")).committable, false);
  await label("当前节点").selectOption("root");
  await label("直属人数").fill("4");
  await button("从实编建立模板").click();
  await label("直属人数状态").selectOption("unknown");
  const local = await review("核对本地草稿");
  assert.equal(local.committable, true);
  assert.ok(local.issues.some(item => item.code === "unknown_quantity" && !item.blocking));
  await button("取消编辑").click();
  assert.equal((await gm.call("round_status")).node_hash, start);
  for (const [code, mutate] of [
    ["duplicate_attachment", rows => { rows[1].actual.documentId = rows[0].actual.documentId; }],
    ["unknown_quantity", rows => { rows[0].actual.root.personnel = { status: "unknown" }; }],
  ]) {
    const batch = entries();
    mutate(batch);
    await upload(batch);
    const blocked = await review("拒绝错误样本");
    assert.equal(blocked.committable, false);
    assert.ok(blocked.issues.some(item => item.blocking && item.code === code));
    assert.equal(await button("确认提交").count(), 0);
    assert.equal((await gm.call("round_status")).node_hash, start);
    await button("取消编辑").click();
  }
  await upload(entries());
  const preview = await review("两份实编共用一份模板");
  assert.equal(preview.committable, true);
  const first = await commit();
  assert.equal(preview.state_hash, first.state_hash);
  const current = await gm.call("query_formations", { force_id: "east" });
  assert.equal(current.node_hash, first.node_hash);
  const rows = panel.locator(".formation-tree .formation-row");
  async function checkTree(tree) {
    await rows.first().waitFor();
    assert.deepEqual(await rows.evaluateAll(elements => elements.map(row =>
      [row.dataset.nodeId, row.querySelector(".formation-label").textContent, row.children[1].textContent, row.children[2].textContent])),
    tree.rows.map(row => [row.id, row.name, String(row.personnel.value), String(row.totals.personnel)]));
  }
  await checkTree(current.units[0].actual);
  await panel.getByText("人员与物资目录", { exact: true }).click();
  await see(panel.locator(".formation-directory"), "12 人");
  await see(panel.locator(".formation-directory"), "6 箱");
  await button("第一组").click();
  await see(panel.locator(".formation-inspector"), "通用物资 2 箱");
  await screenshot("01-tree");
  await button("模板").click();
  await see(panel.locator(".formation-tree"), "未知");
  await see(panel.locator(".formation-tree"), "已知 4");
  await button("实编").click();
  await button("在地图定位驻地").click();
  await see(page.locator("#inspection"), "东区单位");
  await page.locator("#inspection").getByRole("button", { name: "本国军事" }).click();
  await checkTree(current.units[0].actual);
  await button("编辑编制").click();
  await see(panel,"编制编辑");
  await screenshot("01-editor");
  await label("当前节点").selectOption("desk");
  await label("上级节点").selectOption("second");
  const revised = await review("登记室由第一组转至第二组");
  assert.equal(revised.committable, true, JSON.stringify(revised.issues));
  assert.deepEqual(revised.differences.map(item => item.field), ["parent_id"]);
  await label("变更原因").fill("调整登记室归属");
  assert.equal(await button("确认提交").count(), 0);
  await button("预览变更").click();
  await button("确认提交").waitFor();
  await screenshot("02-review");
  const next = await commit();
  const after = await gm.call("query_formations", { force_id: "east", compare_node_hash: first.node_hash });
  assert.equal(next.node_hash, after.node_hash);
  assert.deepEqual(after.differences, revised.differences);
  await checkTree(after.units[0].actual);
  await button("节点比较").click();
  await label("对照节点").selectOption(first.node_hash);
  await see(panel.locator(".formation-diff"), "first → second");
  const file = page.waitForEvent("download");
  await button("导出本国编制").click();
  const downloaded = JSON.parse(await readFile(await (await file).path(), "utf-8"));
  assert.deepEqual(downloaded, await gm.call("gm_export_formations", { country_id: "A" }));
  await page.locator("#timeline-prev").click();
  await see(panel, "历史只读");
  assert.equal(await button("编辑编制").count(), 0);
  await page.locator("#timeline-head").click();
  await button("编辑编制").waitFor();
  await page.setViewportSize({ width: 390, height: 830 });
  await checkTree(after.units[0].actual);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await screenshot("03-mobile");
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.locator("#open-connection").click();
  await page.locator("#disconnect").click();
  await see(page.locator("#connection-status"), "观战");
  await page.locator("#open-country").click();
  await page.locator("#tab-military").click();
  await see(panel, "旁观视角");
  assert.doesNotMatch(await panel.textContent(), /登记室|模板|合成清点单/u);
  openReviewedFixture(runtime, host, "main", new Date(Date.now() + 60000).toISOString(), ["east"]);
  await login(seat, "席位");
  await page.locator("#open-country").click();
  await page.locator("#tab-military").click();
  await see(panel, "本席已收");
  await checkTree(after.units[0].actual);
  assert.doesNotMatch(await panel.textContent(), /西区|模板|合成清点单|编辑编制|批量导入/u);
  await screenshot("04-seat");
  runtime.restrictSeatViews(host, "east", ["map"]);
  await see(panel, "此节点暂无可见部队");
  assert.doesNotMatch(await panel.textContent(), /登记室/u);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ chromium: browser.version(), start, attached: first.node_hash, moved: next.node_hash,
    differences: after.differences, entries: downloaded.entries.length, page_errors: errors.length }));
} finally {
  await browser?.close();
  await gm.close();
  await workbench.close();
  await api.close();
  runtime.close();
}
