# Spec Delta

## Purpose

规范方案 A 的默认多代理自动化编排器运行契约，涵盖季度前常规活动轮、分席模型与协议路由、Prompt 前缀缓存、GM 自动转译与只读工作台挂起，以及无轮询里程碑等待机制。

## ADDED Requirements

### Requirement: 方案 A 端到端自动多代理推演闭环

系统 SHALL 提供单入口命令驱动统一默认剧本开展多季度多代理推演，在单个持久目录下自动协调常规活动轮、决策席简报投递与工具调用、GM 指令转译与试跑发布、无席位国家状态更新以及结算后 OOC 反馈，并支持 `--resume` 断点续跑。

#### Scenario: 运行一季度完整多代理闭环并保留产物

- **WHEN** 操作者使用有效配置或 `--mock-llm` 运行 `scenario:default:pilot` 指定国家与季度数
- **THEN** 运行器 MUST 推进常规活动轮、行政席决策提交、GM 转译与确定性重放校验，并写出 `campaign.sqlite`、`agent-memory.sqlite`、`ooc-feedback.jsonl`、`unmapped-orders.jsonl` 与 `pilot-report.md`

#### Scenario: 仅挂载已完成或进行中存档进行只读复盘

- **WHEN** 操作者传入 `--serve-only` 与既有推演目录运行 `pilot-runner`
- **THEN** 运行器 MUST 在不请求外部模型且不改写存档的前提下提供只读观战接口、代理上下文查询接口与 MCP 端点

### Requirement: 分席模型路由与双协议前缀缓存

决策代理驱动 MUST 支持按席位覆写 `model`、`api_format`、`stream`、`base_url` 与 `api_key_env`，对 GPT/Codex 系列自动路由至 `/v1/responses` SSE，并保持固定规则、工具定义与前置上下文稳定以生成一致的 `prompt_cache_key`。

#### Scenario: 同局混用 Responses 与 Chat Completions 席位

- **WHEN** `--profiles` 中部分席位声明 `api_format: "responses"` 与流式调用而其余席位使用 `chat_completions`
- **THEN** 客户端 MUST 按席位分别连接 `/v1/responses` 或 `/v1/chat/completions` 并统一归档 `prompt_tokens` 与 `cached_tokens` 计量

### Requirement: 方案 A 目录里程碑事件等待触发器

系统 SHALL 提供只读监听脚本 `gm:wait`，根据推演目录内 SQLite 状态与报告文件变更阻塞等待目标里程碑（如 `all-activity`、`all-decisions`、`quarter-committed`、`pilot-complete`），在达成条件、后台进程退出或超时时立即返回 JSON 结果。

#### Scenario: 在报告就绪后立即返回完成事件

- **WHEN** 协调代理对已完成产出的推演目录调用 `--until pilot-complete`
- **THEN** 等待触发器 MUST 无需循环休眠轮询而在 1 次检查内返回 `pilot_complete` 与节点统计
