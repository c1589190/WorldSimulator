# WorldSimulator 算法与机制审查报告

2026-12-12 · `redesign/decision-agent-runtime` · 基点 `b3def6ebfc0d6345f037cc214c6362cb2ae96ab8`，含审查开始时工作区已有的修改

## 结论与优先级

**建议先修决策原意、生效时间和财政兑现，再依据推演输出调整经济参数。** 当前版本能稳定重放一笔错误决定。例如，席位明确否决加税，混合主持仍生成加税命令，试跑通过。另一个例子中，公共工程没有成交、没有付款，通道运力仍从 100 增至 110，所有守恒指标均为零。前者需要核对原单和命令，后者需要核对交割和资产变化。单靠重放哈希与总账平衡无法发现这两类问题。

本次复现 **17 项行为**，其中 12 项列为 P1，5 项列为 P2。另有 1 项续跑风险仅做静态核查。P1 表示可改变权力归属、资金、配给、成交或执行时序，或阻断合法世界继续结算。P2 表示主要影响解释与复核、依赖特定规则组合，或需要产品明确取舍。分级为本报告建议。

| 先检查什么 | 发现 | 影响 |
| --- | --- | --- |
| 席位原意与时间线 | 01–03、16 | 否决变批准，首轮未来月份误挂起，未来事件提前触发，限量裁决丢失 |
| 立法、财政与工程 | 04–06、13 | 地方承诺重复付款，季度限额随回合重置，预算预留产生运力，央行持债重复计入 |
| 市场、物流与民生 | 07–09、17 | 增加可选通道反使交易消失，跨月收储错仓，配给顺序失效，非必需品占住口粮预算 |
| 实控与政治程序 | 10–12、15 | 切区触发守恒失败或产生不可继续的快照，选举档案可改写胜者，联票有解却报错 |
| 观测与恢复 | 14、18 | 本币面额混入价格指数，续跑可能跳过已提交回合的收尾工作 |

**适用范围。** 第 14 项直接出现在默认开局。第 17 项的数值反例可重现，但是否强制口粮优先仍需明确。其余例子大多来自小世界或独立函数对照，不能由此推断它们已经在某次真实推演中发生。报告不改变模拟规则、剧本数据、既有存档或 OpenSpec。

## 设计宗旨与审查方法

按[项目总纲](../architecture/project-architecture.md)、[模块职责索引](../architecture/module-design-index.md)和[现行规范](../../openspec/specs/)理解，项目要让真人和模型在各自已知的信息下做出决定，由主持人处理政治与叙事上的不确定性，内核据此产生可查账、可撤回、可分叉重放的世界。判定依据按现行规范、实际数据契约、架构设计和历史评审的顺序使用。活动变更与设计草案只用于解释意图。

| 模块 | 设计目的 | 本次核查的衔接点 |
| --- | --- | --- |
| `packages/core` 世界状态、命令、时间 | 同一快照和输入给出同一结果，区分回合、自然月和执行阶段 | 事件证据能否早于实际发生，期末快照能否成为合法下期输入 |
| 生产、资本、住户与社会再生产 | 以产能、工时、物料和支付能力约束产量，消费与就业回流社会状态 | 同一产业集合体的唯一性，商业存货归属，口粮购买和实际满足 |
| 市场、货运、货币与账簿 | 比较可履约到厂价，分别追踪货权、在途、运力与逐币清算 | 路线筛选、配给顺序、收储仓位、每月守恒及浮点残差 |
| 政府、财政、议会与选举 | 区分提案、同意、法定生效、实际付款和任职 | 地方拨款累计上限、发行与债权镜像、选区分配和当选人身份 |
| `packages/map-importer`、空间叠层与编制台账 | 静态几何独立于主权与实控，位置变化传导到市场、人员与资产 | 合成底板构建、默认通道绑定、实控切区、开局人员对账。未评估战斗参数 |
| `packages/runtime` | 分开操作者、读权与行动权，冻结原单，隔离试跑，记录不可变节点 | 内存 SQLite 的投递、冻结、预览，裁决验证，默认剧本重放 |
| `packages/decision-agent` 与方案 A | 按实发材料工作，协调活动、决策、通信、转译与复盘 | 规则优先级、生效月、受限批准、提交后恢复。模型返回使用离线替身 |
| `apps/workbench` 与 `scenarios/default` | 用一致的单位和节点展示结果，通过可重建的 1936 开局比较政策 | 国家经济投影与财政月报逐项对照，核查开局和全年阈值。未做浏览器视觉验收 |

本次以当前 TypeScript 主线为对象，使用 Node.js 26.13.1。检查了已有未提交修改所涉及的运行时、代理及方案 A 入口，也参考了[在研变更](../../openspec/changes/improve-live-gm-and-decision-inputs/proposal.md)。未重新校勘外部历史资料，未连接真实模型服务，未重演私人存档，也未逐条穷举全部命令及水运状态。下列路径和行号以本次工作区为准。

## 默认剧本与验收结果

默认开局为 1936-01-01，状态摘要为 `sha256:3711d3cbd42e1cbcb01a1f893abad5519d17d2bd833472da764e1eee8d066934`。读取已提交开局并与生成器核对，得到 16 国、37 个市场区、13,181 个控制地块、290 个生产单元、539 个经济主体、37 个决策画像。136 条有向通道中 94 条跨国，42 条国内。[根说明](../../README.md)的 13,047 和 136 条跨境通道与此口径有差异。

| 实测 | 本次结果 |
| --- | --- |
| `npm run typecheck`、`npm run build` | 均通过，含合成微缩底板编译和工作台构建 |
| `npm test` | 237 项全通过，跳过 0 项。首次沙箱禁止监听回环地址，放行本机监听后完整重跑 |
| `npm run scenario:default:verify` | 同样在放行本机监听后通过。固定规则两季度经 GM 接口重放，动态规则三个月产生 48 份财政月报，并对照两种运输记录配置 |
| `npm run scenario:default:baseline` | 12 个单月，`anomalies: []`，最大报告误差 `3.5762786865234375e-7 < 1e-5` |
| 额外全年对照 | 同一开局，空命令。另按四次三个月运行，传入开局拓扑和 v2 运输、财政命令及财政记账配置。两种运行均在第 4、7 月出现下表峰值，最大守恒误差相同 |
| `openspec validate --all --strict` | 37 项通过，0 项失败 |

### 零异常的有效范围

[基线脚本](../../scenarios/default/baseline-12m.mjs#L211)对主权违约取全年累计、停兑取全年峰值，但口粮满足率、失业率和价格指数使用第 12 月的舍入值判定。另按逐月原始财政记录筛选失业率大于 35% 的国家，全年出现两次。

| 国家 | 超过阈值的月份 | 该月失业率 | 第 12 月失业率 |
| --- | --- | ---: | ---: |
| 美国 | 第 4 月 | 41.3474% | 28.2252% |
| 苏联 | 第 7 月 | 36.4398% | 14.1338% |

这些峰值提示年内波动，尚不能据此认定校准错误。建议并列保留期末异常、月度极值、连续超限月数和首发月份，先对照合同续签、用工、实际产量及库存。这样可以保持与[原算法台账](../simulation-algorithm-backlog.md)的期末口径可比。

[内核审计](../../packages/core/src/audit.ts#L283)先按容差检查，再将三项误差归零并另存浮点残差。[基线汇总](../../scenarios/default/baseline-12m.mjs#L46)只摘取六项及逐币现金误差。额外逐月检查得到基础货币、实物和净金融残差最大值依次为 `3.5763e-7`、`1.4552e-10`、`1.4901e-8`。本轮均达标。建议完整输出全部断言及残差，区分“通过容差”和“精确为零”。

### 空间精度边界

按[剧本连接逻辑](../../scenarios/default/scenario.mjs#L39)和 [136 条通道的开局数据](../../scenarios/default/baseline.json)复点，130 条有省链字段，其中 126 条只有两个端点，4 条为逐段相邻的德国国内长链。6 条美国境内通道未绑定省链。开局绑定中的铁路编号、特殊阻塞省列表均为空。该统计按默认开局自带的陆地邻接计算，不能把跨海端点不相邻直接判作错误。

这限制了[空间规范](../../openspec/specs/spatial/dual-layer-europe-map/spec.md)所描述的逐段中断模拟。[通行检查](../../packages/core/src/logistics.ts#L109)只能检查已登记的控制点，未登记的中间省易手可能对通道没有影响。[上次地图修订](./default-1936-germany-map-revision.md)已记录德国相关范围内的欠项。建议按完整陆路、航段、抽象连接和地图外连接分别标示覆盖程度。抽象通道的试跑不可作为逐段断运验收证据。

## P1 · 会改变世界状态或阻断结算

### 01　混合主持把否决加税转为执行加税

**复现。** 只有一条入境授权，初始从价税为 0。席位提交“否决将 b->a 通道从价关税提高到 5% 的提案，维持现状。”混合模式生成 `approved` 和 `SetTariff(0.05)`，运行时预览为 `valid`，税率变成 5%。将原裁决提交至内存库，3 月 1 日节点重放哈希一致，错误的 5% 也被保留。另测两条授权且不写目标时选择首条，写明一般 5%、钢材 12% 时只保留一般税率。

**原因与验收。** [转译器 544–612、734–740 行](../../packages/decision-agent/src/gm-translator.ts#L544)在模型分析前以百分比正则匹配并提前返回，未识别否定、歧义目标和例外条款。[已记录的维持现状语义](../simulation-algorithm-backlog.md)只在后面的分支处理。建议仅自动接受目标唯一、肯定且完整的变更。否决得到零命令，歧义交主持复核，例外税率逐项核对。加入“从 5% 调至 8%”和多通道换序测试。

### 02　首轮动态结算把合法的第二个月判为越界

**复现。** 内存运行时设两个月一轮，1 月 1 日开局，简报载明 3 月 1 日结算。将相同加税条款定于 2 月，裁决为 `deferred`，理由是超出本次结算。仅在冻结输入显式补上 `economy_rules_version=dynamic-market-v2`，即生成子步 2，试跑通过。

**原因与验收。** [运行时](../../packages/runtime/src/service.ts#L2748)从旧快照有没有 `economy_month` 推断规则，默认开局尚无此字段。[方案 A](../../scenarios/default/pilot-runner.mjs#L1174)另传 `rulesVersion`，[转译器](../../packages/decision-agent/src/gm-translator.ts#L710)却用冻结输入字段判断偏移。[两月回合规范](../../openspec/specs/workflow/default-multi-agent-pilot/spec.md)要求覆盖这两个自然月。应冻结本轮明确选定的规则与时间窗，转译、预检、试跑共用。首轮和续轮都测窗内最后一个月，以及刚好落在结算月的拒绝例。

### 03　未来月份的外部事件能触发更早的付款

**复现。** 在一个季度的裁决包中先列第 3 月期初的严格天气事件，再列以该事件为条件的第 1 月期初救济。条件解析给出 `triggered`，`validateBundle` 通过，实际回执却是第 1 月付款 5、第 3 月才调整气候。本例直接调用运行时裁决校验和内核，未声称自动主持会自行生成这个事件包。

**原因与验收。** [条件解析](../../packages/runtime/src/adjudication.ts#L34)只比阶段，[校验](../../packages/runtime/src/adjudication.ts#L138)补看命令数组位置，[结算](../../packages/core/src/turn.ts#L119)实际先按月份分组。方案 A 的[自动转译](../../packages/decision-agent/src/gm-translator.ts#L726)又总以空事件集求值。应统一采用月份、阶段、阶段内实际顺序校验，且只接受在判断点已确定发生的事件。交换数组位置不得改变跨月因果，未发生时按[条件契约](../../openspec/specs/workflow/gm-skill-adjudication/spec.md)走默认分支。

### 04　地方拨款只看接受状态，且每月重新使用协议总额

**复现。** 在合成快照中放入金额 30 的已接受地方承诺，常设预算的 `local_grant` 月上限 30。无论议案仍在协商、尚无拨款委托，还是已生效并获 30 的授权，三个月均实付 30、30、30，地方共收 90。探针直接构造这两种政治状态，未重走 UI 立法流程。

**原因与验收。** [预算执行](../../packages/core/src/state-economy.ts#L558)仅按承诺编号和 `accepted` 查找，未扣历史实付。[立法生效](../../packages/core/src/political-reform.ts#L210)会另建授权，[显式拨款](../../packages/core/src/commands.ts#L330)和[选举绩效](../../packages/core/src/political-reform.ts#L428)只累计命令日志中的 `TransferMoney`。[多级议会规范](../../openspec/specs/governance/multilevel-legislatures/spec.md)要求追溯批准和履约。应以议案、版本、承诺和生效授权定位同一余额。协商期零支付，生效后自动与手动合计不超过 30，绩效核算取同一履约记录。

### 05　央行季度购债上限随决策回合重置

**复现。** 1 月 1 日起无私人认购，财政持续缺口，`monetization_limit_per_quarter=30`。总计三个月，划分方式改变了允许的购债总额。

| 三个月的调用方式 | 逐月央行认购 | 期末国库欠央行 | 对外财政报告余额 |
| --- | --- | ---: | ---: |
| 3 | 30、0、0 | 30 | 60 |
| 2 + 1 | 30、0、30 | 60 | 120 |
| 1 + 1 + 1 | 30、30、30 | 90 | 180 |

**原因与验收。** [央行认购](../../packages/core/src/state-economy.ts#L794)按 `op.tick === world.tick` 扣额度，[回合内核](../../packages/core/src/turn.ts#L215)每次新回合推进一次 tick。两月加一月是内核对照，方案 A 的单局月数固定。默认开局有 4 国配置正额度，本次空命令全年未发生央行认购。建议按规则定义的财政季度归集实付，一至三月累计最多 30，四月才开启新额度，并测试跨季度的两月回合。

### 06　公共工程把预留采购款直接变成永久运力

**复现。** 通道初始运力 100，预算 50，拟买 5 单位钢材，限价 10，每单位投入增加 0.2 运力。没有钢材卖方，也没有工资支出。实付 0，国库仍为 500，运力却增至 110。该分支要求配置目标通道和增益系数，[默认工程行](../../scenarios/default/economy.mjs#L289)未配置这两个字段。

**原因与验收。** [工程执行](../../packages/core/src/state-economy.ts#L570)用 `paidWorks + materialBudget` 更新通道，[商品撮合](../../packages/core/src/turn.ts#L298)发生在后。[守恒账](../../packages/core/src/audit.ts#L98)核对生产资料和项目进度，未对通道增量绑定完工凭据。按[政府与市场设计](../architecture/government-market-architecture.md)，应分开预算预留、成交、到货、实际耗用和完工。全无投入时增量为零，部分到货仅按可施工量计入，延迟到货不能提前或重复增加运力。

### 07　按基础运费剪枝，新增高税路线反而使原交易消失

**复现。** 区域通道模式下，卖方单价 10，买方限价 12、求购 5。仅有运费 1、免税的通道时成交 5、实付 55。增加同起讫、同交期、运费 0、从价税 100% 的第二条通道后，成交变为 0。移除新通道恢复原成交。

**原因与验收。** [路线搜索](../../packages/core/src/logistics.ts#L222)每个目的地和延迟类别只保留一条基础成本最低的路。[从价税](../../packages/core/src/monetary.ts#L128)需要商品与货价，[候选核价](../../packages/core/src/logistics.ts#L1259)补税时，免税路线已被淘汰。建议在剪枝前计算相同商品、发票币和付款人的完整到厂价，或保留无法证明劣势的候选。按[统一市场规范](../../openspec/specs/economy/connected-market-rounds/spec.md)，增加一条不可成交路线不能令原有效供给消失。此例未覆盖节点货运和船期选路。

### 08　跨月战略收储到货进入普通库存

**复现。** 同一笔 `to_reserve=true` 采购，首月有效，次月停用，期初库存为零。即达时实付 55，隔离储备为 5。只把运输延迟改为 1 个月，首月同样实付 55，次月却变成普通库存 5、隔离储备 0。普通库存可能重新进入销售池。

**原因与验收。** [普通跨区发运](../../packages/core/src/logistics.ts#L1033)未把收储用途转为批次目标仓。[财政后处理](../../packages/core/src/state-economy.ts#L1094)在下单月从现有普通库存搬货，[后续到货](../../packages/core/src/logistics.ts#L457)默认进普通仓。若已有同品旧库存，还可能提前搬走旧货。[节点货运](../../packages/core/src/logistics.ts#L959)已单独处理目标仓。建议统一在批次上固化用途和成本，到货时一次入仓，覆盖有旧货、无旧货、延误及部分到货。

### 09　限价短缺时配给顺位被固定用途等级覆盖

**复现。** 两户各有现金 3，各需 1 份口粮，可售量 1，生效限价 1。把 `aa` 和 `zz` 的配给等级从 1、0 互换为 0、1，两个试验的订单等级都变成 0、0，始终由 `aa` 得到全部口粮。

**原因与验收。** [建单](../../packages/core/src/rounds.ts#L71)读取配给表，[合单](../../packages/core/src/rounds.ts#L257)又按口粮、投入和日用品覆盖它。[撮合比较器](../../packages/core/src/logistics.ts#L285)还在买方顺位前比较利润评分。应明确法定配给、用途和同级分摊的先后关系，在有效限价短缺时执行法定次序。互换等级应改变获配者，变更无关编号不应改变不同顺位的结果。另测富裕低顺位买方，避免只修同价样例。依据见[限价下短缺和分配](../../openspec/specs/economy/connected-market-rounds/spec.md#L46)。

### 10　实控切区遗漏住户商业库存，导致区域守恒失败

**复现。** 省内住户持钢材 5，把该省由市场 a 切到 b。普通库存随迁成功。仅把同量商品移至 `trading_inventory`，当月即报 `zone_flow_err ["a","steel"]` 差额 −5。守恒检查正确阻止了问题快照继续发布。

**原因与验收。** [实控命令](../../packages/core/src/commands.ts#L367)调用[切区逻辑](../../packages/core/src/control.ts#L54)时默认不处理非实体货运商品的商业库存。[地图编辑](../../packages/core/src/map-edit.ts#L242)显式传入了 `true`，[区域审计](../../packages/core/src/audit.ts#L60)始终统计三类库存。建议让两条入口共用库存迁移规则。普通、隔离、商业及异地实物仓分别对账，同一批货只记一次，保持法定归属不随实控改变。

### 11　切区能生成下一月无法加载的同业集合体

**复现。** a、b 各有一个 `org_kind=enterprises` 的钢铁集合体。将 a 的生产主体所在省切入 b，单月试跑返回成功。以该快照继续结算，下月入口报“同一市场区的产业集合体重复”。在多月结算中会中断整个预览。

**原因与验收。** [切区](../../packages/core/src/control.ts#L80)只改账户与生产单位的市场标识，[期初校验](../../packages/core/src/validate.ts#L98)要求每区每行业唯一。[经济单位账簿规范](../../openspec/specs/economy/economic-unit-ledgers/spec.md)还要求避免重复归集。建议明确集合体迁移或合并的产权、合同、债务和库存承接方式。在规则落地前，于变更预览提示冲突并阻止产出不可续算节点。验收应把每份成功的期末快照再作为下一期输入。

### 12　完整选票复算能被同名单的另一名当选人覆盖

**复现。** 单席相对多数制，资料完整，同名单候选人 a、b 分得 80、20 票。单独复算返回 a。附上写着 b 当选的 `archived_awards` 后，函数直接返回 b，未报对账冲突。

**原因与验收。** [计票对账](../../packages/core/src/election-count.ts#L157)核对候选人是否属于名单，复算结果与档案只比较“选区＋名单”，随后返回档案。[就职处理](../../packages/core/src/political-reform.ts#L453)实际按当选人建立任职和委托。按[选举规范](../../openspec/specs/governance/elections/spec.md)，完整相对多数制至少应比对选区、目标席位和获胜人。名单制按适用顺位规则核对。部分资料和仅有结果的历史场景继续标出不能复算的范围。

## P2 · 统计、解释与特定规则

### 13　财政报告重复累计央行持有的市场发行国债

第 05 项的单季度对照中，央行持债 30，国库对央行负债 30，财政报告却给出 60。两边分录相等，`contract_err` 可以为零。[登记债券](../../packages/core/src/state-economy.ts#L679)时已经同步写入逐券台账和双方镜像，[期末汇总](../../packages/core/src/state-economy.ts#L1286)又把国库对央行的负债全额加在逐券总额上。该数值进入[席位回执](../../packages/runtime/src/receipt-summary.ts#L18)及[方案 A 摘要](../../scenarios/default/pilot-runner.mjs#L392)。

建议分清逐券债和[直接发行形成的债务](../../packages/core/src/policies.ts#L94)，按债务工具唯一标识归集，避免简单删除央行项而漏掉直接发行。测试应覆盖私人持债、央行认购、直接发行和混合赎回，逐项核对持有人资产、国库负债与财政总额。

### 14　工作台价格指数混入本币与美元的面额差

在默认剧本直接调用国家经济投影，开局即出现下列差异。财政口径使用同一商品在当地的开局价格作分母，因此开局基准为 1。第 1 月分别读取实际报告和同一快照的工作台投影。

| 国家 | 工作台开局 | 工作台第 1 月 | 财政月报第 1 月 |
| --- | ---: | ---: | ---: |
| 美国 | 1.0000 | 1.4465 | 1.4465 |
| 德国 | 2.4840 | 3.0215 | 1.2164 |
| 英国 | 0.2040 | 0.2655 | 1.3013 |
| 法国 | 15.1485 | 18.5977 | 1.2277 |

[剧本](../../scenarios/default/economy.mjs#L164)以商品基价除以本币兑美元汇率生成本币报价。[工作台投影](../../packages/runtime/src/economy-projection.ts#L120)直接算本币现价除以统一基价，[国家总览](../../apps/workbench/src/country-ledger.ts#L127)标为“市场综合价格指数”。[财政月报](../../packages/core/src/state-economy.ts#L1314)使用本地历史价。建议共用本地基期指数，另列明确换算币种的跨国价格水平。对同一经济体只改变货币单位，基期指数及涨幅应保持不变。席位统计仍需限定在其获准市场内。

### 15　联票席额的贪心落区会拒绝可行结果

联票组 x、y 各一席。x 区 A 得 60、B 得 70，y 区仅 A 参选并得 40。按 D’Hondt，总票 A 100、B 70，先后各获一席。唯一可行分配是 A 在 y、B 在 x。[联票分配器](../../packages/core/src/election-count.ts#L81)先为 A 选票数较高的 x，随后因 B 无处可去而抛错。

建议在已确定各名单总席额后，用带选区和候选人数上限的匹配验证可行性，再按规则处理偏好与平票。验收覆盖该例、真正无解的例子、选区换序和同分裁定，保留确定性复算。

### 16　模型返回的限量批准在转译后退化成普通批准

离线模拟模型回复，原单请求拨款 10，返回 `approved_capped`，证据为“只能拨 5”，命令金额 5。转译后金额仍是 5，但裁决变为 `approved` 且没有 `quantity_cap`。这里证实的是裁决信息丢失，本例没有超付。

[回复结构](../../packages/decision-agent/src/gm-translator.ts#L162)允许限量状态却未定义上限字段，[组包](../../packages/decision-agent/src/gm-translator.ts#L954)主动改写状态。[运行时](../../packages/runtime/src/adjudication.ts#L211)对限量批准要求显式上限。按[三层裁决契约](../../openspec/specs/workflow/gm-skill-adjudication/spec.md)，建议保留数量、单位、依据及状态，缺上限退回核实。回执应能同时显示申请 10、批准上限 5、实际支付量。

### 17　买不到的非必需品会挤占可用口粮预算

一户有现金 2，需要口粮 1，参考价 1，卖方库存 5、最低价 1.6，实际撮合价 2。没有衣物需求时买足 1。只增加 2 单位无货的衣物需求后，口粮预算变成 4/3，实购 2/3，衣物成交 0，口粮满足率降至 2/3，期末仍有 2/3 现金。

[家庭订单](../../packages/core/src/rounds.ts#L253)先按参考价计算剩余现金，却仍将全额现金赋给口粮订单，再由[统一预算缩放](../../packages/core/src/rounds.ts#L502)把两类预算同比压低。加总支付上限有效，但未成交预算没有再分配。现行规范未要求每户绝对优先买足口粮，故列为**模型取舍**。若目标是保障基础消费，建议预留后只分配一次，并将未成交资金释放给仍有可履约货源的口粮订单。若允许保留这笔现金，应在短缺原因中区分预算选择与现金不足。

## 18 · 续跑风险，仅静态核查

[方案 A](../../scenarios/default/pilot-runner.mjs#L1243)先提交世界，再重放、生成代管国摘要、创建并投递报告、登记结算后反馈。[恢复逻辑](../../scenarios/default/pilot-runner.mjs#L909)按主分支最大 tick 判断已完成回合，补发最新节点已有草稿，读取已有摘要，之后从下一回合继续。若进程在世界提交以后、摘要或反馈任务创建之前退出，缺失的任务可能没有记录可供重试。重建以往回合时也只有最后一轮填充财政摘要。该问题针对外围收尾工作的完整性，没有据此认定世界会重复结算。

建议以节点摘要和任务类型记录完成状态，按[方案 A 契约](../../openspec/specs/workflow/default-multi-agent-pilot/spec.md)及[投递幂等要求](../../openspec/specs/workflow/gm-controlled-delivery/spec.md)验收。使用隔离的离线试局，分别在提交后、摘要产生后、部分投递后中断，同目录恢复至原目标回合。比对节点链、每席回执、代管国摘要、复盘队列及历轮财政字段，要求该补的补齐、已完成的不重复。本次未做这一中断试验。

## 回归建议

1. **优先保护原单和权力变化。** 将 01–04、12、16 纳入从冻结材料到裁决和回执的对照测试。对每项检查“同意了什么、何时生效、由谁取得、累计多少”。
2. **核对经济结果的来源。** 用 05–09、13、17 检查季度额度、逐券镜像、实际支付、物流批次与仓位。除守恒外，增加“无交付不增产能”“不可行候选不排挤可行候选”等断言。
3. **把下一期也纳入验收。** 用 10、11、15 覆盖切区后续算与可行席额分配。用 14、18 逐项比较同一节点不同视图、恢复前后的结果。涉及结果变化的修复应保留旧规则重放能力，再重建新的对照基线。

## 附录 · 可复核的离线探针

在仓库根目录完成 `npm run typecheck` 后，分别将下列代码块作为 `node --input-type=module` 的标准输入运行。它们读取工作区编译产物，使用合成小世界或公开开局。数据库仅在内存中，模型响应由函数替身返回。输出是审查时的实际行为，可据此建立回归断言。第 04 项直接构造结算所用政治字段，第 12、15 项只调用计票函数，不代替完整政治流程验收。

<details>
<summary>小世界对照，覆盖 01–13 和 15–17</summary>

```js
import { newWorld, simulateTurn, countElection } from "@worldsim/core"
import { CampaignRuntime } from "@worldsim/runtime"
import { adjudicateFrozenRound } from "./packages/decision-agent/dist/gm-translator.js"
import { validateBundle, resolveCondition } from "./packages/runtime/dist/adjudication.js"
import { zone, commodity, organization, household, mandate } from "./scenarios/economy-crises/fixtures.mjs"

const version = "dynamic-market-v2", date = "1936-01-01"
const run = (w, options = {}) => simulateTurn(w, {
  economy_version: version, start_date: date, months: 1,
  fiscal_accounting_version: 2, fiscal_command_version: 2, ...options
})
function make(lines = [], cash = 500) {
  const w = newWorld()
  for (const id of ["a","b"]) zone(w,id,id,"A",{food:1,cloth:1,steel:10})
  commodity(w,"food",1,"L1")
  commodity(w,"cloth",1,"L2")
  commodity(w,"steel",10,"industrial")
  organization(w,"t","a",cash,{org_kind:"state"})
  organization(w,"c","a",0,{org_kind:"issuer"})
  organization(w,"carrier","b",0)
  organization(w,"city","a",0,{org_kind:"state"})
  w.state_economy = {a:{
    country_id:"a", tax_code:{corporate_profit_tax:0,treasury_id:"t"},
    regulation:{minimum_wages:{}}, sovereign_bonds:{},
    central_bank:{issuer_org_id:"c", policy_rate:0.005, discount_window_enabled:false,
      lolr_collateral_haircut:0.25, lolr_monthly_limit:0, min_reserve_ratio:0.05,
      deposit_insurance:false, monetization_limit_per_quarter:0, fx_regime:"fixed"},
    budget:{budget_id:"x", enacted_case_id:null, effective_from_month:1,
      expires_after_month:null, treasury_id:"t", debt_ceiling:200, lines}
  }}
  return w
}
function link(w,id,delay=0,fee=0,rate=0) {
  w.transport_links[id] = {id, from_zone_id:"b", to_zone_id:"a", carrier_org_id:"carrier",
    customs_org_id:"city", phys_capacity:100, unit_freight_cost:fee, unit_tariff:0,
    ad_valorem_tariff:rate, transit_delay:delay, in_transit:[], last_flow:{}}
  mandate(w,"pass-"+id,"carrier","transit_pass",id)
}
for (const [raw_order,effective_month] of [
  ["否决将 b->a 通道从价关税提高到 5% 的提案，维持现状。","1936-01"],
  ["将 b->a 通道从价关税设置为 5%。","1936-02"]
]) {
  const w=make(), r=new CampaignRuntime(":memory:")
  link(w,"b->a")
  mandate(w,"tax","t","set_tariff","b->a")
  const h=r.initialize({months_per_turn:2,spectators_enabled:false,
    seats:[{seat_id:"s",tier:2,actor_ids:["t"],mandate_ids:["tax"]}],
    scopes:[{scope_id:"scope",seat_id:"s",owned_actor_ids:["t"],intel_channels:[],
      allowed_query_views:["mandates","accounts","logistics"]}]},w,date)
  const token=r.bindSeat(h,"main","s","owner","ai_agent").active_session_token
  const {round_id}=r.prepareRound(h,"main")
  r.lockRoundBase(h,round_id)
  const drafts=r.deliveryDrafts(h,"main").map(({draft_id,version,digest})=>({draft_id,version,digest}))
  r.approveDeliveries(h,drafts)
  r.deliver(h,drafts)
  const {turn,base_node_hash}=r.openIntake(h,round_id,"2099-01-01T00:00:00.000Z")
  r.submit(token,{branch:"main",turn,base_node_hash,round_id,submission_id:"sub",seat_id:"s",
    submission_status:"submitted",items:[{item_id:"order",raw_order,effective_month}]})
  r.freeze(h,"main")
  const frozen=r.adjudicationInput(h,"main")
  let original
  for (const input of [frozen,{...frozen,economy_rules_version:version}]) {
    const {bundle}=await adjudicateFrozenRound({world:w,input,mode:"hybrid",bundleId:"b",
      rulesVersion:version,seatOperators:{s:"owner"}})
    const p=await r.previewTurn(h,bundle)
    if(input===frozen) original=p
    console.log("01/02",effective_month,input.economy_rules_version,bundle.rulings[0].outcome,
      bundle.commands[0]?.economic_substep,p.kind,p.preview?.snapshot.transport_links["b->a"].ad_valorem_tariff)
  }
  const node=r.commitTurn(h,"main",original.bundle_digest)
  const replay=await r.replay(h,"main")
  console.log("原输入重放",node.sim_date,node.snapshot.transport_links["b->a"].ad_valorem_tariff,
    replay.at(-1).state_hash===node.state_hash)
  r.close()
}
const base={actor_id:"t",principal_id:"t",operator_id:"scenario",effective_tick:1}
function event(id,op_type,target_id,payload,month=1) {
  const metadata={...base,op_type,target_id,payload}
  const command={cmd_id:id,source_type:"scenario_event",source_ruling_id:id,op_type,payload,
    quantity_policy:"strict",economic_substep:month,apply_phase:"pre_stage1",
    authority_claim:{...base,target_id,seat_id:null,mandate_id:null}}
  return {command,authority:{seats:{},scenario_events:{[id]:metadata}}}
}
{
  const w=make()
  mandate(w,"pay","t","transfer_money","t")
  const {command,authority}=event("weather","AdjustClimate","a",{climate_factor:0.8},3)
  authority.seats.s={operator_id:"s",actor_ids:["t"],mandate_ids:["pay"]}
  const commands=[command,{cmd_id:"aid",source_ruling_id:"r",source_type:"seat_item",
    apply_phase:"pre_stage1",economic_substep:1,quantity_policy:"strict",op_type:"TransferMoney",
    payload:{recipient:"city",qty:5},authority_claim:{...base,operator_id:"s",seat_id:"s",target_id:"t",mandate_id:"pay"}}]
  const conditional={trigger_basis:"objective_event",condition_target:"weather",
    eval_point:"pre_stage1",default_if_unresolved:"hold"}
  const packet={seat_id:"s",sim_date:date,settlement_date:"1936-04-01"}
  const condition_resolution=resolveCondition(conditional,"s",packet,[],commands)
  const bundle={bundle_id:"v",turn:1,branch:"main",base_node_hash:"a",frozen_submission_hashes:["h"],
    loaded_skills:["gm"],rules_version:version,gm_mode:"human",commands,
    rulings:commands.map((c,i)=>({ruling_id:c.source_ruling_id,source_type:c.source_type,
      source_ref:i?"order":"weather",outcome:"approved",evidence:"test",authority_basis:"scenario",
      command_ids:[c.cmd_id],...(i?{source_seat_id:"s",condition_resolution}:{})}))}
  validateBundle(bundle,[{content_hash:"h",decision:{seat_id:"s",items:[
    {item_id:"order",effective_month:"1936-01",raw_order:"救济",conditional}]}}],[packet],[],new Set(["weather"]))
  const p=await run(w,{months:3,commands,authority})
  console.log("03",condition_resolution,p.receipts.map(r=>[r.cmd_id,r.economy_month,r.status]))
}
for(const phase of ["negotiation","enacted"]) {
  const w=make([{kind:"local_grant",priority:1,monthly_cap:30,commitment_id:"o"}])
  const offer={id:"o",jurisdiction:"j",title:"工程",payer:"t",recipient:"city",amount:30,
    own_funding:1,obligation:"维护",due:"1936-12-01",status:"accepted"}
  if(phase==="enacted") {
    offer.mandate="allocation/m/o"
    mandate(w,offer.mandate,"t","transfer_money","t")
    w.mandates[offer.mandate].params.maximum=30
  }
  w.politics={jurisdictions:{},actors:{},chambers:{},caucuses:{},seats:{},terms:{},grants:{},elections:{},
    matters:{m:{id:"m",jurisdiction:"j",title:"预算",text:"拨款",kind:"budget",revision:1,phase,
      deadline:"1936-06-01",budget:30,signers:[],approvals:[],steps:[],votes:[],offers:[offer],amendments:[],records:[]}}}
  const p=await run(w,{months:3})
  console.log("04",phase,p.snapshot.actors.city.cash,p.snapshot.fiscal_reports.map(x=>x.spend_local_grant))
}
{
  const w=make([{kind:"social_transfer",priority:1,monthly_cap:30,max_l1_satisfaction:1,per_capita_amount:3}],0)
  w.monetary={version:"fixed-v1",reference_currency:"A",currencies:{A:{name:"A",decimals:2,opening_rate:1}},
    rates:{A:{rate:1,version:"A-0",effective_date:date,source:"test"}},reserves:{A:"reserve-A"}}
  organization(w,"reserve-A","a",1000,{org_kind:"fx_reserve"})
  household(w,"workers","a",10,0,{l1_per_capita:{food:1},reinvestment_rate:0})
  w.state_economy.a.central_bank.monetization_limit_per_quarter=30
  w.state_economy.a.sovereign_default_month=0
  for(const periods of [[3],[2,1],[1,1,1]]) {
    let v=w, month=1
    for(const months of periods) {
      v=(await run(v,{months,start_date:"1936-0"+month+"-01"})).snapshot
      month+=months
    }
    console.log("05/13",periods,v.actors.t.public_debt,v.fiscal_reports.map(r=>r.sovereign_debt_outstanding))
  }
}
{
  const w=make([{kind:"public_works",priority:1,monthly_cap:50,contractor_id:"builder",
    target_link_id:"road",capacity_gain_per_unit:0.2,good_id:"steel",qty:5,max_price:10}])
  link(w,"road")
  organization(w,"builder","a",0)
  const p=await run(w)
  console.log("06",p.snapshot.transport_links.road.phys_capacity,p.snapshot.fiscal_reports[0].spend_public_works)
}
for (const [delay,both] of [[0,false],[0,true],[1,false]]) {
  const w=make([{kind:"procurement",priority:1,monthly_cap:60,good_id:"steel",
    qty:5,max_price:12,delivery_months:1,to_reserve:true}])
  w.state_economy.a.budget.expires_after_month=1
  organization(w,"seller","b",0,{inventory:{steel:20},market_min_prices:{steel:10}})
  link(w,"free",delay,1)
  if(both) link(w,"taxed",0,0,1)
  const p=await run(w,{months:2})
  console.log("07/08",delay,both,p.snapshot.fiscal_reports[0].spend_procurement,
    p.snapshot.actors.t.inventory,p.snapshot.actors.t.isolated_reserves)
}
for (const tiers of [{aa:1,zz:0},{aa:0,zz:1}]) {
  const w=make()
  for(const id of ["aa","zz"]) household(w,id,"a",1,3,{l1_per_capita:{food:1},reinvestment_rate:0})
  organization(w,"seller","a",0,{inventory:{food:1},market_min_prices:{food:1}})
  w.market_zones.a.ration_tiers.food=tiers
  w.market_zones.a.price_caps.food=1
  mandate(w,"cap","t","price_cap","a")
  const p=await run(w)
  console.log("09",tiers,p.markets[0].buys.map(r=>[r.buyer_id,r.priority_tier,r.bought_qty]))
}
for(const kind of ["inventory","trading_inventory","industry"]) {
  const w=make()
  w.nodes.h={...w.nodes.a,id:"h",province_id:1}
  if(kind==="industry") {
    for (const id of ["a","b"]) organization(w,"factory"+id,id,100,
      {org_kind:"enterprises",industry_id:"steel",node_id:id==="a"?"h":id})
  } else household(w,"hh","a",1,0,{node_id:"h",[kind]:{steel:5},reinvestment_rate:0})
  w.overlay={province_controls:{1:{owner_id:"a",controller_id:"a",market_zone_id:"a",stat_region_id:"r"}},
    stat_regions:{r:{id:"r",province_ids:[1],evidence_level:"estimated",name:"r",source:"test"}},
    transport_link_bindings:{}}
  const {command,authority}=event("change","SetController","1",{controller:"b",market_zone_id:"b"})
  try {
    const p=await run(w,{authority,commands:[command]})
    console.log("10/11",kind,"首月通过")
    await run(p.snapshot,{start_date:"1936-02-01"})
  } catch(e) { console.log("10/11",kind,e.message) }
}
{
  const e={id:"e",districts:[{id:"d",seats:["s"]}],coverage:"complete",
    rule:{kind:"plurality",tie:"manual",id:"one"},candidates:["a","b"].map((id,i)=>
      ({id,name:id,list:"L",district:"d",person:id,rank:i+1})),
    ballots:[{district:"d",votes:{a:80,b:20},invalid:0,source:"test"}]}
  console.log("12",countElection(e),countElection({...e,
    archived_awards:[{seat:"s",district:"d",list:"L",person:"b"}]}))
  const pool={id:"e",districts:["x","y"].map(id=>({id,seats:[id],group:"g"})),coverage:"complete",
    rule:{kind:"list",id:"two",tie:"manual",method:"dhondt",pooling:true},
    candidates:["xA","xB","yA"].map(id=>({id,name:id,list:id[1],district:id[0],person:id,rank:1})),
    ballots:[{district:"x",votes:{A:60,B:70},invalid:0},{district:"y",votes:{A:40},invalid:0}]}
  try { console.log("15",countElection(pool)) } catch(e) {console.log("15",e.message)}
}
{
  const w=make()
  mandate(w,"pay","t","transfer_money","t")
  const input={anchor:{turn:1,branch:"main",base_node_hash:"h"},economy_rules_version:version,offers:[],
    submissions:[{content_hash:"x",decision:{seat_id:"s",items:[{item_id:"order",raw_order:"向地方拨款 10"}]}}],
    briefings:[{seat_id:"s",sim_date:date,views:{mandates:[{id:"pay"}]}}]}
  const content=JSON.stringify({translations:[{item_id:"order",mapped:true,outcome:"approved_capped",
    evidence:"只能拨 5",command:{op_type:"TransferMoney",mandate_id:"pay",payload:{recipient:"city",qty:5}}}]})
  const llm={baseUrl:"https://example.invalid",apiKey:"mock",model:"mock",apiFormat:"chat_completions",
    stream:false,fetchImpl:async()=>Response.json({choices:[{finish_reason:"stop",message:{role:"assistant",content}}]})}
  const {bundle}=await adjudicateFrozenRound({world:w,input,seatOperators:{s:"s"},mode:"llm",bundleId:"b",llm})
  console.log("16",bundle.rulings[0],bundle.commands[0]?.payload)
}
for(const cloth of [0,2]) {
  const w=make()
  household(w,"hh","a",1,2,{l1_per_capita:{food:1},l2_per_capita:{cloth},reinvestment_rate:0})
  organization(w,"seller","a",0,{inventory:{food:5},market_min_prices:{food:1.6}})
  const p=await run(w)
  console.log("17",cloth,p.markets.map(m=>[m.good_id,m.buys[0].budget,m.volume,m.price]),
    p.snapshot.actors.hh.l1_satisfaction,p.snapshot.actors.hh.cash)
}
```

</details>

<details>
<summary>默认开局、通道覆盖和第 14 项的同快照价格对照</summary>

```js
import { readBaseline } from "./scenarios/default/baseline.mjs"
import { simulateTurn } from "@worldsim/core"
import { economyPoint, economyAccess } from "./packages/runtime/dist/economy-projection.js"

const { world, settings, date } = await readBaseline()
const links=Object.values(world.transport_links)
const bindings=Object.values(world.overlay.transport_link_bindings)
const shapes=new Map(settings.topology.provinces.map(p=>[p.id,p]))
const continuous=({province_chain:p})=>p.slice(1).every((id,i)=>shapes.get(p[i]).neighbor_ids.includes(id))
console.log("通道合计、跨国、已绑定、两端点、连续",links.length,links.filter(l=>
  world.market_zones[l.from_zone_id].country_id!==world.market_zones[l.to_zone_id].country_id).length,
  bindings.length,bindings.filter(b=>b.province_chain.length===2).length,bindings.filter(continuous).length)
const next=(await simulateTurn(world,{economy_version:"dynamic-market-v2",start_date:date,
  months:1,transport_record_version:1,fiscal_accounting_version:2})).snapshot
for(const c of ["US","DE","GB","FR"]) {
  const index=w=>economyPoint({snapshot:w},economyAccess(w,"host"),c).indicators.price_index
  console.log("14",c,index(world),index(next),next.fiscal_reports.find(r=>r.country_id===c).avg_price_index)
}
```

</details>

<details>
<summary>四个动态季度的年内指标与守恒复核</summary>

```js
import { readBaseline } from "./scenarios/default/baseline.mjs"
import { simulateTurn } from "@worldsim/core"

const {world,settings}=await readBaseline()
let current=world
const maxima={}
for(let m=1;m<=12;m+=3) {
  const p=await simulateTurn(current,{economy_version:"dynamic-market-v2",
    start_date:"1936-"+String(m).padStart(2,"0")+"-01",months:3,substrate:settings.topology,
    transport_record_version:2,fiscal_accounting_version:2,fiscal_command_version:2})
  current=p.snapshot
  for(const [key,value] of Object.entries(p.conservation)) {
    if(key!=="tick") maxima[key]=Math.max(maxima[key]??0,Math.abs(value))
  }
}
const rows=current.fiscal_reports
console.table(rows.filter(r=>r.unemployment_rate>0.35).map(r=>({
  country:r.country_id,month:r.month,rate:r.unemployment_rate,
  end:rows.find(x=>x.country_id===r.country_id && x.month===12).unemployment_rate
})))
console.log("央行认购记录数",rows.filter(r=>r.bonds_sold_cb>0).length,"各项最大值",maxima)
```

</details>
