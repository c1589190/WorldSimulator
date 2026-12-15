## MODIFIED Requirements

### Requirement: 一站式地图拓扑与引用完整性自动审计

GM MCP SHALL 提供只读审计工具 `gm_audit_map_topology`，自动检测并分类汇报内部与边境未归属空洞（`enclosed_holes`）、市场区非连通分量（`disconnected_zones`）、被切分或部分遗漏的州（`split_states`）、锯齿状单格突刺（`border_protrusions`）、非连续或端点失配的通道绑定（`link_path_integrity`）及实体锚点失配（`entity_anchor_integrity`），并附带可直接复用的修复操作建议。`split_states` MUST 作为警告记录。明确无人控制的地块仍在剧本内，不能当作覆盖遗漏自动填补。

#### Scenario: 审计 default 基线中的德国市场区接缝问题

- **GIVEN** 当前分支包含 `default` 基线中的德国领土与市场区数据
- **WHEN** 主持 Agent 调用 `gm_audit_map_topology` 并限定 `country_ids: ["DE"]`
- **THEN** 工具返回分类缺陷清单（涵盖德国内部空洞、被拆分的州、`DE-SOUTH` 孤立飞地与单格突刺以及非连续通道），并给出结构化 `suggested_ops` 供后续草稿引用

#### Scenario: 途经区域可查通道缺陷

- **WHEN** GM 按国家或市场区过滤通道完整性审计
- **THEN** 端点及绑定覆盖范围内的实控主体和市场区 MUST 均可命中对应缺陷结果

### Requirement: 无副作用安全预览与数据守恒校验

GM MCP SHALL 提供 `gm_preview_map_change` 工具，在不修改持久状态的前提下解析全部语义选择器，对目标快照执行试算，并返回省份变更差异摘要、受影响的节点/账户/单位/部队/通道列表、变更前后拓扑缺陷对比（已消除与新引入）、受影响通道变更前后的通行状态及阻断原因、跨区库存转移明细、阻塞错误与内容寻址审批摘要（`digest`）。

#### Scenario: 预览发现待取消归属的省份仍锚定生产节点或部队

- **WHEN** GM 试图从剧本删除仍有实体引用的地块，未迁移实体
- **THEN** 返回不可提交、涉事主体和修复建议，原世界不变。将地块标为无人控制不属于删除地块

#### Scenario: 原地变更实控

- **WHEN** 设有企业和仓库的地块变为无主或更换控制人，地点、货权与经济节点仍有效
- **THEN** 展示受影响主体、首府所辖汇总资料、运输约束以及待定事项。不得要求为实控变化虚构资产迁移

#### Scenario: 预览通过并展示拓扑改善效果

- **GIVEN** 某草稿批量填补了德国空洞并修正了锯齿突刺且未破坏任何实体引用与守恒条件
- **WHEN** 主持 Agent 调用 `gm_preview_map_change`
- **THEN** 预览返回 `committable: true`、内容寻址 `digest`、变更省份统计与前后缺陷计数对比（新引入阻塞缺陷为 0）

#### Scenario: 跨国改划时显式迁移节点并重绑通道

- **WHEN** GM 明确迁移经济节点并调整其运输端点
- **THEN** 草稿 MUST 显式迁移受影响的节点并重绑连续的货运线路，任一引用失配 MUST 阻止提交
- **AND** 通过审签的变更 MUST 保留通道额定容量和已迁移节点的库存，重新打开存档后重放与导出一致

### Requirement: 摘要绑定原子提交、重放安全与审计留痕

GM MCP SHALL 提供 `gm_commit_map_change` 工具，要求传入 `draft_id`、`version` 与预览返回的 `digest`。提交 MUST 在单一数据库事务中复核分支基点未漂移、执行全量期初与守恒校验、写入带时刻的不可变变更与 `map_changes` 审计记录，并纳入 `verify_replay`、`read_chronicle` 与 `undo_turn` 治理闭环。已确认的地图修改 MUST 将跨区库存转移记录纳入差异摘要与事实回执，并将拓扑增量与补丁一起归档。独立节点 MUST 携带可独立还原有效拓扑的资料，覆盖新增归属陆地省和路径所需的陆地、海域省及双向邻接。

#### Scenario: 并发修改导致基点过时时拒绝旧摘要

- **GIVEN** Agent 基于旧分支头节点取得了预览 `digest`
- **WHEN** 分支头已被其他提交推进，Agent 再携带旧 `digest` 调用 `gm_commit_map_change`
- **THEN** 提交返回 `ERR_STALE_DRAFT`，不写入新节点，并保留草稿以便重新预览后提交

#### Scenario: 重复提交同一摘要具备幂等性并可通过重放校验

- **GIVEN** 某地图草稿已使用有效 `digest` 成功提交
- **WHEN** Agent 再次以相同 `draft_id`、`version` 与 `digest` 重试提交，并随后运行 `verify_replay`
- **THEN** 重试幂等返回原已提交结果而不重复落盘，`verify_replay` 使用审计表记录的确定性补丁精确重放并通过全部哈希与账表校验

#### Scenario: 航线改道后的回合、分叉与撤回

- **GIVEN** 草稿航线经过基表缺失的海域省与由第三国实控的陆地省
- **WHEN** 主持预览并提交改道，然后从提交前节点分叉或撤回该地图节点
- **THEN** 预览列出通行状态变化与阻断原因；提交后的回合及重放可识别该海域省；分叉或撤回后的有效拓扑由各自可达历史决定

### Requirement: 在主持工作区核对地图图像

主持 MCP SHALL 允许在挂载底图后查询分支头或其祖先节点的 PNG 图像、范围、图例及节点摘要。操作者可以按实际控制、经济区、统计区或底图州着色。历史时点可按事件顺序回查，宣称仅能指定立场另查。完整叠层图像 MUST 限于主持。

#### Scenario: 回看实控变化

- **WHEN** 主持在同一底图上按旧节点和当前节点分别取图
- **THEN** 图片绑定所请求的各自节点。无法挂载匹配底图、旧节点不在当前分支或查看者无权时拒绝请求
