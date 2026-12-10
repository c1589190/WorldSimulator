# 欧洲法比煤钢试点

本剧本使用本地欧洲底板上的沙勒罗瓦、莫伯日和梅斯。1936 版跑法比煤钢与跨境铁路，1912 版复用同一底板与流程，把梅斯的法定归属切换为德国。煤炭和钢铁生产的地理定位参考遗址记录，产量、预算、驻军和实控变动采用测试假设。资料见 [瓦隆主要采矿遗址](https://whc.unesco.org/en/list/1344/)、[法国文化部莫伯日钢铁厂](https://pop.culture.gouv.fr/notice/merimee/IA59001892)、[法国国家档案馆阿尔萨斯－洛林记录](https://rdf.archives-nationales.culture.gouv.fr/garance/entities/agent/051275/)及[战后归属记录](https://rdf.archives-nationales.culture.gouv.fr/garance/entities/agent/051293/)。

## 开桌

本页记录现行运行时与模型席入口。开轮整备、GM 确认投递及席位收件箱已接入。[决策人模块设计草案](../../openspec/changes/archive/2026-12-09-separate-decision-agents-and-gm-delivery/design.md)

```bash
npm run scenario:europe:pilot
WORLDSIM_WORKBENCH_MEASUREMENTS=scenarios/europe-pilot/measurements.json node packages/runtime/dist/cli.js serve .local/europe-1936-pilot/campaign.sqlite 4140
WORLDSIM_MAP_DIR=local_maps/compiled/europe npm run dev
```

用剧本目录下的 `credentials.json` 中相应令牌连接工作台。主持人可以开轮、审阅冻结收件、试跑、发布、撤回和从历史节点分叉。席位登录后可查看裁剪地图、当期账簿、产能与获准档案。输入省份编号 `6087` 查看莫伯日，`5375` 查看沙勒罗瓦，`12557` 查看转运省，`13059` 查看梅斯。本地底板使用其他编号时，以初始化命令输出为准。

本地试桌可在启动运行时时设置 `WORLDSIM_OBSERVE_CREDENTIALS=.local/europe-1936-pilot/credentials.json`，让浏览器打开后直接进入只读观战。时间线节点会同步切换地图上的实体和账簿。可拖动窗口标题栏，地名搜索支持「莫伯日」「沙勒罗瓦」「梅斯」等常用中文地名。

新建试局在设置中登记计量单位。已有试局用上面的只读计量文件，煤炭以吨计，金额以测试币计，通道运力以载荷单位/季计。其他商品缺少实物单位时，界面会标明。

可用 `npm run map:terrain -- <substrate.json> <地图源文件目录> [旧版地理参考JSON]` 生成同目录下的 `terrain.png`。高程阴影来自同一源图，地理参考包含已配准河道时会一并绘制。工作台自动读取生成的本地地形图。

## 演练和时代切换

```bash
npm run scenario:europe:pilot -- --rehearse --dir .local/europe-1936-rehearsal
npm run scenario:europe:pilot -- --era 1912 --rehearse --dir .local/europe-1912-rehearsal
```

演练依次发运煤炭、调动编制并切换转运省实控、观察阻断、恢复控制与铁路、恢复钢厂生产。两份存档记录同一个底板摘要，各自保存经济账目和时代叠层。启动运行时时选用对应的 SQLite 文件，工作台继续指向同一个欧洲底板目录。演练输出分席 JSON 档案和 Markdown 战报，并校验离线重放与分叉续跑。初始化使用新目录，便于同一底板上保留多场推演。

## 接入真实模型决策席

对局运行时的 `/mcp` 提供 Streamable HTTP MCP。主持以主持凭证换绑、整备、审发简报、开放受理、试跑和发布，存档由运行时负责。决策席用独立席位凭证连接同一端点，读取本席简报和回执、提交意图。模型生成意图走中转的 Chat Completions。

主持工具可用 `npm run gm:mcp -- --list` 探查。启动配置通过 `WORLDSIM_GM_TOKEN` 或 `--credentials` 提供主持凭证。下面通过主持 MCP 查询回合状态。

```bash
npm run gm:mcp -- --runtime http://127.0.0.1:4140/mcp \
  --credentials .local/europe-1936-pilot/credentials.json round_status '{"branch":"main"}'
```

主持先绑定 `ai_agent` 席位并开放收单。创建只包含席位编号和令牌的 JSON，例如从初始化输出的 `credentials.json` 中提取 `.seats`。决策席进程使用这份文件。国别身份和目标可用 `--profiles` 按席位配置。

```bash
umask 077
jq '.seats' .local/europe-1936-pilot/credentials.json > .local/europe-1936-pilot/seat-tokens.json
WORLDSIM_LLM_BASE_URL='<中转地址>' \
  WORLDSIM_LLM_KEY_FILE='<本地密钥文件路径>' \
  WORLDSIM_LLM_MODEL='gpt-6.1-terra' \
  npm run seats:decide -- --seats .local/europe-1936-pilot/seat-tokens.json \
    --profiles scenarios/europe-pilot/agent-profiles.json
```

模型服务支持兼容 `/v1/chat/completions` 与 `/v1/responses`（通过 `WORLDSIM_LLM_API_FORMAT` / `--api-format auto|responses|chat_completions` 或 `--profiles` 分席覆写；GPT/Codex 系列在 `auto` 模式下自动选用 Responses API + SSE 流式与 `prompt_cache_key`），建议使用 HTTPS。默认最多五席并行，低并发中转可用 `--concurrency 1`。可用 `--dry-run` 生成草稿，`--runtime` 指向独立试局。真实调用使用本席实发简报、回执、正式往来和本席私人记忆。用 `--memory .local/某局/decision-memory.sqlite` 指定跨轮记忆文件，后续轮次复用该路径。回合完成后归档模型标识和提交摘要，主持仍从工作台审签。已交单的席位重跑时跳过。HTTP 429 按返回的等待时间退避，单席最终失败时可在收单截止前补跑。

模型请求先放固定规则、席位配置和近期已接受的历史原单，再放本轮简报与截止。决策记忆保存在本地 SQLite。供应端报告的输入缓存计量另存于同一库的 `model_usage` 表，CLI 也为本次实际收到的响应列出 `model_usage`。字段是 `prompt_tokens` 和 `cached_tokens`。中转未返回计量时记 `null`，返回零命中时记 `0`。汇总命中比例时只纳入两个计数均存在的响应，并用命中 token 合计除以输入 token 合计。
