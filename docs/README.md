# WorldSimulator 文档中心

本目录按职责存放项目的现行设计、评审/验收记录与历史探索归档。

## 产品目标与持续开发

- [世界事实、行政主体与事件](./architecture/world-facts-and-events.md) 记录七项裁定、数据粒度表和三格州示例，附[精简提案](../openspec/changes/simplify-world-history/proposal.md)。
- [产品目标与最终验收标准](./architecture/product-acceptance.md) 定义八个模块、人物权限和综合毕业验收。
- [后端模块拆分与推演验收](./reviews/backend-refactor.md) 记录 S01～S11 的模块边界和验收顺序。
- [持续开发计划与交接入口](./reviews/continuous-development-plan.md) 记录下一项任务、依赖、验收证据和限制。
- [A01 独立主持盲测](reviews/a01-blind.md) 汇总空目录阻断和已有世界的两组验证。
- [A02 至 A04 地图与建局验收](reviews/a02-a04-authoring.md) 记录空白建局到交单、发布、移交和两份未映射回函。
- [A05 两次独立建局盲测](reviews/a05-blind.md) 记录真实模型首月结果、耗时、政策冲突及实付反例。
- [B01 人物与代表](reviews/b01-identity.md) 说明 1936 名册、组织委托、旧档迁移和操作者接续。
- [B02 编制与工作台](reviews/b02-formation-workspace.md) 提供浏览器、MCP、地图和节点对照。
- [双国战争与和约实测](reviews/conflict-pilot.md) 为已废弃原型的历史材料。参见[当前主持入口](reviews/chronology.md)。
- [地区宏观经济设计调查与调整蓝图](./architecture/regional-economy.md) 记录地区产业粒度、拆分反例、商业金融与跨境收益核算，列出 E01～E06 并行开发和验收顺序。
- [B07 融资与十年经济审计](reviews/b07-economy-audit.md) 区分债务限额、实际流拍、企业周转和长期核销。

## 当前推荐使用指南

- [GM 从空白底图建局](./scenario-authoring.md) 包含地图查询、世界资料、任职、预览修订和从剧本包主持第一回合。

- [多 Agent 模拟使用指南（方案 A）](./multi-agent-guide.md)：面向真人开发者与 AI Agent 的 `scenario:default:pilot` 一键多代理推演指南，含分席模型/协议路由、Prompt 前缀缓存、无轮询触发器与工作台复盘。
- [1936 默认统一剧本说明](../scenarios/default/README.md)汇总 16 国、37 个市场区、13,181 个控制地块、数据来源与验证入口。
- [OpenSpec 现行规范总库](../openspec/specs)：已合入主规范的各子系统行为契约与 `SHALL`/`MUST` 验收场景；历史变更见 [openspec/changes/archive/](../openspec/changes/archive)，仍跟踪中的通用多行业原型任务清单见 [general-multi-industry-model](../openspec/changes/general-multi-industry-model/proposal.md)。

## 目录结构

### `docs/architecture/`（架构与系统设计）

- [节点独立与流程精简方案](./architecture/node-and-agent-separation.md) 说明节点续推、决策人更换、政治复查去重及 GM 批量审签的边界。
- [行政办理与跨模块交互设计](./architecture/administration-and-module-interactions.md) 列出模块职责、原单与执行结果、GM 与 DM 的权限、跨模块操作和对照验收。当前为设计稿。
- [政治支持、履行与复查](./architecture/political-support-ledger.md) 说明按议题登记、原币占用与释放、送达去重和两版模拟计票。
- [政治推演的回合顺序与数据写入规则](./architecture/political-state-transitions.md) 用八步工作流、六类算法和一笔出资说明 DM、GM 及程序对世界状态的写入权限。
- [1936 年政治推演的大区划分与决策人安排](./architecture/1936-regional-political-simulation.md) 收录美苏分区草案、两份 3+2 名册、按需参演规则和人数预算。见[方案 A 配置](./multi-agent-guide.md#按大区选择地方代表)。
- [决策人只读手册、即时通信与工程反馈](./architecture/decision-agent-communication-and-feedback.md) 保存已确认的通信、唤醒和反馈设计及验收场景。
- [水运物流设计 · 沿海、跨洋与内河](./architecture/waterborne-freight-design.md) 描述船期、燃料、共享吞吐、中转交割和验收顺序。
- [project-architecture.md](./architecture/project-architecture.md)：项目总纲、HOI4 双层解耦底图策略与 TS Monorepo 四模块架构。
- [module-design-index.md](./architecture/module-design-index.md)：全模块职责边界、权威数据、入口与规范索引。
- [workbench-design.md](./architecture/workbench-design.md)：地图工作台交互、国家/决策人页面与法比验收口径。
- [government-market-architecture.md](./architecture/government-market-architecture.md)：政府编制与月度动态市场内核合龙架构。
- [occupation-and-market-decrees.md](./architecture/occupation-and-market-decrees.md)：战时占领、市场法令、撕裂州动态划分与铁路补给枢纽覆盖架构。

### `docs/reviews/`（工程进度、评审与算法台账）

- [独立节点与决策人分离开发计划](./reviews/independent-node-development-plan.md) 列出代码拆分、数据迁移、实施顺序和隔离验收。附[独立续推验收](./reviews/independent-node-development-plan.md#8-独立续推验收)及[主持交接步骤](./multi-agent-guide.md#交接已发布的世界)。
- [C0 政治支持与结算验收](./reviews/political-support-acceptance.md) 对照预留后撤回、付款后未送达、已送达和中断恢复。
- [大区调度验收](./reviews/regional-scheduling-acceptance.md) 对照全员、按需和提交中断恢复，核查两阶段参演、交接、重复办理与模拟请求量。
- [人物、职位和干部供给验收](./reviews/government-personnel-acceptance.md) 追踪升迁留下的原岗空缺，核对兼任工时、具名去重、两组人数和人口去向。
- [政治推演开发修正计划](./reviews/political-state-development-plan.md) 从跨月与重复付款的回归开始，安排政治出资、动员、大区调度、组织能力和独立剧本的验收。附[政治支持与结算任务](../openspec/changes/connect-political-support-to-settlement/tasks.md)。
- [跨月裁定、地方拨款和长期对账验收](./reviews/monthly-political-settlement-acceptance.md) 对照第 32 个月的原始失败、两种节奏的 65 个月结果及空命令下仍出现的经济警报。
- [1936 年剧本复核 · 政治势力的经济与组织基础](./reviews/1936-political-foundations.md) 记录美苏资产收益和模拟计票对照，提出按资源、组织与争议确定参演席位的做法。
- [政治议事通信开发计划](../openspec/changes/enable-political-consultation/design.md) 及[验收任务](../openspec/changes/enable-political-consultation/tasks.md) 覆盖分席求证、动议、信件继承和月度实账。
- [多协议路由与三席实测](./reviews/native-model-routing.md) 记录工具调用、真实模型收件、政治议事和一月结算。
- [三席财政压力试局](./reviews/fiscal-pressure-trial.md) 记录附条件任免、三个月工程收支、交单前答复、跨月续办和支持复核。
- [三席实跑与工作流审计](./reviews/real-llm-workflow-audit.md) 核查附条件换任、答复时机、战报监听、断点恢复和三个月国库分录。
- [三个月人事试局复盘](./reviews/political-consultation-trial.md) 追踪两份独立签署、三项任免、主持答复及三次工程工资过账。
- [三席人事试局](./reviews/live-personnel-trial.md) 核对真实模型的动议、签署与调任条件，记录利率原单误判及修正。
- [方案 A 政治审签验收记录](./reviews/political-adjudication-acceptance-2026-12-12.md) 对照合成任免、Codex 值守、回执恢复和真实模型追加验收。
- [标准 Agent 推演工作流与组织能力开发计划](./reviews/agent-workflow-and-institutional-capacity-plan.md) 说明 GM 与 DM 的分工、五批改造和验收顺序，附[首批政治审签任务](../openspec/changes/connect-agent-political-adjudication/tasks.md)。
- [1936—1941 年苏联历史检验](./reviews/soviet-purge-historical-test-2026-12-12.md) 记录任免、政治动议、军政数据和跨年结算的实测范围及对照设计。
- [算法与机制审查报告](./reviews/worldsimulator-algorithm-audit-2026-12-12.md) 汇总原单、时间、财政、市场、政治和恢复的反例与回归建议。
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
