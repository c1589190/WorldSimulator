# WorldSimulator 模拟内算法与数值校准问题记录

> 来源：2026-12-08 `dynamic-market-v2` 37 席位两季度实跑（`.local/pilot-1936-live-v2`）结果审计与 39 份子 Agent OOC 反馈（110 条记录：`7 blocker / 47 major / 51 minor / 5 suggestion`）+ 引擎源码定位。
>
> **状态总览（2026-12-08 已全部修复并验收）**：5 大类问题均已在核心引擎、运行时投影、剧本校准与 GM/Agent 接口层修复完毕；`npm run typecheck` 通过、`npm test` **160/160** 通过、`npm run build -w @worldsim/workbench` 通过、`npm run scenario:default:verify` 重放校验通过，12 个月基线回归 `node scenarios/default/baseline-12m.mjs` **全 16 国异常数由 15 降为 0**，`max_conservation_err = 3.5762786865234375e-7`（严格守恒）。

---

## 1. 省份 / 市场区综合民众满意率（`public_satisfaction`）与社会动荡（`unrest`）未与经济数据挂钩 [核心] — **已解决**

### 修复前实跑现象与根因
- 多国出现 `37%–71%` 的高失业率、财政赤字或工业消费波动，但 `avg_l1_satisfaction` 与分市场区满意度几乎恒为 `1.0`、`unrest` 恒为 `0`。
- [packages/core/src/reproduction.ts](file:///home/cna/WorldSimulator/packages/core/src/reproduction.ts) `consumeAndSave` 丢弃了 L2/L3 消费满足率；[scenarios/default/economy.mjs](file:///home/cna/WorldSimulator/scenarios/default/economy.mjs) `l1_per_capita` 仅含 `grain`，导致只要不断粮满意率即锁死 `1.0`。

### 已落地修复与验证
1. **核心层指标解耦与综合满意率建模**（[domain.ts](file:///home/cna/WorldSimulator/packages/core/src/domain.ts)、[reproduction.ts](file:///home/cna/WorldSimulator/packages/core/src/reproduction.ts)）：
   - 保留 `l1_satisfaction` 作为物理口粮生存底线（向后兼容 `fixed-v1` 与既有饥荒/人口机制），新增价值加权 `l2_satisfaction`、多因子 `public_satisfaction`（综合 L1 生存乘数、L2 消费覆盖率 `0.30`、本地就业得分 `0.30`、真实购买力与通胀/通缩缓冲 `0.25`、银行停兑/配给/违约金融稳定 `0.15`，并做跨月 EMA 平滑）与 `satisfaction_drivers`。
   - `dynamic-market-v2`（`economy_month !== undefined`）下，`public_satisfaction < 0.72` 累积 `pop.unrest`，`< 0.55` 拖累 `labor_efficiency_mod`。
2. **分区/国家聚合与运行时投影**（[state-economy.ts](file:///home/cna/WorldSimulator/packages/core/src/state-economy.ts)、[contracts.ts](file:///home/cna/WorldSimulator/packages/runtime/src/contracts.ts)、[economy-projection.ts](file:///home/cna/WorldSimulator/packages/runtime/src/economy-projection.ts)、[population.ts](file:///home/cna/WorldSimulator/packages/runtime/src/population.ts)、[service.ts](file:///home/cna/WorldSimulator/packages/runtime/src/service.ts)、[pilot-runner.mjs](file:///home/cna/WorldSimulator/scenarios/default/pilot-runner.mjs)）：
   - 在 `CountryFiscalSnapshot`、运行时 `EconomyIndicators` / `EconomyMarket` / `PopulationRow` / `ActivityPublicOverview.macro` 及 pilot 战报汇总输出 `avg_public_satisfaction`、`avg_l2_satisfaction`、`avg_unrest` 与 `zone_satisfaction`（含 `primary_drag` 归因）。
- **回归结果**：12 个月基线中全 16 国 L1 保持 `1.0`，同时 `public_satisfaction.m12` 合理分化在 `0.6098`（ES）至 `0.8283`（SE），`l2_satisfaction.m12` 分化在 `0.0704–0.9130`，`max_pop_unrest_m12` 响应经济压力（`0.0322–0.6002`）。

---

## 2. 开局分层劳动力错配与通缩崩塌校准失衡 — **已解决**

### 修复前实跑现象与根因
- 修复前 `baseline-12m.mjs` 存在 **15 项异常**：12 国出现 `high_unemployment`（`37%–65%`），`HU` 出现 `extreme_price_index`（`0.2498`），工业制成品/粗钢出现严重通缩。
- 根因包括：业主层 `owners` 被计入失业率分母；开局非历史产能/劳动配额与本地 `farmers / workers / service` 可用劳动力未对齐；`dynamic-market-v2` 国家层面 `jobRatio < 1` 时续约工资无粘性跌落至纯 `l1` 保留工资悬崖，以及自营农业成本为 `0` 导致 `0.7^12` 指数跌价与 `funded_shortfall` 下 `5%` 低产锁定。

### 已落地修复与验证
1. **统计口径与机制修复**（[state-economy.ts](file:///home/cna/WorldSimulator/packages/core/src/state-economy.ts)、[production.ts](file:///home/cna/WorldSimulator/packages/core/src/production.ts)、[dynamic-capital.ts](file:///home/cna/WorldSimulator/packages/core/src/dynamic-capital.ts)、[rounds.ts](file:///home/cna/WorldSimulator/packages/core/src/rounds.ts)）：
   - `finalizeFiscalSnapshots` 排除 `participation_rate === 0` 的 `owners`；[economy.mjs](file:///home/cna/WorldSimulator/scenarios/default/economy.mjs) 设 `owners.participation_rate = 0`。
   - 对存在活跃 `state_economy` 的主权经济体：在 `renewalWage` 实现 `jobRatio < 1` 的连续向下工资粘性；在 `reservationWage` 引入封顶 L2 消费权重与有效劳动参与修正；在 `plannedRequests` 避免自营农户持粮自用自我裁员；在 `runUnifiedMarkets` 为自营农户 `pop` 提供 `0.55 * liveParityPrice` 保底要价（同时保持无 `state_economy` 的 `economy-crises` 契约完全不变）；在 `dynamic-capital.ts` 将 `zone.funded_shortfall` 纳入 `planned_scale` 回升依据。
2. **全剧本量纲重校准**（[calibration.mjs](file:///home/cna/WorldSimulator/scenarios/default/calibration.mjs)、[economy.mjs](file:///home/cna/WorldSimulator/scenarios/default/economy.mjs)、[baseline.json](file:///home/cna/WorldSimulator/scenarios/default/baseline.json)）：
   - 统一商品基准价、投入配方、住户初期现金、按区域就业率标定的劳动系数及净附加值工资，重生成并校验通过 `baseline.json`（历史煤炭/生铁/粗钢/小麦/原油年产不变）。
- **回归结果**：12 个月基线 **异常数由 15 降为 0**（M12 失业率：LU `4.99%`、SE `8.89%`、DE `9.57%`、FR `15.52%`、GB `23.12%`、US `26.60%`；M12 物价指数全数稳定在 `0.4220–1.4060` 正常区间）。

---

## 3. 持续财政赤字下主权债务（`sovereign_debt`）恒为 `0` — **已解决**

### 修复前实跑现象与根因
- 修复前 16 国 `sovereign_debt_m12` 全部为 `0`：开局未设置存量 `sovereign_bonds`，国库现金过高，且国债仅在现金彻底归零后才触发发行。

### 已落地修复与验证
- [state-economy.ts](file:///home/cna/WorldSimulator/packages/core/src/state-economy.ts)：新增 `StandingBudget.target_cash_buffer_months`（默认按 2.0 个月规划财政支出作为现金安全垫），当国库可支配现金低于该安全缓冲时即触发 `issueSovereignBonds` 按缺口发行主权债券。
- [economy.mjs](file:///home/cna/WorldSimulator/scenarios/default/economy.mjs)：将初始国库现金回调至 `total * 0.015`，按国别债务比（`OPENING_DEBT_RATIO` `0.25–0.90`）初始化期初存量国债 `BOND-<CC>-0001/0002`（60% 由商业银行持有并计入等额 `capital_equity`、40% 由首都资产户持有），并配齐 `target_cash_buffer_months: 2.0` 与 `debt_ceiling = treasuryOpening * 6.0`。
- **回归结果**：12 个月基线中全 16 国均保持正常非零主权债务规模与守恒镜像（例如 GB `129,081.11`、DE `1,375,187.85`、FR `8,080,154.95`、US `1,240,689.76`），`max_conservation_err = 3.5762786865234375e-7 < 1e-5`。

---

## 4. `SetTariff` 从价关税及政府首脑核心经济命令/转译缺口 — **已解决**

### 已落地修复与验证
1. **核心与物流/清算层**（[domain.ts](file:///home/cna/WorldSimulator/packages/core/src/domain.ts)、[monetary.ts](file:///home/cna/WorldSimulator/packages/core/src/monetary.ts)、[logistics.ts](file:///home/cna/WorldSimulator/packages/core/src/logistics.ts)、[settlement.ts](file:///home/cna/WorldSimulator/packages/core/src/settlement.ts)、[validate.ts](file:///home/cna/WorldSimulator/packages/core/src/validate.ts)、[commands.ts](file:///home/cna/WorldSimulator/packages/core/src/commands.ts)）：
   - `SetTariff` 扩展可选 `ad_valorem_rate`（`0..2`）与分商品 `goods` 映射，纯从价命令自动清零旧 `unit_tariff` 并补全 `customs_org_id`；`shippingPayments` 与 `SeasonLogistics` 路径成本计算均支持按商品实时计征从价+从量关税并实时入账进口国海关国库；[scenario.mjs](file:///home/cna/WorldSimulator/scenarios/default/scenario.mjs) 为所有国际通道默认绑定进口国 `customs_org_id`。
   - 新增核心命令 `SetTaxRates`（`set_tax_rates`）与 `UpdateBudgetLine`（`update_budget_line`，支持 `monthly_cap: 0` 停用科目），并在 [economy.mjs](file:///home/cna/WorldSimulator/scenarios/default/economy.mjs) 为各国国库授予对应执行授权委托。
2. **GM 转译与“维持现状”审批**（[gm-translator.ts](file:///home/cna/WorldSimulator/packages/decision-agent/src/gm-translator.ts)）：
   - 新增 `SetTaxRates`、`UpdateBudgetLine` 与从价/分商品 `SetTariff`（含百分比字符串与确定性 `%` 正则匹配）的 Prompt 契约、规范化与校验。
   - 明确支持“维持现状 / 暂不调整 / 否决”类合法决策以 `mapped: true, outcome: "approved", command_ids: []` 审批入账，不再误记为 `unmapped_orders`。

---

## 5. 结算回执时间口径、量纲说明、关税方向提示与 `deferred` 反馈体验 — **已解决**

### 已落地修复与验证
- [service.ts](file:///home/cna/WorldSimulator/packages/runtime/src/service.ts) 与 [decision-agents.ts](file:///home/cna/WorldSimulator/packages/decision-agent/src/decision-agents.ts)：在 `units_meta` 明确标注 `policy_rate_basis`、`satisfaction_scale: "0..1"`、`fx_direction: "USD_per_local"`，并在 `scope_guide.tariff_mandates` 显式解析与标注 `FROM->TO` 的进口关税方向及从价用法。
- [pilot-runner.mjs](file:///home/cna/WorldSimulator/scenarios/default/pilot-runner.mjs)：在 `post_turn` OOC 上下文同步提供 `order_sim_date` 与 `settled_sim_date`，并在财政汇总与非席位快照输出综合满意度与分省情况。
- [gm-translator.ts](file:///home/cna/WorldSimulator/packages/decision-agent/src/gm-translator.ts)：`deferred` 裁定将具体未映射/拒因内联写入 `authority_basis`。
- **单测与验收**：新增 [satisfaction-and-fiscal.test.mjs](file:///home/cna/WorldSimulator/packages/core/test/satisfaction-and-fiscal.test.mjs) 与 [gm-commands.test.mjs](file:///home/cna/WorldSimulator/packages/decision-agent/test/gm-commands.test.mjs)，全仓 `npm test` **160/160** 全部通过。
