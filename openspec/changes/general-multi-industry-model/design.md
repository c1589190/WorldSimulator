# Design

## Context

本项目当前处于 WorldSimulator 底层世界模型的规则与数据架构设计阶段，尚未选定最终生产开发语言。重构动机与统一范围见 [proposal.md](./proposal.md)；历史调研与两条核心公理见 [WorldSimulator-探索记录.md](../../../docs/archive/exploration-notes.md) 与 [WorldSimulator-分配与变迁.md](../../../docs/archive/distribution-and-transition-draft.md)。

本设计遵循**“设计统一（三大支柱一次打通接口与守恒口径）、进度分期（M1 → M2 → M3 谨慎渐进落地）”**原则，用同一套语言无关的严格存量-流量一致（SFC）内核，完整承载：（1）通用多行业经济、市场池、信贷池、社会再生产与权力契约底座；（2）战略储备、部件到总装多级制造与长周期离散建造项目；（3）三桶守恒人口、四级技能人力与受约束的教育/军训流水线。

## Goals / Non-Goals

**Goals:**
- 建立正交解耦的统一实体 Schema，消除行业专属字段、硬编码生产方式枚举与脱离总账的平行魔法池（如架空人力池、虚拟买卖单印钞）。
- 通过“跨区网络流 + 三轮序贯 1D 价格搜索 + 权力分层池”在零逐笔交易前提下还原真实的阶级购买力分化、饥荒排挤、限价特供与物流/通行权阻断。
- 通过池化信贷主体（`CreditPool`）与三类强制违约清算阀门，理顺流动性循环、传统高利贷兼并、现代银行信用创造与破产核销。
- 统一支持双层商品谱、国家隔离战略储备、原料→部件→总装多级制造、带改造期与效率爬坡的 `SwitchRecipe` 民转军、长周期离散大型资本品建造 `Project` 及四口径产能/瓶颈统计。
- 建立单一数据源的三桶人口与四级技能分配守恒模型，将学校、工厂学徒与陆海空军校建模为受校舍、师资、耗材与阶级准入约束的生产活动。
- 明确无循环依赖的单期六阶段闭环时序与五项全局守恒不变量，为后续 Python 试算原型与二次架构审查提供无歧义契约。

**Non-Goals:**
- 本阶段不涉及最终生产语言选型、桌面/Web UI 实现或持久化存储引擎。
- 本阶段不做高精度多边形 GIS 地图、微观单户（Individual Household）日级仿真、详细海陆空战术战斗推演以及政党选举/意识形态传播引擎（仅提供 `Node`、`TransportLink`、`Mandate`、`MilitaryForce`、`Project` 与 `StateOps` 接口）。
- 本阶段不构建多维联立一般均衡（CGE）求解器或高频逐笔双边订单簿撮合系统。

## Decisions

### 1. 统一正交领域实体模型（Core Domain Schema）

废除旧原型将混杂字段塞入 `结算单位` 的宽表结构，划分为 **空间、资源工艺、主体与人口、生产与项目、治理契约、原子变迁** 六组正交实体：

```text
[Spatial Layer]
  Node (region/urban-rural) <---- TransportLink (phys_cap, cost, tariff, delay, transit_buckets)
        |                                  ^
        +---> MarketZone (currency, prices,| (governed by Mandate)
                          price_caps, trade_access)

[Resource & Tech Layer]
  Commodity (id, kind: flow/service, tier: L1/L2/L3/industrial/strategic,
             trade_access: public/restricted/non_market)
  FundAsset (id, type, node_id, owner_id, operator_id, capacity, spec_rating,
             reserve_or_depreciation, compatible_recipes[], bound_project_id)
  Recipe (id, flow_inputs, fund_reqs, labor_reqs_by_tier[T0..T3], flow_outputs,
          conversion_ticks, conversion_cost, base_eff, eff_ramp_per_tick)

[Actor, Balance Sheet & Conserved Manpower Layer]
  Actor (global_id, node_id, cash, flow_inventory, isolated_reserves, deposits, loans)
    |-- Pop (residence_node, urban_rural,
    |        youth, working_age_by_tier[T0..T3], elderly_disabled,
    |        participation_rate, l1_deficit, derived_class, derived_stratum)
    |-- Organization (firm / estate / state / grain_bureau / union; governed via Mandate)
    |-- CreditPool (reserve_ratio, base_rate, capital_equity, collateral_policy)
    +-- ExternalMarket (explicit world-boundary stock/cash ledger)

[Production, Projects, Education & Forces Layer]
  ProductionUnit (id, node_id, operator_id, line_state: ACTIVE/CONVERTING,
                  active_recipe_id, line_efficiency, bound_funds[], labor_bindings[])
  Project (id, owner_id, slipway_fund_id, target_fund_spec, required_progress,
           accumulated_progress, invested_materials_record, status)
  SchoolReservoir (inst_unit_id, pop_id, source_tier, target_tier, grad_tick, headcount)
                  ^-- strict sub-index of Pop's in_training working_age or youth
  MilitaryForce   (force_id, owner_org_id, branch, pop_id, skill_tier, headcount, equipment_stock)
                  ^-- strict sub-index of Pop's mobilized_military working_age

[Governance & Transition Layer]
  Mandate (id, principal_id, agent_id, target_ref, actions[], kpi, fee_rule, priority, active)
  Claim (id, unit_id/null, payer_id, payee_id, rule_type, timing: prepaid/post_sale/in_kind,
         asset, priority, arrears, resolution_rule)
  StateOp (op_id, effective_tick, actor_id, mandate_id, op_type, payload)
```

**关键取舍与替代方案：**
- **为什么选择聚合 `Pop`（按节点 × 城乡 × 资产占有/生计特征分组，支持 `SplitPop` / `MergePop`）而非单个家户实例？**
  - 单户建模在大区多行业规模下校准与计算开销过大，且难以对接只到大区/省级的历史普查资料；聚合 `Pop` 配合显式分裂/合并指令既保持轻量化，又可在需要时单拆特定子群（如两户联租佃户）。
- **为什么现金、库存与债务归口到 `Actor` 而非 `ProductionUnit`？**
  - `ProductionUnit` 随经营权变动可能停产或撤销；归口 `Actor` 后，单位解体不会造成债务悬空，扩营与军购预算也自然受主体真实资产约束。

### 2. 纯交易量市场出清：跨区网络流 + 三轮序贯 1D 价格搜索 + 权力分层池

1. **跨区网络流（全局多跳最小费用流 Multi-Hop Min-Cost Flow）**：
   - 在全图有效通道（$C_{u \to v} = C^{\text{phys}}_{u \to v} \cdot \mathbb{I}(\text{Mandate 放行}) > 0$）上通过最短路（Dijkstra，边权 `unit_freight_cost + unit_tariff`）求解任意源区到目的区的最低物流成本多跳路径。
   - 多商品争用共享运力时，全局按**行政顺位优先、同顺位按单位运力净利差 $(P_{\text{dst}} - P_{\text{src}} - \sum \tau) / \text{unit\_load}$ 降序**分配运力，并受目的区购买力、审慎单户贸易融资上限（如 $\le 18\%$ 信贷池权益）与边际价差阻尼约束，沿途各段自动向承运方与海关分账；开放商品零供给且有有效买方需求时，市场池上调本地参考价向全图广播缺货信号。
   - 当路径触及运输延迟 $\Delta t > 0$ 的跨国关键通道时，货量进入该通道在途槽 `in_transit[link, g, t + Δt]`，到期且通道仍放行时汇入下段网络继续流转。
2. **三轮序贯出清、防超支切分与企业保本最高愿付价**：
   - 在每个 `MarketZone` 内按确定性三轮顺序进入市场池：
     - **Round A（L1 生存必需品）**：所有 `Pop` 优先动用真实可用现金竞购粮食、基础取暖燃料等生存必需品。
     - **Round B（生产下期补库原料、关键部件与受限军购）**：生产单位按工艺短板补库下期所需原料/部件，并为每种原料按当前产成品售价扣除其他投入与工资后反推**边际保本最高愿付价 `max_price`**（杜绝高价抢料亏损倒挂）；对国营直供且无私营卖方的受限军品池禁止空池刷价。
     - **Round C（L2 常规改善品 & L3 奢侈消费品）**：各 `Pop` 仅使用 Round A 结算后真实留存的剩余现金参与 L2/L3 市场。
   - **同轮内多商品防透支规则**：若某买方在同一轮内需购多种商品，按上期参考价 $P_{g,t-1}$ 与配方/需求权重预先将其当前真实余额切分为专属子预算 $B_{j,g}$（强制 $\sum_g B_{j,g} \le \text{Cash}_j$）；该轮各商品出清后，全部未成交残留子预算立即退回主现金账户再进入下一轮。
3. **单商品当期 1D 二分价格搜索与权力分层池**：
   - **自由市场池**：每个买方暴露受专属子预算约束的单调递减需求函数 $D_j(P) = \min\big(d^{\text{need}}_{j,g},\ B_{j,g} / P\big)$（可选最高愿付价 $p^{\max}_{j,g}$）。在 $[P_{\min}, P_{\max}]$ 上对总需求 $D_g(P) = \sum_j D_j(P)$ 执行 10~14 步二分搜索求得出清价 $P^*_g$，并以 $Q_g = \min(S_g, D_g(P^*_g))$ 精确落账，使高购买力阶层拿满所需、低购买力阶层在价格上涨时被自然挤出。
   - **限价/特供市场池**：当有效 `Mandate` 施加限价 $P \le P_{\text{cap}}$ 且 $D_g(P_{\text{cap}}) > S_g$ 时，按显式顺位桶 $k = 0, 1, 2, \dots$ 逐层出清：
     $$\beta^{(k)} = \min\Big(1,\ \max\big(0,\ S_g - \sum_{m < k} D^{(m)}_g\big) / D^{(k)}_g\Big)$$
     仅边际层内按比例均摊，高层 100% 满足，低层为 0。

**替代方案评估：**
- *维多利亚 3 虚拟买卖单差价法*：在 $S \ne D$ 时凭空创生/毁灭货币且无真实库存，违背 SFC 原则，否决。
- *高频逐笔订单簿*：复杂度 $O(N^2)$ 且与大区聚合人口粒度不匹配，否决。

### 3. 池化信贷（`CreditPool`）、三种发薪体制兼容与三出口债务清算

1. **信贷池复式记账恒等、同业传染与两类金融体制**：
   - 每个 `CreditPool` 恒满足：$\text{Cash} + \text{InterbankDepositsHeld} + \sum L_i \equiv \sum D_j + \text{Equity}$。
   - **存款付息以放贷利差定支（Profit-Bounded）**：银行仅从当期实收贷款利息净收益中按比例向存款人派息，低放贷期绝不掏自有资本金倒贴闲置存款；同时对无抵押消费救济贷与单户贸易融资设置审慎授信上限，并支持盈利行业通过 `InvestCapacity` 借入中长期投资贷形成 $S \to I$ 闭环。
   - **同业存款双边入账**：一家银行在另一家银行持有同业存款时，收息同步记增资产与 `Equity`，若对方击穿资本金触发存款减记，则同步冲减己方 `Equity` 并递归检查同业传染。
   - **传统高利贷钱庄**：`reserve_ratio = 1.0`，实币放贷不创造货币，高利率且绑定 `FundAsset`（如耕地）抵押。
   - **现代部分准备金银行**：`0 < reserve_ratio < 1.0`，放贷受 `Cash / reserve_ratio` 与资本充足率约束，放贷同时记增借款方存款货币，全系统净金融资产严格为 0。
2. **无缝兼容三种工资支付制度（无时间错配死锁）**：
   - **体制 A（营运周转贷预付）**：Stage 1 企业向 `CreditPool` 借入单期周转贷并预付工资 → 工人当期 Stage 4 即持现金买粮 → Stage 5 企业用售货回款优先偿还周转贷本息。
   - **体制 B（无信贷现金预付制）**：Stage 1 仅凭期初自有现金发薪，现金不足时按可负担工时上限直接缩减本期开工规模。
   - **体制 C（无信贷延期回款付薪制）**：经工人代表或契约同意，Stage 1 登记 `post_sale` 延迟工资条款照常开工 → Stage 5 用售货回款按顺位支付工资，不足部分记为欠薪或触发财政担保接盘。
3. **三类强制违约出口（消灭僵尸债）**：
   - 逾期超过阈值的贷款或 `Claim` 欠账强制触发其一：（1）**抵押品扣押**（划转耕地/设施产权冲债，驱动高利贷兼并与欠租收地）；（2）**债务重组/财政担保接盘**（风险转移至担保主体账面）；（3）**破产清算与坏账核销**（变卖残余资产后死账归零，同步冲减债权人或 `CreditPool.Equity`；若击穿资本金则按规则向存款人或救助方传导损失，全程守恒）。

### 4. 战略储备、部件到总装多级制造、长周期离散项目与四口径产能统计

1. **双层商品谱与国家隔离储备**：
   - 以 6~12 种基础/复合商品（粮、煤、铁、钢、化工、机械、L2 日用品、L3 奢侈品）托底全社会 SFC 闭环，按剧本决策需求在数据表挂载 `步兵装备`、`航空发动机`、`战斗机`、`造船进度` 等战略品。
   - 国家储备粮不造新商品，而是标准 `grain` 存放在国家粮食储备机构的 `isolated_reserves` 字段中，默认隔离于市场池供给，凭 `Mandate` 入库、耗损或开仓放粮汇入市场池。
2. **多级“原料 → 部件 → 总装”与期初库存防环机制**：
   - 所有生产单位在 Stage 2 严格**消耗期初自有库存开工**，在 Stage 4 从市场池或定向通道**采购下期原料/部件补库**。
   - 该约定自然为每一级供应链引入确定性的 1 期物理交付延迟，彻底消除“煤炼钢 → 钢造矿机 → 矿机挖煤”的同周期环形拓扑死循环。
3. **`SwitchRecipe` 民转军状态机与效率爬坡**：
   - `ProductionUnit.line_state` 在 `ACTIVE(recipe_id, line_efficiency)` 与 `CONVERTING(from, to, remaining_ticks)` 之间显式流转：切入改造期立即扣除改造成本且停产，改造期归零后按 `base_eff` 复产，每连续运行 1 期按 `eff_ramp_per_tick` 递增至 `1.0`。
4. **长周期离散建造项目（`Project`）**：
   - 船坞等建造单位消耗钢材、机械部件与 `T1/T2` 技工，产出不可跨期囤积的当期建造进度服务 Flow（如标准造船吨位），在 Stage 3 直接灌入绑定于指定规格船台（`Slipway Fund`）的在建 `Project.accumulated_progress`。
   - 进度达标后在 Stage 6 触发 `CompleteProject` 释放船台并铸造全新 `FundAsset`（如 1 艘战列舰）；中途永久取消触发 `CancelProject` 释放船台、按回收率退还残余原料并将不可回收部分记为显式报废损耗。
5. **四口径产能与瓶颈统计（只读诊断视图）**：
   对社会体 $R$ 内目标产品 $g$ 提供 4 项精确定义指标：
   - **实际产出**：$\sum_{u \in R,\ \text{out}(u)=g} q^{\text{actual}}_{u,g}$
   - **装机产能**：$\sum_{u \in R,\ \text{active}(u)\to g} \text{FundCap}(u) \cdot \text{yield}(u) \cdot \text{line\_eff}(u)$
   - **瓶颈归因**：对各未满产单位取 Leontief 紧约束集合 $\arg\min\{\text{FundCap}, \text{FlowCap}_i, \text{LaborCap}_s, \text{FinanceCap}\}$ 并按缺口量加权汇总
   - **真实动员上限**：$\min\big(\sum_{f \in R,\ f \text{兼容} g}\text{Cap}(f\to g),\ \text{UpstreamFlowMax}(R,g),\ \text{AvailableSkillLaborMax}(R,g)\big)$

### 5. 单一数据源的守恒人力、四级技能与教育/军训流水线

1. **严防重复计数的人口与技能单数据源公式**：
   - 所有活人永远在且仅在 `Pop` 内计数一次：
     $$\text{Pop.total\_pop} \equiv \text{youth} + \sum_{s \in \{T0..T3\}} W_{p,s} + \text{elderly\_disabled}$$
   - 在每期每个 `Pop` 的每个技能层 $s$ 内，适龄人口四去向严格互斥：
     $$W^{\text{active\_labor}}_{p,s} + W^{\text{in\_training}}_{p,s} + W^{\text{mobilized\_military}}_{p,s} + W^{\text{idle\_domestic}}_{p,s} \equiv W_{p,s}$$
   - `SchoolReservoir`（在读蓄水池）与 `MilitaryForce`（武装部队明细）仅仅是对 $W^{\text{in\_training}}$、$W^{\text{mobilized\_military}}$（或在校 `youth`）的明细索引，绝不独立复制人口。
   - 阵亡 $d$ 人同时从部队明细与对应 $W_{p,s}$ 扣减并记入 `explicit_deaths`；重伤致残 $r$ 人从部队明细与 $W_{p,s}$ 扣减并等量转入 `elderly_disabled`（可附带国家抚恤 `Claim`）；复员人员回流 `idle_domestic`。
2. **四级通用技能（`T0–T3`）与教育培养闭环**：
   - 技能晋升链路：`youth`（无基础教育成熟）→ `T0`；`youth`（完成初等教育）或 `T0`（扫盲/技校/工厂学徒）→ `T1`；`T1`（高教/工学院）→ `T2`；`T2`（研究型高教/科研机构）→ `T3`。
   - 高技能可向下兼容低技能岗位；关键产业可配置**保留职业豁免 `Mandate`** 防止征兵误抽核心技工与师资。
   - 学校、工厂学徒（占用老技工部分工时带教）与陆海空军校/训练营全部复用 `ProductionUnit` 的 `Fund + 师资/教官 Labor + 教材/燃油/装备损耗 Flow` 约束：缺师资、缺航油或家庭无力负担私立学费与脱产 L1 口粮时，培养产出自动受阻或归零。

### 6. 无循环依赖单期六阶段闭环、五项全局守恒与分期实施架构

```text
+-----------------------------------------------------------------------------+
|  Soft Policies / Scripted Actions / Future LLM Agent Seats                  |
|  (Production & Labor Plans, Credit Requests, Reserve Releases, StateOps)    |
+--------------------------------------+--------------------------------------+
                                       | Validated Actions & StateOps
                                       v
+-----------------------------------------------------------------------------+
|  Deterministic SFC Kernel (Single Period Tick t -> t+1)                     |
|                                                                             |
|  Stage 1: Manpower/Labor Allocation (Military/Training/Reserved/Industry),  |
|           Working Capital Loans & Prepaid Wage Settlement                   |
|  Stage 2: Production Execution from Opening Inventory                       |
|           (Base Economy, Parts/Assembly, Shipyard Progress, Schools/Camps)  |
|  Stage 3: Non-Market Physical Allocations                                   |
|           (In-Kind Rent/Tax, Strategic Reserve In/Out, Direct Arms,         |
|            Pouring Shipbuilding Progress into Active Projects)              |
|  Stage 4: Spatial Network Flow (TransportLink + Mandate + In-Transit) &     |
|           3-Round Lexicographic MarketZone Clearing                         |
|           (Round A: L1 -> Round B: Next-Tick Restock & Restricted Arms ->   |
|            Round C: L2/L3; 1D Price Search OR Mandate-Tiered Rationing)     |
|  Stage 5: Post-Sale Financial Settlement (Repay Working Capital Loans,      |
|           Post-Sale Deferred Wages/Rent/Dividends), L1/L2/L3 Consumption    |
|           & Reproduction Feedback, Surplus Savings -> CreditPool            |
|  Stage 6: Default Resolution (Seizure/Bailout/Write-off), Atomic StateOps   |
|           (SwitchRecipe/CompleteProject/SplitPop/Conscription), Cohort &    |
|           Age-Bucket Rollover, Dynamic Class Derivation,                    |
|           5 Global Conservation Assertions & SAM Audit Snapshot             |
+-----------------------------------------------------------------------------+
```

**每期自动校验的 5 项全局不变量（任一偏离 `> 1e-6` 即阻断报错）：**
1. **Flow 实物守恒**：期初总库存（含在途流量槽、隔离战略储备与外部市场）+ 本期总产出 − 本期生产/军训耗用 − 本期家庭消费 − 显式储存/取消报废损耗 = 期末总库存（不可囤积的建造服务进度与在建项目进账核平）。
2. **货币与净金融资产守恒（SFC）**：全系统基础货币净变动 = 显式央行发行；所有主体（含 `CreditPool`、`ExternalMarket`）的 `金融债权总和 − 金融债务总和 = 0`。
3. **Fund 资产守恒**：各节点期初 Fund 总量 + 本期投资/项目完工新建 − 本期折旧/耗竭/拆解 = 期末 Fund 总量（产权/使用权转移仅改归属不改总量）。
4. **人口与技能守恒**：全系统期初总人口 + 显式出生/外部迁入 − 显式自然/饥荒/战亡/外部迁出 = 期末总人口；每个 `Pop` 三年龄桶之和、四技能层之和与适龄四去向之和均严格恒等。
5. **在建项目进度守恒**：本期期初在建总进度 + 本期灌入建造服务量 − 本期完工结转量 − 本期取消核销量 = 期末在建总进度。

**设计一体、进度分三期（M1 → M2 → M3）落地策略：**
- **M1（核心经济与社会底座）**：先实现基础 Schema、Fund–Flow–Recipe、市场池与跨区网络流、信贷池与三出口清算、主体再生产与动态阶级、权力契约、原子变迁与六阶段内核，通过**河湾农业多期演化 + 法比煤钢最小产业链**双基准验收。期间已预留 `isolated_reserves`、`line_state`、`working_age_by_tier` 与 `Project` 接口字段，避免后续破坏性重构。
- **M2（战略储备、部件总装与长周期资本建造）**：在 M1 稳定内核上激活双层商品谱、储备粮隔离与释放、`SwitchRecipe` 改造爬坡、多级部件总装、`Project` 离散造舰、受限军品渠道与四口径产能统计，并通过**战略制造与造舰传导基准**验收。
- **M3（守恒人力与教育军训）**：在 M2 稳定版本上激活三桶年龄更替、四级技能约束、保留职业豁免、教育/学徒/军校在读蓄水池、阶级准入壁垒与战损伤残抚恤，并通过**全系统征兵—教育—军工供应链压力测试基准**验收。

## Risks / Trade-offs

- **[Risk] 跨期套利流与多级供应链 1 期延迟可能放大牛鞭效应或价格震荡** → **Mitigation**: 区内采用当期 1D 精确二分出清即时吸收冲击，跨区套利设置边际价差收敛上限与平滑阻尼，生产端按“目标安全库存 − 当前库存”平滑补库，并在 M1/M2 多期基准中专门检验冲击后收敛性。
- **[Risk] 三轮序贯市场出清中，同轮多商品预切分子预算可能在极端涨价时出现局部次优分配** → **Mitigation**: 同轮未成交子预算立即退回主账户供后续轮次或下期使用，且核心生存品与关键工业品分属不同轮次，用极低复杂度换取 100% 确定性与零透支保证。
- **[Risk] 部分失地（非 100% 收地）或小规模群体技能晋升时可能出现小数人口切分失真** → **Mitigation**: 内部运算保留高精度浮点或统一最小人口刻度，规定 `SplitPop` 在部分失地时按人均最低独立经营面积阈值切分子群体，彻底消除旧原型中“非全收即留空”的盲区。
- **[Risk] 银行资本金击穿触发连锁挤兑或高利贷利率过高可能导致小剧本过早崩溃** → **Mitigation**: 将准备金率、资本充足率、逾期宽限期、抵押折价率与财政救助开关做成显式剧本参数，在基准中分别覆盖平稳运行与违约清算情景。
- **[Risk] 同时规划三大支柱可能导致实施阶段范围蔓延** → **Mitigation**: 在 `tasks.md` 中严格用 M1 / M2 / M3 三道独立验收闸门隔离进度，前一里程碑的单元测试与基准守恒未 100% 通过前不得进入下一里程碑。

## Open Questions

- 人口长期自然出生率与 L1 饥荒死亡/外迁系数的具体非线性函数形态，留待 M3 基准校准阶段通过敏感性实验标定，不影响当前 Schema 与守恒公式。
- 多货币体系下汇率从“剧本固定汇率”演进为“国际收支浮动汇率”的机制，留待外交与国际金融专题扩展，当前以 `MarketZone` 显式汇率参数保证跨币种折算守恒。
- 陆海空实战战斗损毁公式（如何将弹药消耗、装备损耗与人员伤亡映射回每期战损输入）留待后续军事作战专题定义，本模型已通过 `MilitaryForce` 的战亡/伤残/装备消耗接口完整承接其经济与人口后果。
