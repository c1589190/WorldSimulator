# Proposal

## Why

[两轮合成任免](../../../docs/reviews/political-adjudication-acceptance-2026-12-12.md)已经能改变下回合的合法决策人。[计票对照](../../../docs/reviews/1936-political-foundations.md)却显示，只改一项竞选分值就能翻转结果，尚无法从政治主张追到具体支持者的可用资源、实际支出和受众。

## What Changes

- 在方案 A 已有的两阶段决策和审签流程内，按主体和议题记录支持、异议、撤回、依据与复查条件。区分 GM 的判断、DM 的承诺以及实际履行。
- 让政治出资与消费、投资共用原账户，逐笔校验支配权、可用余额、预留、实付和释放。保留未履行原因，允许跨期接续。
- 按实际组织能力和送达证据核算动员。新增可选的模拟选举规则，只将有依据的群体影响传给计票。保留原版重放和历史票据。
- 通过同一开局的撤回、未送达和已送达分支检验后果。另用非选举事项验证支持不自动授予任免权。复用既有审签、实发通知与重放。

## Capabilities

### New Capabilities

- `governance/political-support` 按议题维护支持关系、履行事实、组织动员和后续复查。

### Modified Capabilities

- `economy/economic-unit-ledgers` 将政治承诺的预留与兑付纳入同一份可用余额。
- `governance/elections` 增加以实际传播记录为依据的模拟选举输入及版本化复核。

## Impact

对应[总计划](../../../docs/reviews/agent-workflow-and-institutional-capacity-plan.md)的 C0。涉及内核账簿、政治与选举、运行时审签、决策席输入、主持工作台、方案 A 验收和相关规程。沿用已有的职权、提交和回放约束。默认开局保持原样。大区选席、跨年账差、干部供给与正式历史校准分别验收，详见[开发修正计划](../../../docs/reviews/political-state-development-plan.md)。
