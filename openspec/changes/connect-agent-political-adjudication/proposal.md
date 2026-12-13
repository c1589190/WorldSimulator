# Proposal

## Why

方案 A 中的政治动议可以传到收件箱，正式办理仍需 GM 另开事项。苏联离线复核还发现，转译器把需要办理的条款答成“批准但无命令”时，提交包可通过校验，下一回合却查不到办理记录。详见[第五节工作流复核](../../../docs/reviews/soviet-purge-historical-test-2026-12-12.md#L96)。

## What Changes

- 在方案 A 增加可选的 GM 政治审签流程，沿用现有活动与正式决策两个阶段。GM 在开局指定参与者和代管范围，按事项把政治动议送入已有议事、任免或答复程序，保留异议和延期依据。
- 对于明确要求执行、立案、调查或补报的原单，要求存在可核查的办理记录或明确的拒绝、暂缓决定。单独记录“维持现状”。保留旧档原始裁定，新增检查适用于新规则版本。
- 让 DM 和 GM 使用各阶段实际需要的规程并记录版本与摘要。让 GM 在提交前看到冻结原单、各方意见、执行差异和未结事项。修改后重算，发布后依授权投递，恢复运行时从未完成事项接续。
- 用两回合任免争议验证交接。采用可控的合成案例，保留旧剧本、现有自动化对照路径与离线重放。干部供给、组织绩效和历史剧本数据另列在[总开发计划](../../../docs/reviews/agent-workflow-and-institutional-capacity-plan.md)。

## Capabilities

### New Capabilities

沿用既有能力路径。

### Modified Capabilities

- `workflow/default-multi-agent-pilot` 增加主持选席、两阶段政治办理、基点重整与中断接续。
- `workflow/gm-skill-adjudication` 增加可验证的办理结果、实际规程记录以及试算后的主持审签。

## Impact

涉及 `packages/decision-agent`、`packages/runtime`、`scenarios/default`、`apps/workbench`、`skills/` 及相关测试。沿用现有政府变更与政治授权规则。主持工作台和 MCP 共用同一审阅与提交服务。新记录在对局数据库中持久保存。无需变更现有经济公式，无需新增外部服务。
