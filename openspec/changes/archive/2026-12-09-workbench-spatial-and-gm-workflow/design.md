# Design

## Context

[工作台设计](../../../../docs/architecture/workbench-design.md) 定义节点浏览、实体窗口、计量口径和法比试点的可用性验收。

本设计承接 [proposal.md](./proposal.md) 的规划目标，将 [WorldSimulator-项目总纲与技术架构.md](../../../../docs/architecture/project-architecture.md) 与 [WorldSimulator-决策席与GM推演工作流草案.md](../../../../docs/archive/decision-seat-gm-workflow-draft-v2.md) 转化为可落地的 TypeScript 全栈系统架构。

经济与社会结算的领域数学与 6 阶段 SFC 闭环由正交变更 [general-multi-industry-model](../../general-multi-industry-model/design.md) 定义并已在 Python 原型中验证（18/18 测试通过、11 项守恒误差 `< 1e-11`）。同时，两轮外部复审（[WorldSimulator-三国模拟复审.md](../../../../docs/reviews/three-nations-simulation-review.md) 与 [WorldSimulator-总推演工作流评审.md](../../../../docs/reviews/turn-workflow-review.md)）明确指出了原型中的 4 项市场/路由 P0 边界问题与 4 项工作流前置约束，均将在本次正式 TypeScript 工程化落地中一次性根治。

## Goals / Non-Goals

**Goals:**
- 建立单一语言（TypeScript `strict: true`）四模块 Monorepo，打通核心引擎、HOI4 地图底板编译、SQLite 时间线运行时、GM MCP/HTTP 接口、模块化 `SKILL.md` 与可视化主持工作台。
- 实现“几何底板（数千欧洲多边形）× 史料统计层（`StatRegion`）× 宏观经济层（每大国 4–12 个 `MarketZone`）”双层解耦，零人工重绘支持 1912、1936 等多时段欧洲剧本切换。
- 落地三权分账、四步主链、三层裁决/命令契约、隔离试跑、摘要绑定幂等发布与确定性事实回执先于叙事润色的硬刚性边界。
- 完整承接 `general-multi-industry-model` 并在 `packages/core` 中一次性修复 4 项 `clearing` P0 边界问题 + 4 项工作流内核前置约束。

**Non-Goals:**
- 首版不实现 Tier 1 事件唤醒调度器（留好事件钩子与默认行为字段，待 Phase 3 后接入）。
- 首版不构建实时微操战术战斗引擎或逐师级自动寻路 AI；军事模块聚焦编制、装备、补给线、战略移动、领土实控切换与战损台账。
- 仓库不内置、不二次分发任何受社区 Mod 许可限制的原始 HOI4 地图资产。
- 首版不引入多节点分布式数据库或云端多租户集群，聚焦本机/局域网单机主持与外部 Agent MCP 接入。

## Decisions

### Decision 1: TypeScript 全栈四模块 Monorepo

采用 **TypeScript（`strict: true`）+ Node.js LTS（兼容 Bun）+ SQLite + Vite** 的 Monorepo 结构：

```text
WorldSimulator/
├── packages/
│   ├── core/          # 零 UI、零 I/O、零 LLM 纯确定性硬内核（SFC 经济 + 空间联动 + 命令门禁 + 规范快照）
│   ├── map-importer/  # HOI4 规范欧洲地图离线编译器（BMP/CSV/States/Railways -> 只读 MapSubstrate + 简化矢量）
│   └── runtime/       # SQLite 时间线存储、三权分账、收单/试跑/幂等发布、GM MCP Server 与 HTTP/WS API
├── skills/            # 5 套可版本化推演 SOP（SKILL.md + 版本清单）
├── apps/
│   └── workbench/     # Vite + TS 多图层地图、审签台、受限席位视图与离线档案导出
└── scenarios/         # 数据驱动剧本包（riverbend / coal-steel / three-nations-pilot / europe-1936-pilot / europe-1912-pilot）
```

- **理由**：`packages/core` 的类型契约、命令 Schema、规范 JSON 哈希与错误码可直接被 `packages/runtime`（MCP/HTTP 校验）与 `apps/workbench`（前端审签与报表）零翻译复用，消除双语重复维护；TS 生态对 MCP SDK、SQLite 与 Canvas/WebGL 高帧率多边形渲染原生支持度高。
- **替代方案**：保留 Python 内核 + TS 前端（否决：两套 Schema 同步成本高，且需要跨进程序列化桥接和双运行时环境）；Rust 内核 + TS 前端（否决：首版尚处于政经规则与工作台高频迭代期，Rust 开发摩擦与绑定成本高于单语 TS，若未来全欧多百年跑批有热点再局部抽取 WASM）。

### Decision 2: 双层解耦空间模型与 HOI4 离线地图编译器（`packages/map-importer`）

参考本机既有调研验证的 HOI4 社区欧洲地图规范（如 *Magna Europa: Reforged*：2,986 州、253 战略区、674 补给枢纽、1,921 铁路线的体量级），将空间数据严格分层：

1. **离线编译管线（`packages/map-importer`）**：
   - 读取本地 gitignored 目录的 `provinces.bmp` + `definition.csv`（RGB → `province_id`、陆/海/湖、地形、沿岸标记）、`heightmap.bmp`、`history/states/*.txt`、`map/strategicregions/*.txt`、`map/supply_nodes.txt`、`map/railways.txt`、`map/adjacencies.csv`（保留 `through` 阻塞省与海峡/运河类型）及 `localisation/`；
   - **拓扑保形多边形提取**：按像素共享边提取弧段（Arc-Graph）并对共享弧段统一做 Douglas-Peucker / Visvalingam-Whyatt 简化，从根本上杜绝相邻省份简化后出现裂缝或重叠；
   - **完整性硬校验**：校验所有 `railways.txt` 路径均为合法陆地且相邻、无未定义颜色块、无悬空省份引用、`adjacencies.csv` 的 `through` 省有效；失败即阻断编译。
   - 产出不可变只读 `MapSubstrate`（拓扑索引 JSON + 紧凑定量化坐标多边形块 + 包围盒空间索引元数据）。
2. **时代剧本叠层（`ScenarioOverlay`）与三层映射**：
   - `ScenarioOverlay` 独立于 `MapSubstrate`，按时代（如 1912 / 1936）声明：
     - `province_controls`: `Record<ProvinceId, { owner_id, controller_id, market_zone_id, stat_region_id }>`
     - `stat_regions`: 历史统计区及 `evidence_level: "verified" | "estimated" | "stylized"` 与来源说明；
     - `transport_link_bindings`: 每条跨区经济 `TransportLink` 绑定的底层 `railway_ids` / `province_chain` / `through_province_ids` 及所需通行权 `mandate_id`。
   - **战时联动规则**：
     - 经济期界前计算省份实控归属：省内 `FundAsset` 与 `Pop` 的 `market_zone_id` 跟随该省当前 `controller_id` 对应的实控市场区（若占领方尚未在该战区建区，按规则并入其最近连通实控市场区或临时占领市场区）；
     - `TransportLink` 生效前实时检查绑定链路上全部关键省 `controller_id` 连续通行许可与 `through` 阻塞省状态，任一断裂或 `Mandate` 失效即令本期有效运力归零，已在途批次置为 `stranded` 并锁定货权。
3. **测试夹具**：仓库内置一套零版权负担的合成微缩 HOI4 格式夹具（如 24 省、6 州、2 战略区、4 市场区、含海峡 `through` 省与跨国铁路），支撑所有离线 CI 测试。

- **替代方案**：手工绘制简化欧洲多边形（否决：工作量大且缺乏现成铁路/补给枢纽与真实行政州拓扑）；把所有几千个省全部建成独立 `MarketZone`（否决：将使出清复杂度飙升两个数量级且破坏史料大区口径）。

### Decision 3: `packages/core` 移植与两轮复审 8 项边界/前置问题根治方案

在将 `general-multi-industry-model` 移植为 TypeScript `packages/core` 时，除严格保持 6 阶段结算、11 项守恒（误差 `< 1e-9`）与河湾/法比双基准一致外，直接内置以下 8 项修复：

| 类别 | 缺陷编号 | 根治方案 |
| --- | --- | --- |
| 市场与路由 P0 | **P0-1 1D 出清跳点漏单** | 二分试探前收集当前市场池全部买方的 `max_price` 断点与价格上下界形成分段区间；先在断点集合求供需符号变化点，若供需跨零恰好落在买方 `max_price` 断点上，直接以该断点价成交并对同价边际需求按配给规则分配，杜绝跳过断点丢单。 |
| 市场与路由 P0 | **P0-2 同主体多用途配给覆写** | 将市场池需求意向键从 `buyer_id` 升级为 `(buyer_id, purpose, priority_tier, intent_seq)`，每个子意向独立持有子预算上限与成交回写槽，确保口粮、补种、工业原料按顺位独立分配且换序结果恒定。 |
| 市场与路由 P0 | **P0-3 路由丢即时路径 & 在途丢货权** | Dijkstra 路由表状态键升级为 `(zone_id, ended_with_delay: boolean)`，允许便宜延迟路径与次优全即时路径并存竞争；在途槽从匿名聚合字典升级为具名 `TransitBatch` 列表（固定记录 `batch_id, carrier_id, owner_id, consignee_id, payer_id, good_id, qty, origin_zone, target_zone, eta_tick, status`），彻底杜绝到货误入区内最富组织。 |
| 市场与路由 P0 | **P0-4 域外配额与物流可审计账** | 将 `ExternalMarket.sell_offers` 改造为全季共享剩余配额账（`remaining_season_quota[good_id]`），本地池与各跨区线路统一从中扣减；物流阶段同步产出每区每品的 `committed_local / sellable / exported / arrived / effective_demand / unshipped_reason` 诊断账，并支持显式制度开关（`net_margin` vs `mandated_food_priority`）。 |
| 测量 P1 同步纳入 | **P1 产能与财政口径细分** | 战略产能 4 口径补充区分“现有合同本地可立即开工 / 经授权可即时调拨 / 转产后可达”并遍历同品全部可行配方；SNA 财政与现金流拆分记录“战备留置补贴 / 按验收货款 / 偿旧欠 / 税费 / 产权收入 / 混合所得”，并列当期价与基期不变价实物产量指数。 |
| 工作流前置 | **Pre-1 五要素统一命令门禁** | 定义单一 `CommandGate.validate(world, cmd, context)` 门禁，统一核验 `(operator_seat_id, mandate_id/principal, actor_id, op_type, target_id, active_tick)` 及 `quantity_policy: "strict" | "best_effort"`；所有领域写操作仅能经 `CommandExecutor` 触发。 |
| 工作流前置 | **Pre-2 隔离副本执行** | `simulateTurn` 对 `CanonicalWorldSnapshot` 执行深拷贝反序列化构建全新内存世界实例；执行全程不触碰权威实例，异常直接丢弃副本。 |
| 工作流前置 | **Pre-3 禁止绕过命令总线私改状态** | 取消原型脚本中直接修改 `world` 对象的自由回调钩子；剧本事件（旱灾、封锁、开局修正）必须建模为 `source_type = "scenario_event"` 的标准 `WorldCommand` 入总线并归档。 |
| 工作流前置 | **Pre-4 规范 JSON 快照与显式排序** | 全状态禁用元组键，统一原生 JSON 结构；提供 `canonicalizeJson()`（对象键字典序排列 + 标准化数值格式化）计算 `canonical_state_hash`；征兵来源群体、同顺位资源竞争必须按显式 `priority_order` 或确定性 `id` 字典序遍历，杜绝依赖对象插入顺序。 |

### Decision 4: 三权分账、四步主链与核心 TypeScript 契约

在 `packages/core` 与 `packages/runtime` 之间共享以下核心契约：

```ts
// 1. 三权分账（SeatOperatorBinding / VisibilityScope / Mandate 严格分离）
export interface SeatOperatorBinding {
  seat_id: string;
  operator_type: "human" | "ai_agent" | "caretaker";
  operator_id: string;
  active_session_token: string;
  session_epoch: number;
  bound_at: string;
}

export interface VisibilityScope {
  scope_id: string;
  seat_id: string | null; // null 仅允许用于严格隔离的 spectator/host 视角
  is_omniscient_spectator: boolean;
  owned_actor_ids: string[];
  intel_channels: Array<{
    channel_id: string;
    target_scope: string;
    delay_turns: number;
    noise_model: "exact" | "bounded_band" | "qualitative";
  }>;
  allowed_query_views: string[];
}

// 2. 结构化四要素条件意图与决策单
export interface ConditionalClause {
  trigger_basis: "known_intel" | "formal_response" | "objective_event";
  condition_target: string;
  eval_point: "on_freeze" | "pre_stage1" | "post_stage4";
  default_if_unresolved: string;
}

export interface DecisionSubmission {
  submission_id: string;
  branch: string;
  turn: number;
  base_node_hash: string;
  seat_id: string;
  submission_status: "submitted" | "abstained" | "offline_default";
  items: Array<{
    item_id: string;
    raw_order: string;
    mode_hint?: "strict" | "best_effort";
    conditional?: ConditionalClause;
  }>;
  rationale?: string;
}

// 3. 三层分离：AdjudicationRuling + 统一有序 WorldCommand + CommandReceipt
export interface AdjudicationRuling {
  ruling_id: string;
  source_type: "seat_item" | "scenario_event" | "gm_override";
  source_ref: string;
  outcome: "approved" | "approved_capped" | "rejected_unauthorized" | "deferred" | "political_friction";
  authority_basis: string;
  evidence: string;
  condition_resolution?: { evaluated_at: string; evidence_ref: string; chosen_branch: string };
  friction_effect?: string;
  rng_record?: { rule_version: string; seed: string; roll_result: string };
  command_ids: string[];
}

export interface WorldCommand {
  cmd_id: string;
  source_ruling_id: string;
  apply_phase: "pre_stage1" | "stage4_logistics" | "post_stage6";
  op_type: string;
  authority_claim: {
    seat_id: string | null;
    actor_id: string;
    mandate_id: string | null;
    target_id: string;
  };
  quantity_policy: "strict" | "best_effort";
  payload: Record<string, unknown>;
}

export interface TurnCommitBundle {
  bundle_id: string;
  branch: string;
  turn: number;
  base_node_hash: string;
  frozen_submission_hashes: string[];
  loaded_skills: string[];
  rules_version: string;
  gm_mode: "human" | "llm" | "hybrid";
  preview_digest: string;
  bundle_digest: string; // sha256(branch + base_node_hash + frozen_submission_hashes + canonical(commands) + rules_version + loaded_skills + preview_digest)
  rulings: AdjudicationRuling[];
  commands: WorldCommand[];
}
```

- **防泄密错误投影器**：`ErrorProjector.project(rawError, visibilityScope)` 将所有面向席位的拒绝、查询与回执错误按权限表映射，凡涉及未授权主体的库存数值、敌方未公开 `ruling_id` 或密令内容，统一剥离为脱敏错误码（如 `ERR_PASSAGE_CONDITION_UNMET`、`ERR_INSUFFICIENT_AUTHORIZATION`）。

### Decision 5: SQLite 不可变时间线、幂等事务、叙事解耦与会话防污染

- **单库事务落盘**：`packages/runtime` 使用 SQLite（WAL 模式，单文件便携存档），核心表包括：
  - `branches(branch_id, head_node_id, head_node_hash, updated_at)`
  - `timeline_nodes(node_id, parent_node_id, branch_id, turn, sim_date, base_node_hash, state_hash, bundle_digest, snapshot_json, external_commands_json, derived_receipts_json, audit_tables_json, created_at)`
  - `briefings(briefing_id, node_id, seat_id, scope_id, payload_json, sent_at)`
  - `submissions(submission_id, branch_id, turn, base_node_hash, seat_id, status, payload_json, content_hash, frozen_at)`
  - `factual_receipts(node_id, audience_id, receipt_json)`
  - `narrative_reports(report_id, node_id, audience_id, report_version, text_markdown, delivery_status, delivered_at)`
  - `seat_operator_bindings` 与 `agent_sessions(session_id, branch_id, seat_id, session_epoch, created_from_node_id, active)`
- **摘要绑定幂等与并发互斥**：
  1. 在 `BEGIN IMMEDIATE` 事务中先查 `timeline_nodes WHERE branch_id = ? AND bundle_digest = ?`；若命中，直接幂等返回既有 `node_id`；
  2. 否则执行乐观 CAS 校验 `branches.head_node_hash === bundle.base_node_hash` 且验证 `bundle.preview_digest` 与最新隔离试跑缓存（或现场复验结果）匹配；不匹配直接抛 `409 Conflict` 互斥拒收；
  3. 同一事务内写入 `timeline_nodes`、`factual_receipts`、更新 `branches.head_node_id/hash` 并 `COMMIT`。
- **事实回执先于叙事润色**：`commitTurn` 事务提交完成后，方触发独立的 `renderNarrativeReports(node_id)` 任务读取已落盘的 `factual_receipts` 润色大事纪与私密战报；模型离线或推送失败时，节点已稳妥落盘且前端/MCP 可直接下发 `factual_receipts`，重试推送仅读取 `narrative_reports` 同一版本，零二次结算风险。
- **撤回（Undo）与分叉（Fork）防污染**：
  - `undoTurn(branch_id)` 将 `branches.head_node_id` 回退至 `parent_node_id`，对原节点生成作废公告记录，并立即递增受影响席位的 `session_epoch`、标记旧 `agent_sessions.active = 0`；
  - `forkBranch(from_node_id, new_branch_id)` 创建新分支并初始化全新 `agent_sessions`，所有历史上下文检索强制绑定 `ancestor_chain(branch_id, head_node_id)`，从存储查询层杜绝跨分支泄漏未来或作废信息。
- **三类离线口径保障**：
  - **重开**：直接反序列化 `timeline_nodes.snapshot_json`；
  - **确定性重放**：从根/期初 `snapshot_json` 逐节点仅重演 `external_commands_json`（绝不注入 `derived_receipts_json`），将产物 `canonicalStateHash` 与 `timeline_nodes.state_hash` 及 `audit_tables_json` 逐项比对；
  - **原文归档**：离线直读 `submissions`、`commit_bundles`、`factual_receipts` 与 `narrative_reports`。

### Decision 6: 双服务入口、模块化 `skills/` 与 `apps/workbench` 工作台

- **GM MCP Server + HTTP/WS API**：同一 `RuntimeService` 实例同时挂载两套薄传输适配器：
  - **GM MCP Server**（stdio / Streamable HTTP）：暴露主持工具（`get_frozen_submissions`, `query_world_slice`, `simulate_turn`, `commit_turn`, `render_reports`, `undo_turn`, `fork_branch`）以及带 `seat_token` 鉴权的席位工具（`seat_get_briefing`, `seat_query_scoped`, `seat_submit_decision`）；
  - **本地 HTTP/WS API**：供 `apps/workbench` 实时订阅收单进度、加载地图矢量块、预览试跑差异、审签提交与导出分国离线档案包（ZIP/JSON+Markdown）。
- **`skills/` 目录设计**：包含 `gm-turn-adjudication`、`gm-economy-audit`、`gm-military-operations`、`gm-politics-diplomacy`、`decision-seat-play` 5 个版本化 Skill 目录，每个 Skill 带有语义版本号并写入 `TurnCommitBundle.loaded_skills`。
- **测试轮主持**：Codex 按同一套 GM Skill 裁定游戏内申请、条件分支与冲突顺位，完成试跑后发布，并以 `gm_mode = llm` 归档。测试覆盖席位换绑、旧会话失效和继承受限历史。
- **`apps/workbench` 多边形渲染**：加载只读 `MapSubstrate` 简化多边形与空间索引，使用 Canvas2D/WebGL2 分层渲染（底图轮廓 → 法定归属/战时实控/市场区价热力着色 → 铁路与断轨高亮 → 兵牌与在途标记），支持 60fps 缩放平移与点击省/州/市场区/铁路查账。

## Risks / Trade-offs

- **[Risk] HOI4 省份多边形简化产生相邻裂缝或小岛/飞地丢失** → **Mitigation**: 采用基于共享拓扑弧段（Arc-Graph）的保形简化而非单多边形独立简化，并在编译阶段对所有陆地省与海省校验非空几何与面积阈值，确保任何省在地图上均可点选。
- **[Risk] 社区 Mod 原始地图资产许可边界风险** → **Mitigation**: `.gitignore` 严格忽略本地原始导入目录（如 `local_maps/`），仓库只存通用导入器代码与零版权合成测试夹具；文档明示公开分发前需完成独立许可审查或换源。
- **[Risk] 浮点计算在不同 JS 引擎/平台或对象遍历顺序下产生重放哈希漂移** → **Mitigation**: 所有数值比较使用统一容差常量，规范化序列化对 `-0` 归一化并固定字段字典序，所有竞争/遍历显式按 `id` 或配置优先级排序，并在 CI 中执行两次全流程重放与离线重启哈希逐字节比对。
- **[Risk] AI GM 或 AI 席位在试跑受阻时试图规避门禁、编造底数或串用分叉记忆** → **Mitigation**: 硬内核把持全部五要素门禁与 11 项守恒断言，错误投影剥离席外敏感信息，撤回/分叉强制轮换 `session_epoch` 与新会话并限制历史查询仅返回当前分支祖先链。
- **[Risk] 从 Phase 0 到 Phase 3 战线过长导致首桌迟迟不可玩** → **Mitigation**: 严格遵守“先跑通 Phase 2 两轮四席三国 T4 交班闭环，再进入 Phase 3 欧洲局部试点（1936/1912 局部选区），最后拓宽全欧”的分期闸门，避免未验通闭环就陷入海量史料录入。

## Migration Plan

1. **只读保留 Python 原型作为 Phase 1 黄金对标**：迁移 `packages/core` 期间不删除 `prototype/` 及其 8 份基线 CSV 与 18 项测试，用其作为 TS 硬内核对标与行为回归参考，待 Phase 1 全部通过并新增 8 项 P0/前置探针后再将 TS `packages/core` 设为唯一权威内核。
2. **分四期递进实施（详见 `tasks.md`）**：
   - **Phase 0**：TS Monorepo 骨架 + `packages/map-importer` + 合成夹具与本地欧洲地图实测导入 + `apps/workbench` 基础多边形地图浏览。
   - **Phase 1**：`packages/core` 完整移植（含 4 项 `clearing` P0 修复 + 4 项工作流前置约束 + 规范 JSON 快照与确定性重放）。
   - **Phase 2**：`packages/runtime`（SQLite 时间线、三权分账、`simulateTurn/commitTurn`、GM MCP + HTTP/WS）+ 5 套 `skills/` + 审签台 MVP + 三项并列端到端验收闸门。
   - **Phase 3**：基于同一 `MapSubstrate` 落地首个欧洲历史时段局部试点剧本（1936 / 1912 切换演示）+ 基础军事编制/行军/占领实控切 `MarketZone` 与断轨联动 + 完整开桌闭环。
