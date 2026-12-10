# Design

## Context

详见 [proposal.md](./proposal.md) 的背景与动机。本设计覆盖同一系统的两个完全不同受众的交互面：**面向人类用户的推演工作台 GUI（`apps/workbench` + 只读经济投影）**与**面向 Agent 的 GM 地图治理 MCP 工具套组（`packages/core` + `packages/runtime`）**。

### 1. 现状实测审计基线

#### A. Workbench GUI 实机（Chromium `1440×900` 与 `960×700`）审计缺陷清单

通过无头 Chromium 实机连接在线 `default` 剧本（`http://127.0.0.1:5175/`，T0–T3 共 4 个月度节点），逐项点击测试地图图层、市场区、国家经济/人口/政府/议会页签，确认存在以下系统性缺陷：

| 编号 | 实测现象 | 根因定位 | 归属缺陷类型 |
|---|---|---|---|
| **G1** | 在「市场区」「价格热力」「法定归属」模式下点击德国领土，依然弹出单个省份卡（`Cottbus · 省份编号 20565`）；点击海域弹出无意义 `省份 18303（海洋）` | `MapView.#mode` 写死为 `"province"`，`#surface` 切换仅改填色而不切换拾取策略与触发窗口 | 模式与交互契约缺失 |
| **G2** | 首次切换至「价格热力」图层，90% 欧洲版图变为暗灰色，仅比利时着色 | `#price-currency` 默认选字典序首项 `BEF` 而非 `统一折算为 USD` | 多币种默认值错误 |
| **G3** | 选中 `DE-NORTH`（758 省）时，整个德国北部被密集亮黄色内部网格线覆盖，底图与城市彻底糊成一团 | `MapView.#highlight` 对每个省份循环执行 `stroke(shape.outline)`，未复用 `#boundaries()` 外轮廓去重算法 | 矢量高亮策略失当 |
| **G4** | 地图上无任何鼠标悬停预读（Hover Tooltip），在价格热力/市场区图上无法快速比价 | `MapView` 仅处理 `pointerdown/move(drag)/up`，未建立轻量化悬停拾取与状态摘要 | 直接操纵反馈缺失 |
| **G5** | 德国「经济」页首表「本国账簿」中，「账户」列被压窄至 1–2 个汉字宽度，`"德国北部、柏林与东普鲁士承运部门"` 被折成 11 行竖排；且 43 行账簿被关在 `23rem` 小框中形成内外双滚动条 | `country-ledger.ts` 直接套用 `political-forms.ts` 的 `.politics-table`（无列宽约束且自带 `max-height: 23rem`）叠加 `.country-scroll` | 表格原语与单层滚动缺失 |
| **G6** | 德国「经济」页 0 张图表、0 项 `state_economy` 财政/央行/国债/银行利率信息，且「行业总账」「产能批次」整段消失；总高度 `2126px`（3.35 屏）无分节导航与筛选 | `WorkbenchLedger` 未投影 `state_economy`、`fiscal_reports`、生产单位明细与时序数据；且 `service.ts:1369` 过滤 `!actor.industry_id` 把 `default` 剧本全部 135 个生产单位过滤掉了 | 投影断层与信息架构扁平 |
| **G7** | 市场区详情窗仅有 8 行原始标价，无价格走势、无本地工厂/居民/银行/通道、无返回国家入口；且从国家经济页点击市场区按钮会直接**关闭整个国家面板**导致上下文丢失 | `openMarket` 调用 `showMap()` 强制隐藏 `country-window`，且 `details-window` 与主工作区无分层与返回栈 | 窗口层级与导航栈缺失 |
| **G8** | 打开国家面板时底部 `.map-layer-dock` 透过半透明面板显露鬼影；价格热力下 `.map-layer-dock` 膨胀至 `1082px` 宽；人口页重复放置「时间节点」下拉框；右上角保留历史遗留按钮名「试点」 | 各模块各自拼接 DOM 与定位，缺少共享设计规范约束 | 设计系统与视觉纪律缺失 |

#### B. `scenarios/default` 地图接缝拓扑诊断基线

对 `scenarios/default/baseline.json` 与 `local_maps/compiled/europe/substrate.json`（19,866 个陆地省，已覆盖 3,013 个）执行图论连通性与边界分析，实测发现：

1. **108 处内部与边境未归属空洞**（被已覆盖陆地省份包围 >=50%）：包括德国 100% 闭合内部空洞（`3541 Pillau`、`4894 Eiderstadt`、`4095 Regenwalde`、`6762 Köslin`、`7417 Freiburg`），以及德荷/德比/德卢/德法边界大量缺失格（`Aachen 1259`、`Bitburg 5396/6311`、`Monschau 5406`、`Trier 5991`、`Jülich 7002`、`Merzig-Wadern 8803`、`Wolfach 9047`、`Regensburg 508`、`Passau 642`）。
2. **55+ 个德国行政州被零碎切分或部分漏选**：例如 `State 567 (Kempten)` 被切成 `UNASSIGNED:2 / DE-WEST:2 / DE-SOUTH:2` 三段；`State 2714 (Bentheim)` 被切成 `DE-NORTH:1 / UNASSIGNED:1 / DE-WEST:1`；`Hannover / Celle / Osnabrück / Herford / Würzburg / Bayreuth / Ansbach / Augsburg / Heidenheim / Zellerfeld / Schweinfurt` 等 15+ 个州被横跨内部分界线切断。
3. **非连通飞地与单格突刺**：`DE-SOUTH` 因周边空洞出现单格孤立飞地 `20793 (Berchtesgaden)`；`DE-WEST`/`DE-NORTH`/`DE-SOUTH` 交界存在单边连通突刺（`5559 Hildesheim`、`12761 Weiden`、`20774 Bayreuth`）；另见 `GB-INDUSTRY` 误落入北爱尔兰的单格 `9360 (Down)` 与 `FR-INDUSTRY` 分为 2 个不连通区块（82 + 36 格）。
4. **全部 62 条 `transport_link_bindings` 均非连续路径**：所有通道 `province_chain` 长度仅为 2（起止枢纽直线连线，`brokenSteps = 1`），导致跨大西洋与欧洲内陆航线/铁路在地图上呈直线激光穿图。

---

## Goals / Non-Goals

**Goals:**
- 建立一套**独立于具体业务模块**的 Workbench GUI 设计系统（交互契约、窗口分层、表格/KPI/图表/抽屉原语），确保后续新增外交、科技、战争、殖民地等模块时只需接入原语即可保持一致体验，无需返工。
- 让人类用户在网页端只需 1–2 次直觉点击，即可从全图下钻到**单一国家宏观与财政金融全景**、**单一市场区供需物价画像**以及**单个生产单位/银行/居民组/通道**的细粒度动态与多期趋势图表。
- 验证并落地一套**面向 Agent 易用性**的一站式 GM 地图修改 MCP 工具套组，完全复用运行时不可变时间线、`draft → preview → digest commit`、`verify_replay`、SFC 守恒校验与角色隔离机制，使 Agent 能以极少轮次、低 token 开销、零数据破坏风险完成德国等全图接缝治理与持续剧本扩展。

**Non-Goals:**
- 不引入重型前端框架（React/Vue）或大型第三方图表库（ECharts/Chart.js），延续 `@worldsim/workbench` 零运行时框架依赖的原生 TypeScript + Canvas 2D + 轻量内联 SVG 路线，保持构建极快（< 1s）与样式完全可控。
- 本次规划与工具设计**不**修改不可变几何底图文件 `local_maps/compiled/europe/substrate.json` 的像素与弧段几何，所有 GM 地图修改作用于可版本化、可重放的 `ScenarioOverlay` 及其关联世界空间实体。
- 德国接缝试修使用隔离测试存档，产出供剧本维护使用的确定性导出。

---

## Decisions

### 核心设计哲学对照：面向人类的 GUI vs 面向 Agent 的 MCP

本方案刻意将两个交互面按受众认知特性彻底解耦，避免用人类表单思维设计 MCP，或用开发者原始 JSON 表格应付人类界面：

```
+------------------------+------------------------------------+------------------------------------+
| 设计维度               | 面向人类（Workbench GUI）          | 面向 Agent（GM Map MCP）           |
+------------------------+------------------------------------+------------------------------------+
| 信息密度与入口         | 视觉分层：KPI/图表 -> 表格 -> 抽屉 | 聚合摘要 -> 按需分页 -> 缺陷清单   |
|                        | 先看趋势和异常，再下钻细节         | 严控 Token，禁止倾倒 2 万省原始表  |
+------------------------+------------------------------------+------------------------------------+
| 对象定位方式           | 所见即所得：图层模式绑定点击、悬停 | 语义选择器：state_ids / holes /    |
|                        | 预读、合并外轮廓高亮               | component / bbox / shortest_path   |
+------------------------+------------------------------------+------------------------------------+
| 纠错与安全机制         | 非破坏性抽屉、面包屑返回、清晰空态 | 强制草稿 -> 无副作用预览 -> 摘要   |
|                        | 与默认跨币种可比值                 | 绑定原子提交 + 可机读修复建议      |
+------------------------+------------------------------------+------------------------------------+
| 反馈闭环               | 即时视觉变化（<100ms 悬停/切换）   | 确定性 diff + 变更前后拓扑缺陷对比 |
|                        | 全局唯一时间线游标同步             | + 幂等重试 + verify_replay 校验    |
+------------------------+------------------------------------+------------------------------------+
```

---

### Decision 1: 面向人类的 7 项通用 GUI 设计原则（防后续模块重复踩坑）

将以下 7 项原则沉淀为 `apps/workbench` 的硬性架构约束与共享原语，写入 [workbench-design-system spec](./specs/workflow/workbench-design-system/spec.md)：

1. **原则 P-GUI-1：地图模式—交互契约（`MapModeSpec`）**
   - 取代分散在 `main.ts` 与 `map-view.ts` 中的零散 `if/else`。定义声明式模式注册表：
     ```
     surface    | defaultPick | hoverSummary                  | primaryClickAction                | modifierClick (Alt/Shift)
     -----------+-------------+-------------------------------+-----------------------------------+--------------------------
     terrain    | province    | 地名 · 地形 · 归属国          | 打开地块/兵牌/通道侧栏            | 打开所属国家概览
     owner      | country     | 国名 · 法定省数 · 市场区数    | 高亮国界 + 打开国家工作台         | 下钻单省地块详情
     controller | country     | 实控国 · 是否占领态           | 高亮实控界 + 打开实控国工作台     | 下钻单省地块详情
     market     | market      | 市场区名 · 所属国 · 币种      | 外轮廓高亮 + 打开市场区多维窗口   | 下钻单省地块详情
     price      | market      | 市场区名 · 本币价 / 折算价    | 外轮廓高亮 + 打开市场区物价页签   | 下钻单省地块详情
     ```
   - 兵牌（`force`）与通道（`link`）在对应叠加层开启时保留高优先级精确命中（点中图标/线条直接打开部队/通道），点中空白海域在非 `terrain` 模式下静默忽略，彻底消除噪音弹窗。
   - 后续新增任何地图模式（如「铁路网」「军力热力」「动荡度」「外交阵营」）只需在 `MapModeSpec` 注册表新增一条声明即可自动获得一致的悬停、高亮、点击与下钻能力。

2. **原则 P-GUI-2：三层窗口治理与上下文无损导航栈**
   - 将窗口清晰划分为三层，禁止相互踩踏或破坏上下文：
     - **L1 主工作区（Workspace Sheet）**：`country-window`、`decisions-window`（高不透明度背景 `#192427fa`，打开时自动隐藏或避让底层 `.map-layer-dock`，根治透字与重叠）。
     - **L2 语义检视侧栏（Contextual Inspector Drawer）**：全新的 `market-inspector`、升级的 `details-window`（通道/地块/单实体抽屉）。支持**与 L1 主工作区协同或无损切回**：从国家「经济」页点开某市场区时，记录导航栈 `stack.push({ view: "country", country: "DE", tab: "economy", section })`，市场区侧栏顶部提供面包屑（`德国 / 经济 > 莱茵、鲁尔与萨尔`）与「返回德国经济」按钮，关闭侧栏即恢复或保持原国家状态。
     - **L3 全局控制栏（HUD）**：顶栏导航 + 底部唯一全局时间线 + 紧凑分层式图层工具条（价格热力控件折叠为第二行紧贴主体，不再横向撑爆到 `1082px`；「试点」改名为「剧本范围」）。

3. **原则 P-GUI-3：全局时空唯一真源**
   - 分支（`branch`）与历史节点（`node_hash`）**只由底部全局时间线控制**，所有面板（含 `country-population`）移除重复的独立时间节点下拉框；URL 查询参数统一同步 `branch`、`node`、`country`、`tab`、`section`、`market`、`entity`，保证任意刷新或分享链接可完整还原。

4. **原则 P-GUI-4：经济信息三层渐进披露（宏观图表 → 结构化列表 → 单实体抽屉）**
   - 任何复杂经济/政治面板遵循三层阅读路径：
     - **第一层（3 秒把握全局）**：顶部 4–6 张 KPI 摘要卡（当前值 + 较上期变化量/百分比 + 语义涨跌色）+ 核心矢量趋势图（自动标记当前时间线节点游标）。
     - **第二层（结构化定位）**：带关键词搜索、分组筛选、列排序的可读数据表格（禁止原始裸表堆砌）。
     - **第三层（细粒度下钻）**：点选表格任一行（单个生产单位、单个银行、单个账户、单个通道）滑出/展开侧边实体检视抽屉，集中展示该实体的完整资产负债、配方、瓶颈、用工、库存与历史记录。

5. **原则 P-GUI-5：单层滚动与表格可读性硬约束**
   - 抽离通用 `DataTable` 原语替换 `country-ledger.ts` 对 `.politics-table` 的误用：
     - 同一视口内禁止嵌套双重垂直滚动条（表格随 `.country-scroll` 自然滚动，或仅在超长表时提供分页/折叠，表头使用 `position: sticky; top: 0`）。
     - 文本主列强制 `min-width: 11rem` 与合理断行，严禁挤压成单字竖排；数值列统一 `text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap`。
     - 来源 URL 等长文本折叠为简短徽章/tooltip，不撑破表格水平布局。

6. **原则 P-GUI-6：零依赖轻量 SVG 图表原语（`charts.ts`）**
   - **决策**：自研 ~300 行零依赖纯 TypeScript SVG 图表原语库，而不引入 ECharts / Chart.js / D3。
   - **理由**：当前工作台打包后体积极小且编译仅 ~330ms；推演所需的图型高度收敛（多折线时间序列图、迷你走势 Sparkline、水平对比/堆叠柱图、财政收支平衡条），纯 SVG 原生支持暗色主题 CSS 变量、无障碍 `aria-label`、精确点击某期跳转到对应时间线节点，以及无 Canvas 模糊问题。
   - **备选方案与否决理由**：引入 Chart.js/ECharts 会带来 200KB–1MB 包体膨胀、深色主题与 CSS 变量割裂以及额外的生命周期清理负担。

7. **原则 P-GUI-7：多币种可比默认与合并外轮廓渲染**
   - 价格热力图首次打开时，若存在 `monetary.reference`，默认选中 `referenceSelection`（如「统一折算为 USD」），确保跨国热力立即可比。
   - `MapView.#highlight` 选中 `market` 或 `state` 时，改为调用与 `#boundaries()` 相同的弧段去重算法，只绘制合并外边界（`2.5px` 亮金描边）+ 内部极淡半透明着色（`alpha = 0.16`），彻底消除内部网格线视觉污染。

---

### Decision 2: 经济观测数据模型与运行时只读投影扩展

为支持国家经济深潜、市场区多维视图与多期图表，在 `packages/runtime` 新增/完善以下只读投影接口（同步开放给 `/api/`、`/observe/` 及 MCP，遵循 `host` / `spectator` / `seat` 严格权限过滤）：

```
Timeline Ancestors (T0..Tk)
        |
        +--> query_country_economy(branch, country_id, node_hash?)
        |       ├── kpis & deltas (vs previous tick)
        |       ├── series[] (跨祖先节点聚合：产出/现金/财政收支/国债/平均存贷利率/价格指数)
        |       ├── state_economy (tax_code, budget, sovereign_bonds, central_bank, regulation)
        |       ├── fiscal_reports[] (当期与历史财政执行明细)
        |       ├── banks[] (信贷池余额/存款/贷款/不良/权益/CAR/存贷利率/存贷款人明细)
        |       ├── units[] (全量生产单位：配方/装机/实产/开工率/瓶颈/用工/库存/关联funds/扩建订单)
        |       ├── markets[] (所属各市场区摘要)
        |       └── external (汇率/外汇订单簿/跨境现金流/跨币结算汇总/交易受限)
        |
        +--> query_market_detail(branch, market_zone_id, node_hash?)
                ├── metadata (id, name, country_id, currency, exchange_rate, province_count)
                ├── commodities[] (现货价、折算基准价、较上期涨跌、price_history[]、funded_shortfall、price_cap、ration)
                ├── units[] (本市场区生产单位 + 绑定生产资料与产能利用率)
                ├── pops[] (本市场区居民组人数、收入、现金、口粮满足率、现金维持期)
                ├── banks[] (本市场区信贷池与利率)
                └── links[] (入站/出站通道状态、运力、本期发运/到货、在途/滞留批次)
```

- **修复既有筛选 Bug**：`query_country_economy` 与 `query_market_detail` 直接以 `world.units` 为主表投影生产单位（关联 `operator_id`、`bound_fund_ids`、`labor_bindings`、`expansion_orders`），不再要求 `actor.industry_id` 存在；同时兼容有 `industry_id` 的聚合产业账户与产能批次（`batches`）。
- **时序聚合性能**：沿当前节点祖先链提取标量摘要序列。按不可变 `node_hash` 缓存节点摘要，并通过 `limit_ticks` 截取祖先节点尾窗。席位时序先按正式投递范围过滤再截断。
- **权限隔离边界**：
  - `host`：完整国家/市场区经济及外汇储备订单簿。
  - `spectator`：完整公开经济与 `state_economy`，沿用现有规则隐藏 `org_kind === "fx_reserve"` 与 `fx_book` 明细及跨币支付收款方内部 ID。
  - `seat`：严格按 `VisibilityScope`（`owned_actor_ids`、`allowed_query_views` 与已正式投递的简报历史节点）过滤，仅返回获准市场区和自有主体数据；越权国家/市场区返回 `ERR_SCOPE`。

#### 国家「经济」页与市场区窗口信息架构

- **国家「经济」页（6 子分节导航条，单层滚动）**：
  1. `总览与趋势`：6 张 KPI 卡（总现金、国库余额、工业总产出指数、财政赤字/盈余、商业贷款加权利率、市场综合价格指数）+ 2 张核心多期趋势 SVG 图（主要商品价格走势 / 财政与产出走势）+ 所属市场区快览卡片（点击打开侧栏市场区窗口而不关闭国家上下文）。
  2. `财政与央行`：税制参数卡、常设预算科目表（预算 vs 实支）、`fiscal_reports` 多期收支柱线图、国债面板（存量、票息、二级折价、债券罢买/央行货币化警戒）、央行面板（政策利率、准备金率、贴现窗额度与使用率）、市场管制条款。
  3. `银行与信贷`：商业银行列表 + 单银行详情抽屉（资产负债平衡条、存贷利率走势、准备金/CAR 指标、存款人与贷款清单、逾期/流动性状态）。
  4. `产业与生产单位`：按市场区/商品/瓶颈筛选的全量生产单位表格 + 产能四口径汇总柱图 + 单生产单位详情抽屉（工艺投入产出、装机 vs 实产、开工率与瓶颈、劳动合同与时薪、生产资料折旧与实物维护、原料库存、扩建进度）。
  5. `市场与物价`：跨本国多市场区商品价格矩阵热力表 + 选定商品多市场区同图价格对比折线图。
  6. `账户与对外贸易`：修复列宽后的可搜索/排序本国账户总账（按类型标签筛选：政府/企业/银行/住户）+ 汇率表（来源折叠）+ 跨境现金流与按商品/伙伴聚合的跨币支付明细（支持展开逐批次）+ 交易受限诊断表。

- **单一市场区信息窗口（可停靠 L2 侧栏，5 标签）**：
  - 顶部标题栏：市场区名 + 所属国徽章 + 币种与汇率 + 面包屑「打开所属国家经济页」+「定位到地图」+ 关闭按钮。
  - 标签 1 `物价与走势`：商品标价/基准币折算价/MoM 涨跌/短缺/限价表 + 选中商品多期价格 SVG 折线图。
  - 标签 2 `本地生产`：该区全部生产单位列表（开工率、实产、瓶颈）+ 点击展开单位抽屉。
  - 标签 3 `居民与用工`：该区居民组表（人口、收入、现金、口粮满足率、就业率）。
  - 标签 4 `银行与管制`：该区银行利率/流动性与价格上限/配给政策。
  - 标签 5 `通道与货运`：与该区相连的出站/入站通道（可点击高亮地图通道并查看阻断原因与滞留批次）。

---

### Decision 3: 面向 Agent 的一站式 GM 地图 MCP 架构与可行性论证

#### 可行性结论

**完全可行，且与现有运行时架构天然同构。** 理由如下：
1. 现有 `packages/runtime` 已经通过 `government_drafts` + `government_changes` 验证了「非回合审计变更写入不可变 `timeline_nodes`」的完整闭环（含乐观锁、草稿版本链、预览摘要校验、幂等提交、`verify_replay` 重放、`read_chronicle` 追溯与 `undo_turn` 回滚）。
2. `packages/core` 已经提供 `validateOpening()`、`applyProvinceMarkets()`（支持返回跨区库存转移记录）与 `bindRailwayPaths()`。
3. `packages/runtime/src/cli.ts` 已支持 `WORLDSIM_MAP_SUBSTRATE` 环境变量加载完整 `MapSubstrate`；只需将该只读几何与行政区索引注入 `CampaignRuntime`（并与 `world.overlay.substrate_id` 校验绑定），即可在运行时对全部 19,866 个陆地省执行空洞扫描、州级归并、边境邻接与铁路寻路。

#### 工具集总览（11 个正交工具，严格按 Agent 易用性设计）

```
[1. 空间感知与审计 (只读/低Token)]
  ├── gm_map_summary           全图/按国聚合概览（不含原始省份清单）
  ├── gm_query_map_region      分页条件检索（按国/区/州/bbox/邻接空洞环/名称）
  ├── gm_audit_map_topology    一站式 6 类拓扑与引用缺陷审计 + 机读修复建议
  └── gm_find_map_path         起止省/市场区连续陆路/铁路最短路径计算

[2. 声明式草稿与批量编排 (写草稿/不改活态)]
  ├── gm_save_map_draft        保存/修订批量原子地图编辑草稿（带 reason/evidence）
  ├── gm_list_map_drafts       列出分支地图草稿与状态
  ├── gm_get_map_draft         查看指定草稿与历史版本
  └── gm_cancel_map_draft      作废未提交草稿

[3. 安全试跑、守恒核验与原子发布]
  ├── gm_preview_map_change    无副作用解析选择器 + 差异 + 影响实体 + 前后拓扑及通行对比 + digest
  └── gm_commit_map_change     摘要绑定单事务原子提交 -> 不可变 timeline_node + map_changes

[4. 基线维护闭环]
  └── gm_export_map_overlay    导出指定节点规范化 ScenarioOverlay + 重算邻接 territory（用于同步 scenarios/）
```
*(注：`gm_list_map_drafts`、`gm_get_map_draft`、`gm_cancel_map_draft` 属于同一草稿生命周期辅助接口，与既有 `gm_*_government_draft*` 命名完全对称，便于 Agent 零学习成本复用既有习惯。)*

草稿保存时直接提供 `branch`、`reason`、`evidence` 与 `operations`。修订使用 `previous: { draft_id, version }`，默认以当前分支头为新版基点。审计与省份检索最多返回每页 100 项，续查时沿用同一 `node_hash` 和返回的 `next_cursor`。

只读寻路可探查并列出路径上的未归属陆地。指定 `controlled_land_only: true` 可按通道绑定使用的实控约束寻路。

#### 声明式 `MapEditOperation` 联合类型（批量组合、语义选择器）

单份草稿的 `operations[]` 按顺序在副本上执行，支持以下操作类型与语义选择器：

- **通用省份选择器 `ProvinceSelector`**：
  - `{ kind: "provinces", province_ids: number[] }`
  - `{ kind: "states", state_ids: number[], include_unassigned?: boolean, only_unassigned?: boolean }`
  - `{ kind: "zone", market_zone_id: Id }`
  - `{ kind: "country", country_id: Id }`
  - `{ kind: "enclosed_holes", country_ids?: Id[], min_neighbor_ratio?: number }`（例如自动选中被德国包围 >=50% 或 100% 的未归属空洞）
  - `{ kind: "component", market_zone_id: Id, component_rank: number }`（精准选中如 `DE-SOUTH` 孤立飞地 `20793`）
  - `{ kind: "protrusions", market_zone_id: Id, max_same_neighbors?: number, min_other_neighbors?: number }`（精准选中单边连通锯齿格）
- **原子操作集**：
  1. `assign_provinces`：将选择器命中的陆地省分配至指定 `owner_id`、`controller_id`、`market_zone_id`、`stat_region_id`（支持 `infer_from_neighbors: true` 自动归并到多数相邻同国市场区，特别适合一键补洞）。
  2. `unassign_provinces`：移除所选省份控制记录，强制 `anchor_guard: "reject" | "relocate"`（默认 `"reject"`，若有 `node`/`military_force`/`transport_link` 锚定则直接阻塞报错，防止静默悬空）。
  3. `reassign_zone`：将所选省份/州改划至新 `market_zone_id`（同国或跨国改划）；若命中了含 `node` 的省份，要求显式声明 `entity_policy: "reject" | "cascade_with_transfer"`，后者调用 `applyProvinceMarkets()` 同步更新 `node`/`actor`/`unit` 市场区并将跨区库存转移写入变更差异摘要与事实回执。
  4. `upsert_market_zone` / `merge_market_zones`：新建或修改市场区元数据，或安全合并两个同国同币种市场区（自动迁移所有归属省份、节点、账户、单位、通道引用并校验合并后无自环通道与余额守恒）。
  5. `upsert_stat_region` / `delete_stat_region`：维护统计区及证据级别/来源，自动保持 `stat_regions[id].province_ids` 与 `province_controls[*].stat_region_id` 双向一致。
  6. `bind_transport_link`：设置或自动寻路绑定 `province_chain`、`railway_ids`、`through_province_ids`、`allowed_controller_ids`、`required_controller_ids`、`mandate_id`，校验每一步邻接连续性及端点市场区匹配。自动寻路默认沿用仍属于起止市场区的既有枢纽，也允许显式指定端点。新铁路绑定只核验路径实际经过的铁路区段，保留旧存档既有铁路绑定的回合语义。
  7. `relocate_anchor`：在同一事务批次中显式重定位 `node.province_id` 或 `military_force.province_id`（配合 `unassign_provinces` 或边界整理使用）。
- **防误操作护栏（Safety Caps）**：每项使用动态选择器（如 `enclosed_holes`、`states`、`protrusions`）的操作支持可选 `max_provinces` 上限（默认 500），超出即阻塞并要求 Agent 确认，防止选择器写宽导致误涂半张地图。

#### 数据安全、重放与持久化设计

1. **SQLite 审计表（`packages/runtime/src/store.ts`）**：
   - `map_drafts(draft_id, version, branch, base_hash, change_json, state, created_at)`（与 `government_drafts` 同构）。
   - `map_changes(node_hash, draft_id, version, digest, resolved_patch_json, diff_summary_json, topology_delta_json)`（外键关联 `timeline_nodes(node_hash)` 与 `map_drafts(draft_id, version)`）。
2. **确定性重放保证（关键设计）**：
   - 动态选择器（如 `enclosed_holes`、`infer_from_neighbors`、`auto_route`）在 `gm_preview_map_change` 阶段即被确定性展开为规范有序的 **`resolved_patch`**（纯静态省份/区域/通道补丁，不依赖外部未归档几何启发式）。
   - `gm_commit_map_change` 将 `resolved_patch_json` 写入 `map_changes`；`verify_replay` 重放历史链时直接应用 `resolved_patch_json` + `validateOpening()` + `applyProvinceMarkets()` + `bindRailwayPaths()`，即使未来底图启发式调优，历史时间线的 `state_hash` 依然 100% 字节级一致！
3. **按节点记录有效拓扑**：
   - `CampaignSettings.topology` 作为整局基础表。地图修改预览从匹配的 `MapSubstrate` 提取新纳入的陆地省、路径经过且基础表缺失的陆地与海域省，以及相关双向邻接边，生成规范排序的增量并绑定预览摘要。提交时将增量与地图补丁一起存入该节点的 `map_changes` 审计记录。
   - 回合计算在运行时组装拓扑输入的读取点，按祖先顺序将基表与当前节点所在分支可达的增量合并。预览和重放沿用同一组装规则，重放使用归档增量。旧存档无增量时使用基表。分叉继承共同祖先，撤回后仅使用仍可达的增量。
   - 预览使用与回合一致的通行检查，对比受改道或沿途实控影响的通道前后状态并报告阻断原因。空洞、飞地、突刺及切分州用于审计和筛选。新增的通道引用缺陷和实体锚点缺陷阻塞审签。
   - 地图节点不生成回合流水。`applyProvinceMarkets()` 的库存转移记录纳入该次变更差异摘要与事实回执。
4. **回合冲突与通知清理**：
   - 沿用 `commitGovernmentChange` 规范：提交地图变更时若分支存在未提交的 `round_preparations` / 活跃收单计划，则作废旧整备计划（`#voidPlan`）并递增 `branches.epoch`，防止已发出简报中的旧地图投影与新分支头撕裂。
5. **结构化可自纠错错误响应**：
   - 扩展 `RuntimeError` / 预览阻塞项结构：`{ code, op_index, message, province_ids?, entity_ids?, suggested_fix }`，涵盖 `ERR_MAP_SUBSTRATE_REQUIRED`、`ERR_MAP_ENTITY_ANCHORED`、`ERR_MAP_ZONE_COUNTRY_MISMATCH`、`ERR_MAP_NONCONTIGUOUS_PATH`、`ERR_MAP_WATER_PROVINCE`、`ERR_MAP_CAP_EXCEEDED`、`ERR_STALE_DRAFT`。

---

## Risks / Trade-offs

- **[Risk] 无 `WORLDSIM_MAP_SUBSTRATE` 时部分高级空间选择器受限** → Mitigation：当运行时未挂载完整 `MapSubstrate` 时，`gm_map_summary`、`gm_audit_map_topology`（已覆盖范围子集）、`provinces`/`zone`/`country` 选择器仍正常工作；仅需全底图未覆盖省份元数据（如 `enclosed_holes`、`states`、`unassigned_near`）的操作明确返回 `ERR_MAP_SUBSTRATE_REQUIRED` 并提示启动参数，同时在 `serve` / `mcp` CLI 入口统一支持 `WORLDSIM_MAP_SUBSTRATE`。
- **[Risk] 跨祖先链聚合经济时间序列在超长推演（>100 期）下带来查询延迟** → Mitigation：在 `service.ts` 仅读取关键标量指标而非反序列化整张地图叠层，或按 `node_hash` 做只读内存 LRU 缓存（因 `timeline_nodes` 严格不可变，缓存永不过期、零一致性风险），并支持 `limit_ticks` 参数。
- **[Risk] 地图模式绑定点击后，老用户习惯点击地图看单省编号** → Mitigation：保留「地形」模式默认点击看单省地块，且在「市场区」「价格热力」「法定归属」「战时实控」模式下提供两种零阻力下钻路径：① 按住 `Alt/Shift` 点击直接看单省地块；② 市场区/国家浮窗内保留「检查所点地块」按钮。
- **[Risk] 在 `gm_commit_map_change` 中跨市场区划转含 `node` 的省份可能影响物价或账簿归属** → Mitigation：默认 `entity_policy: "reject"` 阻止静默划转有实体锚定的省份；仅当 Agent 显式指定 `cascade_with_transfer` 时执行 `applyProvinceMarkets()` 并在预览中逐条列出受影响的账户、单位、部队与转区库存明细，同时强制运行 `validateOpening()` 守恒检查。
- **[Risk] 合并 62 条 `transport_link_bindings` 为真实连续路径时，跨洋航线（如 `US-EAST -> DE-NORTH`）必须经过海域省份** → Mitigation：`gm_find_map_path` 与 `bind_transport_link` 明确区分 `mode: "land" | "rail" | "maritime" | "mixed"`；`bindRailwayPaths()` 现有规则已允许 `sea` 省份无需 `province_controls` 记录，海域省及其双向邻接边须纳入该节点拓扑增量，路径经过第三国时由正式通行规则计算预览差异。

---

## Migration Plan

1. **第一期（第 1–3 组、6.2）**：无破坏性变更；先在 `packages/runtime` 补齐 `query_country_economy`、`query_market_detail` 并在 `apps/workbench` 建立 `ui-primitives.ts`、`charts.ts`、`map-modes.ts`，保持旧 `query_ledger` 接口向后兼容。
   依次切换地图模式触发器、合并外轮廓高亮与悬停预读、单一市场区多标签检视窗、国家经济 6 分节工作区（含 `state_economy` 与单位/银行下钻），并用 Chromium 实机脚本回归验证 1440×900 与 960×700 视口无重叠、无竖排文字、无控制台报错。使用本机缓存的 Chromium 与 Node WebSocket 调试协议。验收后停下，提交用户审阅。
2. **第二期（第 4–5 组、6.3，最后执行 6.1）**：用户审阅第一期通过后，在 `packages/core` 落地纯函数地图拓扑审计与编辑引擎，在 `packages/runtime` 增加 `map_drafts` / `map_changes` 表（`CREATE TABLE IF NOT EXISTS`，对既有 SQLite 存档零破坏自动迁移）、注册 11 个 GM MCP 工具并接入 `verify_replay` / `read_chronicle`。
   使用新增的 `gm_audit_map_topology` → `gm_save_map_draft` → `gm_preview_map_change` → `gm_commit_map_change` → `verify_replay` → `gm_export_map_overlay` 在测试战役中跑通德国空洞与接缝治理的端到端自动化测试。

- **回滚策略**：所有前端新增模块与后端新接口均为增量扩展；SQLite 仅增表不改既有表结构，若需回退只需切回上一提交而不破坏现有存档。
