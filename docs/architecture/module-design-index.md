# WorldSimulator 模块设计总纲

更新于 2026-12-12。项目定位、地区模型和路线图见[项目总纲](./project-architecture.md)。本页索引各模块的目标、权威数据、接口和验收，实施状态见[开发工作流与进度](../reviews/development-workflow-and-progress.md)。

## 总纲的设计和维护

总纲按职责组织模块，一个代码包可以承担多个相互约束的模块。每个模块登记业务目标、权威记录及其来源、正常入口、权限边界、失败或恢复口径、规格与验收证据。涉及持久化、协议或编辑权的变更补上迁移与兼容口径。模块总纲自身按相同规则记录在下表。

| 文档 | 用途 | 更新方式 |
| --- | --- | --- |
| 项目总纲和本页 | 项目目标、设计边界、模块清单和文档导航 | 新增模块或改变其职责与接口时同步更新。模块行至少链接到实现入口、详细设计或验收依据 |
| OpenSpec 提案、设计、规格和任务 | 对变更记录动机、技术取舍、外部行为和可验证工作项 | 评审意见落回对应文档。已通过的任务依证据勾选，规范同步和归档后更新对应索引 |
| 运行说明和 Skill | 供开发者、主持人、决策者执行的当前步骤 | 在相应接口已验证并投入使用时更新实际操作说明。拟变更的步骤标明评审状态 |
| 进度记录 | 最新状态、工程判断、验收证据与拟做更新 | 从发现、裁定、评审、开发到验收都即时追加。外部依赖和缺证单独写明 |
| 历史试算、探索和复审 | 保存假设、人工探针、历史规则和原始验证 | 更新索引或增加后续记录，保留原有口径和结论供对照 |

用户对项目行为的具体裁定落入 OpenSpec。多个变更触及同一行为时在新设计登记冲突、影响和过渡入口。生效前以既有运行说明核对当前软件，生效后同步规范和操作规程。项目设计审查应可从总纲追到规格、入口与验收，从最新进度追到负责的变更。

## 模块设计与现有证据

| 模块与状态 | 设计目标与权威数据 | 入口、边界及证据 |
| --- | --- | --- |
| 世界事实与事件 · 提案 | 按首府归集经济资料，大区代表地方，GM 自定节点时间。取消双国单案与真实版图的唯一法定归属 | [七项裁定与粒度](world-facts-and-events.md) · [精简提案](../../openspec/changes/simplify-world-history/proposal.md) |
| 跨月裁定与财政结算 | 冻结经济窗口，按月和阶段核查事件证据。财政和项目绩效共用拨款实付。按自然季累计央行购债，并对银行现金和权益分别补偿舍入误差 | [核算设计](../../openspec/changes/repair-monthly-political-settlement/design.md) · [跨年验收](../reviews/monthly-political-settlement-acceptance.md) |
| 政治支持、出资与动员 · 可选 | 经济主体按议题承诺资源，按原币实付和实际送达核算。保留 DM 原单、GM 裁定、履行证据、复查与版本化重放 | [回合与写入规则](./political-state-transitions.md) · [核算规则](./political-support-ledger.md) · [两回合验收](../reviews/political-support-acceptance.md) · [开发修正计划](../reviews/political-state-development-plan.md) |
| 1936 年大区代表与按需参演 · 待实施 | 省州保留经济底账与辖权。大区共用 3+2 名册，GM 按争议和未结义务确认参演者，按主体追溯授权与交接 | 方案 A 可选配置。见[分区与名册](./1936-regional-political-simulation.md)、[增量规范](../../openspec/changes/schedule-regional-decision-seats/specs/workflow/default-multi-agent-pilot/spec.md)、[验收任务](../../openspec/changes/schedule-regional-decision-seats/tasks.md) |
| 世界状态与命令内核 · 已有实现 | 对同一快照和命令产生可复核的结算。运行规则检验操作者、权源、动作、客体和生效期。规范化快照、命令序列、断言和事实回执是重算依据 | `packages/core` 不承担 I/O 或主持叙事。见[内核入口](../../packages/core/src/index.ts)、[命令总线](../../packages/core/src/commands.ts)、[状态变迁规格](../../openspec/changes/general-multi-industry-model/specs/simulation/state-transitions/spec.md) |
| 生产、产业项目和劳动力 · 已有原型与 TS 基线 | 承接产能、投入品、人力、教育和项目进度。资金、物料、熟练用工等约束实际产量，统计结果按自身口径汇总 | 通过内核状态、命令和周期结算，供运行时读投影。见[经济设计](../../openspec/changes/general-multi-industry-model/design.md)、[三国基准](../../scenarios/three-nations/README.md)、[政治经济原型审查](../reviews/political-economy-prototype-audit.md) |
| 人口分组与社会再生产 · 已有比利时试点 | 按居住地和生计分组，以用工、经营、资产收益和口粮消费追踪经济状态。岗位按具体行业关联，人口与账面按节点对照 | [人口分组与节点设计](../../openspec/changes/archive/2026-12-09-add-population-cohort-timeline/design.md)、[剧本复验](../../scenarios/benelux-1936/README.md#比利时人口分组演示)。经济席凭实发简报读取自有居民组 |
| 市场、物流与域外账户 · 已有试点 | 以市场池出清、配给和通道容量反映供需与交割。市场区和通道、分段运力及在途批次组成货运依据。现有域外账户提供有限供需 | [市场入口](../../packages/core/src/market.ts)、[物流入口](../../packages/core/src/logistics.ts)、[法比回归](../../scenarios/europe-pilot/README.md)。地图用路径及运力看物流，全球市场扩展另行立项 |
| 财政、信用、账簿与统计 · 已有实现 | 通过现金、借贷、资产负债、生产及分配账户核对变化。货币、实物、运力分账。国家或主体由快照标识，单位由剧本设定 | [账簿](../../packages/core/src/ledger.ts)、[信用规格](../../openspec/changes/general-multi-industry-model/specs/economy/credit-and-debt/spec.md)、[账簿读投影](../../packages/runtime/src/ledger-projection.ts)。试点核对名称、单位和期末账 |
| 多币账本与贸易清算 · 已有试点 | 本币资产负债、可审签报价和具备储备的结算渠道。发运、预算和货款联动，逐币核对守恒 | [架构](../../openspec/changes/archive/2026-12-09-add-multi-currency-settlement/design.md)、[六国复验](../../scenarios/atlantic-fx/README.md) |
| 动态市场经济与产业集合体 · 统一主线 | 新规则已接入季度内三个自然月、住户资本配置、统一商品撮合与批次融资清算。三个月耦合试局、四类独立危机和英美法德十二季均经 GM MCP 重放。继续核验长期纯浮动的历史量级及账簿精度 | [统一设计](../../openspec/changes/archive/2026-12-09-add-dynamic-market-economy/design.md)、[开发及验收记录](../../openspec/changes/archive/2026-12-09-add-dynamic-market-economy/tasks.md)、[原则复审](../reviews/dynamic-economy-critical-review.md) |
| 世界内权源、政治与军事空间 · 已有基础 | 保留法定归属、实控、权源、人员及军需实例。决策中的拟议行为经证据与授权变为确定性命令 | [权源规格](../../openspec/changes/general-multi-industry-model/specs/governance/authority-and-claims/spec.md)、[实控](../../packages/core/src/control.ts)、[军政主持规程](../../skills/gm-military-operations/SKILL.md)。旧版编制、战斗记录和兵牌细化仍有对应后续事项 |
| 政府编制与政治程序 · 已通过比荷卢试点 | 管理国家的法定机构、实有编成、任职与职权。政府可在推演中改组，集体决定和任职使有效授权及决策资格可追溯。同一经济期可有多个政治节点 | [模块设计](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/design.md)、[编制规范](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/specs/governance/government-establishment/spec.md)、[机构决策规范](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/specs/governance/institutional-decisions/spec.md) |
| 多层级议会、决策职权与选举 · 已通过试点 | 同一党派决策人依委托行使党团和政府职权。各辖区独立确认议席、预算和批准。选举、就职、组阁和正式授权沿同一政治时间线追溯 | [机制设计](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/design.md) · [开发计划](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/tasks.md) |
| 地图与剧本叠层 · 已有实现 | 离线将源图编译成几何、邻接、铁路、补给节点。时代归属、市场区和控制由剧本与世界快照决定 | [地图导入入口](../../packages/map-importer/src/index.ts)、[双层地图规格](../../openspec/changes/archive/2026-12-09-workbench-spatial-and-gm-workflow/specs/spatial/dual-layer-europe-map/spec.md)、[本地导入说明](../../README.md#导入本地地图)。授权地图源和派生产物与代码分开管理 |
| 时间线、推演与 GM 服务 · 已有实现 | 以 SQLite 保存不可变节点、分支和冻结输入。主持依据原单裁定，通过隔离试跑检查再发布，支持撤回、重放及分叉 | [运行时服务](../../packages/runtime/src/service.ts)、[工具注册](../../packages/runtime/src/operations.ts)、[时间线与工作台规格](../../openspec/changes/archive/2026-12-09-workbench-spatial-and-gm-workflow/specs/runtime/timeline-commit-and-workbench/spec.md)。可审签有来源依据的期初库存更正 |
| 席位权限、通信、受理 · GM 审发已接入 | 独立校验操作者、可读视角和世界内行动权。提供 GM 审发、版本化通知和正式受理，席位以实发信息为知道的边界 | [现有席位规格](../../openspec/changes/archive/2026-12-09-workbench-spatial-and-gm-workflow/specs/workflow/seats-and-visibility/spec.md)、[GM 投递规范](../../openspec/changes/archive/2026-12-09-separate-decision-agents-and-gm-delivery/specs/workflow/gm-controlled-delivery/spec.md) |
| 决策人运行 · 独立存储已接入 | 让真人和模型按同一席位规则接收材料和交单。为每位参与者保存独立计划、已收材料与私记，通知、分支邀请和交接经 GM 审发 | [现有模型席入口](../../packages/decision-agent/src/decision-agents.ts)、[决策人设计稿](../../openspec/changes/archive/2026-12-09-separate-decision-agents-and-gm-delivery/design.md)、[运行规范](../../openspec/changes/archive/2026-12-09-separate-decision-agents-and-gm-delivery/specs/decision/agent-runtime/spec.md) |
| 工作台 · 已有试点 | 默认地形和地图实体窗口，按权查看国家、部队、决策、运输、账本。在已发节点间回看，主持视角另有收单与审签 | [工作台设计与验收](./workbench-design.md)、[前端入口](../../apps/workbench/src/main.ts)。已增加主持整备和席位收件，保持角色权限复用运行时 |
| 主持政府编制编辑 · 已通过浏览器验收 | 面向推演的单项任免、批量改组、草稿恢复、差异预览及动态审签。显示对在办事项、席位资格和拟通知对象的影响 | [GM 编辑规范](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/specs/workflow/gm-government-editing/spec.md)、[开发计划](../../openspec/changes/archive/2026-12-09-add-government-establishment-and-editing/tasks.md)。工作台和 GM MCP 共用校验入口 |
| 议会与选举工作台 · 已通过浏览器验收 | 从地图和时间线查看党团分布、选区结果与授权流转。主持用表单完成议案、导入、对账、审签和发件 | [GUI 与 MCP 规范](../../openspec/changes/archive/2026-12-09-add-legislative-seats-and-elections/specs/workflow/political-workbench/spec.md) |
| 剧本、资料和试局 · 已扩编至 16 国 | 用开局快照、时代叠层、席位、计量和历史资料组成可运行开局，区分史料、估算与试验参数 | [1936 统一默认剧本](../../scenarios/default/README.md)、[方案 A 多代理指南](../multi-agent-guide.md)、[三国基准](../../scenarios/three-nations/README.md)、[欧洲法比](../../scenarios/europe-pilot/README.md)、[比荷卢 1936](../../scenarios/benelux-1936/README.md)、[英美法德基准](../../scenarios/major-powers-1936/README.md) |
| 主持与决策规程 · 已有 Skill | 按版本记录裁定、经济审计、军政处理及席位互动规则。测试轮由执行 GM 作游戏内裁定，行为和证据通过运行时接口对应 | [主持规程](../../skills/gm-turn-adjudication/SKILL.md)、[决策席规程](../../skills/decision-seat-play/SKILL.md)。接口变化时与新版本一起迁移 |
| 设计和进度管理 · 已建立索引 | 提案和规范管目标行为，进度记录证据，运行说明管当前操作。每项变更可查裁定、实施和验收 | [本页维护规则](#总纲的设计和维护)、[OpenSpec 配置](../../openspec/config.yaml)、[文档中心](../README.md)、[开发工作流与进度](../reviews/development-workflow-and-progress.md) |

## 文档盘点

- **已有的详细资料。** 各类早期评审报告、原型验收与探索草稿已统一分类归入 [docs/reviews/](../reviews) 与 [docs/archive/](../archive)，完整导航见 [docs/README.md](../README.md)。
- **方案 A 多代理入口与默认剧本。** 面向 16 国统一基线的一键多代理编排、分席模型与双协议缓存、活动轮与目录里程碑触发器已落地并验收，详见 [多 Agent 模拟使用指南](../multi-agent-guide.md) 与 [default-multi-agent-pilot 规范](../../openspec/specs/workflow/default-multi-agent-pilot/spec.md)。
- **待另立详设。** 编制和战斗史、全球市场、跨时代全量开局与史料生产流程需要独立变更。政府与市场合龙架构（持久化国家经济制度、多税种与常态预算、主权债市场、央行最后贷款人及国有资本）详见[政府与市场关系架构设计](./government-market-architecture.md)；地区占领、市场法令、一国多币与铁路补给枢纽覆盖架构详见[地区占领与市场法令架构设计](./occupation-and-market-decrees.md)。
- **规范状态。** 已完成的 13 项功能变更与 1 项被取代初稿均已按 `spec-driven` 格式整理并归档至 [openspec/changes/archive/](../../openspec/changes/archive)，27 份主能力规范已全部同步至 [openspec/specs/](../../openspec/specs) 并通过严格校验；仅 `general-multi-industry-model` 保留在活动变更目录作原始原型任务对照。
