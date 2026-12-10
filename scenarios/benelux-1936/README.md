# 1936 年比利时、荷兰、卢森堡上半年试局

开局为 1936 年 1 月 1 日。T1 是一季度结算后的 4 月 1 日，T2 是上半年结算后的 7 月 1 日。范围是三国欧陆本土。各国设政府、经济和军务三个常驻席位，使用独立凭证及获准简报。

| 国家 | 本土地图与市场区 | 人口锚点 | 政府与本土军务 |
| --- | --- | ---: | --- |
| 比利时 | 83 省，布鲁塞尔—安特卫普和瓦隆煤钢区 | 8,299,940 | 利奥波德三世，保罗·范泽兰。兵力总表 60,000 人为试局估计。 |
| 荷兰 | 109 省，港口腹地及南部林堡矿区 | 8,474,506 | 威廉明娜，亨德里克斯·科莱恩。本土常勤人员年均数 6,033 人作为开局代理。 |
| 卢森堡 | 6 省，米内特矿钢区 | 296,913 | 夏洛特，约瑟夫·贝希。1937 年志愿连员额 176 人作为开局代理。 |

领土导入自旧版研究底册，按当前底板复核陆地类型和州编号。荷兰底册的印尼占位州单独排除。人口是 1935 年统计锚点。三国均采用开局政府，试局上半年按实际交单和模型裁定发展。[历史边界对照](https://icr.ethz.ch/data/cshapes/) · [比荷人口统计](https://api.parliament.uk/historic-hansard/commons/1937/jun/23/european-countries-population-statistics) · [卢森堡普查](https://statistiques.public.lu/dam-assets/recensement/rp21-02-23-en.pdf#page=2)

比利时煤炭、铁矿和钢铁，荷兰煤炭，卢森堡铁矿和钢铁均有 1935 年生产锚点。年产量的四分之一用于初始化名义季度产能。实际开工由库存、工时、资金和市场决定。粮食篮子、期初现金、配方投入系数、库存、人口分区、各区报价、域外配额和铁路运力是公开的建模估算。使用统一校准币和千吨实物单位。域外账户是附在荷兰港口的有限进出口供需接口。[历史数值和出处](./history.mjs)

政府席管拨款，经济席管工业库存调拨，军务席管本土军需库存和隔离储备。部队在既有内核中以兵力总表入账，兵员从适龄人口划入现役。初始装备数量留空，军需储备属于试局参数。没有接入旧版编制树、战斗记录或历史战役脚本。权限按席位独立核对，各席只使用自己的账户、简报和授权。

当前试局给 198 个本土地图省份登记了法定归属、实控及市场区。经济以 5 个市场区、9 个生产单元和 5 类商品为粒度。逐省人口和生产明细、全国所有行业与地方财政史料仍待补齐。底图上的其他省份用于地图浏览，其状态不计入本试局。

原九席经济试跑通过 MCP 审发简报，各席拿到获准的地图、账户、库存、价格和执行授权。以第二轮比利时为例，政府席实收 83 省及 1 个账户，经济席实收 2 个锚点省、2 个市场报价和 5 个账户。装备、运输和结算信息也按席位范围投影。上半年 18 份原单均记录了 `gpt-6.1-terra` 模型来源。[简报投影](../../packages/runtime/src/visibility.ts)

政府编制试点覆盖比利时 6 月改组、荷兰职务兼任和卢森堡二读。日常启动仍沿用九席剧本，政府结构验收从独立副本分叉。[政府编制验收](#政府编制验收)

## 启动和推演

以下启动命令适用于 GM 审发流程。下方「上半年试跑」保留首版自动签发时的历史结果。[决策人模块设计草案](../../openspec/changes/archive/2026-12-09-separate-decision-agents-and-gm-delivery/design.md)

```bash
npm run scenario:benelux
WORLDSIM_RUNTIME_URL=http://127.0.0.1:4142 WORLDSIM_MAP_DIR=local_maps/compiled/europe \
  npm run preview -w @worldsim/workbench -- --port 5175
```

初始化程序默认读取相邻的 `WorldSimulator_old` 领土研究目录，可用 `--history` 指定它。用 `--dir` 启动新的独立存档。主持通过运行时的 `http://127.0.0.1:4142/mcp` 换绑九席、整备、确认并投递简报、开放受理和发布。启动输出的本地配置提供主持凭证及 Agent 角色。席位程序通过 MCP 领取简报并提交模型意图，使用独立的令牌映射。[通用 MCP 与模型连接说明](../europe-pilot/README.md#接入真实模型决策席)

## 上半年试跑

两季九席均使用 `gpt-6.1-terra` 通过席位 MCP 交单。共十八份提交，其中四份主动弃权。主持通过 GM MCP 发布到 1936 年 7 月 1 日，二十五项命令均实际执行。T0、T1、T2 重放一致。

- 第一季度从比利时发出的 458.061 千吨煤和卢森堡发出的 378.832 千吨铁矿在第二季度到货。
- 比利时钢产量从 741.250 降至 179.098 千吨，期初铁矿是瓶颈。卢森堡从 459.209 降至 91.842 千吨，期初煤炭是瓶颈。到货按内核运输阶段入账。
- T1 角色说明中的金额示例被政府席采用。T2 改用格式占位符，席位在当期输入读取本席近期事实回执。

## GM 审发流程复验

2026-12-05 使用新存档复跑 1936 年上半年。GM 通过 MCP 审阅并分席投递行动简报，开放受理后才启动模型席进程。两轮九席均用 `gpt-6.1-terra` 交单，共 18 份原单、7 份主动弃权、15 项命令获准并执行、3 项意图暂缓。与居民供应目的不符的军务收货请求留待补充说明。

| 节点 | 剧本日期 | 节点摘要前缀 | 实际执行 | 守恒误差上限 |
| --- | --- | --- | ---: | ---: |
| T1 | 1936-04-01 | `7a7da02a` | 12 | 2.91 × 10⁻¹¹ |
| T2 | 1936-07-01 | `32d26df8` | 3 | 5.82 × 10⁻¹¹ |

第二轮用上一轮的独立记忆库重启模型进程。比利时政府席在原单依据中引用上一轮已生效的 3000 和 2000 校准币拨款，明确暂缓追加。荷兰军务席按上轮入储量及当前可用粮油决定维持库存。T0 至 T2 一并通过 MCP 离线重放。记录目录为本地 `.local/benelux-reviewed-acceptance/`。

## 政府编制验收

使用独立 SQLite 副本运行。先用 `npm run typecheck` 构建运行时。以副本路径启动 `packages/runtime/dist/cli.js serve`，用 `WORLDSIM_RUNTIME_URL` 将工作台连到该实例。下列脚本只通过 GM MCP 执行对局操作，凭证文件用于运行时认证。

```bash
node scenarios/benelux-1936/government-rehearsal.mjs prepare \
  http://127.0.0.1:4163 <主持凭证文件> <演练分支>
```

脚本重放旧局并从 4 月 1 日分出新分支。它载入三国编制和当时有效的法定程序，接入已有经济主体和明确迁移的席位。比利时及荷兰的三个旧通用席由职务席接续，卢森堡军务总署保留为旧独立席位。未知档案继续留空。卢森堡机关表决使用明确标识的合成代表，劳动事务承办变动为程序演练。

切到演练分支的「政府编制」，选择比利时，把财政、国防、外交的继任安排加入同一批次。以 1936 年 6 月 13 日为生效日期，登记内阁形成提案、国王批准及首相副署，选择「发布已批准方案」并审签。继任者是亨德里克·德曼、亨利·德尼和保罗-亨利·斯巴克，首相范泽兰留任。发布后可进入待审发件箱查看草稿。保留至少一份首相席的政府通知为待审，供演练脚本核对。

```bash
node scenarios/benelux-1936/government-rehearsal.mjs finish \
  http://127.0.0.1:4163 <主持凭证文件> <演练分支>
```

脚本以空受理名单演练新分支的第二季度结算并重放，核对 7 月 1 日仍为 T2。历史三节点的原状态和摘要全部保留。模型实跑数据仍见上一节。

### 常用 GM MCP 参数

| 工具 | 示例 |
| --- | --- |
| `gm_query_government` | `{"branch":"government-1936","country":"BE","date":"1936-06-12"}`。也可用 `node_hash` 查同日某个具体节点 |
| `gm_search_government_nodes` | `{"branch":"government-1936","country":"NL","query":"科莱恩"}` |
| `gm_save_government_draft` | `{"branch":"government-1936","change":{"country":"BE","date":"1936-06-13","mode":"correction","reason":"统一名册译名","evidence":{"source":"剧本名册","status":"verified"},"operations":[{"kind":"edit_node","node":"finance","name":"财政部长"}]}}`。用 `previous` 指明上一草稿版本 |
| `gm_record_procedure_step` | `{"branch":"government-1936","country":"BE","date":"1936-06-13","reason":"登记王室批准","evidence":{"source":"剧本档案","status":"verified"},"step":{"kind":"record_step","case_id":"june","step":"appointment","mode":"vote","votes":[{"office":"sovereign","person":"leopold","choice":"yes"}]}}`。返回待预览的草稿 |
| `gm_preview_government_change` / `gm_commit_government_change` | 预览输入 `draft_id` 和 `version`。确认输入同一引用及预览返回的 `digest` |
| `gm_list_delivery_drafts` / `gm_approve_delivery` / `gm_deliver` | 逐份审阅政府变更和交接草稿。确认及投递使用明确的草稿版本及摘要 |

## 议会与选举验收

### 场景资料

- 比利时众议院录入 1932 年 187 席作为换届前名册，并导入 1936 年 30 个选区的票数、选举人、废票和党派席额。1936 年有效票 2,362,436，合计 202 席，逐党票数和席额与全国表对账。保留选区与党团，姓名缺失的议席仍计入席额，界面省略姓名。划界变化按选区和新旧席位登记。`results_only` 指按公布结果认证。历史省级联票程序和候选人优先票尚缺复算输入。试局用 5 月 24 日作为公告上的提名截止，6 月 2 日作为就职边界，均用于演练。[1932 年内政部结果](https://verkiezingsresultaten.belgium.be/xml/1932_Chamber.xml) · [1936 年内政部结果](https://resultatselection.belgium.be/fr/election-results/chambre-des-repr%C3%A9sentants/1936/royaume/164071) · [1936 年选区 XML](https://verkiezingsresultaten.belgium.be/xml/1936_Chamber.xml)
- 党派负责人、联合委托和地方政府与真实职务分别登记。比利时三党和安特卫普、列日两个市政府共五个主动决策人。两市财政初始化为独立零余额账户，原试局资金仍由原账户持有。荷兰第二院按统计局 1933 年党派合计登记 100 席。卢森堡众议院按 1934 年部分改选后的 54 席登记，采用资格取消后工人党获该席的口径。荷卢暂以党派汇总填席，个人与选区名单留待核实。[荷兰统计局](https://www.cbs.nl/nl-nl/cijfers/detail/37993) · [卢森堡议会辩论档案](https://www.chd.lu/fr/chamberblietchen) · [卢森堡 1934 年选举汇总](https://en.wikipedia.org/wiki/1934_Luxembourg_general_election)
- 政治演练中的五席由验证脚本用席位 MCP 交单。绑定中的 `human` 表示允许真人客户端操作，同一接口也供测试脚本使用。政治席的实发议程包括议案正文、可用委托、项目报价和表决名册。各政治主体的常态地理、经济与账面视角仍需按授权接入。[验收脚本](./politics-rehearsal.mjs) · [政治议程](../../packages/runtime/src/political-workspace.ts)
- 下院议席、古典两院制的法定机关及政府职务使用不同编号。比利时参议院总法定席额为 167，含直接、间接和增选类别。荷比的上院政党名册另需补齐。试局中的拨款、配套资金和工程维护内容均为合成设定。[比利时参议院资料](https://www.senate.be/home/sections/geschiedenis_en_erfgoed/AES-SU/art-5-4_fr.html)

### 通过 GM MCP 和工作台复现

拿现有试局的独立 SQLite 备份和本地主持凭证启动运行时。目录需有 `campaign.sqlite` 和 `credentials.json`。以下命令使用示例端口。

```bash
npm run typecheck
WORLDSIM_OBSERVE_CREDENTIALS=.local/politics-acceptance/credentials.json \
WORLDSIM_MAP_SUBSTRATE=local_maps/compiled/europe/substrate.json \
node packages/runtime/dist/cli.js serve .local/politics-acceptance/campaign.sqlite 4282
```

另开命令行，从 1936 年 4 月 1 日的旧局节点分叉，初始化三国并输出供导入的数据。

```bash
node scenarios/benelux-1936/politics-rehearsal.mjs prepare http://127.0.0.1:4282 .local/politics-acceptance politics-1936
WORLDSIM_MAP_DIR=local_maps/compiled/europe WORLDSIM_RUNTIME_URL=http://127.0.0.1:4282 \
npm run dev -w @worldsim/workbench -- --port 5182 --strictPort
```

- 观战入口为 `http://127.0.0.1:5182/?branch=politics-1936&politics=elections`。将 `politics` 改为 `legislature` 打开议会。增加 `node` 查询参数可定位具体版本，时间线也可切换节点。
- 连接主持凭证，进入「选举」，导入验收目录中的 `browser-import.json`，保存并预览。刷新后可恢复同一版本。按 5 月 24 日冻结并认证，按 6 月 2 日就职。
- 从外部 GM MCP 查询 `query_politics({ branch, node_hash })` 或 `query_politics({ branch, date })`。议事通知通过 `gm_stage_political_agenda({ branch, matter, actors })` 建稿。收单范围由实发消息限定。提交原单后由主持选择相应编号，再经 `gm_save_political_intake`、预览和审签入账。
- 完成就职后执行下列脚本。它用五个独立席位 MCP 客户端提交演练意图，经主持发布并执行付款，最后校验两个分支的冻结记录。

```bash
node scenarios/benelux-1936/politics-rehearsal.mjs finish http://127.0.0.1:4282 .local/politics-acceptance politics-1936
```

## 比利时人口分组演示

用独立存档启动人口演示。开局只细分比利时，保留布鲁塞尔—安特卫普和瓦隆煤钢区的人口总量和居民总现金。各组开局份额、用工、收益合同均为本试局估计。

| 市场区 | 人口组及开局人口份额 |
| --- | --- |
| 布鲁塞尔—安特卫普 | 农业自营户 20%、受雇农工 15%、城市工薪户 60%、资产收益户 5% |
| 瓦隆煤钢区 | 农业经营户 12%、煤钢工薪户 43%、其他工薪户 40%、资产收益户 5% |

煤钢工薪户关联煤矿、铁矿和钢厂的岗位。港口和铁路工作按已配置的承运单位支付工资。农业经营户使用从原粮食产能划出的生产资料并取得销售收入。资产收益户持有部分生产资料并按合同收取租金。人口结转、市场出清、工资、产权收入和口粮消耗均经过同一季度结算。

启动运行时后，在另一终端运行复验脚本。脚本只接受全新的演示存档，通过 GM MCP 审发简报并推进两季，两席由验收程序明确弃权，方便观察内核的结算演变。

```bash
npm run scenario:benelux -- --population-demo --dir .local/population-example --port 4284
node scenarios/benelux-1936/population-rehearsal.mjs http://127.0.0.1:4284 .local/population-example
WORLDSIM_RUNTIME_URL=http://127.0.0.1:4284 WORLDSIM_MAP_DIR=local_maps/compiled/europe npm run dev -w @worldsim/workbench -- --port 5184
```

工作台的「国家 → 比利时 → 人口」可切换 1936 年 1 月、4 月、7 月节点。点人口组查看收入来源、年龄构成、关联用工和现金维持期。岗位数量只覆盖试局已建模的部门。可见性测试同时核对了正式发件之前的拒绝、经济席实收八组和政府席的空投影。[设计与验收项](../../openspec/changes/archive/2026-12-09-add-population-cohort-timeline/design.md)

## 本币和跨币清算演示

启用 `--currencies` 后，比利时以 BEF、荷兰以 NLG、卢森堡以 LUF 记账。工资、期初价格和现金按同一开局尺度换成本币。1 校准币对应 1 BEF 是演示尺度。各币清算储备采用折合 18,000 BEF 的独立种子余额，列入开局各币种守恒。历史报价与假设见 [多币架构](../../openspec/changes/archive/2026-12-09-add-multi-currency-settlement/design.md)。

```bash
npm run scenario:benelux -- --currencies --population-demo --dir .local/benelux-fx-demo --port 4285
node scenarios/benelux-1936/currency-rehearsal.mjs http://127.0.0.1:4285 .local/benelux-fx-demo
WORLDSIM_RUNTIME_URL=http://127.0.0.1:4285 WORLDSIM_MAP_DIR=local_maps/compiled/europe npm run dev -w @worldsim/workbench -- --port 5185
```

比利时国家经济页可查看汇率、生效日、跨币货款和运费。地图报价支持本币和基准币视图。主持可在下一轮期初整备时对汇率预览和审签，再确认分席简报。

验收从同一开局推进两季。历史平价分支首季瓦隆从卢森堡进口铁矿石 378.8 千吨，反事实分支把 LUF 对 BEF 提高 25% 后为 281.5 千吨。两支分别逐币守恒并重放。原始单币存档另做兼容重放。[美国、英国和欧陆独立复验](../atlantic-fx/README.md)
