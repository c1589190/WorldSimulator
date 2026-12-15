# Proposal

## Why

现有双国试局要在开局预写参战方和结局，还把交战、割地、支付绑在同一案件上。GM 需要随时记录各自独立的事实，按需请决策人更新决定，即使两次存档之间的变化互相抵消也能还原经过。

## What Changes

- **BREAKING** 完全废弃双国案件、专用原单、主持文件和旧案执行路径。采用已有政府、主体间关系、单场事件和实际分录。多方签署复用同一文件。
- **BREAKING** 取消实际地图上的唯一法定归属。按地块实控和省州首府查询，允许无主。宣称归各方行政档案。分割份额由 GM 决定。
- 直接沿用政府和大区代表机制，允许国家灭亡。大区只表达国内地方利益，可单独安排决策人。
- **BREAKING** GM 按剧本时刻选择节点。事项发生、月度核算及要求更新决策可以各自独立。保存有序事件和当时实际结果，独立节点只带续推所需资料。

## Capabilities

### New Capabilities

无需新模块。

### Modified Capabilities

- `military/conflict-settlement` 移除全部专项要求，单场事实归时间线。
- `governance/diplomatic-agreements` 分开主体关系、协议依据与履约。
- `spatial/dual-layer-europe-map` 分开控制、首府、宣称与经济划分。
- `runtime/timeline-commit-and-workbench` 支持任意节点时刻及节点内事件顺序。
- `workflow/default-multi-agent-pilot` 按需更新地方和中央决策。
- `workflow/gm-map-mcp` 预览实际影响，按节点和事件时点回查。
- `workflow/workbench-design-system` 区分实控、无主和按主体查询的宣称。

## Impact

涉及 core、runtime、decision-agent、工作台、剧本生成与方案 A。沿用现有 SQLite、经济账、审签、重放和单节点导出。旧案存档不提供执行兼容，不删除本地历史材料。具体取舍见[设计](design.md)和[数据粒度表](../../../docs/architecture/world-facts-and-events.md)。
