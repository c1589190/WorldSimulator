# WorldSimulator 探索记录

2026-12-02 · 本机项目调研与候选设计

**WorldSimulator 先讨论地理、社会经济、政治与军事的模型和算法，待这些规则明确后再选择开发语言。** 这次调查留下了三个可供验算的问题。WorldSimulator_old 能解释一批煤为什么到不了，SimulatorMosire 能比较同样的减产由哪一方承担代价，ASRE 能让主持人把结果交给下一轮的参与者。法比煤钢和租佃农业都是备选案例，首个剧本待定。

## 调查基线

| 项目 | 实际检查的版本 | 本次验证 |
| --- | --- | --- |
| WorldSimulator_old | `main` 的 HEAD 为 `90a5967`，以包含未提交修改的工作树为准。当前源码包名为 `io.github.c1589190.worldsimulator`。另查本机演练存档 | 在临时副本用 JDK 21 运行 `mvn -o -B -ntp test`，122 项通过，零跳过。用旧仓现有 JAR 对存档副本执行 GM MCP 查询和对照预览 |
| ASRE | 本机发布标签 `Natu-1.1.3-alpha` 指向 `d8f9678`。工作分支 `refactor/workbench-architecture` 位于 `ea8f4f6`。对比标签，主程序源码与构建、测试脚本一致 | 在临时副本运行 `npm run build` 和 Chromium 下的 `desktop-smoke.mjs`、`world-access-smoke.mjs`，均通过。另用内置示例直接调用贸易和政治规则 |
| SimulatorMosire，聚焦经济 | 当前为 `feature/d036-node-editor`，HEAD 为 `7561b23b`，含本地修改。另核对 9 至 10 月设计、历史运行数据和本地经济实验分支 | 在工作树副本复跑租制与雇工、资产与阶层、欠薪日结算三组共 11 项测试，全部通过。另核对已归档的 32 格 × 360 日 CSV 哈希并重新统计，这份长跑数据由 10 月的运行产生 |

ASRE 已投入使用是项目方提供的背景。这里直接验证的是本机浏览器工作流。Windows EXE、Android 真机、长期玩家留存和多人实际主持耗时都在本次验证范围之外。旧项目的 122 项测试覆盖受控样例，真实模型连续主持若干回合仍是另一项验收。[旧项目状态](../WorldSimulator_old/docs/agents/STATUS.md#L5) · [ASRE 桌面冒烟](../ASRE/scripts/desktop-smoke.mjs#L98) · [ASRE 档案交换冒烟](../ASRE/scripts/world-access-smoke.mjs#L58)

## 两个项目各自实现了什么

| 设计问题 | WorldSimulator_old | ASRE |
| --- | --- | --- |
| 谁在用 | GM 通过 MCP 调度，决策席按获准资料提出意图，人通过地图和实体面板观察。设计原稿明确提出过观看 Agent 在历史剧本中决策 | 一位文字推演主持人操作本地工作台，玩家阅读本国档案和公共资料。第三季规则书、国家开局表和资源表直接随应用载入 |
| 世界怎样表示 | 单模块 Java/Maven。多边形省、州、战略区、交通网构成地理基础。国家实控、编制、人口观测、经济账户、情报和回合分域存储。稳定实体 ID 配合分支、节点地址查询 | Vite 构建 JavaScript 应用。一个世界对象包含方格地图、势力、规则和档案，各国持有政治与物质两组数据。Canvas 地图可直接编辑，独立地编与主程序交换地形 |
| 谁改变正式状态 | `WorldApplicationService` 接入工具，`WorldDrafts` 处理基点、草稿版本和预览，领域命令计算变更集。时间线保存增量与检查点，文件存储最后原子发布 `world.json`。可从历史节点分叉及校验重放 | `app.js` 的 `commit` 复制世界、执行编辑、同步百科并排队保存。结束回合另取结算前快照，在草稿上结算，再把报告和新回合一起保存。可整笔撤回上次结算 |
| 时间与裁决 | 保存节点与模拟日期分别记录。推进时钟会处理到期事件，经济凭证按月归集。决策人提交原文、意图或获准工具调用，由 GM 批示并通过领域命令落实 | 主持人宣布开始、录入决策、结束回合。系统计算财政、项目进度和研究等规则。选举到期会提示主持人裁定，策略原文和项目可分别维护 |
| 结果怎样交给别人 | 本地只读 Web 查看器、节点差异、经济凭证和受限席位简报。日常写入口是 GM 工具。默认文件世界、历史演练目录及外部模型配置各有入口 | 即开双国示例，八类国家报告、世界大事纪、Markdown/HTML 导出。加密 `.world` 分发主持人档、本国档案和共享资料。桌面双入口共用本地 SQLite，系统端默认与 Android WebView 使用 IndexedDB |

旧项目可以从一次草稿跟到发布后的世界节点。决策席的查询同时校验节点和授权路径，旁观地图的 HTTP 入口只接受 GET。ASRE 则可以从一份规则书跟到国家表单、结算按钮和发给玩家的报告。两个项目都给世界建立了边界，只是第一位操作者需要的边界不同。[旧项目设计原稿 §19–20](../WorldSimulator_old/docs/superpowers/specs/2026-11-17-worldsim-architecture-design-source.md#L228) · [草稿](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/app/WorldDrafts.java#L82) · [节点发布](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/world/FileTimelineStore.java#L398) · [席位读取](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/app/WorldTurn.java#L67) · [查看器](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/app/viewer/WorldViewerServer.java#L133) · [ASRE 世界与规则书](../ASRE/src/world.js#L17) · [回合入口](../ASRE/src/app.js#L310) · [世界包与平台](../ASRE/docs/file-formats.md)

### WorldSimulator_old 的一批煤

法国矿区生产，比利时钢厂订货，承运人发车。生产会核算月度产能、可用工时、工资预算和投入库存，订单有预订、发运与收货时点。铁路权限、运量和交货时点都能改变同一笔生意。货到后才办理相应交割，工资、税收和商品进入各自的账。这里的经济运行依赖 GM 给出的指令或排程，报价和行为参数来自剧本。[生产约束与工资](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/economy/EconomyProduction.java#L53) · [贸易阶段](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/economy/EconomyTrade.java#L80) · [到期任务](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/app/WorldSchedule.java#L86)

我从已发货节点 `macro-demo-7` 打开临时草稿，两次都推进到 **1936-01-03 00:00**，对同一笔 `rail-coal` 请求收货。保留通行权时收货预览成功。只增加「比利时撤销对法国的通行授权」一项变更，预览返回 `MACRO_ROUTE_BLOCKED`。丢弃草稿后回查，原节点的 5 箱煤仍在途。国内政体、政府和动员采用带证据的记录，外交中的部分授权则有提议、接受、撤回和时效，能直接改变经济结果。[演练订单和通行设定](../WorldSimulator_old/runtime/scenario-1936/macro-demo/rehearse.py#L169) · [铁路检查](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/app/WorldMacroeconomy.java#L74) · [政体记录](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/country/CivicState.java#L32) · [协议生效](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/app/WorldMechanism.java#L126)

另从已保存的交付节点 `macro-demo-8` 读到法国出口 600 FRA-SIM、比利时进口 1,200 BEL-SIM，比利时当期名义生产法 GDP 为 260 BEL-SIM，核算对平。两个币种按剧本汇率 1 比 2 折算，数字均为演练币最小单位。在调高煤价的 `macro-policy-7`，法国名义生产法 GDP 为 2,000，按基价计算为 1,000。原脚本还保留了一条同时更改实控和通行权的分支，其保存时点早于交付分支。因此上面的单变量预览对解释通行权尤其重要。[剧本价格与汇率](../WorldSimulator_old/runtime/scenario-1936/macro-demo/rehearse.py#L81) · [存档核查口径](../WorldSimulator_old/runtime/scenario-1936/macro-demo/read-back.py#L21)

旧项目最值得继承的是这条可追问的因果链。它也暴露了交付距离。默认 `world/world.json` 在这台机器上只有 `main-0`，法比演练和德国开局在不同的 `runtime/scenario-1936` 目录。看见地图的人还需知道选哪份世界、哪个节点、怎样发布回合、怎样把自然语言政策转成可结算的命令。正式数据、估算和未知已有区别，许多国家的开局准备仍需逐国进行。[默认存档清单](../WorldSimulator_old/world/world.json) · [法比存档](../WorldSimulator_old/runtime/scenario-1936/macro-demo/world/world.json) · [德国存档](../WorldSimulator_old/runtime/scenario-1936/germany-ready/case/world/world.json) · [证据状态](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/state/Evidence.java#L7)

**旧迁移记录值得更新判断。** 11 月 26 日的阻塞针对 AgentMosire `0.1.0-alpha1`。现在本机 `0.1.0-alpha2` 的 `agent-tool-mcp-core` 已提供公开的 `McpStdioPublisher.start`。我在临时副本跑了上游的 4 项 stdio 测试，包括子进程握手、列工具与调用。WorldSimulator 的 POM 仍锁在 `0.0.1-early3`。上游已有可用入口，将它接入 WorldSimulator 后的国策生成、批准和落账仍待整体验证。[旧迁移诊断](../WorldSimulator_old/docs/superpowers/reports/2026-11-26-agentmosire-alpha1-stdio-gap.md) · [当前依赖](../WorldSimulator_old/pom.xml#L19) · [本机上游实现](../AgentMosire/agent-tool-mcp-core/src/main/java/io/github/c1589190/agentmosire/tool/mcp/stdio/McpStdioPublisher.java#L53) · [上游测试](../AgentMosire/agent-tool-mcp-core/src/test/java/io/github/c1589190/agentmosire/tool/mcp/stdio/McpStdioPublisherTest.java#L47)

### ASRE 的一轮主持

首次进入就有「格律星」和两个势力。宣布开始会记下国家和世界的基线。主持人编辑事件、领地或国家策略，「保存」后重载仍在当前回合。「结束回合」先检查政治等阻塞，随后结算国库、项目和研究，比较事实，生成分国报告与大事纪。浏览器测试实际走过第 0 回合保存、重载、进入第 1 回合、撤回第 0 回合和再次结算。国家报告和共享档案的受众也是导出逻辑的一部分。[示例初始化](../ASRE/src/app.js#L1196) · [结算与撤销](../ASRE/src/app.js#L329) · [分国报告](../ASRE/src/nation-reports.js#L345) · [按受众封装](../ASRE/src/documentation.js#L288)

在内置双国世界里，我给两国加了一条木材贸易，约定每回合收支 3。买方有名额时，结算后双方国库为 **84.5 和 60.5**。只把买方贸易名额调为零，路线锁定，双方国库变为 **81.5 和 63.5**。界面里的可用资源来自供给减需求，贸易按有效路线计入双方收支。这套规则适合主持人快速回答「这份协议本轮算不算，双方各记多少」。[贸易名额](../ASRE/src/material.js#L209) · [收支与资源汇总](../ASRE/src/material.js#L325) · [结算](../ASRE/src/material.js#L390)

政治也有约束。示例里艾岚联邦的执政方有 5 点支持阶层力量，加 2 点行政力。原项目维护费为 2，再加入维护费为 6 的项目，程序就报告超额 1 点，结束回合的入口会要求主持人处理。至于阶层为什么愿意继续支持执政方、选举到期选谁，这一版给主持人保留了解释和裁定空间。AI 国家代理写在后续设计中。当前可核对的长期维护代价，是全世界复制保存和界面、规则之间的耦合。仓内审查已记录整轮撤销与后续编辑竞争等问题，重构任务仍处于规划阶段。[政治点数和阻塞](../ASRE/src/civic-rules.js#L39) · [内置阶层与项目](../ASRE/src/civic-rules.js#L370) · [选举待裁定](../ASRE/src/civic.js#L439) · [架构审查](../ASRE/docs/architecture-review.md) · [AI 推演方案](<../ASRE/异常格律/A.S.R.E. AI 推演实现方案.md>)

## SimulatorMosire 的经济实验给出了什么

SimulatorMosire 的经济思路可以沿三次提问来读。它的理想设计把生产方式、生产资料、家户的劳动位置、剩余产品归属和债务放在同一条链上，目标包括通过资产处置或制度变迁改变阶层位置。源码和实验只应在各自验证的范围内使用。[政治经济学目标设计](../SimulatorMosire/POLITICAL_ECONOMY_DESIGN.md#L11)

| 尝试 | 观察 | 对新项目的意义 |
| --- | --- | --- |
| 先算清一地能养多少人 | 9 月的聚合版按地块面积、亩产、人口和口粮算供需。文档复算发现，旧参数放到选定三国，周期净产只相当于需粮的约 4%。当时的开局参数就足以决定大面积缺粮 | 开局先出一张物量表。如果设计的是可正常运作的产区，应当能指出居民靠哪里供养、缺口由多少进口补齐。[早期参数核算](../SimulatorMosire/docs/superpowers/specs/2026-09-25-aggregate-economy-v2-design.md#L24) |
| 让制度决定谁分得收成 | 10 月的测试模型让地主、农户和织户面对同一歉收。正常收成 1,910，冲击后为 764。第 90 轮定额实物租仍是 **410**，215‰ 的分成租降为 **164**。雇工制下还可以观察经营者库存和现金欠薪。这次复跑读到了同样的租额 | 这是很便宜的机制对照。换一条合同，保持收成相同，直接检查损失落到谁手上。它适合做新项目的独立基准样例。[租制探针代码](../SimulatorMosire/simos-economy/src/test/java/io/mosire/simos/economy/market/ProductionModeEconomyProbeTest.java#L159) · [历史实验设定](../SimulatorMosire/docs/superpowers/reports/2026-10-05-tenancy-wage-cycle-results.md#L45) |
| 让家庭与市场逐日运行 | `full` 经济路径按日组织生产、消费、收获、工资，并在市场日做清算和撮合。正式代码可根据土地或耐用生产资料派生一项所有者分类，影响某些生产岗位的可选资格。工资测试中，应付 100、手头只有 4，余下 96 成为零息工资债 | 生产、市场、资产权利和债务接起来后，今天没拿到的钱会改变明天的处境。当前产品启动默认采用 `editor`，经济等领域在该模式暂停。10 月另有单格工资与迁移等侧线，例如 `feature/endogenous-vacancy`，其提交没有进入本次检查的 HEAD。[日结算编排](../SimulatorMosire/simos-economy/src/main/java/io/mosire/simos/economy/time/EconomyDayPipeline.java#L60) · [岗位资格测试](../SimulatorMosire/simos-economy/src/test/java/io/mosire/simos/economy/time/CarrierC1OwnershipClassTest.java#L75) · [工资债测试](../SimulatorMosire/simos-economy/src/test/java/io/mosire/simos/economy/time/W3WageSettlementTickIntegrationTest.java#L95) · [启动配置](../SimulatorMosire/simos-app/src/main/java/io/mosire/simos/app/EditorProfile.java#L5) |

有一个机制取舍尤其适合带回 WorldSimulator。旧煤钢内核在**开工前**用现金工资预算限制生产批次。SimulatorMosire 在**工资已经到期后**把付不出的部分记成雇主的负债。这两条规则在各自的时点都成立。放进同一局，就要决定企业有没有权赊欠工资开工、工人凭什么接受、财政担保会把风险转给谁。合同能同时改变开工量和家庭现金，玩家就有理由为它谈判。[旧内核的工资预算](../WorldSimulator_old/src/main/java/io/github/c1589190/worldsimulator/economy/EconomyProduction.java#L58) · [工资结算实现](../SimulatorMosire/simos-economy/src/main/java/io/mosire/simos/economy/time/WageSettlement.java#L53)

长跑留下了另一种验收手段。我重读归档 CSV，360 行状态全为 OK，共有 5,896 笔市场成交。末日工资应付 6,294 个最小单位，实际支付为 0。这组读数适合拿来追查雇主现金、劳动参与和融资条件。对模型而言，顺利推进一年、总账平衡、家庭取得足以维持生产的收入，是三项各自需要证据的判断。[32 格历史运行数据](../SimulatorMosire/docs/superpowers/reports/2026-10-20-d032-rural-32hex-360d-rf6a/rural-32hex-360d.csv) · [运行条件及指标口径](../SimulatorMosire/docs/superpowers/reports/2026-10-20-d032-rural-32hex-360d-rf6a/summary.md#L41)

## 对投入使用差异的判断

我会看两种开发方式各自怎样定义「完成」。ASRE 有一桌已经有规则、有样表的文字推演。把一个现实动作从原文录入、规则检查做到报告分发，主持人就能少做一件事。剩余歧义可以在桌上裁决。旧项目的一项机制则常常要一直做到可信数据、角色授权、领域校验、分支回放才算完成。这换来了很难事后补齐的可核查性，也使第一次独立开局需要更多前置劳动。

这能解释一部分使用门槛。两方的使用者、剧本和目标都不同，现有证据不足以把两种采用结果归结为单一原因。对 VibeCoding 最有用的借鉴是改变给开发 Agent 的验收题。例如把「补充贸易系统」换成「新主持人打开示例，向两国说明一批货为什么没到，让其中一方作出下一步选择，退出重开后还能接着玩」。这样会自然暴露缺的是按钮、权限、经济规则、资料，还是一段难懂的报告。

## WorldSimulator 可以怎样建模

**讨论具体制度时，先说明谁有权做什么。** 例如比利时想把有限的进口煤优先给钢厂，钢厂能维持生产，居民需要承担取暖缺口，财政可以出钱补偿。让剧本规定谁能调配、谁能拒签、补偿从哪本账出、协议何时失效。这样一项政治制度就能改变下一轮可执行的动作。居民份额与协商权是这里提出的新规则。制度建模可参考 Ostrom 对参与者、位置、行动、信息和收益的拆解。[Ostrom 的制度分析框架，第 414–415 页](https://www.nobelprize.org/uploads/2018/06/ostrom_lecture.pdf#page=8)

**把一定成立的账和有争议的行为假设写清楚。** 同一批煤在出库、在途、入库之间有去向，同一笔补偿有付款方和收款方。库存是时点量，生产、工资和税是期间流量。居民如何反应、厂商是否减产、选举怎样改变联盟，适合写成有版本的剧本假设，可先用显式规则或有据的 GM 裁定。用同一开局改变一个参数，观察结论是否翻转。对账能检验实现，历史资料、方向性预期和敏感性试验才有助于检验行为假设。[旧项目宏观核算口径](../WorldSimulator_old/docs/superpowers/specs/2026-11-21-provincial-macroeconomy.md#L67) · [英格兰银行关于存量与流量一致的情景模型](https://www.bankofengland.co.uk/working-paper/2016/a-dynamic-model-of-financial-balances-for-the-uk)

**地图和时钟的精度跟着决策走。** 煤经过哪个口岸、何时到厂会改变政策可行性，这里值得模拟线路和日期。工资谈判可以按产区，拨款可以按财政期，决策席可以每周收到一次简报。对每个关键量显示来源、适用日期和估算范围，开局缺数时可以选择标明来源的剧本假设。历史资料优先补那些足以改变选择的数据。借用 ODD 的做法，剧本开头可以写清要解释的现象、观察尺度和结算顺序。[ODD 模型描述协议](https://www.jasss.org/23/2/7.html)

**人和 Agent 使用同一种席位。** 人读到「预计周五断煤」，Agent 收到带相同可见字段的简报。两者都能维持原案、从给定选项中改案或提交理由。内核试算预算、货物和权限，主持界面集中显示需要判断的冲突。获准的操作、人工裁定、依据和生效时间一起入档。重放复用当时的提交与裁定，分叉后从分叉点的可见历史开新会话。这保留了你原先很重要的想法，即观察决策者面对有限信息时会做什么。[原设计关于分支与 Agent 记忆的裁定](../WorldSimulator_old/docs/superpowers/specs/2026-11-17-worldsim-architecture-design-source.md#L332)

## 候选讨论顺序

从物质生活条件出发，先明确沙盘应让参与者做什么决定、观察什么变化，再用小例子检验需要哪些数据。地理功能明确后再选底图类型。人口粒度、阶层定义和首个剧本也留待对应议题决定。

| 次序 | 先回答的问题 |
| --- | --- |
| 1. 需要哪些地理功能 | 务农者进矿、留村通勤或举家迁居时，哪些结果应当可以区分？先试算城乡和行业表能回答的问题，遇到实际需要距离、面积、通路或边界的决定，再比较底图形态。 |
| 2. 人口与社会关系 | 人住在哪里、到哪里劳动、通过什么单位共同生活？哪些差异需要保留到个人、家户或群体，哪些可以按地区汇总？同时讨论土地、工具的占有与劳动关系，给阶层分类提供依据。 |
| 3. 生产、分配与再生产 | 谁组织劳动，产出归谁，工资、租金、税和债务如何结算？本期分配怎样影响下一期的生活、劳动和生产资料占有？用这些过程回查人口与阶层的表达是否够用。 |
| 4. 社会意识、组织与国家政治 | 利益差异怎样经由信息、经验和组织转化为集体行动？哪些主体能制定和执行规则？产权、税制和公共投资又怎样改变下一期的物质条件？ |
| 5. 国家间关系与地缘政治 | 让已具备内部结构的政治共同体发生贸易、协商和冲突，讨论港口、通行权、条约和依赖关系如何改变各方的可选行动。 |
| 6. 军事 | 前几步记录人口、财政、生产和运输各能承担多少动员。到这里再决定军队如何组织、行动和消耗，以及控制权变化怎样作用于居民和经济。 |

讨论次序和世界运行中的因果反馈可以同时保留。例如一项租佃法会改变地租和经营权，继而改变家庭下一季的生产选择。各层规则初定后，可以在纸面上推演这样的变化，再决定实现方式。

### 地图讨论 · 资料只到大区时，矿城怎样独立成区

剧本运行中可以拆分地区。“县”举例说明希望观察到的地方差异，地理计算、人口统计和经济统计各自可以使用不同的空间范围。下面以划出矿城为例说明资料如何归集。底图类型等实际功能明确后再选。

| 空间单位 | 它回答什么问题 | 可以用什么资料 |
| --- | --- | --- |
| 地理计算用的位置和通路 | 矿井在哪里，河流从哪里经过，货物从哪个车站运出？渡口、城区或设施在哪些决定中需要单独定位？ | 地形、聚落、设施位置、交通图。剧本只掌握大致位置时也可以登记 |
| 人口统计区 | 某日、某种口径下，有多少人住在这个范围？ | 全国、省、普查区或少数城市的记录，各自保留日期、当时的边界和常住、在场等口径 |
| 经济统计区 | 某段时间、某个范围内，生产、就业或贸易各是多少？ | 矿区年产量、港口吞吐、按工作地统计的就业、按省统计的收成。每项沿用自己的范围，同一地方可以出现在不同报表里 |

市场区另有用途。它描述生产者和居民到哪里交易、参考哪里的价格，可以跨过若干统计边界。一张矿区产量表本身没有说煤销往何处。SimulatorMosire 已经把拆区时的成员格变更，与市场区所用的集散点、成员格、法定货币和价格参数分别表达。这部分经验可以继承。[地区拆分](../SimulatorMosire/simos-map/src/main/java/io/mosire/simos/map/ops/RegionOperations.java#L270) · [市场区定义](../SimulatorMosire/simos-economy-api/src/main/java/io/mosire/simos/economy/api/market/MarketZone.java#L90)

**史料允许按取得时的范围直接入账。** 旧剧本采用了萨尔 1935 年 6 月 25 日的常住人口总数 810,987。检查开局提交包，地图上六条人数均标为估算，复加恰为 810,987。六格的分布参考了 HYDE 的 1930 年重建网格。萨尔当年硬煤年产 10,614 千吨这条记录保留了全矿区总量，地块分配为空。但它的空间地址只写到德国，“萨尔”写在指标名里。新模型可以让“当时的萨尔矿区”直接成为这条观察的范围，矿井位置和各矿分项可以分别补录。年产可供校准下一年的生产，开局仓库有多少煤还需要库存资料或剧本估计。[普查原页](https://www.statistischebibliothek.de/mir/servlets/MCRFileNodeServlet/DEAusgabe_derivate_00001307/Wirtschaft_und_Statistik-1935-24.pdf#page=36) · [旧剧本空间分配依据](../WorldSimulator_old/docs/superpowers/reports/2026-11-21-germany-1936-detail-recon.md#L21) · [矿区产量记录](../WorldSimulator_old/runtime/scenario-1936/germany-detail/submission/scenario.json#L21671)

**画出矿城后，各项数量按自己的依据细分。** 能用已有地块拼出矿城，就只记录新范围和生效日期。需要切开一个地块时，保留新旧地块的对应关系，既有普查仍可按原边界查回。划界本身产生的迁居人数为零。对同一时点、同一口径的人口，已分别定位的人数加上区内住址待分的人数等于全区总数。待分的人也参加大区的粮食需求等计算。重叠报表可以校核同一批人或物，汇总时只计一次。

例如模拟内某矿招了 500 名此前务农的邻村居民，其中 200 人搬进矿城，300 人继续从邻村通勤。这次招工让煤矿就业增加 500，矿城居民增加 200，全区人口净变动为零。矿城原有居民即使只知大概，这些变化仍能追踪。若剧本要计算只在城内按人发粮的支出，才需要用同期户数、住房等线索估计矿城人口，从区域总数中划出同一份额。依据太少时可以比较两种明确标注的开局假设。若结论随之翻转，镇级人口才值得优先考证。

### 社会分工 · 用阶级、阶层、行业与居住地分别追踪变化

这一轮讨论的功能是观察劳动从农业转到矿业以后，生产和家庭生活各怎样变化。按剧本采用的阶级口径，雇农受雇下矿可以延续原有的工资劳动关系。自耕农进矿后，家中仍经营土地、农闲兼工，与失去独立经营条件后全家依靠工资生活，是两种不同的变化。SimulatorMosire 的设计记录也提出由生产资料占有与产品分配推导阶级。[旧项目对阶级和城乡的设计记录](../SimulatorMosire/docs/superpowers/specs/2026-09-27-relations-first-architecture.md#L4)

美国 1940 年人口普查表 18 可以直接用作特定时地的参照。在这张 14 岁及以上就业者表中，煤炭开采业共 527,025 人，城居 137,732 人，居于乡村非农场和乡村农场的分别为 326,617 和 62,676 人。按当年普查定义，乡居合计约 74%。同期城居的农业雇工及农场领班有 134,456 人。另有统计按受雇、自营等身份分类，可为阶级推定提供依据。普查给出一个时点的构成，转业与搬家分别发生多少次，需要连续记录或剧本假设。[普查表 18，印刷页 48](https://www2.census.gov/library/publications/decennial/1940/population-volume-2/33973538v2p1ch2.pdf#page=44) · [就业身份的口径与年份差异](https://usa.ipums.org/usa-action/variables/CLASSWKR)

#### 阶级与阶层怎样进入表格和结算

阶级按生产关系判定。要知道谁实际掌握土地、矿井和工具，谁组织或出售劳动，谁支配剩余产品。本例采用的阶层口径进一步区分在这些关系中长期处境有别的群体。例如同为受雇矿工，常年工有保底工资，临时工按出工日领钱。这是本例的用工制度。SimulatorMosire 已有的资产分类可以判断家户是否持有土地或指定的生产资产。要区分有一点地、仍主要靠出卖劳动力的家户，小规模独立经营的家户和雇工经营的业主，还须知道这些资产怎么用、谁付工资以及产出归谁。[旧项目的阶层设计](../SimulatorMosire/POLITICAL_ECONOMY_DESIGN.md#L87) · [资产分类的实际判据](../SimulatorMosire/simos-economy-api/src/main/java/io/mosire/simos/economy/api/classes/HouseholdOwnershipFacts.java#L69)

沿用同一架空地区的 100 名就业者。前例给定农业 60 人、采矿 40 人、城居 30 人和城居采矿者 24 人。下表各阶级、阶层及其城乡人数是补入的剧本设定。表内人数按主要生计互斥统计。矿井由区外矿主所有，分配表仍要记矿主付出的工资和经营盈亏。家属随家庭统计生活需求。

| 阶级 | 阶层（本剧本口径） | 行业 | 城居 | 乡居 | 合计 |
| --- | --- | --- | ---: | ---: | ---: |
| 小资产阶级 | 自耕小农，靠家庭劳动独立经营 | 农业 | 4 | 36 | 40 |
| 无产阶级 | 雇农，靠受雇务农生活 | 农业 | 2 | 18 | 20 |
| 无产阶级 | 常年受雇的矿工 | 采矿 | 18 | 8 | 26 |
| 无产阶级 | 按日受雇的临时矿工 | 采矿 | 6 | 8 | 14 |
| 合计 | | | 30 | 70 | 100 |

从这个开局分别推演两次。两次都是 10 名乡居农业劳动者进矿做临时工，4 人迁城。农业与采矿就业均变为 50 人，城居就业者均为 34 人。

- 矿山招走 10 名雇农。雇农从 20 人减为 10 人，临时矿工从 14 人增至 24 人。在这 100 名就业者中，靠工资生活的无产阶级仍有 60 人。
- 10 名自耕小农失去足以继续独立经营的土地，此后靠矿上工资为生。按相同口径，小资产阶级从 40 人减为 30 人，无产阶级从 60 人增至 70 人。地权转交给谁、由谁经营要另行记账。若只是农闲兼工，保留自营和受雇两种生计，并按实际工日分配劳动。

同一职业内部也能发生阶层流动。把一名按日计酬的矿工转为有保底工资的常年工，矿业总人数与两大阶级人数都不动。下次停工时，合同会改变这个家庭收到的工资和矿主支出的工资。历史剧本可从雇佣身份、土地自有或租入、经营面积以及用工资料推估各组比例。农业普查以经营户或农场为统计单位时，应先换算口径，再和按人统计的就业表比较。虚构剧本则可以直接设定各组人数、产权和契约，让转业、失地、雇工与合同变化更新这些统计。[1940 年美国农业普查的经营权口径](https://www2.census.gov/library/publications/decennial/1940/agriculture/1940-census-agriculture-vol-3-chapter-03.pdf#page=5) · [普查中的就业身份](https://usa.ipums.org/usa-action/variables/CLASSWKR)

生活成本可从家庭的口粮、燃料和住房需求估算，结合居住地价格，分别记现金购买和自产自用。1935–36 年美国家计调查覆盖城市、村镇和农场，区分食物的货币支出与无现金支出取得的食物价值。当地平均支出还受家庭人数与收入影响，比较生活成本时可把同一个家庭、同一篮子放到两地计价。生产成本按工作地和技术另算，例如每吨煤所需工日、耗材与动力。旧剧本中已经有萨尔煤炭年产量，具体矿井的投入仍待估算。这种情况下，剧本可以先用行业平均或设定的投入量试算。[家计调查原报告](https://fraser.stlouisfed.org/title/family-expenditures-selected-cities-1935-36-4161/food-494389/fulltext) · [旧剧本中的矿业资料](../WorldSimulator_old/docs/superpowers/reports/2026-11-21-germany-1936-detail-recon.md#L27)

### 产业结算 · 同一地区的小农经营与雇佣制大农场

本轮讨论的方案以「地区内按某种生产方式组织的产业活动」为生产结算单位。一个地区可以同时有小农种粮和雇佣制农场种粮，两者的实物产量可加总，工资、地租和经营所得各循本部门的关系结算。小农可直接使用区域耕地、种子和农具，在地图上省去逐户建设施的工作。大农场设在哪里由剧本决定，设施提供的机时、作业面积等限制它的生产能力。具体到某一座设施的停工会改变推演结果时，可把该设施单列。SimulatorMosire 的设计里已经把产业技术、生产方式和生产组织写开，其手算测试也在一份总产出上结算劳动报酬、分成和固定租。[生产组织原稿](../SimulatorMosire/POLITICAL_ECONOMY_DESIGN.md#L157) · [分配测试](../SimulatorMosire/simos-economy/src/test/java/io/mosire/simos/economy/time/ProductionSettlementContributionHandCalcTest.java#L62)

产业表中每行的工时和收入都是该群体本期的总数。举例说，某地贫农这季可出工 1,000 小时，650 小时经营自家耕地，250 小时到大农场挣工资，余下 100 小时仍可使用。同一群体可以从两边取得所得，人口在居住统计里只算一次。每期给各部门分配的工时合计受该群体可用工时约束。农忙与农闲有区别的剧本按季应用这条约束。欧洲统计局的农业账户同样可以按农业汇总实际工时，并区分受雇与非受雇劳动。[农业经济账户口径](https://ec.europa.eu/eurostat/cache/metadata/en/aact_sims.htm)

生产先算实物。小农种粮的例算可取可耕地、现有工时能种的面积、现有种子能播的面积三者中的最小值，再乘当季实际亩产。机械化农场可加入机械与燃料在农时内能完成的作业面积。更多工时只有在劳动是瓶颈时才增加这道算式的结果。按本期价格可以给全部收成估值。自食粮和入仓粮分别记去向，收到售粮货款才增加现金。[SimulatorMosire 的三项生产约束](../SimulatorMosire/docs/superpowers/specs/2026-09-25-aggregate-economy-v2-design.md#L126)

本项目的分配以权力来源、生产资料的排他控制和实际索取为依据。前次讨论的三七开只演示一种由掌握土地准入的一方订立的分成租约，租额及收取顺位要由剧本写明。下面用相同基数对照不同条款。假定两个部门均售出当期收成，价格和已经完成的劳动不变。扣除已经耗用的种子、燃料等非工资生产耗费后，正常期各有 100 个货币单位用于分配，歉收期各剩 60。未耗用的口粮或留种能否免于收取，另看实际有效的权利。[权力、收入与变迁的当前草案](./distribution-and-transition-draft.md)

| 生产方式与约定 | 正常期分配（100） | 歉收期分配（60） |
| --- | --- | --- |
| 地主控制田地准入，对租户按上述余额收三成 | 地主 30，耕作者 70 | 地主 18，耕作者 42 |
| 同样由地主控制准入，委任管事先收定额租 30 | 地主 30，耕作者 70 | 地主 30，耕作者 30 |
| 雇佣制农场，已完成工时的应付工资为 70，经营者承担盈亏 | 雇工应得 70，农场主盈利 30 | 雇工应得 70，农场主亏损 10 |

雇佣农场若有现金储备，可以支付全额工资。若只有本期可用的 60 且无其他融资，则实付 60，留下欠薪 10。时薪、定额租和经营盈亏各有自己的计量依据。面板可以保留「阶层、投入工时、收入」三列，再给每笔收入注明谁凭什么取得多少实物或货币。「贫农／雇农」即使合并展示，也能分别查到账下的自营所得与工资。旧项目的歉收实验中，同一次减产下定额租实收 410 单位粮，分成租实收 164，二者在正常收成时同为 410。[定额租与分成租试算](../SimulatorMosire/simos-economy/src/test/java/io/mosire/simos/economy/market/ProductionModeEconomyProbeTest.java#L208)

## 州住户、占领市场与经济法令裁定

2026-12-06

- 州是记录住户的最小地理单位。任意他国取得州首府实控后，在首府建立由实控方管理的临时市场，继承该州接管前生效的经济法令，并将该州住户纳入结算。实控方可以查看和修改市场法令。厂矿、库存与货运按各自所在地和通路结算。底图的 `manpower` 只供概览，市场人口从住户组汇总。
- 两个市场只有在实际管理的陆地省格接壤时才可合并，并须统一合并后生效的经济法令。隔海的市场始终分别结算，海运用于跨市场交易。已经合并的市场一旦被切断，在切断生效时直接按仍连通的范围拆分，各片继承拆分前的现行法令。仍有陆路可绕行时，单条线路中断只影响运输。
- 市场可以采用其他国家发行的法定货币，一国也可发行多种货币。修改法定货币只改变市场法令，住户持有货币的币种和余额不会自动转换。换汇由另行发生的交易或明确授权的操作记账。

**后续研究 · 法令执行效率。** 以后可分别记录法令规定和实际执行结果，先以法定税率、实际征收额和法币实际使用为例，研究行政能力、支付渠道和遵从情况如何影响执行效果。具体机制留待后续设计。

## 可供将来验算的场景

### 候选场景 A · 通行权变化

- **GIVEN** 两国和一笔已经发货的订单。
- **WHEN** 进口国在到货前撤销通行权。
- **THEN** 收货预览应指出受阻的线路、货物仍在途，以及可以由谁恢复授权。恢复通行后重试，只产生一份有效交割及对应款项。

### 候选场景 B · 钢厂该由谁垫工资

- **GIVEN** 两个分支有相同的库存、订单、现金与初始席位资料，剧本分别采用工资预付和经工人代表同意的延期支付。
- **WHEN** 企业现金不足以支付本期全部工资，却仍有原料和订单。
- **THEN** 预付分支列出可负担的产量。延期分支先要求获得同意，再按实际出工登记实付与欠薪。工人的简报能说明何时可追偿，财政席能看见同意担保会新增多少义务。合同、同意和追偿属于候选规则。

### 候选场景 C · 重开与交班

- **GIVEN** 两个获得不同情报的席位。
- **WHEN** 主持人重开存档，或同一席位从脚本换成人接管。
- **THEN** 订单、报告、待决事项和可见范围应接续。已保存回合的重放可以在模型服务离线时完成。

将来试用时，我最想问体验者的是「你下一轮准备改什么，为什么」。如果对方能指着一笔货款、一项授权或一个失去支持的群体作答，就有依据选择下一项值得加深的机制。
