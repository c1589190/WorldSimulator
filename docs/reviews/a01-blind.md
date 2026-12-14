# A01 盲测记录　GM 能从空白业务数据开局吗？

**本轮没有从空白业务数据建成两国三地区。** 首个阻断发生在主持端连接 MCP 之前。在已有的默认世界中，GM 能新建三个市场区、纠正错误归属、确认已有席位、重载并推进一个自然月。新市场区没有随之获得地区节点、人口或生产单元。

本记录描述建局改造前基线 `515935d` 的公开接口。验收范围为仓库操作指引、根目录 README、多 Agent 指南、仓库内的主持规程、CLI 帮助与实际 MCP 返回。全程使用方案 A 和离线替身，未读实现、编写专用初始化程序或改写存档。市场区、统计区和承载经济主体的地区节点分别计数。

## 首个阻断

在全新的空目录中执行以下命令。

```bash
npm run scenario:default:pilot -- --mock-llm --dir .local/a01-blind/empty \
  --serve-only --run-id a01-empty --port 4251
```

命令退出码为 1，提示「`--serve-only` 需要已存在的推演目录（缺少 campaign.sqlite 或 credentials.json）」。`--help` 列出了从已发布节点导入、默认剧本和合成试局等入口。公开说明中的底图导入、工作台地图目录和 `WORLDSIM_MAP_SUBSTRATE` 未给出如何为零业务数据建立首个可连接的主持会话。本次没有可用于空局的 MCP 凭证。

改用新目录启动默认剧本并在 `pending_configuration` 接手。此时 `round_status` 已是 1936-01-01、tick 0，`gm_map_summary` 已含 16 国、37 个市场区，返回 `coverage=campaign`、`province_count=13181`。选择 `DE,GB` 限定参演行政席，世界仍有 16 国。下列 MCP 结果都来自有业务数据的替代起点。

## 能力矩阵

| 目标 | 本次结果 | 可核对的操作与读数 |
| --- | --- | --- |
| 从空白处选择基础地理底图 | 受阻 | 现成世界有 `substrate_id`，`gm_query_map_region` 可查省份。97 项主持工具中未找到空局创建、列举并选择底图的入口。 |
| 新建两国 | 受阻 | `gm_save_map_draft` 的 17 种操作包含 `upsert_market_zone`，未见创建国家的操作。将三个区指向拟建国 A1、B1 后可以保存草稿，预览拒绝首个未登记国家。 |
| 设置三地区 | 部分通过 | 改挂现有 DE、GB 后，市场区由 37 增至 40。三个新区各有 1 省、0 个地区节点、0 个生产单元。原有统计区编号不变。 |
| 录入最低人口、产业 | 受阻 | `query_population` 显示 DE、GB 原有各 12 组人口，`query_country_economy` 分别读出 25、22 个生产单元。期初修订工具支持库存、汇率、动态经济迁移和产业分拆，未见新建人口组或从零录入生产单元的参数。续跑后新三区仍无人口组。 |
| 配席 | 部分通过 | `gm_configure_adjudication` 确认两名现有行政席，重载后目标和配席一致。在同一隔离分支用同一操作者调用 `bind_seat`，未登记的 A1 席返回 `ERR_SCOPE`，已有 DE 席换绑成功。 |
| 故意错误归属并纠正 | 通过 | 在同一草稿内经 `previous` 连续修订，预览能定位错省和操作序号。见下文。 |
| 校验、保存、重载 | 通过，限既有世界 | 精确摘要提交后独立进程重载。第 3 版为 `committed`，地图摘要、三省读数和地图重放链均与重载前一致。 |
| 推进一月 | 通过，限既有世界 | 审签试局完成 1 月结算。另一试局将地图修改提交在主分支上，从该修改节点续推 2 月并重放成功。 |

## 错误归属如何暴露

在初始节点用 `fork_branch` 建立 `a01-map`，对 3 个市场区分别执行 `upsert_market_zone` 和 `assign_provinces`，每版都先保存，再调用 `gm_preview_map_change`。

| 版本 | 试验输入 | 预览结果 |
| --- | --- | --- |
| 1 | A1 设两区，B1 设一区 | `committable=false`，`ERR_MAP_UNKNOWN_REFERENCE` 指向操作 0 的 A1。建议指定已存在的国家。 |
| 2 | 改用 DE、GB。把省 28 的 `owner_id` 误填为 ZZ，实控仍是 DE | `committable=false`，`ERR_MAP_ZONE_COUNTRY_MISMATCH` 指向操作 3、省 28，建议核对法定归属、实控及市场区。 |
| 3 | 只把 ZZ 更正为 DE | `committable=true`，无阻断项。用本版 `draft_id`、`version` 和 `digest` 调用 `gm_commit_map_change`。 |

提交后，28、81、57 号省分别归入 `A01-X`（DE）、`A01-Y`（DE）、`A01-Z`（GB）。三个单省市场区令 `border_protrusions` 从 17 增至 20，`gm_audit_map_topology` 在三区中检出 3 条此类提示。该测试有意保留这项可提交的拓扑代价。地图提交回执中的守恒误差均为 0。

## 两次独立验证

**审签和分支保存。** 下列试局保留活动轮，禁用活动轮会被政治审签拒绝。对照 `gm_adjudication_status` 核实两席及政策利率委托后，按[方案 A 的政治审签步骤](../multi-agent-guide.md#7-可选的政治审签)办理邀请、活动、简报、初裁、终审及回执。两席均交单，2 条利率指令执行，2 条外汇倡议暂缓。试算 `issues`、`diagnostics` 为空，守恒指标中除期号外的最大绝对值为 `1.06171e-7`。

```bash
npm run scenario:default:pilot -- --mock-llm --dir .local/a01-blind/fixture \
  --run-id a01-review --port 4251 --countries DE,GB --rounds 1 --months-per-turn 1 \
  --include-political-seats none --political-review --reviewer llm --gm-actor Codex \
  --mail-tail-ms 0 --export-node
```

退出后用 `--serve-only` 和新运行标识重新挂载。主分支 1936-02-01 的节点前缀为 `fabbb06b2557`，地图分支仍在 1936-01-01，节点前缀为 `2d09a5b16868`。分别调用 `verify_replay`，各自的末节点与实际分支头相符。主分支这次结算没有包含地图分支的新区。

**地图提交后续推。** 另一默认试局使用 `--countries DE,GB --include-political-seats none --mock-llm --no-activity-round --no-ooc-feedback --mail-tail-ms 0 --serve`。首次运行指定 `--rounds 1 --months-per-turn 1`。待 `pilot_complete` 后，在主分支上通过同样的 MCP 工具提交上文第 3 版的六项操作。停止服务后沿用目录、更新运行标识，以 `--resume --rounds 2` 续跑，去掉月数参数。第二次收到 `pilot_complete` 后，`list_timeline` 与 `verify_replay` 的四个节点顺序一致（时间线按时间倒序显示）。

| 世界日期 | tick | 已发布节点的 SHA-256 前缀 | 动作 |
| --- | --- | --- | --- |
| 1936-01-01 | 0 | `96c2009aae48` | 默认世界 |
| 1936-02-01 | 1 | `0790b6e12ce3` | 首月结算 |
| 1936-02-01 | 1 | `6701d2090a42` | 提交三个市场区和三省划转 |
| 1936-03-01 | 2 | `8d8f12f499b7` | 重载并结算一个月，三省控制记录与提交后相同 |

## 缺口优先级

1. 先解决建局前无法认证和选择底图。底图与业务数据分开，地理查询和图片预览应在创建国家之前就可用。
2. 接通国家、市场区、人口和生产单元的录入。完整性检查须列明空缺，地图改好不能单独视为可推演。
3. 把人物、任期和授权接到席位，完成发布、导出和方案 A 交班。沿用现有局内地图和审签能力，在两个不同的新剧本上盲测。

## 计量和证据

从首次空目录尝试到最后一次查人口共约 430.5 秒，包含主持核对、试算和重放。另查过 1 次工具目录。70 次具名 GM MCP 调用覆盖 24 种工具，其中 68 次正常返回、2 次为预期的未登记席位拒绝。两次地图预览的业务阻断属于正常返回。调用计时包含启动 CLI 及其编译开销，不含方案 A 内部调用和事件等待。

| 试局 | 具名调用 | 调用累计耗时 | 成功取得的事件等待结果 |
| --- | ---: | ---: | ---: |
| 主持审签及分支重载 | 54 | 35.694 秒 | 9 |
| 主分支改图、续跑及换绑对照 | 16 | 23.264 秒 | 7 |
| 合计 | 70 | 58.958 秒 | 16 |

第二次续跑期间，`npm run gm:wait` 的编译步骤一度报 TS2307。保留最后成功的游标，直接运行同一 `gm:wait` 事件触发器取得提交与完成事件，后续查询使用已编译的 GM MCP 客户端。未通过轮询判断进度。

原始输入、输出及运行目录只保留在本机忽略目录 `.local/a01-blind/`。本机复查可从 `calls.ndjson` 里的调用标签查找同名结果，重点对照 `newPre`、`mistakePre`、`validPre`、`commit`、`mapAgain`、`final`、`bridgeTimeline` 和 `bridgeReplay`。复测请用新目录和新的运行标识。
