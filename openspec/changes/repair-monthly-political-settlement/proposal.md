# Proposal

## Why

首轮的次月指令会被推迟，后月事件却能触发前月付款。常设预算和显式付款各自计算额度。默认开局按两种节奏都在第 32 个月因同一银行账差中止，单看一年基线找不到这些偏差。政治出资接入前需要先核实生效时点和真实履行。

## What Changes

- 统一简报、冻结输入、主持转译、命令审查和月度结算的日期。为独立剧本事件保留时点与执行证据。
- 将地方拨款的自动和手动实付登记在同一生效授权下，绩效读取相同凭据。
- 央行购债按自然季扣减，国债按发行国库的负债合计。银行现金和权益分别保留数值尾差。
- 为旧档重放保留原算法。用空命令连续核对至 1941 年 6 月，并保留错误输入反例。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `workflow/gm-skill-adjudication` 约束独立事件证据与经济月份。
- `governance/multilevel-legislatures` 统一地方项目授权余额和履行凭据。
- `economy/economic-unit-ledgers` 明确跨回合购债、债务与银行记账口径。

## Impact

涉及内核、运行时、自动主持、默认试局与经济危机对照脚本。新回合保存核算版本，未提交的旧试算需重算。既有投票函数、模型接入、默认开局数据及守恒容差保持原样。政治支持与动员另见 [C0 提案](../connect-political-support-to-settlement/proposal.md)。
