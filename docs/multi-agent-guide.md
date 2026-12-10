# 多 Agent 模拟使用指南（方案 A：自动化编排器）

本指南介绍如何通过 **方案 A（[scenarios/default/pilot-runner.mjs](../scenarios/default/pilot-runner.mjs) / `npm run scenario:default:pilot`）** 在 `default`（1936 年 16 国）剧本上启动、监控、续跑与复盘多 Agent 推演。本指南同时适用于人类操作者与调度子任务的 AI Agent。

---

## 1. 方案 A 覆盖的剧本角色与单回合闭环

`default` 剧本包含 **16 个国家、37 个市场区、13,181 条省控制记录、290 个生产单元、136 条运输通道**与 **37 个内置 AI 画像**（详见 [scenarios/default/README.md](../scenarios/default/README.md)）：

- **10 个拥有 AI 行政决策席的主要国家**：`AT, CS, DE, ES, FR, GB, IT, PL, SU, US`（对应 `government:<CC>/...`，各自在决策轮拥有独立工作区 `workspaces/` 与记忆库 `agent-memory.sqlite`）。
- **27 个政党与地方政治席**（`actor:<CC>/...`）：在回合前的**常规活动轮**启用（通过 `--include-political-seats` 控制范围），发表公开表态或向行政席提交请愿。
- **6 个由 GM 按规则代管的国家**：`BE, HU, LU, NL, RO, SE`。每季度提交结算后，由 GM 根据实绩生成节点摘要与施政取向更新并抄送各席。

每个推演回合按以下 5 步自动推进并落盘校验：
1. **常规活动轮（可选，`--activity-round` 默认开启）**：行政席与受邀政治席发言/私信交互，关闭时自动转发至收件箱。
2. **GM 整备与投递**：`gm_prepare_round` → `gm_lock_round_base` → 审签投递简报与上轮回执 → `gm_open_intake`。
3. **决策代理工具调用与交单**：各 AI 行政席并行为本轮思考，通过受限只读工具查询本国经济/财政/市场与读写个人工作区笔记，最终提交 `DecisionSubmission`（失败席自动以减步方式重试 1 次）。
4. **冻结、GM 转译与引擎试跑发布**：`freeze_round` → `adjudicateFrozenRound`（先匹配确定性规则命令如 `SetPolicyRate`/`SetTariff`/`SetTaxRates`/`UpdateBudgetLine`，其余交 LLM 转译并记录未映射项至 `unmapped-orders.jsonl`）→ 若单条校验报错则自动剥离并记为暂缓 → `simulate_turn` → `commit_turn` → `verify_replay` 重放一致校验。
5. **代管更新与 OOC 反馈**：生成 6 国 GM 节点更新，收集 `post_turn` OOC 反馈（`ooc-feedback.jsonl`），最后写出汇总报告 `pilot-report.md`。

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
  --gm-mode hybrid \
  --concurrency 4 \
  --serve --port 4140
```

指定 `--llm-config` 可切换到另一份配置。对同一全局字段，显式 CLI 参数与既有 `WORLDSIM_*` 模型环境变量优先于文件。若环境变量将 `WORLDSIM_LLM_BASE_URL` 指向不同端点，须同时提供该端点的环境凭据。`--serve-only` 直接挂载存档。`--mock-llm` 使用内置模拟端点，显式传入 `--llm-config` 时可复用其中的模型和分席配置。

分席配置由 `profiles_file` 自动加载，也可用 `--profiles` 临时替换。参照 [pilot-profiles.example.json](../scenarios/default/pilot-profiles.example.json)，可对任意 `seat_id` 单独设置以下字段，优先于全局模型默认值。
- `model`：该席使用的模型名称（如 `gpt-6.1-terra`、`gemini-3.8-flash`、`deepseek-flash`）。
- `api_format`：`responses`、`chat_completions` 或 `auto`。其中 `auto` 会对 `gpt-*`、`o1*`/`o3*`/`o4*`、`codex*` 自动启用 `/v1/responses` + SSE 流式。
- `stream` / `store`：对于走 Codex `/v1/responses` 的模型建议显式设置 `"api_format": "responses", "stream": true`，客户端会自动维持固定系统指令与工具前缀并使用稳定 `prompt_cache_key` 以命中服务端 KV 缓存。
- `base_url` / `api_key_env`：该席若需直连另一家供应商，可指定独立端点及读取密钥的环境变量名（密钥本身不写入 JSON）。

遇到供应商并发限制时，可在本地模型配置设置 `model_concurrency`，例如 `[{"models":["gpt-6.1-terra"],"max_in_flight":1}]`。共享同一上游配额的模型别名可放进同一组。配额覆盖本进程内的活动、决策、通信、GM 模型和复盘反馈，活动与正式决策及 GM 主任务优先排队。`--concurrency` 继续控制同时运行的席位任务数。

---

## 3. 核心 CLI 参数与环境变量速查

| CLI 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--dir <路径>` | `.local/pilot-1936` | 推演独立存档、记忆、工作区与战报输出目录 |
| `--rounds <1..24>` / `--quarters <1..24>` | `2` | 目标总回合数，包含 `--resume` 前已完成的回合 |
| `--months-per-turn <1\|2\|3>` | `3` | 新存档的每轮月数。动态经济可用 `--rounds 1 --months-per-turn 2` 在一个回合内结算两个月 |
| `--countries <ISO列表>` | 全部 10 行政国 | 逗号分隔过滤参演的 AI 行政国，如 `DE,GB,FR,US` |
| `--llm-config <JSON路径>` | `.local/llm.json` | 选择供应商连接和模型配置文件 |
| `--profiles <JSON路径>` | `llm.json` 的 `profiles_file` | 临时替换分席模型、协议及连接覆写映射 |
| `--gm-mode` | `hybrid` | GM 裁定转译策略：`hybrid`（先规则再模型）/ `llm` / `deterministic` |
| `--gm-model <模型>` | `WORLDSIM_GM_MODEL`、`gm_model` 或默认模型 | 覆盖 GM 转译官与代管摘要所用的模型 |
| `--api-format` / `--gm-api-format` | `auto`（mock 下默认 `chat_completions`） | 全局协议覆写：`auto` / `responses` / `chat_completions` |
| `--stream <true\|false>` | 自动（`responses` 默认 `true`） | 全局是否开启 SSE 流式 |
| `--economy-version` | `dynamic-market-v2` | 经济结算版本：`dynamic-market-v2` 或 `fixed-v1` |
| `--no-activity-round` | 开启活动轮 | 关闭季度前常规活动轮 |
| `--include-political-seats` | `none` | 活动轮参演政治席范围：`none` / `major` / `all` |
| `--max-political-per-country` | `2` | `major` 模式下每国最多纳入多少个政党/地方席位 |
| `--political-model <模型>` | 同默认模型 | 为政治席指定轻量模型以控制时延和费用 |
| `--activity-max-tool-steps` | `3` | 活动轮每席最大工具步数 |
| `--max-tool-steps` | `10` | 决策轮每席最大工具步数 |
| `--concurrency` | `4` | 模型并发席位数（遇中转限流报错可调低至 `1` 或 `2`） |
| `--timeout-ms` | `600000` | 单席单轮 LLM 请求/工具循环超时毫秒数 |
| `--enable-search` | `false` | 启用 DeepSeek 联网检索工具（需另设 `DEEPSEEK_API_KEY`） |
| `--no-ooc-feedback` | 开启 OOC | 关闭阶段内工程反馈与 `post_decision` / `post_turn` 复盘反馈 |
| `--resume` | `false` | 从已有 `--dir` 中已提交进度断点续跑至目标 `--quarters` |
| `--allow-offline-defaults` | `false` | 主持确认后允许在两席以上未交单时按缺省结算。单席推演未交单时也需要显式确认。 |
| `--serve` | `false` | 推演过程中即监听只读/MCP HTTP 服务（默认端口 `4140`），完成后保持挂起 |
| `--serve-only` | `false` | 不调用任何模型，仅挂载已有 `--dir` 提供只读观战与工作台接口（默认端口 `4140`） |
| `--port <端口>` | `0`（启用 `--serve` 时为 `4140`） | 指定运行时服务监听端口 |
| `--mock-llm` | `false` | 启用内置离线模拟服务器，免 Key 验证完整跑通 |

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
   可选 `--until` 取值：`any-milestone`、`all-activity`、`all-decisions`、`quarter-committed`、`pilot-complete`。搭配 `--after-nodes <N>` 和 `--pid <进程号>` 可精确避免错过状态或盲等已退出的任务。

---

## 5. 工作台联调与事后复盘

`pilot-runner` 启动 HTTP 服务时会默认挂载 `observerToken` 与 `agentContext` 只读端点（`/observe/agent-context/*`）。配合编译好的工作台，即可在浏览器中查看地图、多国经济趋势图表，并在「决策人」面板查看每位 AI 席位的沙盒工作区文档、工具审计日志、联网记录与 OOC 反馈：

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
- **部分席位未交单**：连接中断、限流和超时可在截止前按原工具步数重试一次。正式收单有两席以上未交单时，运行器暂停冻结，保留原收单截止。复用原启动参数加 `--resume` 可在截止前续跑待交席位。主持确认接受缺省结果后可以使用 `--allow-offline-defaults`。
- **验证 GPT/Codex 是否命中提示缓存**：确保对应席位设置 `"api_format": "responses"` 与 `"stream": true`（或在环境变量设 `WORLDSIM_LLM_API_FORMAT=auto`），结束后在 `agent-memory.sqlite` 的 `model_usage` 表查看 `cached_tokens` 与 `prompt_tokens`。
- **仅看已有存档却不想重新花钱跑大模型**：务必使用 `--serve-only --dir <目录>`，切勿在不传 `--serve-only` 时对已存在目录启动不带 `--resume` 的运行（会提示初始化碰撞或覆盖外部参数）。
