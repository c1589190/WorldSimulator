# Proposal

## Why

[general-multi-industry-model](../../general-multi-industry-model/proposal.md) 已完成了通用多行业、多期存量-流量守恒（SFC）经济与社会底座的数据模型设计与原型验算，但距离成为**可开桌运行的混合 AI / 真人欧洲政经军沙盘工作台**还缺少三大核心拼图：

1. **双层解耦的欧洲空间底板**：既需要承载真实欧洲不规则多边形、铁路网、补给枢纽、部队行军与战时领土实控的精细地图层，又不能让数千个军事地块拖垮经济市场池计算，同时应直接复用现成 HOI4 社区欧洲多边形地图格式，做到零人工重绘即可在 1912、1936 等任意历史时段间切换。
2. **三权分账的决策席与 Skill 化 GM 推演闭环**：缺少将真实玩家或外部 Agent 接入沙盘的标准契约——需严格分离应用层操作者绑定、信息层受限读权视角与世界内行动权，并以“极简并行交单 + 结构化条件意图 + GM Skill 裁定 + 统一有序命令总线”取代重型预执行排队状态机或全硬编码规则。
3. **可落盘、可回放、可审签的 TypeScript 全栈运行时与工作台**：当前 Python 试算脚本原地修改对象、缺少规范可序列化快照、无试跑隔离与幂等提交门禁，且仍存在两轮复审中查出的 4 项市场/路由边界缺陷与 4 项工作流前置约束，需要以正式的 TypeScript 四模块架构承载 SQLite 时间线、GM MCP/HTTP 接口与可视化主持工作台。

## What Changes

- 引入 **双层解耦欧洲空间底图与 HOI4 格式导入体系**：离线编译标准 HOI4 社区地图源文件为时代无关的只读几何底板（`MapSubstrate`，含简化矢量多边形、邻接与 `through` 阻塞边、州/战略区、铁路与补给枢纽），与时代剧本叠层（`ScenarioOverlay`：法定归属 `owner_id` 与战时实控 `controller_id`）、史料统计层（`StatRegion`）及宏观经济结算层（`MarketZone` + `TransportLink`）正交解耦；确立原始社区 Mod 资产仅作本地 gitignored 导入源的许可纪律。
- 引入 **三权分账的决策席与受限视角体系**：将每个 `DecisionSeat` 拆分为 `SeatOperatorBinding`（人/模型无缝换绑与交班收回旧权）、`VisibilityScope`（直属账本裁剪、间接情报延迟/来源/置信度留痕、防泄密错误投影与旁观全知视角隔离）与 `Mandate`（世界内五要素行动权门禁）；定义 Tier 0 / Tier 1 / Tier 2 控制频谱，首版以 Tier 2 常驻席位 + 明确截止状态（`submitted | abstained | offline_default`）为验收重点，并留存每轮实发 `BriefingPacket`。
- 引入 **GM Skill 统一推演与三层裁决命令体系**：确立四步回合主链（视角简报 → 并行收单 → GM Skill 推演编译 → 隔离试跑与原子提交）；废除 `DECISION_QUEUED` 预执行队列与万能百分比 `execution_ratio`，升级为“结构化四要素条件意图 `DecisionSubmission` → 区分 `seat_item | scenario_event | gm_override` 与显式领域摩擦效果的 `AdjudicationRuling` → 统一有序 `commands[]` 总线（显式声明五要素 `authority_claim`、`quantity_policy: strict | best_effort`、`apply_phase: pre_stage1 | stage4_logistics | post_stage6`）→ 确定性 `CommandReceipt`”；将软推演 SOP 封装为 5 套可版本化 `SKILL.md`。
- 引入 **TypeScript 全栈运行时、时间线引擎与主持工作台**：在 `packages/core`、`packages/map-importer`、`packages/runtime`、`skills/`、`apps/workbench` Monorepo 架构下，落地深拷贝隔离试跑 `simulateTurn`、摘要绑定幂等与并发互斥的原子发布 `commitTurn`、三级失败分流、**确定性事实回执先于叙事润色**的解耦报告机制、SQLite 不可变时间线（区分重开 Resume、仅重演外部输入命令的确定性重放 Replay 与原文归档 Chronicle，且撤回/分叉强制新开 Agent 会话）、GM MCP Server + HTTP/WS 双服务入口与多图层可视化审签工作台；并在 `packages/core` 正式移植阶段一次性根治两轮复审发现的 4 项 `clearing` P0 边界问题与 4 项内核前置约束。

## Capabilities

### New Capabilities

- `spatial/dual-layer-europe-map`: HOI4 规范欧洲多边形底图离线导入编译器、时代无关只读 `MapSubstrate`、时代剧本叠层（归属与实控分离）、`StatRegion` 史料口径、`MarketZone` 与 `TransportLink` 战时占领/断轨联动及本地资产许可边界。
- `workflow/seats-and-visibility`: 决策席三权分账（`SeatOperatorBinding`、`VisibilityScope`、`Mandate`）、实发 `BriefingPacket` 留痕与防泄密错误投影、旁观视角隔离、三层控制频谱及收单截止与交班机制。
- `workflow/gm-skill-adjudication`: 四步推演主链、含四要素条件边界的极简并行交单、`SubmissionItem → AdjudicationRuling → commands[] → CommandReceipt` 三层分离契约、统一生效阶段与数量策略门禁，以及 5 套可热替换/版本化的 GM 与决策席 Skill 流程。
- `runtime/timeline-commit-and-workbench`: 隔离副本试跑 `simulateTurn`、摘要绑定幂等与并发互斥提交 `commitTurn`、三级失败分流、确定性事实回执与叙事润色解耦、SQLite 时间线重开/重放/撤回/分叉会话隔离、GM MCP/HTTP 双入口、可视化主持工作台及三项并列端到端验收闸门。

### Modified Capabilities

（无既有正式规格变更；本变更与进行中的 [general-multi-industry-model](../../general-multi-industry-model/proposal.md) 经济底座变更正交互补，在 `design.md` 与 `tasks.md` 中明确声明跨变更依赖与 `packages/core` 移植修正项。）

## Impact

- **总纲与设计基线**：正式将 [WorldSimulator-项目总纲与技术架构.md](../../../../docs/architecture/project-architecture.md) 与 [WorldSimulator-决策席与GM推演工作流草案.md](../../../../docs/archive/decision-seat-gm-workflow-draft-v2.md) 转化为可执行、可严格校验的 OpenSpec 规划规范。
- **与 `general-multi-industry-model` 的衔接**：不改动其已通过 `--strict` 校验的 8 份经济与社会底座规格；在正式 TypeScript 工程化落地（`packages/core`）时完整承接其六阶段 SFC 引擎与 11 项守恒断言，并补齐两轮复审报告（[WorldSimulator-三国模拟复审.md](../../../../docs/reviews/three-nations-simulation-review.md)、[WorldSimulator-总推演工作流评审.md](../../../../docs/reviews/turn-workflow-review.md)）指出的市场断点、配给覆写、路由/货权、域外配额、五要素命令门禁与规范序列化前置项。
- **技术栈与目录布局**：正式锁定 TypeScript（`strict: true`）+ Node.js LTS（兼容 Bun）+ SQLite + Vite 全栈 4 模块 Monorepo 架构，面向任意历史时段欧洲（1912 / 1936 等）的混合 AI/真人推演开桌体验。
- **规划边界声明**：本变更在完成规划与评审确认前仅维护规格与设计文档，不改动 `prototype/` 原型或提前编写正式业务代码。
