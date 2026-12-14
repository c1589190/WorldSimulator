# B02 编制台账与工作台验收

2026-12-15 · 基线 `8b245ea` · [编制台账规范](../../openspec/specs/military/formation-ledger/spec.md) · [产品验收标准](../architecture/product-acceptance.md)

本次验收使用两个虚构单位、一个人员群体和一种队属通用物资。Chromium 140.0.7339.16 通过工作台执行操作，真实 HTTP MCP 客户端在同一本内存存档上核对结果。决策席使用合成身份，未连接付费模型。独立续推采用固定空行动，检验结算能否重现。抽象编制记录不授予指挥权。

## 使用入口

1. 在国家窗口选「军事」，或从地图点单位进入。按单位名、驻地、编号和兵种筛选。展开「人员与物资目录」核对本国人员分组和单位存量。选择树中的节点查看直属人数、含下属小计、物资与资料依据。点击「在地图定位驻地」后可从地图详情返回同一单位。
2. 主持可在轮次间或期初锁定前使用「建立实编」和「编辑编制」。新建时先将单位合计放在根节点，向下级分配时须从原直属记录扣除。可增加下级、改挂上级、移除末级、修改人员和物资状态、从实编建立模板。共用模板如需单独修改，先改为独立文档编号。
3. 「导出本国编制」下载含 `entries` 的 JSON。每项含 `force_id`、`equipment_map`、`orbat-native-v1` 实编及可选模板。未挂接单位在 `unattached` 中单列。「批量导入」接受本国单位的导出文件或条目数组。填写来源和原因，检查预览，再确认提交。修改输入会清掉审签结果。历史节点只读，可用「节点比较」核对前后差异。

| MCP 工具 | 调用方法 |
| --- | --- |
| `query_formations` | 可指定 `branch`、`node_hash`、`country_id`、`province_id`、`force_id` 或 `compare_node_hash`。用 `detail=false` 查概要。用 `offset` 和 `limit` 分页，指定单位的明细按节点分，其余按单位分。按 `page.next_offset` 继续。 |
| `gm_export_formations` | 按国家或 `force_ids` 批量导出。原生文档以 `documentId` 和 `nodeId` 标识。 |
| `gm_preview_formation_change` | 提交 `base_node_hash`、`source`、`reason` 及 `entries` 或 `moves`。每项转隶指定 `force_id`、`role`、`node_id`、`parent_id`。改表时省略 `ideal` 可保留既有模板，明确传入 null 解除引用。 |
| `gm_commit_formation_change` | 带回原输入和预览 `digest`。重试返回原回执。未改变账面的同源重导不产生新节点。 |

主持可查看目录和来源。决策席仅能查看实发 `forces` 记录与当前读权交集中的单位实编，决策工具为 `world_query_formations`。人员账户、原始来源和模板留在主持视角。旁观只见地图可见单位的总量。

## 观察结果

起点没有编制工具，工具发现测试得到 0 项。接入后主持可见上表 4 项，席位与旁观仅可见其中的只读查询。以下节点为合成试验的 SHA-256 前缀。

| 场景 | 工作台和 MCP 对照 |
| --- | --- |
| 期初 `b76dcd67d58c` | 两单位各 6 人、3 箱，人员群体共 12 人，目录共 6 箱。两个机关仓各另存 7 箱，不计入单位汇总。 |
| 错批与修正 | 两个单位挂同一实编文档、实编人数未知、直属与下属重复计数均无法确认。整批拒绝后仍在期初。重复节点、成环、错误上级、库存及人数账差也有自动测试。 |
| 首次提交 `d185b8417adc` | 两单位各有三级、4 个节点，共用一份模板。东区根直属 2 人，第一组直属 1 人、含登记室共 4 人，第二组明确为 0。模板只有已知 4 人，另有缺报，界面保留「未知」。 |
| 调整后 `03078e33164d` | 登记室从第一组转至第二组。两组小计从 4、0 变为 1、3，根仍为 6 人、3 箱。预览和历史比较均只有 `desk.parent_id` 从 `first` 改为 `second`。浏览器下载的两份编制与 MCP 导出逐字段相同。 |
| 分权和重试 | 主持切换旁观后树和编辑入口消失。东区席只见本单位 4 个实编节点，收回读权后列表为空。旁观比较看不到结构变化。已锁定窗口、过期基点和替换原因后的摘要均拒绝。重试不会覆盖后续节点。 |
| 分叉与续推 | 分叉独立调整模板、人数和物资，主线保留原表。两个分支均能重放。仅导入一个独立节点后续推一个月，完整库和独立库的状态哈希相同。另用 631 节点大表检查首尾分页，首页 10 行保持完整的小计。 |

首次旧格式空白世界对照时，导出会新增空的 `period_state`，原始快照哈希不同。上述逐哈希检验使用当前月度格式，两边从含结算余额表的同一节点出发。旧格式的原始哈希等价性仍未证明。未核验真实历史名册或真实决策人。

## 复查

- [测试数据](../../packages/runtime/test/formation-fixture.mjs)、[真实 MCP 与独立节点测试](../../packages/runtime/test/formation-workspace.test.mjs)、[席位工具测试](../../packages/decision-agent/test/formation-tools.test.mjs)、[浏览器脚本](../../apps/workbench/test/formation-browser.mjs)均可复用。
- 在仓库根运行下列命令。浏览器脚本使用本机 Playwright 和 Chromium。已有独立安装时，`PLAYWRIGHT_MODULE` 可指向 Playwright Core 的模块入口，`CHROMIUM_PATH` 可指定本机浏览器。脚本仅在内存中创建临时会话，自行关闭服务。截图写入被忽略的 `.local/b02-browser/`。

```bash
npm run build
node --test packages/runtime/test/formation-workspace.test.mjs packages/decision-agent/test/formation-tools.test.mjs
node apps/workbench/test/formation-browser.mjs
```

桌面视口 1440 × 920，移动视口 390 × 830。浏览器脚本核对页面错误为 0。专项测试 6 项通过。仓库门禁以集成后的完整测试结果为准。
