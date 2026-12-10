# Tasks

第一期交付第 1–3 组和 6.2，验收后停下供用户审阅。审阅通过后开始第二期，完成第 4–5 组与 6.3 后执行 6.1。

## 1. 运行时经济观测与时序只读投影

- [x] 1.1 在 `packages/runtime/src/contracts.ts` 定义 `CountryEconomyView`、`MarketDetailView` 与经济时间序列数据结构，覆盖宏观 KPI、跨节点时序、`state_economy`、`fiscal_reports`、商业银行、全量生产单位（含生产资料、用工、库存与扩建订单）及市场区物价/短缺/通道，并通过 `npm run typecheck`
- [x] 1.2 在 `packages/runtime/src/service.ts` 与 `packages/runtime/src/operations.ts`、`packages/runtime/src/http.ts` 新增只读操作 `query_country_economy` 与 `query_market_detail`（同时修复既有 `ledgerView` 因过滤 `!actor.industry_id` 丢弃生产单位的问题），并按 `host`/`spectator`/`seat` 角色实施 `VisibilityScope` 隔离，补充运行时单元测试验证多节点时序、权限过滤与 `default` 德国数据返回完整
- [x] 1.3 为跨祖先链的经济时序聚合加入按不可变 `node_hash` 索引的只读缓存与 `limit_ticks` 截断机制，通过单元测试验证多节点连续查询结果一致且性能稳定

## 2. 工作台设计系统原语与地图模式触发器

- [x] 2.1 在 `apps/workbench/src/` 新增通用 UI 原语模块（`ui-primitives.ts`：KPI 摘要卡、可排序/可筛选单层滚动 `DataTable`、实体检视抽屉、面包屑条；`charts.ts`：零依赖暗色主题 SVG 多折线时序图、迷你走势 Sparkline、水平对比/堆叠柱图与财政平衡条），并在 `style.css` 落地对应设计令牌与列宽/数值对齐规则，通过 `npm run build -w @worldsim/workbench` 验证无样式与类型报错
- [x] 2.2 在 `apps/workbench/src/` 建立声明式地图模式契约（`map-modes.ts`），重构 `map-view.ts` 与 `main.ts` 实现：图层模式与主点击触发器强绑定（`market`/`price` 直达市场区、`owner`/`controller` 直达国家、`terrain` 看地块）、修饰键（`Alt`/`Shift`）下钻单省地块、非地块模式忽略空白海域、价格热力默认选中「统一折算基准币」、悬停实时预读提示条，以及合并外轮廓高亮（消除多省市场区内部网格线堆叠），通过 `npm run typecheck` 与单测/构建验证
- [x] 2.3 重构 `apps/workbench/src/windows.ts`、`main.ts`、`country-population.ts` 与 `index.html`，落地三层窗口管理与上下文无损导航栈（主工作区打开时底图浮层自动退避不透字、从国家页跳市场区保留面包屑返回、移除人口页重复的时间节点下拉框、将「试点」更名为「剧本范围」、压缩价格热力图层工具条宽度），并同步更新 URL 深链参数（`country`/`tab`/`section`/`market`/`entity`），通过 `npm run build -w @worldsim/workbench` 验证

## 3. 单一国家经济工作区与单一市场区检视窗

- [x] 3.1 新建 `apps/workbench/src/market-inspector.ts` 实现可停靠 L2 单一市场区多标签检视窗（物价与多期走势图、本地生产单位、居民与就业、银行与管制、进出口通道与货运滞留），支持点选商品切换价格曲线、点选生产单位展开细粒度抽屉及一键跳转/返回所属国家经济页，通过 `npm run build -w @worldsim/workbench` 验证
- [x] 3.2 重构 `apps/workbench/src/country-ledger.ts` 与 `apps/workbench/src/country-workbench.ts`，将国家「经济」页升级为 6 子分节工作区（总览与趋势、财政与央行、银行与信贷、产业与生产单位、市场与物价、账户与对外贸易），接入 `query_country_economy`、SVG 趋势图表、`state_economy`/`fiscal_reports` 面板与单生产单位/单银行/单账户细粒度检视抽屉，根治账簿首列竖排折行与嵌套滚动，通过 `npm run typecheck` 与 `npm run build -w @worldsim/workbench` 验证

## 4. 核心地图拓扑审计与叠层编辑内核

- [x] 4.1 在 `packages/core/src/map-edit.ts`（并从 `packages/core/src/index.ts` 导出）实现纯函数空间索引与 6 类拓扑/引用完整性审计引擎（`enclosed_holes`、`disconnected_zones`、`split_states`、`border_protrusions`、`link_path_integrity`、`entity_anchor_integrity`）及陆路/铁路/海路最短路径寻路器，编写单元测试在 `scenarios/default` 样本上验证能精准检出德国空洞、拆分州警告、飞地、突刺与非连续通道
- [x] 4.2 在 `packages/core/src/map-edit.ts` 实现声明式 `MapEditOperation` 执行器与语义选择器展开器（`assign_provinces`、`unassign_provinces`、`reassign_zone`、`upsert_market_zone`、`merge_market_zones`、`upsert_stat_region`、`delete_stat_region`、`bind_transport_link`、`relocate_anchor`），产出确定性 `resolved_patch`、差异摘要、受影响实体列表与结构化可自纠错错误码，并联动 `applyProvinceMarkets`、`bindRailwayPaths`、`validateOpening` 保障 SFC 零误差守恒，将转区库存转移写入差异摘要与事实回执，编写完整核心单元测试并通过 `npm test`

## 5. 一站式 GM 地图 MCP 工具套组与持久化审计

- [x] 5.1 在 `packages/runtime/src/store.ts` 增量新增 `map_drafts` 与 `map_changes` 审计表，在 `packages/runtime/src/cli.ts` 与 `packages/runtime/src/service.ts` 为 `CampaignRuntime` 接入可选的只读 `MapSubstrate` 索引（校验 `substrate_id` 并在未提供时优雅降级），按地图修改节点归档拓扑增量（含新增陆地及通道所经海域省和双向邻接），从基表与目标祖先链组装回合、预览和重放的有效拓扑，通过 `npm run typecheck` 验证兼容既有 SQLite 存档
- [x] 5.2 在 `packages/runtime/src/map-workspace.ts`、`service.ts` 与 `operations.ts` 注册并实现全套 11 个 GM 地图 MCP 工具（`gm_map_summary`、`gm_query_map_region`、`gm_audit_map_topology`、`gm_find_map_path`、`gm_save_map_draft`、`gm_list_map_drafts`、`gm_get_map_draft`、`gm_cancel_map_draft`、`gm_preview_map_change`、`gm_commit_map_change`、`gm_export_map_overlay`），实施 `host` 角色独占、摘要绑定拓扑增量与乐观锁、预览受影响通道通行状态前后变化、幂等提交、作废冲突收单计划，并接入 `verify_replay`、`read_chronicle` 与 `undo_turn`，编写集成测试覆盖权限隔离、锚定实体保护、并发过时拒签、幂等重试、陆海拓扑、分叉隔离、撤回、完整重放与基线导出

## 6. 跨端联调与 Chromium 实机验收

- [x] 6.1 运行全量测试与静态检查（`npm test`、`npm run typecheck`、`npm run build -w @worldsim/workbench`、`npm run scenario:default:verify`），验证全部既有剧本与新增单测/集成测试 100% 通过且零守恒误差
- [x] 6.2 启动在线 `default` 运行时与工作台预览，使用本机缓存的无头 Chromium 和 Node WebSocket 调试协议运行自动化验收脚本覆盖 1440×900 与 960×700 视口，实机验证市场区/价格热力/归属模式点击触发、悬停预读、外轮廓高亮、国家经济 6 分节图表与单位下钻、市场区多标签窗与返回栈，确认零控制台报错与零布局重叠
- [x] 6.3 在隔离测试存档上通过真实 GM MCP 链路（`gm_audit_map_topology` → `gm_save_map_draft` → `gm_preview_map_change` → `gm_commit_map_change` → `verify_replay` → `gm_export_map_overlay`）端到端试修德国市场区空洞与接缝，确认缺陷数按预期归零、重放校验通过且导出的底册结构符合规范

## Workflow follow-up

- 按 `openspec-apply-change` 实施。第一期验收结果交付用户审阅后开启第二期。
- 全部任务完成后可执行 `openspec-archive-change` 将增量规范归档同步至 `openspec/specs/`。
