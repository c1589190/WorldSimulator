# WorldSimulator 项目总纲与技术架构

2026-12-15 · 最新[产品验收标准](product-acceptance.md)与[持续开发计划](../reviews/continuous-development-plan.md)补充下文的早期定位。

2026-12-03 · 冻结总项目目标、双层地区粒度（复用 HOI4 社区欧洲多边形底图）与 TypeScript 全栈架构

2026-12-05 补充模块职责、文档维护和工程进度入口。决策人隔离、GM 审发和撤回通知见改版设计。本文早期流程描述保留作首版基线。[模块设计总纲](./module-design-index.md) · [开发工作流与进度](../reviews/development-workflow-and-progress.md) · [决策人模块设计草案](../../openspec/changes/archive/2026-12-09-separate-decision-agents-and-gm-delivery/design.md)

---

## 一、总项目目标与产品定位

**WorldSimulator** 是一个**混合 AI / 真人推演沙盘工作台（Hybrid AI & Human Tabletop-Simulation Workbench）**，面向历史或架空多国宏观政治经济与地缘战略推演。

项目旨在融合本机前作两条路线的核心优势，避开各自盲区：
- 继承 [ASRE](../ASRE/异常格律/A.S.R.E. AI 推演实现方案.md) 的**可落地主持体验**：打开即可看地图、读分国账本、单回合审签发布、整笔撤销与分发战报；
- 继承 [WorldSimulator_old](../WorldSimulator_old/docs/superpowers/DESIGN_RULINGS.md) 的**严格因果链、受限视角、证据标注与时间线分叉重放**；
- 确立全新的**刚柔分界核心**：
  - **硬内核（100% 确定性代码）**：全自动六阶段 SFC 经济引擎 + 11 项全局/微观守恒断言 + 统一输入命令门禁 + 双层空间底图与军事/政治台账；
  - **软推演（Skill 化 SOP）**：将自由文本意图编译、多方冲突裁决、官僚/后勤摩擦与战报润色封装为可热替换的 `SKILL.md` 流程，彻底抛弃重型 `DECISION_QUEUED` 队列与持久化多版本草稿锁。

### 首个正式目标剧本定位

- **空间舞台**：**任意历史时段欧洲**（如 **1912 战前欧洲** 或 **1936 间战期欧洲**，首演优先截取高互动局部欧洲试点如法比煤钢/德波/中欧，再逐步扩展至全欧）；
- **核心策略**：**几何底图与时代剧本彻底解耦**——直接导入现成的 HOI4 社区欧洲多边形地图（如已在本机验证的 *Magna Europa: Reforged* 规范格式：`provinces.bmp` + `definition.csv` + `history/states` + `railways.txt` + `supply_nodes.txt` + `adjacencies.csv`），**零人工重绘多边形**；切换 1912 与 1936 仅需替换数据层的归属、实控、市场区划分、铁路运力与开局账本。
- **许可与仓库纪律**：原始社区 Mod 文件（BMP、State TXT、本地化等）仅作**本地 gitignored 导入源**，仓库只保留通用 HOI4 格式导入器、派生抽象契约与可合法分发的测试样图；公开分发地图资产前须单独完成许可确认或换源。

---

## 二、双层解耦地区粒度与空间模型

得益于经济内核已验证的 `MarketZone` 市场池架构，**经济结算复杂度只随市场区数增长，不再受数千个军事多边形拖累**。空间层严格拆分为三类互不混淆的实体：

```mermaid
flowchart LR
    HOI["HOI4 社区欧洲地图源文件 (provinces.bmp / definition.csv / states / railways / adjacencies)"]
    SUB["静态几何底板 MapSubstrate (时代无关: ProvincePolygon + State + StrategicRegion + SupplyNode + Railway)"]
    ERA["时代剧本叠层 ScenarioOverlay (1912 / 1936: 领土归属 owner + 实时实控 controller + 铁路/港口通航权)"]
    STAT["统计区 StatRegion (按史料原始口径建账, 支持大区入账与关键矿城按需细分)"]
    MZ["经济市场区 MarketZone (每大国 4-12 区: 市场池出清 + TransportLink 跨区网络流)"]

    HOI -->|"一次性离线导入编译"| SUB
    SUB --> ERA
    ERA -->|"战时占领切实控与资产归属"| MZ
    SUB --> STAT
    STAT -. "资料校准与汇总核对" .-> MZ
```

### 各层分工规则

1. **几何与军事层（`ProvincePolygon` / `State` / `Railway`）**：
   - 承载不规则多边形渲染、陆海湖类型、地形、河流/海峡特殊邻接（保留 `through` 阻塞省）、铁路网（1,921 条级）、补给枢纽（674 个级）、部队驻地、行军与领土实控（区分法定归属 `owner_id` 与战时实控 `controller_id`）。
2. **统计与史料层（`StatRegion`）**：
   - 保留历史普查与产量资料的原始空间边界与证据状态（`verified / estimated / stylized`）。当史料只精确到大区或省时直接按大区入账，遇到改变决策的关键矿城/港口/要塞再细分节点，严禁为了填满几千个格子而编造虚假县级数字。
3. **经济结算层（`MarketZone` + `Node` + `TransportLink`）**：
   - 每个大国划分为 **4–12 个宏观经济市场区**（如鲁尔、西里西亚、洛林-萨尔、瓦隆、北法、波希米亚等）；
   - 每个 `ProvincePolygon` 归属一个 `market_zone_id`，省内的 `FundAsset`（农田、矿井、钢厂、船台）与居民群体（`Pop`）在经济期界内随所在省实控状态自动并入控制方对应市场区结算；
   - 跨市场区的 `TransportLink` 绑定到底层 `Railway` 线路或海运省链，一旦沿线关键省易手或通道通行权 `Mandate` 被撤销，跨区运力立即归零且在途货物滞留。

---

## 三、TypeScript 全栈四模块 Monorepo 架构

全栈采用 **TypeScript（`strict: true`）+ Node.js LTS（兼容 Bun）+ Vite**，前后端共享同一套类型定义、规范 JSON 快照 Schema 与确定性校验逻辑：

```text
WorldSimulator/
├── packages/
│   ├── core/          # 纯确定性硬内核（零 UI、零 I/O、零 LLM）
│   ├── map-importer/  # HOI4 社区地图导入编译器（BMP/CSV/Railways -> MapSubstrate + 矢量切片）
│   └── runtime/       # SQLite 时间线存储、三权分账、收单/幂等门禁、GM MCP Server 与 HTTP/WS API
├── skills/            # 模块化推演 SOP（gm-turn-adjudication / economy / military / politics / seat-play）
├── apps/
│   └── workbench/     # Vite + TS 主持与观战工作台（多图层地图、审签台、分席位简报与 SNA 账本）
└── scenarios/         # 数据驱动剧本包（如 europe-1936-pilot / europe-1912-pilot / riverbend / coal-steel）
```

### 各模块核心职责与刚性边界

1. **`packages/core`（确定性硬内核）**：
   - 完整实现 [general-multi-industry-model](../../openspec/changes/general-multi-industry-model/design.md) 的正交数据模型、6 阶段 SFC 经济引擎、11 项守恒断言、四口径战略产能与 SNA 生产/分配/现金流/资产负债表；
   - 在正式 TS 实现中**一次性根治**旧 Python 原型两轮复审中发现的全部边界问题：
     - **市场与物流 4 项（来自 [三国模拟复审](../reviews/three-nations-simulation-review.md#L40)）**：1D 出清纳入买方 `max_price` 断点杜绝跳点漏单；按 `(buyer, purpose, tier)` 保存配给意向防同主体覆盖；Dijkstra 以 `(zone_id, ended_with_delay)` 建状态防丢次优即时路径，且在途批次固定记录发货/收货/货权归属主体；`ExternalMarket.sell_offers` 改为全季跨池共享扣减配额；
     - **工作流前置 4 项（来自 [总推演工作流评审](../reviews/turn-workflow-review.md#L48)）**：统一输入命令五要素门禁（操作者/权源/动作/客体/生效期）与 `strict / best_effort` 语义；`simulateTurn` 强制隔离副本执行；禁止绕过命令总线私改状态；消除征召与竞争中依赖字典插入序的隐式排序，规范快照原生可 JSON 序列化（禁用元组键）。
2. **`packages/map-importer`（HOI4 地图底板编译器）**：
   - 离线解析标准 HOI4 地图目录，提取省份像素边界并矢量化为轻量化简化多边形（供 Canvas/WebGL 高帧率渲染与点选命中），导出省份邻接图、`adjacencies.csv` 特殊边（含 `through`）、州与战略区索引、铁路网与补给节点，并执行完整性校验（铁路不穿海省、节点可达性、无孤岛坏数据）。
3. **`packages/runtime`（时间线、三权分账与双服务入口）**：
   - **三权分账**：`SeatOperatorBinding`（应用层人/模型换绑）+ `VisibilityScope`（读权裁剪、情报延迟/误差留痕、防泄密错误投影、旁观隔离）+ `Mandate`（世界内行动权）；
   - **统一提交与时间线**：SQLite 单库事务落盘不可变时间线节点，绑定 `bundle_digest` 保障幂等与并发互斥，支持整笔撤销、离线确定性重算（仅重演外部输入命令，不重复注入内核自动派生回执）与历史节点分叉（新分支强制开启新 Agent 会话）；
   - **双接口**：同时暴露标准 **GM MCP Server**（供外部 Agent 如 Codex/Claude/Antigravity/AgentMosire 驱动）与本地 **HTTP/WS API**（供工作台调用）。
4. **`skills/`（软推演 SOP 层）**：
   - 按 [决策席与 GM 推演工作流草案 v2](../archive/decision-seat-gm-workflow-draft-v2.md) 封装 `gm-turn-adjudication`、`gm-economy-audit`、`gm-military-operations`、`gm-politics-diplomacy`、`decision-seat-play` 五套可版本化 Skill，严格执行“先落盘确定性事实回执，再润色大事纪与私密战报”。
5. **`apps/workbench`（主持与观战工作台）**：
   - **多图层欧洲多边形地图**：切换领土归属 / 战时实控 / 市场区边界与粮煤价格热力 / 铁路通道阻断与在途 / 军力兵牌；
   - **主持人审签台**：收单状态（实交/弃权/离线）→ 审阅 AI GM 生成的 `TurnCommitBundle` 冲突裁决草案 → 一键 `simulateTurn` 检查红灯项与宏观变化 → 确认 `commitTurn` 或整笔撤销；
   - **分席位与旁观视图**：按席位切换视角查看本席受限简报、SNA 账簿、四口径产能瓶颈与私密战报，支持导出单国离线档案包。

---

## 四、分期工程路线图（先闭环开桌，再拓宽全欧）

| 阶段 | 核心交付物 | 硬验收闸门 |
| --- | --- | --- |
| **Phase 0 · 骨架与地图底板** | TS Monorepo 搭建、`packages/map-importer` 导入本机欧洲 HOI4 社区地图生成只读 `MapSubstrate`、`apps/workbench` 基础多边形地图渲染与省/州/铁路点击查址 | 成功导入完整欧洲多边形与铁路/补给网，浏览器 60fps 缩放点选无错位，仓库零提交受限原始 Mod 资产 |
| **Phase 1 · 硬内核移植与 P0 根治** | `packages/core` 完整落地 6 阶段 SFC 经济引擎 + 11 项守恒 + 规范 JSON 快照 + 4 项 `clearing` P0 修复 + 4 项命令门禁/确定性修复 | 全部 18+ 项审计探针、河湾 Excel 对标基准、法比煤钢基准及新增 4 项市场/路由边界测试 100% 通过，离线快照往返与重放逐字节一致 |
| **Phase 2 · 工作流闭环与两轮四席验收** | `packages/runtime`（SQLite 时间线、三权分账、`simulateTurn / commitTurn`、GM MCP）+ `skills/` 首版 + 主持人审签台 MVP | 跑通 **2 轮 4 席可交班闭环**（测试轮由 Codex 裁定，席位同契约换绑），验证错权拦截、防泄密、幂等并发互斥、整笔撤销与离线分叉恢复 |
| **Phase 3 · 欧洲时代试点开桌（1936 / 1912）** | 基于同一 `MapSubstrate` 构建首个欧洲局部试点剧本（如 1936 法比德煤钢/波兰走廊 或 1912 战前中欧/巴尔干），接通基础军事编制/行军/占领实控切 market_zone 联动 | 新主持人打开工作台即可用真实欧洲多边形地图开桌跑通 4–6 季多国政经军推演、导出分国战报、退出重开与分叉续跑 |

---

## 五、配套 OpenSpec 规范索引

地图、时间线、决策、运输和账簿的查看目标及试局验收见 [工作台设计](./workbench-design.md)。

现有 OpenSpec 变更及其阶段如下。

1. **经济、战略制造与守恒人力底座。** 八份领域规格配套 Python 原型与两轮复审。实现与任务状态的对照见进度页。[经济变更](../../openspec/changes/general-multi-industry-model/proposal.md)
2. **双层空间地图、决策席与 GM 工作台。** 现有空间和工作流底座。[工作台变更](../../openspec/changes/archive/2026-12-09-workbench-spatial-and-gm-workflow/proposal.md)
3. **模型席和比荷卢试局。** 独立模型接入与真实决策记录。[模型席变更](../../openspec/changes/archive/2026-12-09-llm-decision-seat-agents/proposal.md) · [比荷卢试局变更](../../openspec/changes/archive/2026-12-09-benelux-1936-rehearsal/proposal.md)
4. **决策人及 GM 投递改版。** 决策人运行具备独立存储。主持整备、审发和受理归运行时。迁移包含工作台、受限视角和规程。[改版提案](../../openspec/changes/archive/2026-12-09-separate-decision-agents-and-gm-delivery/proposal.md)
5. **政府编制与动态调整。** 已接入运行时。政府机构、任职、权限和政治程序纳入世界节点。工作台与 GM MCP 共用改组草稿、预览、发布和席位交接校验。[政府编制提案](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/proposal.md) · [开发计划](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/tasks.md)
6. **多层级议会、决策职权与选举。** 政治状态随已发布政治节点回放，席位受理和收件由运行时单独保存。党派与市政府按实际委托办理议案，选举、议席、表决和组阁沿政治时间线生效。工作台与 MCP 使用同一审签、发件和执行授权契约。[提案](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/proposal.md) · [机制设计](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/design.md) · [开发计划](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/tasks.md)
