# WorldSimulator 文档中心

本目录按职责存放项目的现行设计、评审/验收记录与历史探索归档。

## 当前推荐使用指南

- [多 Agent 模拟使用指南（方案 A）](./multi-agent-guide.md)：面向真人开发者与 AI Agent 的 `scenario:default:pilot` 一键多代理推演指南，含分席模型/协议路由、Prompt 前缀缓存、无轮询触发器与工作台复盘。
- [1936 默认统一剧本说明](../scenarios/default/README.md)汇总 16 国、37 个市场区、13,181 个控制地块、数据来源与验证入口。
- [OpenSpec 现行规范总库](../openspec/specs)：已合入主规范的各子系统行为契约与 `SHALL`/`MUST` 验收场景；历史变更见 [openspec/changes/archive/](../openspec/changes/archive)，仍跟踪中的通用多行业原型任务清单见 [general-multi-industry-model](../openspec/changes/general-multi-industry-model/proposal.md)。

## 目录结构

### `docs/architecture/`（架构与系统设计）

- [决策人只读手册、即时通信与工程反馈](./architecture/decision-agent-communication-and-feedback.md) 保存已确认的通信、唤醒和反馈设计及验收场景。
- [水运物流设计 · 沿海、跨洋与内河](./architecture/waterborne-freight-design.md) 描述船期、燃料、共享吞吐、中转交割和验收顺序。
- [project-architecture.md](./architecture/project-architecture.md)：项目总纲、HOI4 双层解耦底图策略与 TS Monorepo 四模块架构。
- [module-design-index.md](./architecture/module-design-index.md)：全模块职责边界、权威数据、入口与规范索引。
- [workbench-design.md](./architecture/workbench-design.md)：地图工作台交互、国家/决策人页面与法比验收口径。
- [government-market-architecture.md](./architecture/government-market-architecture.md)：政府编制与月度动态市场内核合龙架构。
- [occupation-and-market-decrees.md](./architecture/occupation-and-market-decrees.md)：战时占领、市场法令、撕裂州动态划分与铁路补给枢纽覆盖架构。

### `docs/reviews/`（工程进度、评审与算法台账）

- [1936 首轮决策人推演开发计划](./reviews/decision-agent-first-pilot-remediation-plan.md)列出首轮剩余问题、修法、验收和待裁决项。
- [1936 首轮经济数值复核](./reviews/first-pilot-economic-comparison.md)记录同一开局下的实跑和无决策对照。
- [1936 默认剧本德国地图修订](./reviews/default-1936-germany-map-revision.md)记录德国历史归属、市场区划分、国内通道与边界待考项。
- [开发计划 · 先验收模块，再完善 1936 剧本](./reviews/next-stage-implementation-plan.md) 列出实施批次、模块依赖、测试和剧本验收门槛。
- [下一阶段开发计划 · 1936 剧本与军政经济联动](./reviews/next-stage-1936-development-plan.md) 汇总市场区审计、旧版军队资产、河流和设施、维护结算及经济风险的设计目标。
- [simulation-algorithm-backlog.md](./simulation-algorithm-backlog.md)：1936 多国模拟算法/数值排查台账及全部 5 项已落地修复与验收记录（2026-12-08）。
- [development-workflow-and-progress.md](./reviews/development-workflow-and-progress.md)：分阶段工程推进与端到端实测基线记录。
- [dynamic-economy-critical-review.md](./reviews/dynamic-economy-critical-review.md)：产业集合体与动态市场非均衡机制批判评审。
- [dynamic-market-design-revisions.md](./reviews/dynamic-market-design-revisions.md)：动态市场微观动力学设计修改意见。
- [prototype-fixes-and-acceptance.md](./reviews/prototype-fixes-and-acceptance.md)：Python 原型审查后的 P0/P1 修复与 M1 基准验收。
- [three-nations-simulation-review.md](./reviews/three-nations-simulation-review.md)：三国十二季模拟复审。
- [turn-workflow-review.md](./reviews/turn-workflow-review.md)：总推演工作流评审（四步主线与三权分账前置条件）。
- [political-economy-prototype-audit.md](./reviews/political-economy-prototype-audit.md)：政治经济学原型审查报告。

### `docs/archive/`（早期探索与已被替代草案）

- [decision-seat-gm-workflow-draft-v2.md](./archive/decision-seat-gm-workflow-draft-v2.md)：早期自动签发版工作流草案（已被 `separate-decision-agents-and-gm-delivery` 替代，保留对照）。
- [distribution-and-transition-draft.md](./archive/distribution-and-transition-draft.md)：收入分配与生产方式变迁早期手算草案。
- [exploration-notes.md](./archive/exploration-notes.md)：2026-12-02 早期项目调研笔记（含外部前作目录历史引用）。
- [industry-settlement-spreadsheet.xlsx](./archive/industry-settlement-spreadsheet.xlsx)：河湾产业结算与变迁试算表。
