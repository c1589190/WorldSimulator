# WorldSimulator

WorldSimulator 是面向多国政经沙盘的真人与 AI 推演工作台。项目目标、模块边界和当前工程状态分别见[项目总纲](./WorldSimulator-项目总纲与技术架构.md)、[模块设计总纲](./WorldSimulator-模块设计总纲.md)和[开发工作流与进度](./WorldSimulator-开发工作流与进度.md)。经济模型的对照数据和基准保存在 `prototype/`。

决策人独立记忆与 GM 确认投递处于设计评审。下方命令适用于当前运行时，开轮仍连带签发简报。[决策人模块设计草案](./openspec/changes/separate-decision-agents-and-gm-delivery/design.md)

## 启动地图工作台

使用 Node.js 22.13 或更高版本。安装依赖后可以直接打开合成地图，验证省份、州、铁路和补给节点查址。

已开轮的剧本可以用真实模型驱动独立决策席。见[决策席运行说明](./scenarios/europe-pilot/README.md#接入真实模型决策席)。

三国本土开局和 1936 年上半年试局见[比荷卢剧本](./scenarios/benelux-1936/README.md)。

```bash
npm ci
npm run dev
```

## 导入本地地图

源目录需包含 `map/`、`history/states/` 和 `localisation/`。编译输出为 `substrate.json` 和 `report.json`。地图底板保留源文件声明的陆海类型，高程按省记录源位图的最小值和最大值。

```bash
npm run typecheck
npm run map:import -- local_maps/hoi4-source local_maps/compiled/europe
WORLDSIM_MAP_DIR=local_maps/compiled/europe npm run dev
```

本地源和编译产物放在忽略目录 `local_maps/`。默认前端构建随附的是合成底板。开发服务和预览服务默认绑定 `127.0.0.1`。

## 运行三国基准

```bash
npm run scenario:three-nations
```

[三国回归说明](./scenarios/three-nations/README.md)记录了 T4 快照、十二季报表和可重放命令的产出方式。

## 验证

```bash
npm run typecheck
npm test
npm run build
python3 -m unittest prototype.test_audit_probes prototype.benchmark_riverbend prototype.benchmark_coal_steel
```

## 本地推演运行时

先编译，再使用剧本席位配置和起始快照初始化存档。配置以 `CampaignSettings` 为准。初始化命令会在本地终端输出主持人令牌。

```bash
npm run typecheck
node packages/runtime/dist/cli.js init .local/campaign.sqlite seats.json opening.json 1936-01-01
node packages/runtime/dist/cli.js serve .local/campaign.sqlite 4140
```

- 本地 HTTP 客户端向 `/api/<工具名>` 发送 JSON POST，并在 `Authorization` 请求头携带相应的 Bearer 令牌。启动时可设置 `WORLDSIM_HTTP_ORIGINS`，以逗号分隔允许的本地工作台来源。设置 `WORLDSIM_MAP_SUBSTRATE` 可通过 `GET /api/map/substrate` 读取静态底板。
- WebSocket 客户端连接 `ws://127.0.0.1:4140/events` 后，首条消息发送 `{"token":"席位或主持令牌","branch":"main"}`，按自身权限接收分支和收单状态。
- MCP 客户端可在 `http://127.0.0.1:4140/mcp` 使用同一个 Bearer 令牌。stdio 客户端可运行 `node packages/runtime/dist/cli.js mcp .local/campaign.sqlite`，传入环境变量 `WORLDSIM_TOKEN` 绑定凭证。未配置环境变量时，席位工具从参数 `seat_token` 读取令牌。〔[MCP TypeScript SDK 文档](https://ts.sdk.modelcontextprotocol.io/server)〕
- 主持人使用 `bind_seat`、`open_round`、`freeze_round`、`get_frozen_submissions`、`simulate_turn`、`commit_turn` 完成一轮。席位使用 `seat_get_briefing`、`seat_query_scoped`、`seat_submit_decision`、`seat_get_receipt` 查数和交单。五套季度推演操作规程位于 [skills](./skills)。

## 欧洲法比试点

工作台以全屏地形地图为主视图。底部时间线切换分支及节点，顶部的国家、部队、决策席、物流和账簿打开可拖动窗口。主持视角另有收单、试跑、发布、撤回和分叉入口。1936 与 1912 试点共用本地欧洲底板。开桌及观战方式见 [欧洲法比试点](./scenarios/europe-pilot/README.md)。
