# WorldSimulator 开发工作流与进度

**2026-12-05 · 议会、决策职权和选举已完成比荷卢及合成州、市试点。** [模块设计总纲](../architecture/module-design-index.md)记录各模块职责。随阶段更新本页、相关 OpenSpec 任务和证据。

## 当前项目基线

**2026-12-13 更新。** [B 批第一阶段](./monthly-political-settlement-acceptance.md)已处理跨月裁定、地方拨款、自然季购债、国债重复统计与第 32 个月的银行误差。两种空命令节奏都已结算到 1941-06-01。长期经济警报和[政治出资任务](../../openspec/changes/connect-political-support-to-settlement/tasks.md)分别跟踪。

| 项目 | 当前情况 | 证据 |
| --- | --- | --- |
| 工作台与权限 | 地形、地图窗口与主持审签现已接上整备、草稿及决策席收件 | [工作台设计](../architecture/workbench-design.md)、[工作台变更](../../openspec/changes/archive/2026-12-09-workbench-spatial-and-gm-workflow/tasks.md) |
| 模型决策席 | 真人和模型使用同一席位 MCP。模型运行在单独的工作区，以独立 SQLite 保存收件、待办和原单进度 | [决策人入口](../../packages/decision-agent/src/decision-agents.ts)、[模型接入变更](../../openspec/changes/archive/2026-12-09-llm-decision-seat-agents/tasks.md) |
| 政府编制和动态调整 | 工作台与 GM MCP 共用编制、任免、程序、政治节点、权限校验及交接。通过三国编制和旧局重放验收，OpenSpec 17/17 | [提案](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/proposal.md) · [完整设计](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/design.md) · [开发计划](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/tasks.md) |
| 多层级议会、决策职权与选举 | 已接入运行时与地图工作台，完成比荷卢和合成纽约州、市验收 | [提案](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/proposal.md) · [设计](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/design.md) · [开发计划](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/tasks.md) |
| 比荷卢试局 | 旧版及改版均记录三国九席、两季和十八份提交。新版发件、记忆与分叉另有验收记录 | [两次试局记录](../../scenarios/benelux-1936/README.md) |
| 多产业经济 | TS 内核和 Python 对照原型已有。OpenSpec 任务表为 0/29，各条目仍需核对实际证据 | [经济任务表](../../openspec/changes/general-multi-industry-model/tasks.md)、[原型验收记录](./prototype-fixes-and-acceptance.md) |
| Git | 当前为 `redesign/decision-agent-runtime`，TS 基线为 `cbd5cd7`，父提交是旧项目 `origin/main` 的本地已知提交 `90a5967` | 重构分支已推送至旧项目的 `origin` 并设置跟踪 |

## 国家工作台改版

一级导航收拢为地图、国家和决策人。国家面板统一概览、政府、议会、选举、军事和经济，保持分支、选择节点及深链接。已对接政治主体归属、议席盘和票向、选区检索、部队定位、国别账簿、决策人档案及时间线旁的主持入口。验收基于独立的比利时试局备份，包括观战、主持及受限席位。两院验证使用独立的合成表决分支。浏览器截图与终端输出保存在 `.local/country-workbench-acceptance/`。[设计与任务](../../openspec/changes/archive/2026-12-09-consolidate-country-workbench/tasks.md)

## 议会、决策职权与选举验收

- **比利时 1936。** 用内政部资料核对 30 个选区、2,362,436 张有效票及 202 席。工作台通过导入、保存并恢复草稿、冻结、认证、就职和党团筛选验收。历史时间线上可查看换届前 187 席及换届后的 202 席。代表姓名缺失项保留标记。
- **地方预算与职权。** 五个独立席位通过席位 MCP 办公。安特卫普拒绝配套，列日确认，主持在浏览器把修正版计票和发布。下院 131 票赞成、23 票反对，余 48 席缺席。列日获准 15,000，1936 年 7 月 1 日随经济结算实付 5,109.43，未付部分仍可核对。财政换任后，自由党失去该职位委托，工人党接任，两党的党团委托继续按名册生效。两份权限交接先进入待审发件箱。
- **独立辖区和回放。** 合成纽约案例区分州议会、市议会和市长直选。同一政策基线的两条分支各自重放，市长与议会分别在就职节点取得资格。州和市两项表决到齐才签发执行授权。试验把已执行拨款作为公开选民输入，对照有无实际付款后的票数。
- **兼容和工作流。** 旧局 T0、T1、T2 的节点及状态哈希与备份记录相同。政治分支在 T1 新增五月和六月的政治节点，7 月 1 日结算才进入 T2。模型测试经独立进程与席位 MCP 重启，使用本地模拟中转服务验证权限隔离与票据幂等。
- 试局当前分支为 `politics-1936-reviewed`。完整回放、Chromium 截图及测试输出见本地 `.local/politics-acceptance/`。复现操作与史料缺口见[比荷卢试局](../../scenarios/benelux-1936/README.md#议会与选举验收)。

## 决策人与 GM 投递的验收

- **旧存档。** 比荷卢旧库使用 SQLite 备份到 `.local/decision-baseline-4heblpa_/campaign.sqlite`。重复打开迁移副本两次，T0、T1、T2 节点摘要前缀依次为 `bff7791d`、`bb97f2cf`、`7fdce62d`，冻结命令重放一致。旧档保留 18 份签发简报和 18 份原单。旧签发记录的读件状态留空。
- **离线回归。** 原 TS 基线在干净目录安装依赖、构建工作台并跑完三国 12 季。改版通过 `npm run typecheck`、`npm test`、`npm run build`、三国 12 季及 OpenSpec 严格校验。断言涵盖旧基点失效、两连接并发发件、审发前后视角、多轮冻结、换绑，以及模型重启后核对原单并恢复上轮待办。
- **Chromium 验收。** 在独立分叉分开连接主持、比利时政府与荷兰政府三种会话。主持在浏览器预览并审签期初更正，核对旧稿失效。确认邀请后席位仍无新消息，投递后目标席收到且可标记已读。漏发一席时开放交单被拦截，补发后可正常弃权。作废后完成受审纠正，另一席看不到别人的消息。分叉只收到 T1 以前获准材料。
- **真实模型。** 通过同一个本地运行时的 GM MCP 和九席独立凭证，在 1936 年 1 月 1 日开局，并推进到 7 月 1 日。两轮每轮审发 9 份行动简报和 9 份结算回执。共 18 份原单，7 份弃权，15 条命令执行，3 项暂缓。两轮均通过 11 项守恒审计。第二轮重启模型进程后，比利时政府席仍引用上一轮两笔实际拨款，荷兰军务席也按前次入储与新库存调整计划。[试局数据与证据](../../scenarios/benelux-1936/README.md#gm-审发流程复验)

## 政府编制验收

| 场景 | 通过的检查 |
| --- | --- |
| 比利时 | Chromium 中搜索编制、切换法定与实编，录入三项任免及相关人物和结束任期，共 9 个批次操作。刷新并重连后恢复草稿，登记国王批准与首相副署，核对职位、继任人与执行授权差异后发布。范泽兰留任，首相席的政府通知出现在待审发件箱 |
| 荷兰 | 科莱恩以首相和国防代理两个身份分别交单。集体表决拒绝同一任职者重复计票。代理到期后撤回该身份的会话权限，首相身份及获准视角仍可用。兼任上下文能识别同一记忆归属，收件、记忆和提交仍按职务隔离 |
| 卢森堡 | 1936 年 5 月 12 日登记一读。普通二读最早为 8 月 12 日，只取得众议院同意时拒绝提前处理。众议院和国务委员会同时同意后记录免二读，批准演练用劳动事务委托。财政、社会保障、劳动的初始兼管按史料登记 |
| 权源与发布 | 有余额时仍拒绝无预算授权的转款。通过有效程序可签发执行授权。换任后旧权限失效，符合授权的继任者可继续执行已批准决定。测试还核对承继映射、失效摘要、两连接交错、发布重试、撤回、档案和版本 |
| 半年结算 | 历史副本 T0、T1、T2 复现原状态摘要和节点摘要，节点摘要前缀依次为 `bff7791d`、`7a7da02a`、`32d26df8`。政治分支从 4 月 1 日 T1 分出，11 个政治节点均为 T1，新分支在 7 月 1 日结算为 T2，全链通过 MCP 重放 |

验收脚本、场景范围和操作说明见[比荷卢试局](../../scenarios/benelux-1936/README.md#政府编制验收)。浏览器报告、截图和重放记录保存在本地 `.local/government-verify-BYaXZw/`。政府分支以空受理名单检验调度和重放，真实模型两季的数据仍见原试局。执行授权可在政治批次生效，资金或物资仍由已有经济命令结算。65 项 TypeScript 测试、工作台构建及 OpenSpec 严格校验通过。

## 运行与迁移

1. 升级活局前备份 SQLite。首次打开仅为通信、整备和参与者增加附加表。旧 `briefings` 留在主持档案中，记录原签发时刻和未知读件。
2. 正在使用旧流程的局从新整备继续。旧的未结受理资料保留用于对账。GM 逐席确认并投递后再开放新的 `round_id`。控制台和工作台均以新门禁为准。
3. 用 `--memory` 为模型选择独立记忆 SQLite。模型只以席位凭证走 MCP，模型凭据与存档都使用本地配置。决策人进程更换时沿用记忆库。
4. 期初编辑首版支持有来源和理由的库存余额更正。原值不匹配、无效数值或错误审批摘要会退回。更正写入同日期新节点。本地问题恢复时使用备份副本独立比对。已经实发的通知证据留存，纠正按审发流程完成。

## Git 与后续工作流

1. 从现有远程项目保持历史继承关系。当前重构分支从旧版已知提交建立，另作 TS 基线提交。发布前核对远端分支及分发范围。
2. 依赖、构建产物、SQLite、API 凭据、本地图源、旧外部研究目录留在本地。合成试局在干净检出独立运行。欧洲图和比荷卢史料路径通过本地配置重建。
3. 后续涉及接口、持久化或裁定，先更新 OpenSpec 的外部行为与验收，实施按模块记录证据，迁移当前规程。测试轮内游戏裁定由主持 GM 负责。
4. 交付后核对受影响的旧规范归属，再同步主规范与归档。旧版试局、原始签发和历史测试记录保留供对照。

## 更新记录

| 日期 | 状态与证据 |
| --- | --- |
| 2026-12-05 | 登记自动保存草稿、GM 审发、独立决策人和主持负责时间线通知的裁定。OpenSpec 提案、设计及两个能力规范完成评审准备 |
| 2026-12-05 | 用户授权实施。当前工作目录接入 Git，建立 TS 基线及旧局备份，完成整备、审发、受理、收件和独立记忆 |
| 2026-12-05 | 两轮真实模型试局、分叉浏览器用例及离线回归通过，更新主持和决策席操作规程。[实施任务](../../openspec/changes/archive/2026-12-09-separate-decision-agents-and-gm-delivery/tasks.md) |
| 2026-12-05 | 核对中转缓存口径，将固定规则、席位配置和近期历史前置，移除重复回执，并记录每次模型响应的输入与缓存 token。模拟中转验证了零命中、实际命中字段和缺报三种情况。原比荷卢记忆库副本升级后保留 18 份原单，历史命中率缺少原始计量。按用户要求暂缓真实中转缓存复测。[模型运行及计量说明](../../scenarios/europe-pilot/README.md#接入真实模型决策席) |
| 2026-12-05 | 登记政府编制可在推演中动态调整的要求，将工具易用性列入验收。完成三类规范和开发计划。按编制数据、机构程序、决策人和时间线衔接、GM MCP 与工作台、比荷卢验收的顺序实施，当前为设计评审。[政府编制开发计划](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/tasks.md) |
| 2026-12-05 | 在比荷卢旧局副本完成工作台实际改组、政府权限和 MCP 重放验收。同步主持规程、决策席规程和 [OpenSpec 任务](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/tasks.md)。 |
| 2026-12-06 ~ 12-08 | 统一 `default` 剧本扩展至 16 国 37 市场区；上线方案 A 多代理编排器（`pilot-runner`、常规活动轮、OOC 反馈、`gm:wait` 触发器）、Codex `/v1/responses` SSE 提示缓存，并完成社会经济综合满意度与财税关税全量校准（16 国 12 个月 0 异常）。见[算法台账](../simulation-algorithm-backlog.md)与[方案 A 指南](../multi-agent-guide.md)。 |
| 2026-12-09 | 完成文档体系与 OpenSpec 归档整理：16 个根目录文档按分类迁入 `docs/`，补齐方案 A `--serve-only` 与 `pilot-profiles.example.json` 端到端测试，同步 27 份主规范并归档 14 项已完成/已取代 OpenSpec 变更。 |
| 2026-12-12 | 确认[1936 年大区参演设计](../architecture/1936-regional-political-simulation.md)。美苏各拟七区，每区采用 3+2 名册，按事项唤醒。已登记[方案 A 提案](../../openspec/changes/schedule-regional-decision-seats/proposal.md)，调度与用量对照待实施，默认剧本保持原状。 |
| 2026-12-12 | 记录[八步回合与六类算法](../architecture/political-state-transitions.md)，复核旧版竞选分值对照。按[开发修正计划](./political-state-development-plan.md)安排跨月付款、支持关系、组织与历史验收。[C0 出资和动员提案](../../openspec/changes/connect-political-support-to-settlement/proposal.md)待实施。 |
