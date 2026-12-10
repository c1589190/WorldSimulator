# WorldSimulator 产业集合体与动态经济设计批判评审

2026-12-06 · 评审对象为 `add-industry-enterprises` 新设计文档、未完工的 `add-dynamic-market-economy` 提案及现行内核代码（`rounds.ts`、`logistics.ts`、`capital-accumulation.ts`、`commodity-positions.ts`、`portfolio-exchange.ts`、`production.ts`）。本文**只指出根本认知偏差、结构性缺陷与必须整改的坏设计**，供实施方直接照单返工。[产业集合体设计](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/design.md) · [产业集合体规范](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/specs/economy/industry-enterprises/spec.md) · [产业集合体任务](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/tasks.md) · [动态经济设计](../../openspec/changes/archive/2026-12-09-add-dynamic-market-economy/design.md) · [此前修改意见](./dynamic-market-design-revisions.md)

---

## 一、根本思路与设计哲学批判

隔壁反复修改仍无法一次对齐预期，根源不在代码细节，而在**五个底层认知错位**：

### 1. 用“理性计划核算”思维去建“资本主义非均衡系统”
项目要模拟的是**没有外部政治制约就会在三个月内自然爆炸的资本主义市场经济**。但新旧两份设计骨子里仍把经济主体写成“高度理性、克制、信息充分的稳态管理者”：
- 在 [add-industry-enterprises/design.md §3](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/design.md#L42-L44) 中，投资者竟然能透明看到“当地在建的可预见供给”并预先扣除，且回报低时优雅地“持现、延期或取消”；
- 在 [add-dynamic-market-economy/design.md §5](../../openspec/changes/archive/2026-12-09-add-dynamic-market-economy/design.md#L86) 中，浮动汇率仍保留默认温和阻尼 `k = 0.10` 与 `±10%` 限幅；
- 在代码里，所有资本主义本能（策略定价、压薪、扩张、投机、换汇）全被包装成了**默认关闭、需要手动传参开启的外挂 `policies`**，而“温顺均衡”反倒成了系统默认态——**主客彻底倒置**。

### 2. 把“资产阶级真实人口”与“资本投机”人为肢解成三张皮
现实资本主义中，搞实业盲目扩张、搞现货囤积逼空、搞资本外逃炒汇的，是**同一群真实资产阶级人口（住户 `Pop`，如四国档中已有的 `owners`「经营与资产持有住户」）口袋里的同一笔剩余货币资本**。

隔壁的设计把这件事生生切成了互不连通的三块：
- 新设计 [add-industry-enterprises/design.md §3](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/design.md#L40) 只让资产持有户去投**实业建设**，全文对商品投机和外汇投机只字不提；
- 现行 [commodity-positions.ts#L34](../../packages/core/src/commodity-positions.ts#L34) 硬造了一个脱离人口与阶级结构的假组织 `org_kind: "inventory_investor"` 来做商品囤积；
- 现行 [monetary.ts#L176-L186](../../packages/core/src/monetary.ts#L176-L186) 与 [portfolio-exchange.ts#L53](../../packages/core/src/portfolio-exchange.ts#L53) 把外币钱包锁死在 `organization` 上，直接把真实住户 `Pop` 挡在门外。

这种割裂直接杀死了资本主义最关键的宏观动力学——**“实业利润率下降 → 资金脱实向虚 → 同一口袋里的钱撤出建厂、涌入囤粮与外汇外逃”**，也切断了**“压薪与垄断越狠 → 流入资产阶级人口的剩余资本越庞大 → 泡沫与投机越疯狂”**的阶级因果链。

### 3. 全图不到 200 个主体，却强行保留割裂的“本地锁死 + 原料补丁”两段式撮合
目前最大剧本 [major-powers-1936/baseline.json](../../scenarios/major-powers-1936/baseline.json) 全图总共只有 **13 个市场区、8 种商品、182 个主体、105 个生产单位**，计算规模极小。

但在 [rounds.ts#L263-L355](../../packages/core/src/rounds.ts#L263-L355) 中，撮合架构仍被强行劈成残缺的两段：
- 住户消费 **L2/L3（煤、油、工业制成品）** 和 **商品投机买单** 根本进不了跨区物流，被 100% 锁死在本地市场池；
- 即便进了跨区的 **L1 口粮**，也在比价前就被 [rounds.ts#L285-L310](../../packages/core/src/rounds.ts#L285-L310) 按静态本地总量算出的 `covered` 比例强行截流——只要本区账面存量够，哪怕本区卖天价、隔壁区加运费便宜一半，单个经济单位连跨区下单比价的资格都没有；
- 新设计 [add-industry-enterprises/design.md §5](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/design.md#L68) 与第三轮补丁（[logistics.ts#L436-L468](../../packages/core/src/logistics.ts#L436-L468)）仍然只顾着给“瓦隆钢铁跨区买英国煤”这类工业原料补库打补丁，对住户消费品和跨区商贸套利继续视而不见。

### 4. 用“解耦单测思维”回避“耦合危机自爆”
隔壁反复把四类危机拆成四张互不干扰的单商品纸片分别报喜。即使在最新写出的 [add-industry-enterprises/tasks.md §5.3-5.4](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/tasks.md#L31-L32) 中：
- `5.3` 依然写着**“逐类重跑惜售缺粮、工资与需求收缩、杠杆扩张违约及外汇挤兑”**；
- `5.4` 依然只关心**“无外生注入推进十二季”的账本与性能基准**；
- **最核心的“单一耦合世界，关闭一切政治稳压器，3 个月内自发连环引爆 + 同源政治制约对照”再次完全落空。**

### 5. “文档套文档”造成双线烂尾风险
`add-dynamic-market-economy` 的 [tasks.md](../../openspec/changes/archive/2026-12-09-add-dynamic-market-economy/tasks.md) 仍有 19/27 核心主干项未勾选（包括第 1 节账本、第 2 节月度子步调度 `2.0`、第 3 节多币钱包、第 4 节四国整合 `4.3b`），此时又另起一套包含 15 项任务的 `add-industry-enterprises` 变更，且新变更声明“启动依赖动态经济的到货顺序、月度调度与需求反馈”。不合并收敛主线，极易滑向“设计文档越叠越厚、实际代码永远停在孤立切片”。

---

## 二、必须进行的详细调整清单（逐项整改）

以下只列需要彻底改掉或补齐的坏设计，每项给出明确病灶位置、整改要求与不可妥协的验收底线。

### 调整 1：废除假投机专户，改为真实资产阶级住户（`Pop`）统一资本配置器

- **病灶位置**：
  - [add-industry-enterprises/design.md §3](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/design.md#L38-L45)（资产持有户仅管实业建设，无投机配置）
  - [packages/core/src/commodity-positions.ts#L33-L35](../../packages/core/src/commodity-positions.ts#L33-L35)（强制要求 `org_kind === "inventory_investor"` 与独立 `portfolio_inventory` 授权）
  - [packages/core/src/monetary.ts#L176-L186](../../packages/core/src/monetary.ts#L176-L186) & [packages/core/src/portfolio-exchange.ts#L53](../../packages/core/src/portfolio-exchange.ts#L53)（外币子账户仅限 `organization`）
- **必须怎么改**：
  1. **删除 `org_kind: "inventory_investor"` 假主体设计**，废除必须单独签发 `portfolio_inventory` 才允许投机的外挂前提（禁止投机/征收囤积税应作为反向的**显式政治禁令**，而非默认关闭）。
  2. **把资本操作能力直接赋给真实住户 `Pop`**：
     - 将 `foreign_wallets` 字段提升到基类 `ActorAccount`，允许真实 `Pop` 合法持有外币钱包并参与换汇；
     - 为 `Pop` 增加与家庭自用口粮隔离的**商业/投机存货桶 `trading_inventory`**（独立计提真实 `spoilage` 仓储损耗、参与现货挂卖与银行保证金强平，绝不混入家庭 L1 实际消费量统计）；
     - 破产或保证金强平只清算该 `Pop` 的商业存货、外币钱包、股权与贷款债务，人口保留并自然触发阶级状态滑落。
  3. **统一回报率排序器（实业 vs 囤货 vs 炒汇 vs 存款）**：
     - 任何 `Pop`（不写死名称白名单，按状态自然触发：现实中主要由 `owners` 等资产收益组触发，暴富自营户亦可自然入场）在扣完当期自身生活篮子预算后，将其剩余货币资本与可用抵押银行授信投入**同一张预期净回报率排序表**：
       - **实业投资**：可达 `(市场区 × 产业集合体)` 的预期资本回报率 $\widehat{\text{ROC}}_{z,r}$；
       - **商品现货投机**：可达市场商品的外推涨幅 + 市场未满足缺口信号 $-$ 真实损耗率；
       - **外汇投机/避险**：外币预期升值率 + 外储下滑引发的贬值风险溢价；
       - **银行存款**：存款利率 $r_{\text{dep}}$。
     - 实业暴利时资本冲向建厂，实业过剩利润率下滑时同一批资金自动调头涌向囤货与换汇外逃（**真实演化“脱实向虚”**）。

### 调整 2：拆除投资者的“全知在建扣减”，补齐无序扩张盲目性与顺周期抵押加速泵

- **病灶位置**：
  - [add-industry-enterprises/design.md §3](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/design.md#L42-L44)（写死了“扣掉当地在建的可预见供给”与理性持现观望）
  - [packages/core/src/capital-accumulation.ts#L76-L83](../../packages/core/src/capital-accumulation.ts#L76-L83)（银行授信写死静态倍数 `loan_to_cash_flow`，无抵押品顺周期市价重估；仅单厂扩产）
- **必须怎么改**：
  1. **剥离“全知扣除同行在建”的上帝视角**：在无政府强制产能登记/准入牌照的纯市场默认模式下，单个资金方只看到**当期高价、未满足有资订单、自身已建与自身在建**，**不得全额扣除竞争对手尚未完工的在建产能**。只有政治层显式开启“产能规划披露/行业准入审批”制度时，才允许抑制重复建设。
  2. **把留存资本与扩张冲动刚性化**：资本主体默认将绝大部分经营净盈余投入再积累而非消极躺平持现；工艺/批次必须包含**真实固定折旧与维护成本**以及**规模效率/资本有机构成差异**，迫使落后产能在竞争压力下必须跟进扩张或被淘汰。
  3. **把银行授信改成顺周期抵押估值**：废除静态 `valuation_per_unit` 与固定倍率授信；抵押产能估值随近期盈利资本化与重置成本动态重估 $V_t(K)$，让繁荣期资产涨价自动放大银行授信与杠杆（贷款创造存款），危机跌价时抵押估值缩水、叠加坏账冲减银行权益，自动触发全市场抽贷紧缩。
  4. **补齐同行跟风与折价兼并闭环**：必须在自动化测试中验证“上游/成品高价诱发 **2 名以上独立资金方**同步加杠杆抢建 → 建设期拉高建材价与工资形成虚假繁荣 → 集中投产过剩价格跳水 → 高杠杆新批次局部违约、老批次存活 → 折价竞拍并入幸存控制块并直接拉升行业集中度 HHI → 触发寡头提价”。

### 调整 3：废除割裂的两段式撮合，打通全部经济单位的“本地 + 跨区到岸价统一竞价”

- **病灶位置**：
  - [packages/core/src/rounds.ts#L263-L355](../../packages/core/src/rounds.ts#L263-L355)（L2/L3 住户与投机买单彻底禁止跨区；L1 在比价前先按静态 `covered` 强行截流）
  - [packages/core/src/logistics.ts#L436-L468](../../packages/core/src/logistics.ts#L436-L468)（仅给工业补库 `restock_within_ticks` 打了半截补丁）
  - [add-industry-enterprises/design.md §5](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/design.md#L68)（只提上游原料跨区采购，未打通全主体跨区竞争）
- **必须怎么改**：
  1. **彻底移除 `rounds.ts#L285-L310` 的静态 `covered` 比例截流**：任何买方不得在比价前就被“本区账面总库存够了”挡在跨区市场之外。
  2. **解除 L2/L3 住户消费与资产阶级商贸套利的跨区禁令**：所有经济单位（住户买 L1 口粮、L2/L3 煤油工业品；产业集合体买原料；资产阶级跨区低买高卖/囤货；政府采购）在各自交易轮内，**统一提交带预算、上限价、可接受交期的买单**。
  3. **统一候选池按到岸成本竞价**：每笔买单同时面对“本区卖方挂单（含集合体内各策略控制块与分散组）”与“所有可达跨区卖方的到岸报价（原地价 + 运费 + 关税 + 汇兑清算费）”，按真实到岸成本与交期条件择优成交、逐笔原子扣减库存/运力/外汇。
  4. **跨区供给直接约束本地市场势力**：本区策略控制块求解剩余需求时，必须把同一商品的可履约跨区到岸供给纳入竞争约束——和平低运费通商时跨区便宜货自然砸穿本地寡头；一旦封锁、加关税或外储耗尽，跨区供给消失、本地控制块份额跃升，立刻自然触发惜售暴涨。

### 调整 4：扭转“默认稳态、危机外挂”的主客倒置，修复汇率单向缺陷与定时闹钟

- **病灶位置**：
  - [packages/core/src/turn.ts](../../packages/core/src/turn.ts) & [packages/core/src/policies.ts](../../packages/core/src/policies.ts)（四项市场本能全挂在可选 `options.policies` 下，默认不跑）
  - [packages/core/src/portfolio-exchange.ts#L146-L149](../../packages/core/src/portfolio-exchange.ts#L146-L149)（`updateFxQuotes` 只在 `demand > supply` 时单边涨价，供过于求时完全不动）
  - [add-dynamic-market-economy/design.md#L86](../../openspec/changes/archive/2026-12-09-add-dynamic-market-economy/design.md#L86)（默认浮动规则仍保留 `k = 0.10` / `ln(1.10)` 温和阻尼）
  - [packages/core/src/production.ts#L102-L116](../../packages/core/src/production.ts#L102-L116)（劳动议价与滞销减招仍依赖开局手工填写的 `renew_from_tick` 闹钟）
- **必须怎么改**：
  1. **动态规则版本的主客反转**：启用动态市场版本时，控制块策略定价、内生压薪与滞销减招、资产阶级统一扩张与投机、无阻尼浮动汇率均为**无条件常驻的默认物理层**；只有**最低工资、工会、限价、反垄断拆分、行业准入牌照、囤积税/保证金上限、银行准备金/LTV 上限、外汇与资本管制、财政放储**才是可开关的政治制度 `policy`。
  2. **修复 `updateFxQuotes` 为双向无阻尼报价**：根据有真实资金覆盖且物流/通道可达的双向有效净订单更新汇率（涨跌均可发生，不再只涨不跌）；从纯浮动默认规则中彻底删去 `k = 0.10` 与 `±10%` 单期上限（将其移入显式“管理浮动”政治制度参数）；并补齐“连续贬值 → 进口原料/口粮到岸价跳涨 → 国内物价与贬值预期加速恶化”的多期验证。
  3. **清除 `renew_from_tick` 人工定时闹钟**：用工合同应由开局或签约时的真实合同久期自然滚动到期，企业根据上期真实滞销与库存超标随时按合同权限调整岗位与议价，不得依赖特制触发期数。

### 调整 5：合并两份 OpenSpec 排期，强制补齐“单一耦合世界 3 个月无制约自爆”终极验收

- **病灶位置**：
  - [add-dynamic-market-economy/tasks.md](../../openspec/changes/archive/2026-12-09-add-dynamic-market-economy/tasks.md)（19/27 未完，`2.0` 季度内月度子步未做，`4.2` 仍留 12 季旧判据，`4.3b` 未做）
  - [add-industry-enterprises/tasks.md §5.3-5.4](../../openspec/changes/archive/2026-12-09-add-industry-enterprises/tasks.md#L31-L32)（滑回四类独立危机单跑，缺失耦合自爆验收）
- **必须怎么改**：
  1. **合并落地主线，禁止继续新开平行文档**：将 `add-industry-enterprises` 与 `add-dynamic-market-economy` 明确为单一交付路径——优先完成**季度 GM 节点内 3 月度子步调度（`2.0`）+ 真实资产阶级 `Pop` 资本配置器 + 全主体统一跨区竞价 + 带控制块/批次的产业集合体**，再做四国 1936 完整迁移。
  2. **改写 `tasks.md 5.3` / `4.2` 为不可绕过的“单一耦合世界 3 个月自爆”硬基线**：
     - **耦合世界配置**：单一多区（≥ 2 区、≥ 2 币）、多商品（口粮 + 工业/建材）、真实住户组（`owners` 资产阶级 + `workers` 雇佣工人 + `farmers` 自营户）、带控制块/分散组与批次账的产业集合体、存款创造制商业银行、外汇清算商与跨区通道；**严禁注入任何外生灾难、封锁令、静态阈值炸弹或 `renew_from_tick` 剧本闹钟**。
     - **自由放任分支（关闭全部政治制约）**：推进 **3 个月（3 个月度子步或 3 个月度回合）**，必须**自发连环触发至少 2 类及以上耦合危机**（例如：实业过热违约抽贷叠加资金脱实向虚囤粮致低薪户口粮满足率跌破 70%，或压薪致滞销裁员叠加资本外逃击穿外储/汇率暴跌），且全程满足 `base_cash_err == 0`、`flow_err == 0`、逐币逐工具金融镜像闭合、零 `NaN`/`Infinity`/负库存，GM MCP 重放哈希一致。
     - **政治制约对照分支（同一起始快照）**：挂装显式政治/金融制约组合（最低工资、限价与放储、存款准备金与 LTV 限制、囤积税、外汇管制），推进同样 3 个月，验证上述耦合危机被显著压制或延缓，且制度干预的新代价（财政赤字、外储耗损、限价短缺排队或信贷收缩压低增长）全部在账本上清晰可查。
