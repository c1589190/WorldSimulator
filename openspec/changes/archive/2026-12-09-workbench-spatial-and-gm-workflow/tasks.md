# Tasks

## 1. Phase 0 · TypeScript Monorepo 骨架与 HOI4 欧洲地图底板编译器

- [x] 1.1 初始化 TypeScript（`strict: true`）Monorepo 工作区（`packages/core`、`packages/map-importer`、`packages/runtime`、`skills/`、`apps/workbench`、`scenarios/`），配置 `.gitignore` 严格隔离本地原始 HOI4 社区地图目录，并验证工作区类型检查与构建命令全部通过。
- [x] 1.2 在仓库内置零版权的微缩合成 HOI4 格式测试夹具（含 `provinces.bmp`、`definition.csv`、`heightmap.bmp`、`history/states`、`strategicregions`、`supply_nodes.txt`、`railways.txt`、`adjacencies.csv` 含 `through` 阻塞省与 `localisation`），并验证夹具完整加载无缺失字段。
- [x] 1.3 在 `packages/map-importer` 实现 HOI4 格式解析器、基于共享弧段（Arc-Graph）的保形多边形简化器及拓扑完整性硬校验（拦截铁路穿海、断裂省份引用与未定义颜色块），产出只读 `MapSubstrate` 与简化矢量多边形，并用合成夹具和故意破坏的负例通过单元测试。
- [x] 1.4 使用本地 HOI4 欧洲社区地图源文件实测执行 `packages/map-importer` 离线编译，生成本地只读欧洲 `MapSubstrate` 与编译报告，并在 `apps/workbench` 落地基础多边形渲染器，验证浏览器缩放平移与省份/州/铁路/补给枢纽点击命中无错位、且仓库零提交原始 Mod 文件。

## 2. Phase 1 · 硬内核移植与两轮复审 P0/前置问题根治（packages/core）

- [x] 2.1 在 `packages/core` 定义 `general-multi-industry-model` 全部正交领域模型与原生可序列化 `CanonicalWorldSnapshot`（禁用元组键、提供 `canonicalizeJson` 与 `canonicalStateHash`），并实现显式确定性排序规则（消除字典插入序对征兵与资源竞争的影响），通过快照往返一致与映射换序不变性单元测试。
- [x] 2.2 在 `packages/core` 移植单期六阶段 SFC 经济结算、信贷池与违约清算、战略制造/建造项目与守恒人力教育模块，并同步一次性修复市场与路由 4 项 P0 问题（1D 出清 `max_price` 断点枚举、按 `(buyer, purpose, tier)` 分键配给、Dijkstra `(zone_id, ended_with_delay)` 路由状态与具名货权 `TransitBatch`、`ExternalMarket.sell_offers` 全季跨池共享配额及物流可审计诊断账），通过全部 4 项新增边界探针测试。
- [x] 2.3 在 `packages/core` 落地 11 项全局/微观守恒断言、细分口径的战略产能统计（支持多配方与现有合同/授权调拨/转产分层）及细分 SNA 财政与不变价实物输出，完成 Python 原型全部 18 项回归探针、河湾 Excel 对标基准与法比煤钢基准的 TS 移植并 100% 通过。
- [x] 2.4 在 `packages/core` 实现统一五要素输入命令门禁（`CommandGate`）、`strict / best_effort` 数量策略、`pre_stage1 / stage4_logistics / post_stage6` 生效阶段编排、深拷贝隔离试跑 `simulateTurn` 以及空间叠层联动逻辑（省份 `controller_id` 战时切换自动重归 `MarketZone` 与铁路/`through` 阻塞省易手立即切断 `TransportLink` 运力并保留在途货权），通过错权拦截、试跑失败零污染与占领断轨联动单元测试。

## 3. Phase 2 · 三权分账运行时、时间线、GM MCP 与 Skill 体系（packages/runtime + skills/）

- [x] 3.1 在 `packages/runtime` 实现三权分账模型（`SeatOperatorBinding`、`VisibilityScope`、`Mandate`）、实发 `BriefingPacket` 裁剪与不可变存档（含延迟/来源/置信度标记）、`ErrorProjector` 防泄密错误投影、旁观全知视角隔离，以及 Tier 2 席位截止状态（`submitted | abstained | offline_default`）与热换绑交班（立即失效旧操作者会话），通过防泄密与权限隔离负面边界测试。
- [x] 3.2 在 `packages/runtime` 实现 `DecisionSubmission` 四要素条件意图（`known_intel / formal_response / objective_event`、未获答复/明确拒绝/路权已撤与互锁默认处理）、三层契约（`SubmissionItem → AdjudicationRuling → WorldCommand / CommandReceipt`，禁止 `execution_ratio` 并区分 `seat_item / scenario_event / gm_override` 及越权政治摩擦分流），通过条件触发边界与防情报穿帮单元测试。
- [x] 3.3 在 `packages/runtime` 落地 SQLite 不可变时间线存储、摘要绑定幂等与并发互斥提交 `commitTurn`、三级失败分流、确定性事实回执先于叙事润色的解耦报告管线（支持无模型直发事实回执与重试推送零二次结算）、三类离线口径校验器（Resume / 仅重演外部命令的 Deterministic Replay / Chronicle），以及 `undoTurn` / `forkBranch` 强制轮换 `session_epoch` 与祖先链会话隔离，通过并发竞争、离线重放逐字节一致与分叉防污染集成测试。
- [x] 3.4 在 `packages/runtime` 暴露标准 GM MCP Server（含主持与席位受限工具）与本地 HTTP/WS API，并在 `skills/` 编写 5 套带语义版本号的推演 SOP（`gm-turn-adjudication`、`gm-economy-audit`、`gm-military-operations`、`gm-politics-diplomacy`、`decision-seat-play`），验证外部 MCP 客户端按契约完成一轮受限查数、交单、试跑与提交。
- [x] 3.5 执行并全部通过三项并列端到端验收闸门：（1）沿用三国 T4 期末基线的 2 轮 4 席可交班主闭环（A 军务 + A 财政同国竞资/竞货 + B 铁矿铁路 + C 航油出口，含延迟情报，由 Codex 主持裁定，席位按同一契约跨轮换绑）；（2）权限、防泄密、不双花、条件分支与并发幂等负面边界验收；（3）关闭模型服务后的离线恢复、重放比对、发送重试与第 1 轮分叉会话隔离演练。

## 4. Phase 3 · 主持人审签工作台、欧洲时代试点（1936/1912）与端到端开桌闭环

- [x] 4.1 在 `apps/workbench` 实现多图层欧洲多边形地图面板（切换法定归属、战时实控、市场区边界与价格热力、铁路通道阻断与在途标记、军力兵牌）与点击省份/州/市场区/通道穿透查看台账，验证交互流畅且视角隔离生效。
- [x] 4.2 在 `apps/workbench` 实现主持人审签台（收单状态总览、裁决与冲突簇审阅、一键 `simulateTurn` 预览宏观变动与红灯拦截项、一键 `commitTurn` 发布与整笔撤回）、受限分席位 SNA/四口径产能账簿视图及离线单国档案包导出，通过端到端界面操作验收。
- [x] 4.3 基于同一欧洲只读 `MapSubstrate` 构建首个欧洲局部历史试点剧本（优先覆盖 1936 局部高互动选区并配套 1912 叠层切换样例），落地 `StatRegion` 证据标注与基础军事编制/行军/占领实控切 `MarketZone` 与断轨命令集，验证新主持人打开工作台即可用真实欧洲多边形地图跑通 4–6 季多国政经军推演、导出分国战报、退出重开并在任意节点分叉续跑。

## 5. 工作台可用性复验

- [x] 5.1 在地形底图上呈现已知国界、海岸与数据覆盖边缘，点选国家突出当前图层的辖区。
- [x] 5.2 在同一节点按席位与事项关联提交、授权裁定及执行回执，隔离已发档案和下一轮收单。
- [x] 5.3 显示运输通道的期内发运、到货、可通行运力上限与期末滞留，验证旧存档重放。
- [x] 5.4 显示账簿主体名称和计量单位，实测法比试点的地图、决策、运输与账簿路径。

## Workflow follow-up

- 待用户审查确认本套规划制品后，按 Phase 0 → Phase 1 → Phase 2 → Phase 3 顺序使用 `openspec-apply-change` 启动实施，切勿在确认前修改原型或提前写入业务代码。
- 实施完成并通过全部三项验收闸门与欧洲试点开桌验证后，归档 `workbench-spatial-and-gm-workflow` 并与 `general-multi-industry-model` 同步汇入主 specs。
