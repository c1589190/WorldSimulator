# 模型席的现行入口

该规范保留原试局证据。新轮的模型上下文由实际投递、已开放任务及独立记忆组成，分支祖先文本不得自动载入。 [决策人运行规范](../../../2026-12-09-separate-decision-agents-and-gm-delivery/specs/decision/agent-runtime/spec.md) · [GM 审发规范](../../../2026-12-09-separate-decision-agents-and-gm-delivery/specs/workflow/gm-controlled-delivery/spec.md)

## ADDED Requirements

### Requirement: 独立席位接入模型

运行入口 MUST 为每个席位分别读取授权简报和历史回执，独立调用指定的模型，并按当前分支、基点和期次提交格式通过校验的决策单。

#### Scenario: 五席在同一收单期分别交单

- **WHEN** 五席持有有效的独立凭证且同一轮开放
- **THEN** 模型请求只携带对应席位资料，五份提交分别绑定该轮锚点和各自席位，主持可以冻结并审阅。

### Requirement: 决策来源和恢复

系统 SHALL 归档模型标识与提交摘要。单席失败时 MUST 保持其余席位和权威世界状态的数据一致性。

#### Scenario: 同轮原样重跑

- **WHEN** 运行入口重跑已经完成提交的席位
- **THEN** 该席保留原单和原摘要，尚未提交且仍在收单的席位可以继续执行。

### Requirement: Agent 操作通过 MCP

主持 Agent 和模型决策席 MUST 通过各自鉴权的 MCP 工具读取和变更对局。运行时负责存档和持久化。席位驱动通过独立的模型接口取得意图。

#### Scenario: 用 MCP 完成一轮决策

- **WHEN** 主持在已启动的剧本中创建分支并开轮
- **THEN** 主持通过 MCP 换绑、冻结、裁定、试跑、发布和复核，决策席通过 MCP 领取简报并提交原单。
