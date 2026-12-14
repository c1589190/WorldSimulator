## Why

现有地图修改依赖已初始化的世界和有效主持凭证，方案 A 的默认入口选用既有开局或独立节点。新 GM 应能从纯地理底图构建世界、审查并发布，沿用同一运行器推演。

## What Changes

- 方案 A 新增独立的建局阶段，提供仅主持可用的工具发现、底图查询与成图。
- 按版本批量录入、检查、预览、撤销、保存与复用资料。区别已知、估计、未知及模板假设。
- 发布时编译现有内核快照并核验动态政府席位。新回合沿用正常方案 A，凭证和模型连接留在本地。
- 用两套不同数据做独立 GM 验收，并复核已开局地图编辑功能。

## Capabilities

### New Capabilities
- `workflow/scenario-authoring` 通过主持 MCP 创建和交付可推演剧本。

### Modified Capabilities
- `workflow/default-multi-agent-pilot` 从主持审签的新剧本直接启动及续跑。

## Impact

涉及 runtime 的主持 MCP、地理与世界组装，方案 A 入口、GM 使用说明、测试与验收资料。保留默认剧本、当前存档格式及原有地图编辑工作流。
