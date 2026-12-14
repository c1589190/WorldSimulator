# GM 从基础地理资料建局

方案 A 可以从没有国家、人口和账户的底图开始。主持在 WS 的 MCP 中预览、确认、发布，随后由同一个运行器负责席位、讨论、交单和结算。操作时先阅读[主持规程](../skills/gm-turn-adjudication/SKILL.md)和[方案 A 指南](multi-agent-guide.md)。工作目录只能放在 `.local/` 内。

## 1　启动与工具发现

```bash
npm run scenario:default:pilot -- --author --dir .local/valley --port 4140 \
  --run-id valley-01 --rounds 1 --mock-llm --export-node --serve
```

出现 `"phase":"authoring"` 时建局服务已就绪。`--mock-llm` 适合离线试局。已配置真实路由时去掉它，在正式启动时确认调用模型。`--serve` 让本次推演结束后仍能在同一端口复盘。政治审签沿用方案 A 的 `--political-review` 和主持值守流程。开始建局时设置，等到正式启动才会发出模型请求。

MCP 客户端连接 `http://127.0.0.1:4140/mcp`。命令行可用以下便捷函数，它只调用仓库自带的主持 CLI。其他端口相应修改。

```bash
function valley_editor() {
  npm run --silent gm:mcp -- --runtime http://127.0.0.1:4140/mcp \
    --credentials .local/valley/author-credentials.json "$@"
}
valley_editor gm_scenario_status
valley_editor gm_scenario_guide
valley_editor --describe gm_scenario_preview
valley_editor gm_scenario_geography '{"map":"grid","view":"states"}'
valley_editor gm_scenario_geography '{"map":"grid","view":"provinces","state_ids":[1],"limit":8}'
valley_editor gm_scenario_map '{"map":"grid","layer":"states"}'
# 也可另存为 .local 内的新文件
valley_editor --image-out .local/valley-states.png gm_scenario_map '{"map":"grid","layer":"states"}'
```

`status` 返回版本、底图内容摘要、缺项、最近批次依据和下一步。`guide` 包含可直接使用的最小示例及经济假设。`--list` 列全套工具，`--describe` 查单项字段。`grid` 是随仓库提供的 6×4 架空底图，三个州各八块陆地。装有欧洲底图时还可选 `europe`。自备的已编译底图通过 `WORLDSIM_MAP_SUBSTRATE` 装载。底图只提供几何、邻接和地名，不带有预填的 1936 年世界。

用 `search`、`state_ids`、`province_ids`、`bounds`、`country`、`zone` 或 `unassigned` 筛选，`view` 支持 `states`、`provinces` 和 `railways`。传入下一页的 `offset=next_offset` 继续，每页最多 100 行。地图 `layer` 可选 `states`、`owners`、`controllers`、`zones`、`districts`。`bounds` 用原图像素的 [左, 上, 右, 下]，可取地块的返回范围。MCP 直接给出 PNG，CLI 返回工作目录下的文件名和图例。

## 2　从空白版本录入

先选择底图和开局日期。人数、产业和任职允许分批补。各表按本表内全局唯一的 `id` 引用，区、职位等跨国也要使用不同编号。每批必填 `base_version` 和 `evidence`。`verified` 用于已核实材料，`estimated` 用于估计和架空假设，`unknown` 用于缺口。可为每一行单独提供 `evidence` 覆盖本批依据。

```bash
valley_editor gm_scenario_preview '{
  "base_version":0,
  "scenario":{"title":"河谷","date":"1900-01-01","map":"grid","months_per_turn":1},
  "evidence":{"status":"estimated","source":"架空地理与人口假设"},
  "upsert":{
    "countries":[{"id":"AA","name":"河西","system":"executive","currency":"A","exchange_rate":1}],
    "zones":[{"id":"West","name":"西区","country":"AA","state_ids":[1],"population":1000,
      "industries":[{"good":"grain","monthly_output":1000,"unit":"袋"}]}],
    "offices":[{"id":"chair","country":"AA","title":"主席","person":"李甲",
      "authority":["fiscal","trade"],"proposer":true,"approval_weight":1}]
  }
}'
```

把工具实际返回的 `preview` 填入下列命令，保留 `sha256:` 前缀。出现 `committable:false` 或参数错误时，按返回的表和行改正本批重试。

```bash
valley_editor gm_scenario_map '{"preview":"<preview>","layer":"owners"}'
valley_editor gm_scenario_audit '{"preview":"<preview>"}'
valley_editor gm_scenario_commit '{"preview":"<preview>"}'
valley_editor gm_scenario_status
valley_editor gm_scenario_records '{"table":"zones"}'
```

下一批以当前 `version` 为 `base_version`，可省略 `scenario`。`upsert` 中同编号的行将被**整行替换**，先用 `records` 读取原行。要修正归属时一并检查行政区、实控和交通引用。删除用 `"remove":[{"table":"controls","id":"border"}]`。两批不能互相覆盖，已确认的同一预览可安全重试。撤销时单独提交 `{"base_version":3,"restore_version":1,"evidence":{"status":"estimated","source":"复核后撤销改划"}}` 到预览工具，检查后确认即得到版本 4。重启建局服务用同一目录和 `--author`，从 `status` 恢复。

| 表 | 录入约定 |
| --- | --- |
| `countries` | 国家编号用大写字母开头。`exchange_rate` 为每单位本币折合的共同记账单位。`system` 可选 `executive`、`parliament`、`council`，后两种要给 `chamber_size`。可在 `fiscal` 写国库余额、常设预算、税率、债务上限、银行资本与月利率等 |
| `zones` | 一行一区。州与地块选择取并集，可用 `exclude_provinces` 排除。`anchor` 定位经济节点。`population` 按人，`industries` 按商品和月满产量。可录单位、用途、单价、时薪和单位原料消耗。原料也必须有商品登记。显式空数组表示无产业。缺失人口和产业只能保存待补版本 |
| `districts`、`controls` | 行政区按国家和地块单列。法定归属、实际控制默认同市场区所属国，例外以 `owner`、`controller` 单独覆盖。行政区须与法定归属一致。未划入市场区的地块留空 |
| `links` | `from`、`to` 为两个区的编号，单向连接。`capacity` 按月，`freight`、`tariff` 按单位，`delay` 按月。可提供连续 `path` 以及 `land`、`rail`、`mixed`、`maritime` 等方式。缺省在已分区陆地上寻路 |
| `offices` | 一行一职，`person` 必填。`person_id` 标识兼任的同一人。只为关键人物设 `mode:"ai_agent"`，代管职位用 `rule`。`authority` 仅勾选授权的 `fiscal`、`trade`，缺省不授权。`until` 约束任期。人事提案须设 `proposer`，审批票数取 `approval_weight`，有提案人时须配足法定多数。`objective` 和 `model` 可选，后者只放本地可解析的模型名。不要在任何字段中粘贴连接配置或凭证 |
| `parties`、`agreements` | 党派名称和议席数按国家登记，党派不会自动取得行政命令权。开局贸易协定填 `countries` 两国、`corridors` 的线路编号及从 1 起算的 `from_month`、`through_month` |
| `gaps` | `subject` 写未查明事项，`assumption` 写推演采用的替代假设或保留空白的理由。数值估计另填在业务行并注明证据 |

`guide.economy` 列出未提供详细资料时的人口年龄分布、劳动参与、初始余额和消费篮等假设。请核对量纲和总量，特别是把年产量转换到月。席位沿用 [decision-seat-play](../skills/decision-seat-play/SKILL.md)，具体信息和可执行命令受任期、辖区及委托限制。建局模板覆盖常用开局资料，特定议事程序、进一步的人事调整和其他在局变更使用正式主持工具。

## 3　发布、移交、续推

```bash
valley_editor gm_scenario_validate '{"version":1}'
valley_editor gm_scenario_publish '{"validation":"<validation>"}'
valley_editor gm_scenario_launch '{"validation":"<validation>","use_models":false}'
npm run --silent gm:wait -- --dir .local/valley --run-id valley-01 --until pilot-complete --timeout-ms 600000
```

按实际版本校验。核对 `publishable`、试算误差、席位名单、来源与地图后再发布。发布只生成可复用的 `scenario-<摘要>.json`，不会消费模型额度。`launch` 使用相同的 `validation`，真实模型填 `use_models:true`。服务切换后改用 `credentials.json`，建局凭证不能登录局内。使用互动政治审签时先按[主持值守说明](multi-agent-guide.md)处理各项待办。

```bash
npm run --silent gm:mcp -- --credentials .local/valley/credentials.json gm_map_summary
npm run --silent gm:mcp -- --credentials .local/valley/credentials.json --image-out .local/valley/current.png gm_map_image '{"layer":"zones"}'
npm run --silent gm:mcp -- --credentials .local/valley/credentials.json verify_replay '{"branch":"main"}'
```

在新的空目录加 `--scenario .local/valley/scenario-<摘要>.json` 可直接从已发布开局推演，另加 `--author` 可在发布资料上继续修订。接手者须挂载内容相同的底图。只移交剧本包，无须复制私有记忆和凭证。

正式开局后恢复原局请去掉 `--author` 和 `--scenario`，在原目录使用 `--resume`，目标回合数包括已完成的回合。仅复盘用 `--serve-only`。每次启动使用新的 `--run-id`，让 `gm:wait --until pilot-complete` 同时指定这个编号，避免读到旧报告。只需要独立续推时移交 `--export-node` 导出的单一世界节点，在新目录按[节点接续](multi-agent-guide.md)使用 `--from-node`。
