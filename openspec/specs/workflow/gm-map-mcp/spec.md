# workflow/gm-map-mcp Specification

## Purpose

为 GM MCP 提供面向 Agent 易用性设计的一站式地图空间观测、拓扑审计、声明式草稿编辑、安全预览、原子提交与基线导出工具套组，在确保数据守恒、可审计与可重放的前提下统一治理市场区、领土归属与通道绑定。

## Requirements

### Requirement: 面向 Agent 的低上下文空间观测与寻路工具

GM MCP SHALL 提供聚合摘要（`gm_map_summary`）、按条件分页检索（`gm_query_map_region`）与拓扑寻路（`gm_find_map_path`）三类只读工具。只读返回 MUST 默认以聚合统计、有限分页和结构化元数据呈现，避免向 Agent 倾倒数万条原始省份几何数据。

#### Scenario: Agent 低开销获取全图国家与市场区概览

- **WHEN** 主持 Agent 调用 `gm_map_summary` 查看当前分支地图覆盖情况
- **THEN** 返回各国与各市场区的省份数、连通分量数、关联节点/单位/部队数、通道数与拓扑缺陷计数，不包含全量原始省份坐标或全表明细

#### Scenario: Agent 按范围检索德国边境未归属空洞省份

- **WHEN** 主持 Agent 调用 `gm_query_map_region` 并指定 `country_id: "DE"` 与 `unassigned_near_hops: 1` 及分页上限
- **THEN** 返回德国相邻未归属陆地省份的编号、地名、所属州、邻接归属分布与分页游标，且单页条目数严格受限

#### Scenario: Agent 计算两市场区之间的连续陆路/铁路省份链

- **WHEN** 主持 Agent 调用 `gm_find_map_path` 指定起止市场区或省份并开启铁路优先
- **THEN** 返回连续邻接的 `province_chain`、命中的 `railway_ids` 及沿途实控国摘要；若无连通路径则返回明确不可达原因

### Requirement: 一站式地图拓扑与引用完整性自动审计

GM MCP SHALL 提供只读审计工具 `gm_audit_map_topology`，自动检测并分类汇报内部与边境未归属空洞（`enclosed_holes`）、市场区非连通分量（`disconnected_zones`）、被切分或部分遗漏的州（`split_states`）、锯齿状单格突刺（`border_protrusions`）、非连续或端点失配的通道绑定（`link_path_integrity`）及实体锚点失配（`entity_anchor_integrity`），并附带可直接复用的修复操作建议。`split_states` MUST 作为警告记录。

#### Scenario: 审计 default 基线中的德国市场区接缝问题

- **GIVEN** 当前分支包含 `default` 基线中的德国领土与市场区数据
- **WHEN** 主持 Agent 调用 `gm_audit_map_topology` 并限定 `country_ids: ["DE"]`
- **THEN** 工具返回分类缺陷清单（涵盖德国内部空洞、被拆分的州、`DE-SOUTH` 孤立飞地与单格突刺以及非连续通道），并给出结构化 `suggested_ops` 供后续草稿引用

#### Scenario: 途经区域可查通道缺陷

- **WHEN** GM 按国家或市场区过滤通道完整性审计
- **THEN** 端点及绑定覆盖范围内的法定归属国、实控国和市场区 MUST 均可命中对应缺陷结果

### Requirement: 声明式批量地图编辑草稿与版本管理

GM MCP SHALL 提供草稿生命周期工具（`gm_save_map_draft`、`gm_list_map_drafts`、`gm_get_map_draft`、`gm_cancel_map_draft`），支持在单份草稿中组合多项原子地图操作，并支持语义选择器（按州编号、省份编号、边界框、闭合空洞、连通分量或审计缺陷规则）替代手工穷举省份表，且每份草稿 MUST 携带修订原因（`reason`）与依据（`evidence`）。

#### Scenario: Agent 用单份草稿批量填补德国空洞并统一边界州归属

- **GIVEN** 主持 Agent 已通过 `gm_audit_map_topology` 获取德国空洞与切分州列表
- **WHEN** 主持 Agent 调用 `gm_save_map_draft` 提交包含 `assign_provinces`、`reassign_zone` 与 `bind_transport_link` 的批量操作并填写 `reason` 与 `evidence`
- **THEN** 系统保存带版本号的草稿并返回 `draft_id` 与 `version`，且尚不修改当前分支头快照

#### Scenario: 修订已有地图草稿形成可追溯版本链

- **GIVEN** 分支上已存在第 1 版未提交的地图草稿
- **WHEN** 主持 Agent 携带 `previous: { draft_id, version: 1 }` 再次调用 `gm_save_map_draft`
- **THEN** 系统生成第 2 版草稿并将第 1 版标记为已替代（`superseded`），两版均可按版本检索

### Requirement: 无副作用安全预览与数据守恒校验

GM MCP SHALL 提供 `gm_preview_map_change` 工具，在不修改持久状态的前提下解析全部语义选择器，对目标快照执行试算，并返回省份变更差异摘要、受影响的节点/账户/单位/部队/通道列表、变更前后拓扑缺陷对比（已消除与新引入）、受影响通道变更前后的通行状态及阻断原因、跨区库存转移明细、阻塞错误与内容寻址审批摘要（`digest`）。

#### Scenario: 预览发现待取消归属的省份仍锚定生产节点或部队

- **GIVEN** 某草稿尝试取消归属或跨国划转一个锚定了 `node` 或 `military_force` 的省份，且未声明迁移或重定位操作
- **WHEN** 主持 Agent 调用 `gm_preview_map_change`
- **THEN** 预览返回 `committable: false` 及结构化阻塞错误（含错误码、操作下标、涉事主体/省份编号与修复建议），不修改任何状态

#### Scenario: 预览通过并展示拓扑改善效果

- **GIVEN** 某草稿批量填补了德国空洞并修正了锯齿突刺且未破坏任何实体引用与守恒条件
- **WHEN** 主持 Agent 调用 `gm_preview_map_change`
- **THEN** 预览返回 `committable: true`、内容寻址 `digest`、变更省份统计与前后缺陷计数对比（新引入阻塞缺陷为 0）

#### Scenario: 跨国改划时显式迁移节点并重绑通道

- **WHEN** GM 将一个含经济节点和运输端点的省份划归另一国家
- **THEN** 草稿 MUST 显式迁移受影响的节点并重绑连续的货运线路，任一引用失配 MUST 阻止提交
- **AND** 通过审签的变更 MUST 保留通道额定容量和已迁移节点的库存，重新打开存档后重放与导出一致

### Requirement: 摘要绑定原子提交、重放安全与审计留痕

GM MCP SHALL 提供 `gm_commit_map_change` 工具，要求传入 `draft_id`、`version` 与预览返回的 `digest`。提交 MUST 在单一数据库事务中复核分支基点未漂移、执行全量期初与守恒校验、写入不可变时间线节点与 `map_changes` 审计记录，并纳入 `verify_replay`、`read_chronicle` 与 `undo_turn` 治理闭环。地图修改节点 MUST 将跨区库存转移记录纳入差异摘要与事实回执，并将拓扑增量与补丁一起归档。有效拓扑 MUST 从基表和目标节点祖先链上的归档增量组装，覆盖新增归属陆地省和路径所需的陆地、海域省及双向邻接。

#### Scenario: 并发修改导致基点过时时拒绝旧摘要

- **GIVEN** Agent 基于旧分支头节点取得了预览 `digest`
- **WHEN** 分支头已被其他提交推进，Agent 再携带旧 `digest` 调用 `gm_commit_map_change`
- **THEN** 提交返回 `ERR_STALE_DRAFT`，不写入新节点，并保留草稿以便重新预览后提交

#### Scenario: 重复提交同一摘要具备幂等性并可通过重放校验

- **GIVEN** 某地图草稿已使用有效 `digest` 成功提交
- **WHEN** Agent 再次以相同 `draft_id`、`version` 与 `digest` 重试提交，并随后运行 `verify_replay`
- **THEN** 重试幂等返回原已提交节点而不重复落盘，`verify_replay` 使用审计表记录的确定性补丁精确重放并通过全部哈希与账表校验

#### Scenario: 航线改道后的回合、分叉与撤回

- **GIVEN** 草稿航线经过基表缺失的海域省与由第三国实控的陆地省
- **WHEN** 主持预览并提交改道，然后从提交前节点分叉或撤回该地图节点
- **THEN** 预览列出通行状态变化与阻断原因；提交后的回合及重放可识别该海域省；分叉或撤回后的有效拓扑由各自可达节点决定

### Requirement: 权限隔离与剧本底册确定性导出

所有地图修改与审计草稿工具 MUST 仅限 `host` 角色调用，对 `seat` 与 `spectator` 角色返回 `ERR_SCOPE`。GM MCP SHALL 提供只读导出工具 `gm_export_map_overlay`，允许 `host` 将指定节点的已验证叠层与重算邻接的领土底册以确定性规范 JSON 导出，以支撑剧本基线维护。

#### Scenario: 非主持角色调用地图修改工具被拒绝

- **WHEN** 旁观者或决策席位尝试调用 `gm_save_map_draft`、`gm_commit_map_change` 或 `gm_export_map_overlay`
- **THEN** 运行时拒绝该调用并返回 `ERR_SCOPE`

#### Scenario: 主持导出修正后的德国领土与市场区底册

- **GIVEN** 主持已在分支上提交并通过校验的德国接缝修复节点
- **WHEN** 主持调用 `gm_export_map_overlay` 并指定 `country_ids: ["DE"]` 或全图导出
- **THEN** 返回含 `substrate_id`、`state_hash`、规范排序的 `province_controls` / `territory`（含重算邻接）、`stat_regions` 与 `transport_link_bindings` 的确定性导出结果

### Requirement: 在主持工作区核对地图图像

主持 MCP SHALL 允许在挂载底图后查询分支头或其祖先节点的 PNG 图像、范围、图例及节点摘要。操作者可以按实际控制、法定归属、经济区、统计区或底图州着色。完整叠层图像 MUST 限于主持。

#### Scenario: 回看实控变化

- **WHEN** 主持在同一底图上按旧节点和当前节点分别取图
- **THEN** 图片绑定所请求的各自节点。无法挂载匹配底图、旧节点不在当前分支或查看者无权时拒绝请求
