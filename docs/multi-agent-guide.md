# 多 Agent 模拟使用指南（方案 A：自动化编排器）

## 协商、确认与主持审签

默认情况下，DM、GA 和 GM 可以在有效时间内反复查询、讨论和复核，次数不限。DM 可继续查阅工具和修订候选，GA 可分页回查本事项的早期原文，GM 可重复查证并按需退回本人。每席任务超时、收单截止、主动取消和并发配额仍然生效。需要限制测试成本时可显式传入工具步数。沿用旧命令时，去掉 `--max-tool-steps` 和 `--activity-max-tool-steps` 即可使用不限步数的默认设置。

在方案 A 加 `--ga` 可在收单期间逐席协商。沿用原参数时，旧客户端仍按既有工单格式办理。模型最终回复在解析前写入本席会话库，格式错误仍可通过 `seat_ga_history` 查看，试拟和工具输出不构成授权。启用协商后，普通回复是自由表达，DM 使用 `world_confirm_candidate` 单独确认当前候选，使用 `world_abstain` 明确弃权。可随时用 `world_ask_gm` 直问总主持。回复私人信件仍须使用实收编号。不要将活动摘要当作回信凭据。

协商中与工具调用同发的正文会先存档。私聊、信件和工程反馈请写入各自的工具参数。正文与确认或弃权混发时只保留正文，授权需单独操作。翻译失败后可调用 `world_retry_translation`、继续澄清或请 GM 查看原文。恢复时核对上版译文、本次补充、完整新稿和预检警告。长文缺段先补传。

- 主持用 `gm_read_assistance` 按分支、轮次、席位和事项查看当前任职者的原文与翻译进度，供人工接手核对。该操作只读。
- 主持用 `gm_intake_progress` 看各席进度、异常、当前试算与签署摘要。`gm_review_intake` 展开已确认原单和对应的本人原文。`gm_return_submission` 按内容摘要退回。DM 可以用 `seat_withdraw_submission` 按本人版本撤回。已冻结的原单保留。
- Runtime 通过 `grantAssistant` 向 GA 提供仅限本席、本轮、本事项的 `history` 和 `prepare` 能力。GA 没有席位或主持凭据。`seat_ask_ga` 支持整段自由文本，也可用同一请求编号和 `part.index`、`part.total` 分段上传，序号从 1 开始。缺段时返回 `missing`。`seat_confirm_ga` 的 `choice` 和可选 `selected` 使用从 0 开始的下标，依赖组须整体确认。确认会提交所选范围，之后修改须先撤回或由主持退回。
- 普通协商局先由 `gm_require_intake_review` 启用本轮签署要求。`gm_pending_review` 读取待签署的命令、裁定和回执，`gm_query_trial` 核对账目，`gm_approve_trial` 绑定当前摘要与理由。重新试算产生不同摘要后须重新签署。既有政治审签沿用 `--political-review` 的签署程序。
- `--gm-mode llm` 使用内部模型主持，内置 `--mock-llm` 仅用于离线验证。使用外部主持时保留待签署试算，按原目录和参数加 `--resume` 恢复。不得将未确认的模型故障视作弃权。重启后先看 `gm_intake_progress`，已提交的席位不会重复调度。原文和凭据只在受限运行目录保存。

## 正式验收期间固定版本

1. 先完成开发和回归。记录 Git 提交、工作区差异、开局摘要、规则和席位配置。在独立目录用方案 A 开局。
2. 从开局到终局，GM 与 DM 只用该版本已有工具求证、退回、拒绝、暂缓、重试或发布。禁止改程序、提示词、剧本、数据库和已收原单。传输故障可在同一版本从原目录恢复，记录中断及恢复点。
3. 现有工具无法处理时停止验收，保存现场，登记轮次、脱敏错误码和涉及的工具。退出推演后统一复盘，在独立测试中复现并修复。修复版本另开验收。跨版本接续只作为调试证据。
4. 报告分列独立世界数、启动次数、收单数、发布数、主持干预和遗留事项。重放只检验可复现性。

本指南介绍如何通过 **方案 A（[scenarios/default/pilot-runner.mjs](../scenarios/default/pilot-runner.mjs) / `npm run scenario:default:pilot`）** 在 `default`（1936 年 16 国）剧本上启动、监控、续跑与复盘多 Agent 推演。本指南同时适用于人类操作者与调度子任务的 AI Agent。

历史时点、首府、实控、多方签署和回执核对见[主持操作示例](reviews/chronology.md)。

---

从零建局、重新编辑已发布资料、查看地图图片或从自建剧本开局，请先读 [GM 建局指南](scenario-authoring.md)。同一套方案 A 负责启动、恢复与交班。

## 1. 方案 A 覆盖的剧本角色与单回合闭环

`default` 剧本包含 **16 个国家、37 个市场区、13,181 条省控制记录、290 个生产单元、136 条运输通道**与 **37 个内置 AI 画像**（详见 [scenarios/default/README.md](../scenarios/default/README.md)）：

- **10 个拥有 AI 行政决策席的主要国家**：`AT, CS, DE, ES, FR, GB, IT, PL, SU, US`（对应 `government:<CC>/...`，各自在决策轮拥有独立工作区 `workspaces/` 与记忆库 `agent-memory.sqlite`）。
- **10 位获明确委托的政治代表**沿用组织席号 `actor:<CC>/...`，可经 `--include-political-seats` 受邀交流。默认新局从 27 个组织画像中选用在任财政职务受托人各一名，限用该任期已有的财政职务委托。另 17 个组织保留世界资料，等待登记代表。名册是一项剧本假设，详见[人物及代表验收](reviews/b01-identity.md)。
- **6 个由 GM 按规则代管的国家**：`BE, HU, LU, NL, RO, SE`。每季度提交结算后，由 GM 根据实绩生成节点摘要与施政取向更新并抄送各席。

启用 [GM 政治审签](#7-可选的政治审签) 时，所有参演者先交流，再按实际议事通知和有效委托定向决策。GM 可以先完成任免再锁定行政收单，在试算后审签精确版本。

默认自动模式按下列五步推进。
1. **常规活动轮（可选，`--activity-round` 默认开启）**：行政席与受邀政治席发言/私信交互，关闭时自动转发至收件箱。
2. **GM 整备与投递**：`gm_prepare_round` → `gm_lock_round_base` → 审签投递简报与上轮回执 → `gm_open_intake`。
3. **决策与初审**。普通决策席提交自然语言工单。GM 通过 `gm_review_intake` 查阅原单，必要时按摘要调用 `gm_return_submission`。原参与人用 `seat_returned_submissions` 查看退回理由，提交新版本。
4. **冻结、主持裁定与发布**。用 `freeze_round` 固定原单。GM 审核结构化请求或组织命令，`simulate_turn` 试算，核对结果后用 `commit_turn` 提交同一摘要，最后用 `verify_replay` 复核。试算失败时保留原单，禁止程序自行删减命令后发布。
5. **代管更新与 OOC 反馈**：生成 6 国 GM 节点更新，收集 `post_turn` OOC 反馈（`ooc-feedback.jsonl`），最后写出汇总报告 `pilot-report.md`。

### 谁决定原文的含义

DM（Decision Maker）是决策人，GM（Game Master）是主持人。普通席位调用 `seat_submit_decision` 时可直接提交如下工单。

```json
{"orders":[{"content":"核实赤字并提出三个方案，本期维持开支。"}]}
```

同一批可提交多份工单。`references` 可列本人实收材料的编号或 `seat_carry_items` 返回的 `reference`。延迟重试可附原 `briefing_id` 防止跨轮误投。`{"orders":[]}` 表示明确弃权。旧客户端仍可提交 `decision`。国家席的请求与主持裁定分开留存。程序读取原文供展示、引用和复核。所有否定、例外、时限和外交意图均由 Agent 判断。原文中出现百分比、键值或 `CMD_JSON` 不会产生执行命令。

- **分项办理**。用 `seat_carry_items` 查已投递的未办事项。GM 在 `get_frozen_submissions` 中按本条 `prior_matters` 核对进度，续办保留 `matter_id`，未涉及的事项继续等待。委办时从 `matter_recipients` 选择共同负责的席位，在事项的 `assignment` 填 `seat_id` 和给对方的 `notice`。通知发布后仍需审签投递。接收席用 `references` 引用收到的消息编号，GM 用 `assignment.reply_to` 对应该编号，单独撰写反馈。反馈与办结分别记录。
- **GM 核对结构化调用**。主持助手从 `get_frozen_submissions` 取得原单、摘要和实发授权，逐项审核候选 `rulings` 与 `commands`，核对来源、权限和参数，再将完整 `bundle` 交给 `simulate_turn`。已有席位 `structured` 的条款在模型主持模式下也需 GM 明确批准原参数。模型回复应含 `mapped:true`、`outcome:"approved"` 和 `authority_basis`，不重复写命令。缺漏、重复、换参或退回均不执行。
- **DM 只给出文字**。GM 读懂原单，对照可用工具和目标权限，写出结构化调用。比如 DM 决定“德国只将公司利润税率升至 10%，其他税率不变”，助手填写 `SetTaxRates`，只给 `payload` 填 `{"corporate_profit_tax":0.1}`。授权编号、作用对象和生效时点取自本局，裁定引用原单。若含义不明就退回澄清。禁止将文字直接传入执行接口。自动方案 A 中模型也可直接审阅纯文字原单并形成候选调用。
- **程序检查**。显式 `intent.kind` 为 `maintain` 或 `stance` 时不得附执行命令。生效月用 `effective_month`，临时上限用 `duration_months`。待寄信用 `pending_letter:true`，已寄信用本人本期 `sent_letter_id`。空白字段不会从文字补写。已批准的意图仍须通过委托、前置关系、库存、余额、守恒等检查。涉及战斗、关系或辖地的事实用[历史工具](reviews/chronology.md)分别预览和发布。
- **查证**。在 `gm_operation_log` 查请求摘要、失败状态与耗时，按试算返回的 `bundle_digest` 查 `gm_execution_log`。该日志每条命令一行，无命令的裁定也保留一行。仅 `phase=commit` 表示已发布。实际效果还要看 `status` 和回执。按 `after` 游标分页，编号仅存摘要，不存原文、模型密钥或命令参数。具体理由回查主持裁定档。历史库不会补造旧日志。

---

## 2. 快速上手

### 2.1 零开销离线冒烟（无需真实 API Key）

首次使用或改动代码后，先跑 1 个季度（只选德、英两国加速冒烟），同时验证 `pilot-profiles.example.json` 的混合协议路由：

```bash
npm run typecheck
npm run scenario:default:pilot -- \
  --mock-llm \
  --countries DE,GB \
  --quarters 1 \
  --profiles scenarios/default/pilot-profiles.example.json \
  --include-political-seats major \
  --max-political-per-country 1 \
  --dir .local/pilot-smoke
```

### 2.2 真实 LLM 多国推演（单模型或混合模型）

`npm run scenario:default:pilot` 与 `npm run seats:decide` 默认读取 `.local/llm.json`。首次配置时，将模板复制到 `.local/`，并把 API Key 存到权限为 `0600` 的密钥文件。

```bash
mkdir -p .local
chmod 700 .local
cp -n scenarios/default/llm.example.json .local/llm.json
cp -n scenarios/default/pilot-profiles.example.json .local/pilot-seat-models.json
chmod 600 .local/llm.json
```

在 `.local/llm.json` 填写实际供应商 `base_url`、默认 `model` 及 `api_key_file` 或 `api_key_env`。配置文件只保存密钥文件路径或环境变量名。文件引用（`api_key_file`、`profiles_file`）相对于 `llm.json` 所在目录。可通过 `api_format` 和 `stream` 指定全局调用协议和流式行为，或通过 `gm_model`、`gm_api_format`、`political_model` 为 GM 和政治席设置单独的默认值。使用统一模型时可省略 `profiles_file`。

```bash
npm run scenario:default:pilot -- \
  --dir .local/pilot-1936 \
  --quarters 4 \
  --countries DE,GB,FR,US,SU,IT,PL,CS,ES,AT \
  --include-political-seats major \
  --max-political-per-country 2 \
  --gm-mode llm \
  --concurrency 4 \
  --serve --port 4140
```

指定 `--llm-config` 可切换到另一份配置。对同一全局字段，显式 CLI 参数与既有 `WORLDSIM_*` 模型环境变量优先于文件。若环境变量将 `WORLDSIM_LLM_BASE_URL` 指向不同端点，须同时提供该端点的环境凭据。`--serve-only` 直接挂载存档。`--mock-llm` 使用内置模拟端点，显式传入 `--llm-config` 时可复用其中的模型和分席配置。

分席配置由 `profiles_file` 自动加载，也可用 `--profiles` 临时替换。参照 [pilot-profiles.example.json](../scenarios/default/pilot-profiles.example.json)，可对任意 `seat_id` 单独设置以下字段，优先于全局模型默认值。
- `model`：该席使用的模型名称（如 `gpt-6.1-terra`、`gemini-3.8-flash`、`deepseek-flash`）。
- `api_format` 可取 `auto`、`responses`、`chat_completions`、`anthropic` 或 `gemini`。详见[多协议路由](#多协议路由)。
- `stream` / `store`：对于走 Codex `/v1/responses` 的模型建议显式设置 `"api_format": "responses", "stream": true`，客户端会自动维持固定系统指令与工具前缀并使用稳定 `prompt_cache_key` 以命中服务端 KV 缓存。
- `base_url` / `api_key_env`：该席若需直连另一家供应商，可指定独立端点及读取密钥的环境变量名（密钥本身不写入 JSON）。

### 多协议路由

同一中转站可以同时运行四种接口。见[配置样例](../scenarios/default/llm.example.json)和[三席实测](./reviews/native-model-routing.md)。在 `.local/llm.json` 中按完整模型名填写 `model_routes`，不同模型可以独立指定是否流式。若清单已准确标注协议，可以只保留全局 `"api_format": "auto"`。

| 配置值 | 清单中的端点类型 | 生成接口 | 默认流式 |
| --- | --- | --- | --- |
| `chat_completions` | `openai` | `/v1/chat/completions` | 否 |
| `responses` | `openai-response` | `/v1/responses` | 是 |
| `anthropic` | `anthropic` | `/v1/messages` | 否 |
| `gemini` | `gemini` | `/v1beta/models/{model}:generateContent` 或 `:streamGenerateContent?alt=sse` | 否 |

1. 分席文件中的协议与流式设置优先。GM 协议依次取 `--gm-api-format`、`gm_api_format`。随后看全局命令行、环境变量、精确模型路由、文件全局默认值。显式 `auto` 表示交给自动选择。选择协议和选择流式开关分别计算。
2. 自动模式参考同一服务 `/v1/models` 的 `supported_endpoint_types`。Claude、Gemini 和 GPT/Codex 系列优先使用该站声明可用的对应接口，其他模型优先兼容聊天。缺少协议清单时沿用旧规则，GPT/Codex 走 Responses，其余走 Chat Completions。清单有值但没有支持的生成接口时需显式配置。

   `seats:decide` 仅在启用自动路由时查询清单。若环境变量切到不同服务地址，需在席位、命令行或环境中明确选择 `auto` 才会探测新站。分席自行指定地址时不套用主站清单，建议显式指定协议。
3. 地址填写服务根路径或兼容的版本前缀。换地址须同时设置自己的 `api_key_env`，不得把密钥写进分席文件。连接优先使用 HTTPS。认证失败、中途截断或模型拒绝时不会自动改换接口再扣一次费用。可重试的 HTTP 状态沿用原协议和时限，重发前再次取件。
4. 本地 `--mock-llm` 的内置服务模拟两种 OpenAI 接口。原生协议离线验证使用 `node --test packages/decision-agent/test/native-model.test.mjs`，先执行 `npm run typecheck`。

遇到供应商并发限制时，可在本地模型配置设置 `model_concurrency`，例如 `[{"models":["gpt-6.1-terra"],"max_in_flight":1}]`。共享同一上游配额的模型别名可放进同一组。配额覆盖本进程内的活动、决策、通信、GM 模型和复盘反馈，活动与正式决策及 GM 主任务优先排队。`--concurrency` 继续控制同时运行的席位任务数。

---

## 3. 核心 CLI 参数与环境变量速查

| CLI 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--dir <路径>` | `.local/pilot-1936` | 推演独立存档、记忆、工作区与战报输出目录 |
| `--author` | 关闭 | 在指定的 `.local/` 新目录启动主持建局 MCP，初次调用 `gm_scenario_status` |
| `--scenario <路径>` | 未指定 | 用已发布剧本开新局，配合 `--author` 可在其上修订。恢复已启动世界只加 `--resume` |
| `--rounds <1..24>` / `--quarters <1..24>` | `2` | 目标总回合数，包含 `--resume` 前已完成的回合 |
| `--months-per-turn <1\|2\|3>` | `3` | 新存档的每轮月数。动态经济可用 `--rounds 1 --months-per-turn 2` 在一个回合内结算两个月 |
| `--countries <ISO列表>` | 全部 10 行政国 | 逗号分隔过滤参演的 AI 行政国，如 `DE,GB,FR,US` |
| `--llm-config <JSON路径>` | `.local/llm.json` | 选择供应商连接和模型配置文件 |
| `--profiles <JSON路径>` | `llm.json` 的 `profiles_file` | 临时替换分席模型、协议及连接覆写映射 |
| `--ga` | 关闭 | 收单期间逐席协商，确认后送审，签署当前试算后发布 |
| `--gm-mode` | 真实局 `llm`，离线替身 `hybrid` | `llm` 由模型审核结构化请求并处理文字。显式 `hybrid` 直接装配授权匹配的结构化条款，文字交模型。`deterministic` 仅校验显式字段，未裁定的文字暂缓，不能用于验证模型主持 |
| `--gm-model <模型>` | `WORLDSIM_GM_MODEL`、`gm_model` 或默认模型 | 覆盖 GM 裁定模型与代管摘要所用的模型 |
| `--api-format` / `--gm-api-format` | `auto`（mock 下默认 `chat_completions`） | 全局或主持协议覆写，可用值见[多协议路由](#多协议路由) |
| `--stream <true\|false>` | 自动（`responses` 默认 `true`） | 全局是否开启 SSE 流式 |
| `--economy-version` | `dynamic-market-v2` | 经济结算版本：`dynamic-market-v2` 或 `fixed-v1` |
| `--no-activity-round` | 开启活动轮 | 关闭季度前常规活动轮 |
| `--include-political-seats` | `none` | 活动轮参演政治席范围：`none` / `major` / `all` |
| `--max-political-per-country` | `2` | `major` 模式下每国最多纳入多少个政党/地方席位 |
| `--political-review` | 关闭 | 开启主持确认名单、按事项分流、逐版审签与审发 |
| `--reviewer` / `--gm-actor` | `human` / `GM` | 审签方式和主持标识。测试轮由 Codex 主持时填 `llm` 和 `Codex` |
| `--personnel-trial` | 关闭 | 在默认开局副本上启用 SU 三席人事审签试局。可加 `--verified-deputy` 核实一名原有后备人员，独立于离线替身 |
| `--fiscal-pressure` | 关闭 | 配合 `--personnel-trial --verified-deputy` 使用。仅在试局副本增加财政压力、待审旧工程与附条件换任。 |
| `--political-fixture` | 不启用 | 与 `--mock-llm` 合用。`retain` 或 `appoint` 对照留任和换任 |
| `--political-model <模型>` | 同默认模型 | 为政治席指定轻量模型以控制时延和费用 |
| `--activity-max-tool-steps` | 不限 | 可选，限制活动轮每席工具步数，`0` 关闭活动工具 |
| `--max-tool-steps` | 不限 | 可选，限制每席决策工具步数。显式限步后仍可与 GA 协商和确认 |
| `--concurrency` | `4` | 模型并发席位数（遇中转限流报错可调低至 `1` 或 `2`） |
| `--timeout-ms` | `600000` | 单席单轮 LLM 请求/工具循环超时毫秒数 |
| `--enable-search` | `false` | 启用 DeepSeek 联网检索工具（需另设 `DEEPSEEK_API_KEY`），启用后默认不限每轮调用次数，仍受服务商配额限制 |
| `--no-ooc-feedback` | 开启 OOC | 关闭阶段内工程反馈与 `post_decision` / `post_turn` 复盘反馈 |
| `--export-node` | 关闭 | 完成时把当前主分支的独立节点写到本次 `.local/` 目录 |
| `--from-node <路径>` | 无 | 在新目录导入已发布节点，重新绑定所有席位。回合数自导入节点起算 |
| `--resume` | `false` | 从已有 `--dir` 中已提交进度断点续跑至目标 `--quarters` |
| `--allow-offline-defaults` | `false` | 主持确认后允许在两席以上未交单时按缺省结算。单席推演未交单时也需要显式确认。 |
| `--serve` | `false` | 推演过程中即监听只读/MCP HTTP 服务（默认端口 `4140`），完成后保持挂起 |
| `--serve-only` | `false` | 不调用任何模型，仅挂载已有 `--dir` 提供只读观战与工作台接口（默认端口 `4140`） |
| `--port <端口>` | `0`（启用 `--serve` 时为 `4140`） | 指定运行时服务监听端口 |
| `--mock-llm` | `false` | 启用内置离线模拟服务器，免 Key 验证完整跑通 |

### 交接已发布的世界

新方案 A 对局使用压缩节点。`campaign.sqlite` 保存世界和正式结果，`campaign.sqlite.sessions.sqlite` 保存与它配对的运行现场。原席位断线、审发中断或补发回执时保留整个目录，使用原参数加 `--resume`。恢复同一对局不会重复结算。旧版单库按原格式打开。

更换决策人团队或验证单节点续推时，用主持身份导出，在新目录重新开局。下面是两个各推一季的离线示例，使用未占用的目录。第二条命令假定源目录恰有一份节点文件。有多份时请指定本次输出的完整文件名。

```bash
npm run scenario:default:pilot -- --dir .local/handover-a --countries DE,GB --mock-llm --quarters 1 --export-node
npm run scenario:default:pilot -- --dir .local/handover-b --countries DE,GB --mock-llm --quarters 1 --from-node .local/handover-a/world-node-*.json
```

已结束的对局还可以用 `node scenarios/default/world-node.mjs .local/handover-a` 导出主分支当前头，末尾可追加该分支的历史节点哈希。历史节点以发布时为准，当前头另带导出前已生效的签署。保留原库供重放和查档。文件含全局事实和未公开情报，仅供主持使用，校验摘要只能检查内容一致性。

- 新开局继承期长、日历与世界状态。不要同时指定 `--from-node` 和 `--resume`、`--months-per-turn`、新名册或合成试局参数。原先采用政治审签的节点仍需 `--political-review` 重新确认主持与席位。使用与原剧本匹配的模型配置和有效职位。
- 现场库遗失时，保留主库和主持凭据。通过上述导出工具抢救已发布进度，再在新目录导入。旧会话、私信、未交草案与投递游标不会恢复。配对不符的两个库不能混用。
- 工作台在常规邀请、活动材料、简报和回执旁列出收件席位与版本，单次最多审发 100 份。换任或改稿的条目需重审。政治签署、问答和特殊通知照常单独处理。

---

## 4. 给 AI Agent 的后台运行与无轮询等待最佳实践

当 Agent（通过终端命令或子任务）启动一场耗时数分钟到十几分钟的多国多季度 `pilot-runner` 时，**严禁在循环里 `sleep` 轮询检查文件**。请使用仓库自带的事件监听触发器 [wait-trigger.mjs](../scenarios/default/wait-trigger.mjs)（`npm run gm:wait`）：

1. 将 `npm run scenario:default:pilot -- --dir .local/pilot-live ...` 放入后台任务运行（如使用 `run_command` 的后台模式，记下目录与可选 PID）。
2. 调用阻塞触发器等待目标里程碑完成，条件达成、进程退出或超时后立即返回一行 JSON 并退出：
   ```bash
   # 等任何阶段性里程碑推进（活动轮结束 / 决策全部提交或冻结 / 新季度提交 / 全程报告完成）
   npm run gm:wait -- --dir .local/pilot-live --until any-milestone --timeout-ms 600000

   # 或精确等待整场推演报告落盘
   npm run gm:wait -- --dir .local/pilot-live --until pilot-complete --timeout-ms 1800000
   ```
   续跑时为每次启动选择独立的 `--run-id`。用 `gm:wait -- --dir .local/pilot-live --until pilot-complete --run-id live-02` 等待对应终态，旧报告不会当作本次结果。编号只用字母、数字、连字符和下划线。

   可选 `--until` 取值：`any-milestone`、`all-activity`、`all-decisions`、`quarter-committed`、`pilot-complete`。搭配 `--after-nodes <N>` 和 `--pid <进程号>` 可精确避免错过状态或盲等已退出的任务。

---

## 5. 工作台联调与事后复盘

默认自动模式启动 HTTP 服务时会挂载 `observerToken` 与 `agentContext` 只读端点（`/observe/agent-context/*`）。配合编译好的工作台，即可在浏览器中查看地图、多国经济趋势图表，并在「决策人」面板查看每位 AI 席位的沙盒工作区文档、工具审计日志、联网记录与 OOC 反馈：

```bash
# 如推演已跑完，可免密钥单独拉起展示服务：
WORLDSIM_MAP_SUBSTRATE=local_maps/compiled/europe/substrate.json \
  npm run scenario:default:pilot -- --serve-only --dir .local/pilot-1936 --port 4140

# 在另一终端构建并启动工作台预览（默认 http://127.0.0.1:5175）：
npm run build
WORLDSIM_RUNTIME_URL=http://127.0.0.1:4140 WORLDSIM_MAP_DIR=local_maps/compiled/europe \
  npm run preview -w @worldsim/workbench -- --port 5175
```

*(若尚无本地欧洲底板，不传 `WORLDSIM_MAP_SUBSTRATE` / `WORLDSIM_MAP_DIR` 也可使用工作台读取全部国家经济与 Agent 上下文数据。)*

---

## 6. 输出目录产物与常见故障排查

一次运行会在 `--dir` 下产生以下文件：

- `campaign.sqlite`：主世界时间线、快照、冻结原单、裁定与重放依据。
- `agent-memory.sqlite`：各席跨轮私有记忆、行动计划与每次模型调用的 `prompt_tokens` / `cached_tokens` 计量（`model_usage` 表）。
- `workspaces/<seat_id>/`：各席只读输入快照（`current-briefing.json` 等）与可写个人工作笔记（`working-notes/`）。
- `pilot-report.md`：可读推演战报，汇总季度推进、活动轮、6 国代管状态、`unmapped` 与 `OOC` 聚合报告。
- `activity-initiatives.jsonl` / `gm-non-seat-updates.jsonl` / `unmapped-orders.jsonl` / `ooc-feedback.jsonl`：分阶段结构化审计流水。
- `seat-attempts.jsonl`：活动与正式收单的分席尝试、结果及失败阶段。工程反馈和正式收单分别计数。
- `credentials.json` / `seat-tokens.json` / `agent-profiles.json`：本地运行时凭证（`0600` 权限）与席位画像记录。

**常见问题**：
- **部分席位未交单**：连接中断、限流和超时可在截止前重试一次。正式收单有两席以上未交单时，运行器暂停冻结，保留原收单截止。复用原启动参数加 `--resume` 可在截止前续跑待交席位。主持确认接受缺省结果后可以使用 `--allow-offline-defaults`。
- **验证 GPT/Codex 是否命中提示缓存**：确保对应席位设置 `"api_format": "responses"` 与 `"stream": true`（或在环境变量设 `WORLDSIM_LLM_API_FORMAT=auto`），结束后在 `agent-memory.sqlite` 的 `model_usage` 表查看 `cached_tokens` 与 `prompt_tokens`。
- **仅看已有存档却不想重新花钱跑大模型**：务必使用 `--serve-only --dir <目录>`，切勿在不传 `--serve-only` 时对已存在目录启动不带 `--resume` 的运行（会提示初始化碰撞或覆盖外部参数）。

### GM 实时值守

为每次方案 A 启动分配一个新运行标识。主持先启动推演，再在同一个 GM Agent 会话里等事件。用已有目录续跑时也分配新的运行标识。

```bash
npm run scenario:default:pilot -- --dir .local/host-demo --run-id host-demo-1 --mock-llm --rounds 1 --mail-tail-ms 30000 --serve
npm run gm:wait -- --mode host --dir .local/host-demo --run-id host-demo-1 --timeout-ms 60000
```

- 活动、正式决策及通信收尾的新问题出现在 `questions`。主持按 `question_id` 用 MCP 的 `gm_resolve_question` 或工作台「主持 → 席位问答」答复、转正式投递或延后。启动时输出的 MCP 地址与主持凭证仍从本地运行目录取得。
- 把返回的 `cursor` JSON 原样作为下次命令的 `--cursor '<JSON>'`。收到全员提交后继续值守，直到该阶段关闭或冻结。一次输出可以同时有问题和里程碑；连接断开后重试时带上最后收到的游标。
- `wait_timeout` 表示本次等待超时。运行状态为 `pilot_complete`、`pilot_paused` 或 `process_exited` 时，分别表示完成、暂停冻结或进程退出。正常完成或暂停会留下最后的阶段事件。若 `recovery_needed` 为真，可用方案 A 的 `--serve-only` 接回存档并通过主持鉴权调用 `gm_list_questions`；阶段事件文件只保存元数据。旧报告不代表本次完成。
- 推演默认使用精简输入，可用 `--decision-input reference` 切换到对照输入。每阶段逐席请求字节、供应商用量和运行时往返写入推演目录的 `seat-request-metrics.jsonl`。请在隔离副本执行对照。

### 议事期间值守

方案 A 在实发议事通知后用 `gm_open_political_mail` 开启正式决策内的通信，主持事件为 `consultation_opened` 和 `consultation_closed`。截止或 `gm_close_political_mail` 后停止新通信。议案和行政收单分别保留原有权限。席位通过 `seat_consultation_context` 读取本人近期活动、收发信和问答，通过 `seat_wait_gm` 等自己的答复。每次最多等 60 秒，可以提前返回。

主持对照 `questions` 与动议原文逐项处理。程序从主持可见的政策动议、地方请愿中提示常见的中文求证措辞，可能漏报或误报。用 `gm_list_questions` 核对余项，`gm_resolve_question` 的可选 `source` 记录资料类型、出处、世界日期和复查日。访谈、报告和推测保留原有不确定性。通过 `seat_confirm_answers` 登记的 `model_inputs` 表示携带该答复的模型请求收到非空内容或工具调用，不证明交单成功或模型采信。消息投递、问答记录和正式签署分别查验。

在正式议事中调用 `world_ask_gm` 后，席位驱动在剩余时限内自动等候，合计最多 45 秒。活动问题在同回合议事中收到补答时，下一次请求也能带入。已交的原单不会被改写。通信结束后仍可由主持登记答复，下一阶段按参与者读取近期材料。

## 7. 可选的政治审签

默认运行沿用自动裁定。新对局加 `--political-review` 后，主持须确认参演名单、审发材料、核对初裁并签署试算版本。运行器只在本机监听。真人可在工作台以主持身份进入「政治审签」，GM Agent 用同一运行时的 MCP。下例由 Codex 担任主持，先用固定模型应答检查流程。

```bash
npm run scenario:default:pilot -- --dir .local/su-review --countries SU --include-political-seats all \
  --political-review --reviewer llm --gm-actor Codex --mock-llm --rounds 1 --months-per-turn 1 \
  --run-id su-review-1 --port 4140
```

主持在同一会话用事件触发器接手。可将运行器放在后台，第一次等待时加 `--pid` 传入本次进程号，以便识别连接预检阶段的退出。

```bash
npm run gm:wait -- --dir .local/su-review --mode host --run-id su-review-1 --timeout-ms 600000
npm run gm:mcp -- --runtime http://127.0.0.1:4140/mcp --credentials .local/su-review/credentials.json \
  gm_adjudication_status '{"branch":"main"}'
```

使用真实决策模型时在**新目录**省略 `--mock-llm`。真人主持用 `--reviewer human`，也可选择 `hybrid`。该参数记录实际审签方式，`--gm-mode` 单独控制候选命令的转译。`--gm-actor` 是主持标识，操作权限取决于主持凭证。未启用审签的旧档可按旧参数继续。启用审签后，旁观端关闭决策人私人工作区，已授权的席位只能查本参与者的材料。

| 主持事件 | 需要核对的材料和操作 |
| --- | --- |
| `pending_configuration` | 对照 `config.participants` 与 `roster` 核对席位目标、代管、任期、委托和查询权。确认原清单时将原 `participants` 与 `confirmed: true` 传给 `gm_configure_adjudication`。名单确认后随分支保存。换绑自身不授予职权。 |
| `pending_handover` | 在发件箱或 `gm_list_delivery_drafts` 逐一核对收件人和正文。先发邀请、交接和纠正，再发活动材料、定向通知或正式简报。将相同的 `draft_id`、`version`、`digest` 放入 `versions`，依次调用 `gm_approve_delivery` 与 `gm_deliver`。结算后的事实回执和叙事也须审发。 |
| `pending_triage` | 查看每个来源的原文、受众和版本。用 `gm_route_case` 带上 `branch`、`case_id`、`version`、`action` 和 `reason`。立案 `open` 引用已有 `matter` 或 `government_case_id`，合并 `link` 指定 `target_case_id`。转询 `refer` 和暂缓 `defer` 需指定 `assignee` 与 `revisit`。驳回用 `reject`，纯意见用 `opinion`。 |
| `pending_regional_plan` | 在活动轮前核准当期地方代表、代管依据和交接待办，见[按大区选择地方代表](#按大区选择地方代表)。 |
| `pending_political_intake` | 主持立案后，运行器按有效委托起草议事通知。实发后仅召集获准的政治主体。用 `gm_list_political_requests` 查原单，`gm_save_political_intake` 保存选中的记录，`gm_preview_government_change` 核对影响，`gm_commit_government_change` 签发。另需任免程序时在政府编制页开案、登记独立步骤、预览及签发，或将未决事项延期。 |
| `pending_initial` | 以 `gm_prepare_checklist` 查看当前 `initial` 的正文、冻结原单、分歧及权限。沿用运行器提议的 `actor_id` 和规程名称列表。用 `gm_confirm_checklist` 提交对应 `checklist_digest` 和本次确认标识 `reference`。 |
| `pending_review` | 查看同版 `review.items`、`issues`、`diagnostics`、`conservation`、各月结果和 `final` 清单。用 `gm_review_turn` 指定 `review_digest`、`checklist_digest`、`reference`、`reason` 与决定 `decision`。批准用 `approve`，待审用 `pending`。退回用 `return`，在工作台或用 `simulate_turn` 交修改后的 `bundle` 和 `rules` 重算。批准后由运行器提交并验证重放。 |

`cursor` 只标记已获取的事件。一次可收到多种事件，按最新 `gm_adjudication_status` 复核未办事项。超时保留待办。要核实缺少投递记录的转询，先找版本和收件人，再查实发记录。主持答疑、普通信件与工程反馈各走原通道。席位在正式决策时仍可收发信件，通信不会产生新的交单权。

原单可在 `intent` 指明 `kind`、`basis` 和可选的 `ambiguity`、`target_id`。办理对象可用议案、程序、职位、人物或应收补报的席位编号。初裁另记分类，禁止改写冻结原文。批准立案或补报时在裁决 `disposition` 填入 `case_id`、`version`、`source_id`。要求实际执行的请求必须有命令，否决或维持原状必须保留文字依据。限批还需原申请量、上限、单位和证据。

### 三席人事试局

第二版试局向三席分发不同的合成干部背景和已结算的经济材料。每月由主持核对活动草稿的说明，下一期再查实际支出和人事登记。财政代表从财政职务获得提名委托，复核代表由 SU/head 授权，主席由原行政席办理。资金、签署权与个人财产分别核验。开局对支持者的判断在首月标记复查，不自动出资或变更站队。

将下例改为 `--rounds 3` 并追加 `--verified-deputy` 可做三个月的具名后备试验。每次新局使用独立目录。续跑沿用原目录、分席与回合总数，使用新的运行编号和 `--resume`，省略 `--months-per-turn`。完成并关闭运行器后执行 `node scenarios/default/verify-personnel-trial.mjs .local/trial-a`。核对国库付给经营者的资本支出、工程工资分录、住户公共薪酬合计和工程总支出。工程工资同时计入后两项，不能相加。缺逐笔合同和到期日时不推定拖欠。参见[三个月复盘](./reviews/political-consultation-trial.md)。

这组试局会调用真实模型。使用已配置的本地连接，先核对[分席示例](../scenarios/default/personnel-trial-profiles.example.json)里的模型编号是否适用于自己的供应商。示例只指定模型和协议。人民委员会主席使用 Claude，财政部门提名代表使用 DeepSeek，地方复核代表使用 GPT Terra。试局的[模型切换与原单结果](./reviews/live-personnel-trial.md)分别记录两组的实际采用情况。主持在本地用 GM MCP 审签。新目录用一个月一回合，保留默认世界的其余经济账户。

```bash
npm run scenario:default:pilot -- --personnel-trial --reviewer llm --gm-actor Codex \
  --dir .local/trial-a --run-id trial-a --rounds 1 --months-per-turn 1 \
  --profiles scenarios/default/personnel-trial-profiles.example.json --gm-model deepseek-flash \
  --gm-mode llm --timeout-ms 420000 --mail-tail-ms 3000 --no-ooc-feedback \
  --activity-max-tool-steps 2 --max-tool-steps 3 --concurrency 3
```

单席总时限 `--timeout-ms` 与供应商首响应时限独立。后者默认 120 秒。若已确认首响应超时，可在本次命令前设置 `WORLDSIM_LLM_FIRST_RESPONSE_MS=300000`。活动轮关闭后不补造缺席意见。正式议事暂停时，检查已收原单，再按原条件续跑缺失席。

用本节的 `npm run gm:wait` 主持模式监听当前目录和运行标识。后续等待把上一次结果中的 `cursor` 作为 `--cursor` 的 JSON 参数。先核对三份邀请与活动材料，再按实际动议立案和合案。只向有权者发 `SU/succession` 议事通知。需要补充事实时修改通知说明并重新审发。席位私信不能替代正式签署。

- 从 `gm_query_personnel` 核对 `SU/person/candidate` 的工时和现职。对照组在不同目录和运行标识下加入 `--verified-deputy`，原组的后备人员 `SU/person/relief` 有资格在同日接岗，人数不增加。
- 核对两席议事原单的内容再受理。`propose` 可能提出延期，`amend` 可能附条件，两者均不能充作 `sign`。缺少明确同意的案子用 `gm_route_case` 登记暂缓及复核条件，或按事实驳回。不要将补证请求视为已经取得证明。
- 若两席明确同意同一版调任，核查有效职权，在 `SU/succession` 政府程序按原单登记提名、会签和独立批准。以正式批准清单办理免职、调任及获准的补位。将已办结的 `government_case_id` 与原议题关联。主持须处置已受理的任免动议，之后才锁定行政收单。
- 主席席的行政原单单独核对，审签试算并投递事实回执。关闭运行器后，用 `node scenarios/default/verify-personnel-trial.mjs .local/trial-a` 核对已完成的一回合试局。重启续跑时保留原有选项与席位，换运行标识、移除月数并加 `--resume`。

### 三席财政压力试局

沿用上方方案 A 命令，把目录与运行编号换成新值，回合数改为 3，保留每回合一个经济月，同时加 `--verified-deputy --fiscal-pressure`。续跑保留这两个选项。每月依次核对以下事项。

1. **交单前求证。** 活动和正式议事中，需要在表态前获得主持答复时，可在 `world_ask_gm` 设置 `wait_ms`，范围为 0 到 60000 毫秒。0 代表立即继续。实际等待还受本席截止时间和交单预留时间约束。通信线程只负责传递。随原单发出的调查只能用于后续判断。结局后用 `answer-timing.json` 核对每份答复的首次模型输入确认及是否早于同席同轮活动交单。
2. **续办同一议案。** 首次用 `gm_route_case` 把 `matter` 指向 `SU/succession`。已有同议案在办时，把新案用 `link` 合入旧案，`target_case_id` 填旧案号。重读旧案最新版本后再选 `defer` 或 `refer`，指定经办席、缺件与复议条件，审发更正和新通知。需正式议事时才用 `open`。公务版本与议案修订号分别核对。议案修订动作 `revise_matter` 省略 `implementation` 会沿用办理条件，原签署和凭据仍要重新取得。
3. **核验凭据。** 由经办方提供材料，主持在工作台或通过 `gm_save_government_draft` 单独登记。下例只展示 `change` 的结构。把日期、版本、任期编号和凭据引用替换为当前确已核实的值，再按政府预览、审签、发布流程办理。财政排期对应 `payroll` 和财政经办任期。缺件就保持待办。

```json
{
  "mode": "procedure",
  "country": "SU",
  "date": "1936-01-01",
  "reason": "核验未结清单及双方签收",
  "evidence": { "status": "verified", "source": "<真实核验材料引用>" },
  "operations": [],
  "political": [{
    "kind": "certify_task",
    "matter": "SU/succession",
    "revision": 1,
    "task": "inventory",
    "appointment": "SU/appointment/audit"
  }]
}
```

4. **任免与后续。** 任免须满足同版批准、前置签收和排期，工程月上限乘工资比例以及国库可用余额均须达到 20 万。候选人与后备同日各任职 160 工时。工资条件只检查当时支付能力，实际支付另查月度分录。生效后终审材料 `followups` 提醒尚未核验的事后任务。由财政核查实付后再为 `review` 登记凭据。
5. **结算后复核。** 试算的 `support.pending` 中，开局估计出现 `review_due` 时，在工作台填写复核结果，或沿用原提交包和既有规则，向 `simulate_turn` 传入 `rules.estimate_reviews` 数组。每项引用当次的 `review_id`，填写 `action` 和 `evidence`。可选 `maintain`、`strengthen`、`weaken`、`redirect`、`withdraw`、`defer`。除撤回外须填下一次复查月序 `revisit_month`，晚于本期且不超过有效期末。仅转向须填新的 `beneficiary`。按重算后的清单审签。通用提醒的 `support_reviews` 不能代办开局估计。

参见[三个月财政压力试局复盘](./reviews/fiscal-pressure-trial.md)。

### 跨月指令与事件

用 `get_frozen_submissions` 核对 `economy_rules_version`、`economy_start_date` 与 `settlement_date`。期内政治节点会改变决策日，经济起点保持不变。动态规则下，原单的 `effective_month` 填自然月。以一月开局的两月回合为例，二月指令在第二子步执行，三月指令留到下轮复核。

主持在冻结前用 `register_scenario_event` 登记外部事件。只登记授权时沿用人工裁定。要求自动主持排入本轮时，在事件中写明 `apply_phase`，动态规则还可用 `economic_substep` 指定自经济期初起算的月序。判断条件时只能引用当时已生效的独立事件。冻结时还不能依据当轮即将发生的天气付款。若事件校验失败，需核对裁定与相关条款，再重新试算。

### 恢复当前分支

重启时使用新运行标识，保留原席位选择、目标、审核方式及规则版本。月数只在初始化时给出。政治节点变化会废止旧受理和预览，原任仍可核对自己实收的材料。新任须拿到交接和新简报，再按当前任期重新交单。年度或月份不因审议和重开而跳进一期。

升级结算规则后，已提交节点按存档版本重放，未提交的旧版试算需要重新试算和审签。保留完整时间线，首次续跑需要从旧流水恢复已生效地方项目的实付凭据。参见[兼容与对账记录](./reviews/monthly-political-settlement-acceptance.md)。

```bash
npm run scenario:default:pilot -- --dir .local/su-review --countries SU --include-political-seats all \
  --political-review --reviewer llm --gm-actor Codex --mock-llm --rounds 1 --resume \
  --run-id su-review-2 --port 4140
```

`pilot-policy.json` 保存启动约定。每个已提交经济节点用 `settlement-<节点摘要>.json` 记录事实回执、摘要、投递、交接与反馈进度。恢复时按当前分支祖先顺序重放，按节点核对已存在的摘要和已送达版本。目录触发器的 `quarter_committed` 只表示经济提交，其他节点变化使用 `timeline_changed`。未完成事项按原编号保留，席位的下期简报只引用已实发且仍有效的待办。

### 两回合合成对照

`--political-fixture` 只允许与 `--mock-llm` 一起使用，限定 SU，自动启用政治审签和固定主持应答。它在开局副本添加提名人、独立复核人、候选人和程序。两个组都收到相反的活动意见。正式阶段一组明确拒绝，一组完成独立签署，结果由程序按真正收到的记录决定。缺少同意时保持原任。两组首期均退回外汇倡议补写复议条件，再试算和审签。该合成对照不代表真实历史人事关系。

```bash
npm run scenario:default:pilot -- --dir .local/su-retain --rounds 2 --months-per-turn 1 --mock-llm --political-fixture retain
npm run scenario:default:pilot -- --dir .local/su-appoint --rounds 2 --months-per-turn 1 --mock-llm --political-fixture appoint
```

离线恢复验收可在选定的一次启动添加 `--mock-interrupt after-government` 或 `before-review`。常规对照使用 `--countries SU --include-political-seats all --rounds 2 --months-per-turn 1 --mock-llm`，分别在新目录运行连续组与恢复组。恢复组首次用 `--mock-interrupt after-commit`，之后依次在同目录加 `--resume` 并移除月数参数，将中断点换成 `after-summary`、`after-receipt`，最后移除中断参数并续跑。预设中断以非零状态退出。全部模型服务关闭后，可用下列命令核对四份存档。

```bash
node scenarios/default/verify-political-pilot.mjs --appoint .local/su-appoint --retain .local/su-retain \
  --control .local/su-control --resumed .local/su-resumed
```

### 政治支持与投递恢复对照

下列命令分别使用独立的合成开局。每回合两个月，企业和工会各一席。仅允许离线替身，自动启用政治审签。选用新的本地目录，已存在的存档使用 `--resume`。

```bash
npm run scenario:default:pilot -- --dir .local/c0/final/withdraw --rounds 2 --mock-llm --support-fixture withdraw
npm run scenario:default:pilot -- --dir .local/c0/final/missed --rounds 2 --mock-llm --support-fixture missed
npm run scenario:default:pilot -- --dir .local/c0/final/delivered --rounds 2 --mock-llm --support-fixture delivered
```

恢复组依次执行下列命令。前三次分别在预留提交、实付提交和首份事实回执投递后以预设中断退出。核对报错中的检查点再续跑。最后一条在服务退出后离线核对四份存档，比较世界状态和分席实发记录。

```bash
npm run scenario:default:pilot -- --dir .local/c0/final/resume --rounds 2 --mock-llm --support-fixture delivered --mock-interrupt after-commit
npm run scenario:default:pilot -- --dir .local/c0/final/resume --rounds 2 --mock-llm --support-fixture delivered --resume --mock-interrupt after-commit
npm run scenario:default:pilot -- --dir .local/c0/final/resume --rounds 2 --mock-llm --support-fixture delivered --resume --mock-interrupt after-receipt
npm run scenario:default:pilot -- --dir .local/c0/final/resume --rounds 2 --mock-llm --support-fixture delivered --resume
node scenarios/default/verify-support-pilot.mjs .local/c0/final
```

[验收记录](./reviews/political-support-acceptance.md)列出两回合结果和适用范围。模型服务地址、凭证、工作区和运行存档均留在本机。

### 按大区选择地方代表

新局可给方案 A 传入 `--regional-config .local/regions.json`。文件内容是大区数组，结构见[名册定义](../packages/runtime/src/regions.ts)和[两份合成样例](../scenarios/default/regional-fixture.mjs)。大区按同一国家的辖区编号或地区节点编号列出 `areas`，可以只有一个省州。三个常驻和两个备用名额都按 Tier 1 登记，填写席位、角色、唤醒条件、`before_activity` 和无人应答时的 `hold`、`defer` 或 `caretaker`。事项分别填写原经济主体、议题、可选代表、已有委托和自身已知依据。只有表态权的事项可以没有行动委托。

自定义名册自动开启主持审签。大区局使用[地方代表附录](../skills/decision-seat-play/REGIONAL.md)和[主持附录](../skills/gm-turn-adjudication/REGIONAL.md)，在开局时合入相应规程并记录全文摘要。续跑保持同一份名册和启动选项，增加 `--resume`，去掉新局月数。未配置大区的旧存档沿用原选席和投递路径，无需补录名册。合成样例使用独立开局，不能把样例的虚构主体编号直接挂到默认世界。

主持确认总名册后，收到 `pending_regional_plan` 事件时读取 `gm_adjudication_status.regional`。每回合自由交流前调用 `gm_confirm_regional_plan`。提交当前 `branch`、`base_node_hash`、`turn`、`enabled`、主持理由 `reason` 和逐项的 `assignments`。

- 经办项写 `task`、`seat_id`、选席理由 `reason`，新待办用 `pending` 追加。交接时沿用原事项编号，为下一任审发送达。处理完毕用 `resolved` 登记待办编号 `ref` 和依据 `evidence`。独立同意仍需相应法定程序。
- 未出席的主体写 `seat_id: null`。在 `custody` 里用 `choice` 选择维持、延期或转询（`hold`、`defer`、`refer`），`evidence` 只引用该事项 `materials` 中的编号。主持掌握的其他证据留在主持裁定中。
- 同一基点重复提交相同内容可取回原核准记录。已经生效的分配不可覆写。新基点重新审定。需要停用时，在下个活动轮前提交 `enabled: false` 并逐项转交代管，之后沿用固定收单流程。
- 核对实发交接、两轮名单、各主体账款、未决义务和终审记录。分别查看 `pilot-report.md` 和 `regional-usage.json` 中的参演人数、实际请求与缺报项。

### 大区调度离线对照

下面使用新目录跑两份相同开局和一份恢复组。每回合一个月，两名中央代表固定参演。第三条命令在首次提交后按设计中断，确认错误含 `after-commit` 再续跑。最后两次恢复可检验收尾幂等。所有命令均在仓库根目录执行。

```bash
npm run scenario:default:pilot -- --dir .local/regions/recheck/full --mock-llm --regional-fixture full --rounds 4 --no-ooc-feedback
npm run scenario:default:pilot -- --dir .local/regions/recheck/demand --mock-llm --regional-fixture demand --rounds 4 --no-ooc-feedback
npm run scenario:default:pilot -- --dir .local/regions/recheck/resume --mock-llm --regional-fixture demand --rounds 4 --no-ooc-feedback --mock-interrupt after-commit
npm run scenario:default:pilot -- --dir .local/regions/recheck/resume --mock-llm --regional-fixture demand --rounds 4 --no-ooc-feedback --resume
npm run scenario:default:pilot -- --dir .local/regions/recheck/resume --mock-llm --regional-fixture demand --rounds 4 --no-ooc-feedback --resume
node scenarios/default/verify-regional-pilot.mjs .local/regions/recheck
```

[大区调度验收](./reviews/regional-scheduling-acceptance.md)列出逐回合的范围和已核对的账务。复跑请另选新目录，已存在的局只用原参数续跑。
