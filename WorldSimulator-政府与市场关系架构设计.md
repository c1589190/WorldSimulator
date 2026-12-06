# WorldSimulator 政府与市场关系架构设计

更新于 2026-12-06。本文承接[模块设计总纲](./WorldSimulator-模块设计总纲.md)、[动态市场经济统一设计](./openspec/changes/add-dynamic-market-economy/design.md)与[产业集合体批判评审](./WorldSimulator-产业集合体与动态经济批判评审.md)，解决当前最核心的系统性缺口：**把已经建好的“政府编制/议会程序”与“月度动态市场内核”真正合龙，使国家作为受宪政、财政和资产负债表硬约束的内生行为体进入经济循环，并与资本、劳动、金融及国际市场展开双向博弈。**

---

## 1. 问题诊断：为什么“悬空的政府”与“无财政的市场”必须合龙？

基于当前英美法德 1936 十二季动态模拟的实测数据，纯市场骨架（供需、寡头惜售、劳动力买方垄断、阶级资本门槛、跨区套利、杠杆违约、银行挤兑、深度平滑浮动汇率）已经实现微观自洽，但在**国家缺位**的状态下，宏观演化呈现出明显的反历史失真：

1. **政府沦为单向抽水的“通缩黑洞”**
   - 现行 [policies.ts](file:///home/cna/WorldSimulator/packages/core/src/policies.ts) 中，政府按月收取企业税（`settleOperatingTaxes`）与关税（`TransportLink.unit_tariff`），但在无外部手工命令时**没有任何常态公共支出回流经济**，导致基础货币持续沉淀进国库、加剧通缩。
2. **`EconomyPolicies` 悬在 `WorldState` 之外，政治程序无法落地**
   - 现有政府编制（[government.ts](file:///home/cna/WorldSimulator/packages/core/src/government.ts)）和议会/预算案（[politics.ts](file:///home/cna/WorldSimulator/packages/core/src/politics.ts)）只能签发或撤销 `Mandate`；而最低工资、LTV、准备金率、库存税、存款保险、资本管制、汇率制度全部作为临时运行参数 `TurnOptions.policies` 传给 `simulateTurn`，**并未持久化为世界状态中的有效法律与财政制度**。
3. **只有“央行直接印钞买债”，缺少真实公债市场与财政硬约束**
   - 现行 `settleTreasuryMoney` 仅支持发行主体直接印钞购买国库债券（纯赤字货币化），缺少商业银行与资产阶级住户自愿参与的**市场化国债发行、付息、展期与拒买（债市罢工）机制**，无法刻画 1930 年代政府“发债挤出私人信贷 vs 资本家罢买公债 vs 被迫印钞引发通胀与贬值”的经典政治经济困境。
4. **央行缺少利率走廊与“最后贷款人”闭环**
   - 商业银行 `base_interest_rate` 静态僵化，导致模拟中四国银行存款积压数百万、放贷几乎归零；同时面对银行挤兑与停兑，央行尚无有抵押的贴现窗口与紧急流动性再贷款机制，只能在“完全放任崩盘”与“静态存款保险开关”之间二选一。
5. **重工业缺实物折旧底盘，国家缺实体产业/公共工程角色**
   - 当前工厂 `upkeep` 仅支付现金维护费而不消耗钢材/制成品，导致无扩建时煤钢价格跌穿地板（实测跌至 `0.01 GBP / 0.12 RM`）；同时历史上至关重要的国有企业/国家接管（如意大利 IRI、德国国有军工厂）、公共工程与常备军维系尚未与财政预算打通。
6. **经济对政治的反向传导停留在单一标量**
   - 口粮短缺、失业、税负转嫁、银行冻结存款目前只写入 `pop.unrest`，尚未形成结构化的**财政危机信号（税基塌缩、偿债压力）与阶级利益冲击指标**供议会、党派、选民与决策席位读取。

---

## 2. 顶层设计原则：政府与市场的边界及三重硬约束

本架构严格遵守 WorldSimulator 的政治经济学底线——**政府不是上帝滑块，不能用抽象参数直接改写产出、物价或民心**。国家对经济的一切作用必须同时受制于**三重硬约束**：

| 硬约束 | 含义与工程体现 | 禁止的反模式 |
| --- | --- | --- |
| **1. 宪政与程序约束** | 立法类经济制度（税法、年度预算上限、发债授权、存款保险法、国有化）必须经 `GovernmentCase` / `PoliticalMatter` 走完法定投票/副署程序才能生效；行政/央行类操作必须在有效 `Mandate` 与法定权限内执行 | 绕过议会或授权链直接改写税率、预算或强制征收 |
| **2. 资产负债表与 SFC 守恒约束** | 政府支出必须有真实本币来源（税收、市场发债、央行合法发行或国库存款）；补贴、转移、军购、救市、放储全部过账并满足 11 项守恒误差为 `0`；外币只能靠换汇、出口或外债取得 | 凭空生成物资、无对手方扣款、跨币种凭空印外钞 |
| **3. 市场反作用与阶级博弈约束** | 任何干预都通过改变**预算约束、相对价格、风险回报或产权归属**发挥作用，由企业和住户按既有逐利/生存逻辑内生响应——加税或限价可能引发惜售、黑市、减产或资本外逃；过度发债挤出私人信贷；印钞买债推高通胀并压低汇率 | 为“好政策”写固定正向加成，或为“坏政策”写惩罚脚本 |

---

## 3. 国家在经济体系中的五重角色

在统一动态市场内核中，政府并非外挂的“外部干扰器”，而是以**五种具象制度身份**同时参与经济循环：

```mermaid
flowchart TD
    GOV["政治与政府层<br/>(GovernmentCase / PoliticalMatter / Seat MCP)"]
    STATUTE["持久化制度状态<br/>WorldState.state_economy[country_id]"]
    CB["中央银行 / 发行主体<br/>(政策利率 / 贴现窗 / 最后贷款人 / 外汇干预)"]
    TREASURY["国库与财政部<br/>(多税种征收 / 常态预算支出 / 转移支付 / 公债发行)"]
    SOE["国有资本与公共工程<br/>(国企 / 接管控制块 / 军采与基建订单)"]
    MARKET["月度动态市场内核 (dynamic-market-v2)<br/>生产 · 劳动力HHI · 统一跨区撮合 · 住户资本配置 · 商业银行 · 浮动汇率"]
    FEEDBACK["宏观与阶级反馈<br/>税基波动 · 主权债收益率/流拍 · 失业/口粮缺口 · 阶层损益 · 政治危机简报"]

    GOV -->|"立法/预算案生效 (永久改写)"| STATUTE
    GOV -->|"行政/央行席位命令 (授权内按月执行)"| CB
    GOV -->|"采购/调拨/注资/接管命令"| TREASURY
    GOV -->|"国有化/拆分/改组授权"| SOE

    STATUTE -->|"税率/监管/最低工资/LTV/资本管制/外汇制度"| MARKET
    CB -->|"基准利率传导 / 抵押再贷款 / 基础货币发行 / 窗口干预"| MARKET
    TREASURY -->|"税收抽水 / 公务军饷 / 社保补贴 / 政府采购 / 公债拍卖"| MARKET
    SOE -->|"实体供给 / 资本品需求 / 破产资产承接 (control_blocks)"| MARKET

    MARKET -->|"实收税款 / 成交价 / 坏账挤兑 / 资本外逃 / L1满足度"| FEEDBACK
    FEEDBACK -->|"倒逼财政紧缩或发债 / 触发议会博弈与选民转向"| GOV
```

### 角色 1：规则制定者（Regulator）
通过持久化法律状态约束市场边界，所有规则均为可审计的状态数据：
- **价格与流通规制**：法定限价 `price_caps`、配给优先序 `ration_tiers`、强制公开供给 `open_offer`（反垄断削弱 `control_blocks` 惜售）、战略物资出口禁运/配额（`transit_veto` / 关税）。
- **劳动力市场规制**：分区最低工资、合同工资优先受偿区、法定最长/最短用工保护、集体谈判权重（在公式中直接对冲雇主 $HHI_{\text{labor}}$ 的压薪能力）。
- **金融与外汇审慎监管**：商业银行法定准备金率、抵押率上限 `ltv_limit`、存款保险制度 `deposit_insurance`、囤积库存税、资本流动与资产换汇管制 `ban_portfolio_exchange`、汇率制度（固定/管理浮动/纯浮动）。

### 角色 2：财政收支与再分配者（Fiscal State）
建立**完整的“收—支—转—余”月度财政闭环**，根治国库单向抽水问题：
- **结构化税制（替代单一营业余额税）**：
  1. **商品流转税 / 消费税（Excise / VAT）**：按商品类别或层级（L1/L2/L3/工业品）在成交结算时从价或从量计征，直接抬升含税零售价并由买卖双方按弹性分担（穷人受 L1 消费税冲击远大于富人）。
  2. **企业利润所得税（Corporate Profit Tax）**：基于月度实际经营盈利（扣除投入成本、实付工资、维护费和利息）征收，取代粗糙的 `0.5 * tick_operating_income`，亏损企业免征。
  3. **住户所得与财产税（Personal Income / Wealth Tax）**：支持累进/免征额设计（按人均现金+金融资产+厂房估值超过安全垫部分征收），直接形成“向资产阶级征税 vs 向工农征消费税”的真实阶级政治冲突。
  4. **关税与囤积税（Tariff & Hoarding Tax）**：沿用既有通道关税与商业库存税，收归海关/国库。
- **常态月度预算支出（Standing Budget Execution）**：
  预算案一经通过，在有效期内**每月自动按预算额度与可用资金执行**（不再要求 GM 每月手动敲几十条转账命令），涵盖五类真实支出：
  1. **军政人员薪饷与常备军维系**：按现役编制 `military_forces` 发放军饷并采购弹药/口粮/燃料补给（钱直接进入士兵对应 `Pop` 或军工企业，立即形成有效消费与工业需求）。
  2. **公共服务与教育出资**：按已授权公共教育/医疗/行政单元自动拨付薪酬与维护费，保证人力资本再生产。
  3. **政府采购与战略收储**：按季度/月度预算在统一跨区市场中真实竞价购买军需品、战略粮/油/煤，并受价格与供给瓶颈约束（没货就留下采购缺口并推高市价）。
  4. **定向社会转移与价格补贴**：对低 `l1_satisfaction` 或高失业 `Pop` 发放失业救济/口粮补贴（可转现金或定向配给补贴），资金直接进入底层住户可支配预算，立刻拉升有效需求。
  5. **中央—地方财政转移**：直接打通 [politics.ts](file:///home/cna/WorldSimulator/packages/core/src/politics.ts#L97-L110) 中已有的 `LocalCommitment`，经议会/市政批准后按月兑现或违约记账。

### 角色 3：主权融资者（Sovereign Borrower）
当国库现金不足以覆盖法定预算支出与到期债务时，财政不能凭空印钱，必须走**真实融资阶梯**：
1. **市场化发债（优先路径）**：国库在预算授权的 `debt_ceiling` 内发行标准化本币国债（票面利率 `coupon_rate`、久期 `term_months`）。
   - **谁来买债？** 商业银行（用超额准备金配置无风险/低风险主权债）与具备风险投资资格的资产阶级 `Pop`（将国债作为新选项纳入 `allocateHouseholdCapital`，与实业、商品、外币、银行存款同台按**风险调整预期收益率**竞价！）。
   - **自然涌现“挤出效应”与“债市罢工”**：
     - 政府大量发债抬高国债收益率 → 商业银行和资本家把资金从企业贷款/建厂转向买国债 → **私人投资被内生挤出**。
     - 若政府赤字失控、通胀高企、或对资产阶级课以重税/强行管制，国债经通胀与违约风险折算后的实际回报低于美元/英镑外币资产 → 资产阶级和银行拒绝认购新债 → **国债流拍（债市罢工）**！
2. **央行货币化融资（受法律约束的兜底路径）**：仅在法律允许或紧急授权（`monetization_mandate`）下，发行主体（央行）按 `settleTreasuryMoney` 购买国债并投放基础货币——直接扩张基础货币供给，随后在商品市场和外汇市场引发真实的**通胀压力与汇率贬值**。
3. **强制财政削减或主权违约**：若发债流拍且无央行印钞授权，国库按法定支付顺位（1. 到期国债本息 → 2. 军政薪饷 → 3. 采购合同 → 4. 转移补贴）执行比例削减；若连国债本息都无法兑付，则触发**主权违约减记**，直接击穿持债商业银行的 `capital_equity` 并可能诱发国内银行挤兑（主权-银行恶性循环，Doom Loop）。

### 角色 4：中央银行与最后贷款人（Central Bank / Monetary Authority）
把现有孤立的 `org_kind: "issuer"` 与 `org_kind: "fx_reserve"` 整合为真正的中央银行制度模块：
- **政策利率传导（Policy Rate Corridor）**：
  - 央行设定基准贴现率 `policy_rate`。
  - 商业银行不再使用死利率，而是按月内生更新存贷款利率：
    $$\text{loan\_rate} = \max\Big(0.001,\; \text{cb.policy\_rate} + \alpha \cdot \max(0, \text{LDR} - 0.75) + \beta \cdot \text{bad\_debt\_ratio} - \gamma \cdot \text{excess\_liquidity}\Big)$$
    $$\text{deposit\_rate} = \max\big(0,\; \text{loan\_rate} - \text{spread}\big)$$
  - 当银行像当前 1936 模拟那样存款堆成山、存贷比接近 0 时，利率自动压低至贴近 `policy_rate`，降低企业借款门槛；而银行资金紧张或坏账飙升时，利差自动走阔收紧信贷。
- **贴现窗口与最后贷款人（Lender of Last Resort, LOLR）**：
  - 当一家商业银行遭遇储户挤兑、库现不足，但仍持有优质贷款或国债作为合格抵押品时，央行可在授权额度内向其发放**有抵押再贷款**（央行资产端增“对银行再贷款”，负债端增“基础货币/商业银行库现”），直接补充银行现钞并阻断停兑传染。
  - 若央行拒绝救助（金本位教条/反道德风险）或银行资不抵债无合格抵押品，则银行停兑倒闭并向实体经济传染；若央行大水漫灌无底线救市，则投放的基础货币推高后续物价与汇率贬值压力。
- **外汇平准基金操作**：管理浮动下由央行用实有本币/外币储备在柜台窗口双向吞吐，耗尽即被迫弃守汇率。

### 角色 5：国有资本、公共工程与国家接管（State Capital & Mixed Economy）
让国家能够直接作为生产资料所有者与投资方介入实体经济（对 1936 意大利 IRI、德国四年计划、美国新政、法国军工国有化至关重要）：
- **公共工程与国家直接投资**：政府出资并立项（复用 `projects` / `expansion_orders` 链路），向承建商付费并采购真实钢材/建材、雇用当地闲置 `Pop` 施工——竣工后形成真实基础设施（提升通道 `phys_capacity`、降低运费）或国有产能，施工期直接发工资拉动消费与建材需求（内生涌现**凯恩斯财政乘数**）。
- **国有企业与公私混合产权**：
  - 允许 `state` 或专设 `state_holding`（如意大利 IRI）作为 `FundAsset.owner_id` 参与破产拍卖竞价或经立法补偿/征收接管濒危产能与银行。
  - 当国家持有行业集合体 `enterprises` 的部分 `control_blocks` 时，国家可选择按**“公共目标模式”**（放弃垄断惜售，把所持份额标记为 `competitive_only` 平价出货，或定向保供军工），而同行业私人资本块仍按利润最大化报价——真实模拟混合所有制内部博弈。

---

## 4. 配套补齐的 3 个经济底盘闭环

实测表明，若不顺手补齐以下 3 个纯经济底盘，政府接入后的财政乘数和货币传导会被失真信号扭曲：

1. **存量设备的实物维护与折旧替换**：
   - 扩展 `FundAsset.upkeep` 增加可选的 `material_per_capacity?: Amounts`（例如钢厂/机械厂/矿山每月每单位产能维护需消耗微量 `steel` 或 `manufactures`）。
   - 未补齐维护物料时降低 `line_efficiency` 或加速 `capacity` 折旧。这为重工业提供稳定、真实的底层置换需求，彻底根治钢/煤无扩建即跌穿至 `0.01` 的现象。
2. **存量企业留存利润的内生更新投资**：
   - 允许盈余充足且产能利用率高（`util > 0.85`）的行业集合体或具名企业用自有留存现金按分红后余款发起保守型技改/补产能（与资本家住户的高杠杆盲目扩张并存），缓解银行有钱无人借、全社会产能零增长的问题。
3. **住户 L2/L3 消费的温和价格弹性**：
   - 对非必需品 `L2/L3` 的最高愿付价与预算权重引入相对价格弹性（不再在单品暴涨百倍时仍把全部消费预算砸向同一紧缺品），防止单一工业品出现 `$31,246` 级别的极端异常报价。

---

## 5. 核心数据结构与接口设计（对齐现有代码库）

### 5.1 挂入 `WorldState` 的持久化国家经济制度

在 [snapshot.ts](file:///home/cna/WorldSimulator/packages/core/src/snapshot.ts) 的 `WorldState` 上新增 `state_economy?: Record<Id, CountryEconomicRegime>`（键为 `country_id`）。`TurnOptions.policies` 保留向后兼容（仅用于测试覆写或临时对照），正式推演全部读取 `world.state_economy`：

```ts
export interface TaxCode {
  /** 商品流转/消费税率：按商品ID或商品层级(L1/L2/L3/industrial)配置 */
  readonly sales_tax_by_good?: Readonly<Record<Id, number>>;
  readonly sales_tax_by_tier?: Readonly<Partial<Record<CommodityTier, number>>>;
  /** 企业实际盈利所得税率 (0..1) */
  readonly corporate_profit_tax: number;
  /** 住户净资产/超额财产月税率（仅对超过安全垫的富裕住户征收） */
  readonly wealth_tax_rate?: number;
  /** 商业囤积存货税率 */
  readonly inventory_tax_rate?: number;
  /** 税收归属国库账户 ID */
  readonly treasury_id: Id;
}

export interface StandingBudget {
  readonly budget_id: Id;
  readonly enacted_case_id: Id | null;
  readonly effective_from_month: number;
  readonly expires_after_month: number | null;
  readonly treasury_id: Id;
  /** 法定年度/季度发债上限（本币） */
  readonly debt_ceiling: number;
  /** 月度常态支出项：支付时严格按 priority 排序，资金不足自动按顺位削减并记财政缺口 */
  readonly lines: readonly BudgetLine[];
}

export type BudgetLine =
  | { kind: "military_upkeep"; priority: number; monthly_cap: number; pay_per_personnel: number; supply_goods?: Readonly<Amounts> }
  | { kind: "public_service"; priority: number; monthly_cap: number; recipient_unit_ids: readonly Id[] }
  | { kind: "social_transfer"; priority: number; monthly_cap: number; max_l1_satisfaction: number; per_capita_amount: number }
  | { kind: "procurement"; priority: number; monthly_cap: number; good_id: Id; qty: number; max_price: number; delivery_months: number; to_reserve?: boolean }
  | { kind: "public_works"; priority: number; monthly_cap: number; project_id: Id }
  | { kind: "local_grant"; priority: number; monthly_cap: number; commitment_id: Id };

export interface SovereignBond {
  readonly bond_id: Id;
  readonly issuer_treasury_id: Id;
  readonly holder_id: Id;
  readonly currency: Id;
  principal: number;
  readonly coupon_rate: number;      // 月票息率
  readonly issued_month: number;
  readonly maturity_month: number;
  overdue_months: number;
}

export interface CentralBankState {
  readonly issuer_org_id: Id;
  readonly policy_rate: number;           // 基准月利率
  readonly discount_window_enabled: boolean;
  readonly lolr_collateral_haircut: number; // 再贷款抵押品折价率 (0..1)
  readonly lolr_monthly_limit: number;
  readonly min_reserve_ratio: number;
  readonly deposit_insurance: boolean;
  readonly monetization_limit_per_quarter: number;
  readonly fx_regime: "floating" | "managed" | "fixed";
  readonly fx_band?: { lower?: number; upper?: number };
}

export interface MarketRegulation {
  readonly minimum_wages?: Readonly<Amounts>;        // zone_id -> min wage/hr
  readonly wage_priority_zones?: readonly Id[];
  readonly collective_bargaining_weight?: number;    // 0..1，直接抵消雇主 HHI_labor
  readonly ltv_limit?: number;
  readonly ban_inventory_investment?: boolean;
  readonly ban_portfolio_exchange?: boolean;
  readonly open_offer_shares?: Readonly<Record<Id, number>>; // org_id -> competitive_share
  readonly reserve_rules?: readonly ReservePolicy[];
}

export interface CountryEconomicRegime {
  readonly country_id: Id;
  readonly tax_code: TaxCode;
  readonly budget: StandingBudget | null;
  readonly central_bank: CentralBankState;
  readonly regulation: MarketRegulation;
  readonly sovereign_bonds: Record<Id, SovereignBond>;
  readonly sovereign_default_month?: number;
  readonly state_holding_org_id?: Id; // 国有控股主体（可参与破产资产竞购与混合持股）
}
```

### 5.2 政治程序（`GovernmentEffect`）与行政命令（`WorldCommand`）的分工边界

保持现有“**立法改制度、行政做执行**”的宪政架构清晰不混淆：

| 类别 | 触发入口 | 典型动作 | 权限校验来源 |
| --- | --- | --- | --- |
| **制度与预算立法** | `GovernmentCase` 生效（扩展 `GovernmentEffect`） | 修改 `TaxCode`、颁布/修订 `StandingBudget` 与发债上限、立法启用 `deposit_insurance` / 资本管制 / 最低工资 / 反垄断、授权国有化或新设国有控股机构 | `GovernmentProcedure`（议会表决、内阁副署、法定等待期） |
| **财政与产业行政执行** | `WorldCommand`（席位/GM 按 `economic_substep` 下达） | 调整单一通道关税 `SetTariff`、发行/赎回指定批公债、国企注资/参与破产竞标、紧急放储/收储、修改限价与配给等级、宣布贸易禁运 | 财政部/贸易部/军需部有效 `Mandate` |
| **央行货币操作** | `WorldCommand`（央行席位或法定货币规则） | 调整 `policy_rate` 与 `min_reserve_ratio`、启动/停止贴现窗 LOLR 救助指定银行、公开市场买卖国债、动用外储窗口执行 `FXIntervention` | 央行独立授权或财政-央行联合授权 `Mandate` |

> **关键设计**：不同政体只需配置不同的 `GovernmentProcedure` 即可自然体现制度差异——例如英美法的税法与预算案必须过下院/国会表决，而德意威权政体的内阁/元首可凭授权法（Enabling Act）绕过议会直接签署财政和统制法令。

---

## 6. 月度结算管线改造与 SFC 守恒闭环

在 [turn.ts](file:///home/cna/WorldSimulator/packages/core/src/turn.ts) 的月度子步 `simulatePeriod` 中，将政府与央行嵌入既有阶段，保持确定性排序与严格守恒：

1. **阶段 0（月初制度锁定与央行传导）**：
   - 加载各国 `world.state_economy[country_id]` 并与 `options.policies` 合并。
   - **利率内生更新**：各商业银行根据本国 `central_bank.policy_rate`、自身存贷比与坏账率更新当月 `base_interest_rate / deposit_interest_rate`。
   - 执行 `pre_stage1` 席位/GM 行政与央行命令（如调息、外汇干预、紧急再贷款、修改关税）。
   - 执行 `processBankRuns` 复核（若获央行 LOLR 救助或注资恢复库现与资本率，停兑银行立即复业）。
2. **阶段 1（常态财政前期拨付 + 劳动市场）**：
   - **预算融资检查**：汇总本月刚性预算支出（到期公债本息 + 军政薪饷 + 公共服务 + 社会转移 + 政府采购预留）。若国库现金不足，依次尝试：**① 市场化公债认购**（商业银行超额准备金与富裕住户按风险调整收益竞价认购）→ **② 获准额度内的央行购债发行** → **③ 不足时按预算顺位缩减支出并记录 `FiscalShortfall` / `SovereignDefault`**。
   - 发放军饷、公共服务/教育经费与低收入社会转移支付（立即充实居民与公共部门当月可用现金）。
   - 执行 `allocateAndPayLabor`（应用法定最低工资、`collective_bargaining_weight` 对冲雇主 $HHI_{\text{labor}}$）。
3. **阶段 2–3（生产与统一跨区撮合）**：
   - 工厂生产消耗投入品与**设备维护实物物料**。
   - `StandingBudget` 中的 `procurement` 与 `public_works` 物料需求直接以真实买单进入 `runMarketRounds`，与居民消费、企业补库、资本家套利同台竞争本地及跨区供给。
   - 成交时实时扣除**商品流转/消费税**入国库，并在 `SeasonLogistics` 中继续征收关税入海关。
4. **阶段 4–5（结账、税负与主权债清算）**：
   - 核算企业实际净利润并征收**企业利润税**；对超额富裕住户按税法征收**财产/囤积税**。
   - 清算到期**主权债利息与本金**（国库付给持债银行/住户/央行，形成金融资产与利息收入）；主权违约时按比例减记持债方资产与银行权益。
   - 银行收贷/付息、破产清算（`state_holding` 若获授权可与私人资本家同台竞拍破产产线）与 `absorbLoss`。
5. **阶段 6（金融危机救助与反馈汇总）**：
   - 若某商业银行触发挤兑且库现告急，且央行 `discount_window_enabled`：先按合格抵押品（国债与未逾期贷款 × `(1 - haircut)`）自动发放**央行再贷款**补充库现；若仍不足或无合格抵押品，再触发 `BankRun` 与 `BankSuspension`。
   - 汇总**经济—政治反馈快照**（财政赤字率、国债认购率/流拍量、通胀率、分阶层实际收入与口粮满足度、失业率、停兑银行数），供席位简报、工作台面板与后续议会/选举博弈读取。

### 新增 SFC 守恒核对项（写入 `audit.ts`）
- **主权债镜像守恒 `sovereign_debt_err == 0`**：每笔 `SovereignBond` 严格满足 `treasury.public_debt[holder] == holder.public_bonds[treasury]`，全系统净金融资产仍严格归零。
- **央行再贷款镜像守恒**：央行投放的 LOLR 资金同时记作央行 `base_delta`（基础货币负债增加）与央行对商行债权、商行库现增加与对央行负债，确保 `base_cash_err == 0`、`pool_gap == 0`、`net_fin_err == 0`。
- **税收/转移/补贴收支闭合**：所有新税种、军饷、社保转移均通过标准 `transferMoney` 记账并带币种 `minor_units`，保证 `actor_cf_err == 0`。

---

## 7. 政体谱系与历史验证矩阵（同一套内核如何跑出 1936 五国）

同一套代码零特判，仅通过不同的 `GovernmentProcedure` + `CountryEconomicRegime` 配置即可区分 1936 年主要大国的经济体制：

| 国家（1936） | 财政与税制取向 | 融资与央行机制 | 市场与产业干预 | 预期内生涌现现象 |
| --- | --- | --- | --- | --- |
| **美国（新政）** | 累进企业/财产税 + 公共工程/社保转移 | 市场化国债畅销 + FDIC 存款保险 + 弹性政策利率 | 较低内部关税、弱外汇管制 | 财政乘数拉动就业与钢材需求、银行系统无挤兑 |
| **英国（重整军备）** | 稳健税基 + 温和军备采购 | 高度独立央行利率 + 帝国关税特惠 | 保持英镑自由兑换（受外储硬约束） | 逆差压低英镑或消耗外储，军备采购温和刺激重工 |
| **法国（人民阵线）** | 提高最低工资与劳工保护 + 议会拉锯预算 | 市场发债依赖资产阶级认购 + 央行独立 | 无资本管制（初期） | 劳工成本上升与资本家罢买公债/购汇外逃，法郎承压 |
| **德国（四年计划）** | 高强度军采与基建 + 压低民用消费 | 严厉外汇/资本管制 + 授权票据货币化 | 限价/配给 + 高关税 + 垄断卡特尔 | 充分就业与重工满产，伴随隐性通胀与外汇极度紧绷 |
| **意大利（自给自足/IRI）** | 战时军采赤字 + 粮食自给补贴 | 有限公债市场 + 高依赖央行融资 + 严格外汇管制 | `state_holding`（IRI）接管破产大厂/银行 | 高度依赖英德煤油进口，遇地中海封锁触发能源与里拉危机 |

---

## 8. 实施路线图与分阶段验收

为避免一步到位引入不可控复杂度，按 **4 个可独立验证的阶段**推进：

### 阶段 P0：经济底盘补强与制度状态落盘（先行）
- **改动**：`FundAsset.upkeep` 接入实物维护物料消耗；商业银行利率挂钩基准利率与流动性；`WorldState.state_economy` 结构落地并与现有 `EconomyPolicies` 兼容映射。
- **验收**：空命令下重工业不再跌穿地板价；商业银行随超额准备金自动降息并恢复常态放贷；现有 112 项测试 100% 通过。

### 阶段 P1：完整财政收支闭环（多税种 + 常态预算执行）
- **改动**：在 `turn.ts` / `policies.ts` 实现消费税、企业净利润税、富裕住户财产税与 `StandingBudget` 月度自动执行（军饷、公共服务、政府采购、社会转移支付、`LocalCommitment` 兑现）。
- **验收**：构造**“紧缩国库 vs 扩张财政（公共工程+救济）”同源双分支对照**，验证财政支出真实拉动就业、工资、重工产出与口粮满足度，并追踪财政赤字与物价反馈，全月 11 项守恒为 `0`。

### 阶段 P2：主权债市场、央行贴现窗（LOLR）与国有资本
- **改动**：实现 `SovereignBond` 市场化认购/付息/违约（接入 `allocateHouseholdCapital` 与银行资产配置）；实现央行 LOLR 有抵押再贷款救助挤兑银行；支持 `state_holding` 参与破产拍卖并按公共目标参与 `strategicSupply`。
- **验收**：
  1. **债市罢工与挤出对照**：高赤字+高财产税引发资本家拒买国债并转持外币，迫使财政削减或印钞引发汇率贬值。
  2. **央行救市对照**：对比“放任银行挤兑停兑”与“央行贴现窗有抵押再贷款”，验证健康企业信贷得以保全，同时基础货币扩张在后续月份体现通胀/汇率代价。
  3. **IRI 接管对照**：国有控股在破产拍卖中承接钢厂并取消寡头惜售，平抑钢价。

### 阶段 P3：政经程序闭环与 1936 五国（含意大利）剧本重置
- **改动**：将 `GovernmentEffect` 扩展至 `TaxCode / StandingBudget / CentralBankState / MarketRegulation` 变更；在席位简报与工作台暴露财政赤字、公债认购率、阶级受损与金融预警指标；按新口径统一重置 **英、美、法、德、意 1936 剧本**。
- **验收**：五国十二季多分支对比（如“英国封锁地中海 vs 开放航道”下的意大利能源/里拉危机、“法国人民阵线加薪与资本管制对照”），全链路 GM MCP 重放哈希一致。
