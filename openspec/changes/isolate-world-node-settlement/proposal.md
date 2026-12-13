# Proposal

## Why

政府授权草稿会拒绝内核要求的出资条款，期中财政法案又会覆盖尚未结算的前月预算。试算和归档重复存储整份快照。需要先修正这三个问题，再迁移其余节点依赖。

## What Changes

- 接通政治出资条款和正式政府程序。
- 用节点自带的待生效财政规则保持月序，拒绝倒签。
- 将临时试算与不可变审签凭据分离，发布结果复用唯一快照。

## Capabilities

### Modified Capabilities

- `governance/government-establishment` 明确出资条款和月度生效。
- `runtime/timeline-commit-and-workbench` 约束归档与恢复。

## Impact

涉及内核、运行时、方案 A 和回归试验。后续批次见独立节点开发计划。
