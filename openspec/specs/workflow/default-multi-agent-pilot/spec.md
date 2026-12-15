# workflow/default-multi-agent-pilot Specification

## Purpose

规范方案 A 的默认多代理自动化编排器运行契约，涵盖决策前常规活动轮、分席模型与协议路由、Prompt 前缀缓存、GM 模型裁定与只读工作台挂起，以及无轮询里程碑等待机制。

## Requirements

### Requirement: 方案 A 端到端自动多代理推演闭环

系统 SHALL 提供单入口命令驱动统一默认剧本开展多回合多代理推演，在单个持久目录下自动协调常规活动轮、决策席简报投递与工具调用、GM 结构化裁定与试跑发布、无席位国家状态更新以及结算后 OOC 反馈，并支持 `--resume` 断点续跑。

#### Scenario: 运行一季度完整多代理闭环并保留产物

- **WHEN** 操作者使用有效配置或 `--mock-llm` 运行 `scenario:default:pilot` 指定国家与季度数
- **THEN** 运行器 MUST 推进常规活动轮、行政席决策提交、GM 裁定与确定性重放校验，并写出 `campaign.sqlite`、`agent-memory.sqlite`、`ooc-feedback.jsonl`、`unmapped-orders.jsonl` 与 `pilot-report.md`

#### Scenario: 按两个月结算首个决策回合

- **WHEN** 操作者以动态经济在新存档中传入 `--rounds 1 --months-per-turn 2`
- **THEN** 活动轮和正式决策简报 MUST 提供计划结算日期，运行器 MUST 提交并重放校验一个决策回合、两个自然月的经济结算，从 1936 年 1 月 1 日推进到 1936 年 3 月 1 日

#### Scenario: 仅挂载已完成或进行中存档进行只读复盘

- **WHEN** 操作者传入 `--serve-only` 与既有推演目录运行 `pilot-runner`
- **THEN** 运行器 MUST 在不请求外部模型且不改写存档的前提下提供只读观战接口、代理上下文查询接口与 MCP 端点

### Requirement: 分席模型路由与双协议前缀缓存

决策代理驱动 MUST 支持按席位覆写 `model`、`api_format`、`stream`、`base_url` 与 `api_key_env`，对 GPT/Codex 系列自动路由至 `/v1/responses` SSE，并保持固定规则、工具定义与前置上下文稳定以生成一致的 `prompt_cache_key`。

#### Scenario: 同局混用 Responses 与 Chat Completions 席位

- **WHEN** 分席配置中部分席位声明 `api_format: "responses"` 与流式调用而其余席位使用 `chat_completions`
- **THEN** 客户端 MUST 按席位分别连接 `/v1/responses` 或 `/v1/chat/completions` 并统一归档 `prompt_tokens` 与 `cached_tokens` 计量

### Requirement: 持久化本地模型连接配置

`scenario:default:pilot` 和 `seats:decide` SHALL 默认从 `.local/llm.json` 加载供应商基地址、默认模型、协议及可选分席文件。配置 MUST 通过密钥文件路径或环境变量名引用凭据，文件内相对路径 MUST 以配置文件所在目录解析。

#### Scenario: 用本地配置启动真实模型连接

- **WHEN** 默认模型配置及其密钥引用有效且操作者启动推演
- **THEN** 运行器 MUST 使用文件指定的连接预检，操作者可省略模型启动参数及供应商环境变量

#### Scenario: 使用临时覆写

- **WHEN** 操作者提供既有模型参数或环境变量
- **THEN** 运行器 MUST 保留其对对应文件默认值的覆写，并在环境变量切换到不同基地址时使用该端点的显式环境凭据

#### Scenario: 离线运行或仅打开工作台

- **WHEN** 操作者使用 `--mock-llm` 或 `--serve-only`
- **THEN** 运行器 MUST 无需读取真实供应商凭据即可启动

### Requirement: 本地模型并发配额

运行器 SHALL 允许在 `model_concurrency` 按模型组配置单进程的并发请求上限。活动、决策、通信、GM 和复盘模型调用 MUST 共用对应配额，单次请求在响应读完或失败退出时释放配额。排队中的请求 MUST 可随原有截止信号取消，模型活动和裁定主任务优先于新排队的通信与反馈调用。

#### Scenario: 两个模型别名共享并发配额

- **WHEN** 两个模型别名同属 `max_in_flight` 为 1 的模型组，其中一项正在读取流式响应
- **THEN** 该组下一请求 MUST 等前项结束或取消才发到供应商，其他模型组仍可独立请求

### Requirement: 方案 A 目录里程碑事件等待触发器

系统 SHALL 提供只读监听脚本 `gm:wait`，根据推演目录内 SQLite 状态与报告文件变更阻塞等待目标里程碑（如 `all-activity`、`all-decisions`、`quarter-committed`、`pilot-complete`），在达成条件、后台进程退出或超时时立即返回 JSON 结果。

#### Scenario: 在报告就绪后立即返回完成事件

- **WHEN** 协调代理对已完成产出的推演目录调用 `--until pilot-complete`
- **THEN** 等待触发器 MUST 无需循环休眠轮询而在 1 次检查内返回 `pilot_complete` 与节点统计

### Requirement: 限时求证和结算通知

决策席 SHALL 可在一次提问中选择限时等答，保留最终交单时间。主持报告 MUST 分开统计答复、模型输入确认与活动交单前确认。战报生成待办后 SHALL 主动唤醒已订阅的主持。

#### Scenario: 流内短时网关错误

- **WHEN** 模型事件流在交付完整回复前明确报告可恢复的上游故障
- **THEN** 系统 SHALL 在原截止时间内有限重取当前生成，丢弃半截输出，禁止重做已提交的行动

#### Scenario: 三席财政压力试局

- **WHEN** 操作者在具名后备人事局启用财政压力
- **THEN** 系统 SHALL 只在开局副本配置国库压力、独立旧工程积压及同版任免条件，并冻结续跑配置

### Requirement: 从主持编制的独立剧本启动

方案 A SHALL 支持由主持通过 MCP 从已验证的剧本进入正常的两轮活动及经济结算，或在新目录复用已发布剧本。席位和时点取自该剧本，不隐式加载默认世界的数据。

#### Scenario: 两国三地区开局及恢复

- **WHEN** 主持用已发布剧本启动一月一回合的推演
- **THEN** 两个国家按当前任职取得各自材料、交单和接收回执。中断后沿用原开局和席位，拒绝以另一剧本覆盖当前世界

#### Scenario: 续跑保留上一次报告

- **WHEN** 操作者用本次运行编号等候整场推演结束，而目录中已有历史报告
- **THEN** 主持触发器只认可对应编号的终态，区分暂停与完成。完成信号必须与已写完的报告一致

### Requirement: 真实主持与离线校验明确区分
方案 A 真实模型局 SHALL 默认使用 llm 模式。主持模型 MUST 对普通结构化执行请求明确批准原参数，对纯文字原单给出结构化裁定。显式 hybrid 模式可直接装配已授权的结构化请求。deterministic 模式 MUST 不解释自然语言。试算失败时运行器 MUST 保留原单，不得自动删减失败命令并发布剩余部分。

#### Scenario: 模型审核返回重复或替换参数
- **WHEN** 模型对同一结构化条款返回两个批准，或在批准中另附命令
- **THEN** 该条款 MUST 暂缓，不能选最后一份或执行替换参数
