# economy/socio-economic-satisfaction Specification

## Purpose

使具备国家财政—市场制度层（`state_economy`）的世界在消费满意、社会稳定与劳动效率之间形成真实宏观经济因果反馈，并为决策席提供可校验的从价关税、分税种税率、常态预算上限与主权债缓冲控制手段。

## Requirements

### Requirement: 物理基础消费与价值加权民生满意度分离反馈

在启用 `state_economy` 的国家中，系统 MUST 分别核算反映物理必需口粮的 `l1_satisfaction` 与反映宽泛生活消费篮子的 `l2_satisfaction`，结合价格冲击与就业状况计算季度复合 `public_satisfaction`、`zone_satisfaction` 与 `unrest`，并以 `labor_efficiency_mod` 回流生产阶段；非劳动所有者阶层 MUST 排除出失业率分母。

#### Scenario: 经济恶化压低综合满意度并分地区归因主要拖累

- **WHEN** 某市场区连续数月出现物价飙升或非必需篮子满足率下跌
- **THEN** 系统 MUST 保持 `l1_satisfaction` 与 `l2_satisfaction` 口径独立、下调该区 `public_satisfaction`、按拖累来源标注 `primary_drag` 并抬升社会 `unrest`

### Requirement: 政府从价关税、税率与预算行标准命令

`CommandGate` 与 GM 转译链路 MUST 支持 `SetTariff`（含百分比与从价税率 `ad_valorem_rate` 及 `goods` 商品字典，写入时清零遗留从量关税并自动绑定关税组织）、`SetTaxRates`、`UpdateBudgetLine`（`monthly_cap: 0` 停用对应预算行）以及主权债 `target_cash_buffer_months` 自动发债补充国库现金缓冲。

#### Scenario: 将从量关税切换为从价关税并停用一项预算开支

- **WHEN** 决策席提交从价关税调整与预算停用意图并通过 GM 裁决进入 `simulateTurn`
- **THEN** 内核 MUST 在目标通道启用从价关税同时清零遗留 `unit_tariff`、按零上限停用指定预算行并在期末保持 11 项守恒误差闭合

### Requirement: 临时预算期限和实际支出
对可唯一定位的既有科目，动态月度结算 MUST 支持按指定正整数月数临时更新上限。首月计入期限，最后一个适用月结算后立即恢复。主持和程序 MUST 保留原单期限，不得将明确限定日期的临时上限转成常设额度。授权财务视图的执行汇总 MUST 分列当月上限、直接支付、采购实付及待恢复条款。

#### Scenario: 提高救济上限没有提高人均标准
- **GIVEN** 三月原上限及人均标准对应的总额均为 2400
- **WHEN** 有权者仅将三月上限提高至 3600 且充分供资
- **THEN** 住户仍按核定人均标准领取 2400，四月开局上限恢复为 2400

#### Scenario: 有效期跨越独立节点
- **WHEN** 两个月的临时上限经过首月后导出，另一操作者在空库导入并继续结算
- **THEN** 两库均在第二月结算后恢复原额度，节点不再保存已结束的恢复条款

#### Scenario: 只有采购预留
- **GIVEN** 新公共工程必须指定与国库不同的本国有效承包方
- **WHEN** 已核准工程预留材料费但出现流标或部分成交
- **THEN** 新规则只按现金实付和实际成交的采购支出核计通道容量增量，旧档使用归档的原规则
