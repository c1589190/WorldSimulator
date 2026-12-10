# Proposal

## Why

随着 `dynamic-market-v2`、政府—市场制度层（`state_economy`）和统一 7 国 `default` 基线完成落地，当前系统在**人类信息获取（Workbench GUI）**与**Agent 空间维护（GM Map MCP）**两侧同时暴露出结构性短板。通过对在线工作台（`http://127.0.0.1:5175/`）进行 Chromium 实机交互审计与对 `default` 剧本底图进行拓扑诊断，发现：一方面，网页端地图视图模式与窗口触发器完全脱节，国家经济页缺乏图表、细粒度经济单位和政府经济数据且存在严重表格排版/嵌套滚动缺陷，市场区详情仅展示 8 行原始标价；另一方面，德国等国家存在 108 处内部/边境未归属空洞、55 个被切分的州、多处锯齿状单格突刺以及全部 62 条通道缺少连续省份链的问题，但 GM MCP 尚无任何统一、可审计、保安全的地图修改工具，只能依赖人工脚本零散修补。

现在必须将「面向人类用户的整体性 GUI 设计规范与经济观测升级」和「面向 Agent 的一站式地图修改 MCP 工具套组」统一纳入规划，先立原则与契约再实施，避免后续新增模块重复踩坑或破坏账表与重放安全。

## What Changes

- **确立工作台通用 GUI 设计原则与交互契约（面向人类）**：
  - 建立「地图模式 → 悬停反馈 → 主点击触发窗口 → 修饰键/下钻退回地块」的统一模式绑定机制（例如在「市场区」「价格热力」模式下点击地图直接弹出对应市场区信息窗，在「法定归属」「战时实控」模式下直接呼出/聚焦对应国家视图）。
  - 修正地图渲染与默认体验缺陷：市场区选中高亮改为外边界轮廓+柔和半透明填充（消除 758 个内部省份线框堆叠），价格热力图默认采用「统一折算基准币种」（消除首次切换 90% 区域变灰），补齐鼠标悬停实时摘要条与上下文面包屑。
  - 建立跨模块复用的信息架构、表格、KPI 卡片、轻量 SVG 图表、非破坏性侧栏/抽屉与单层滚动规范，根治嵌套滚动条、首列文字竖排折行、浮层互相透字与各页签各自为政的问题。
- **深化单一国家与单一市场区经济观测（面向人类）**：
  - 扩展运行时经济只读查询投影（补齐时间序列快照聚合、单市场区详情投影、国家经济与 `state_economy` 投影，并修复 `default` 剧本中因缺少 `industry_id` 导致行业/生产单位被过滤的问题）。
  - 国家「经济」页重构为分节工作区（总览与趋势图表 / 财政、国债与央行 / 商业银行与信贷 / 产业与生产单位 / 市场区与物价 / 国际贸易与外汇），支持按时间线节点自动展示趋势折线/柱图与环比变动，并可下钻到单个生产单位（配方、装机/实产、瓶颈、用工、原料库存、生产资料折旧与维护、扩建订单）、单个银行（存款/贷款/不良/资本充足率/存贷利率）和单个账户。
  - 市场区窗口升级为可停靠/不销毁国家上下文的多标签检视器（物价与多期价格走势图、本地生产单位与产能利用率、本地居民组与口粮/现金维持期、本地银行与政策管制、关联进出口通道与货运滞留），并提供与所属国家经济页的双向无损跳转。
- **构建一站式 GM 地图修改 MCP 工具套组（面向 Agent）**：
  - 按 Agent 易用性原则（低上下文开销、语义选择器替代裸省份表、内置拓扑自检与修复建议、强制草稿→试跑预览→摘要绑定原子提交、结构化可自纠错错误码）设计并新增 11 个 GM 地图 MCP 工具，覆盖空间检索、拓扑审计、路径寻路、批量草稿管理、差异预览、原子发布与基线导出。
  - 在 `packages/runtime` 中新增 `map_drafts` 与 `map_changes` 审计表，完全对齐既有 `government_drafts` / `government_changes` 的不可变时间线节点、节点级拓扑增量、乐观并发控制、`verify_replay` 重放一致、`undo_turn` 回滚与 SFC 守恒校验机制；为 `CampaignRuntime` 接入可选的完整 `MapSubstrate` 只读索引以支持空洞填补与州级选择。

## Delivery

保留单一变更并分两期交付。第一期实现第 1–3 组与 6.2，完成 Chromium 验收后提交用户审阅。审阅通过后开始第二期，实现第 4–5 组与 6.3，最后执行 6.1 全量验收。

## Capabilities

### New Capabilities
- `workflow/workbench-design-system`: 工作台面向人类用户的统一交互语法、视觉层级、地图模式触发契约、窗口管理与通用数据展示原语（表格、KPI、图表、检视抽屉），防止后续新增模块重复引入可用性缺陷。
- `workflow/economic-telemetry-workbench`: 单一国家与单一市场区经济系统的多维度、细粒度及时间序列观测能力，覆盖宏观趋势图表、政府—市场制度与财政金融报表、生产单位/资产/银行下钻及对应运行时只读查询接口。
- `workflow/gm-map-mcp`: 面向 Agent 的一站式 GM 地图观测、拓扑审计、声明式草稿编辑、无副作用预览、摘要绑定原子提交与基线导出 MCP 工具套组。

### Modified Capabilities
- `workflow/country-workbench`: 扩展地图图层模式与窗口触发器联动、市场区与国家经济页双向无损定位，以及时间线全局控件与子模块一致性约束。

## Impact

- **Affected Packages & Modules**:
  - `packages/core`: 新增地图叠层编辑与拓扑校验纯函数模块（如 `map-edit.ts`），复用 `validateOpening`、`applyProvinceMarkets`、`bindRailwayPaths` 并保持 SFC 零误差守恒。
  - `packages/runtime`: 扩展 `store.ts`（`map_drafts` / `map_changes` 审计表）、`service.ts`、`operations.ts`、`http.ts`、`cli.ts`、`contracts.ts`，新增经济时序/国家经济/市场区详情只读接口及 GM 地图 MCP 工具集，接入 `verify_replay` 与 `read_chronicle`。
  - `apps/workbench`: 抽离通用 UI 原语与设计规范样式（`ui-primitives.ts`、`charts.ts`、`map-modes.ts`、`market-inspector.ts`），重构 `main.ts`、`map-view.ts`、`country-workbench.ts`、`country-ledger.ts`、`windows.ts`、`style.css`。
  - `scenarios/default`: 后续可直接通过新建的 GM 地图 MCP 审计与导出链路修复德国及各国市场区接缝与空洞（第二期使用隔离测试存档和确定性导出验收）。
- **Compatibility**: 所有新增运行时只读接口与 MCP 工具均为向后兼容增量；既有 `three-nations`、`major-powers-1936`、`benelux-1936` 与 `default` 存档及重放哈希保持兼容；旁观者与席位视角继续严格受 `VisibilityScope` 权限隔离，GM 地图写入工具仅向 `host` 角色开放。
