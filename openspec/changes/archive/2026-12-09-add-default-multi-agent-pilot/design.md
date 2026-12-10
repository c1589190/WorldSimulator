# Design

## 1. 方案 A 自动化多代理回合编排

[pilot-runner.mjs](../../../../scenarios/default/pilot-runner.mjs) 作为统一方案 A 编排入口，围绕单一 `CampaignRuntime` 存档与 `workspaces/`、`agent-memory.sqlite`、`ooc-feedback.jsonl`、`unmapped-orders.jsonl` 持久化目录推进每季度推演：

1. 可选开启季度前**常规活动轮**，组织行政席与受邀政治席公开发言或发送定向私信并转发至收件箱；
2. 由内置 GM 完成整备（`gm_prepare_round`）、锁基点（`gm_lock_round_base`）、简报审签投递与开放受理；
3. 并行驱动各有效行政席在受限 `VisibilityScope` 与只读/笔记沙盒工作区内完成多步查询、思考与 `seat_submit_decision`，并对失败席自动执行降步补跑；
4. 冻结收件并通过 GM 转译器（规则快速路径 + 模型转译回退）生成 `TurnCommitBundle`，自动剥离未通过门禁的单条异常命令后调用 `simulate_turn`、`commit_turn` 与 `verify_replay`；
5. 为无 AI 席位代管国家生成节点状态更新，并收集 `post_turn` OOC 反馈，最终输出 `pilot-report.md` 与结构化 JSON；支持 `--serve` 实况挂起与 `--serve-only` 事后纯展示服务。

## 2. 协议自动路由与 Prompt Caching

[llm-client.ts](../../../../packages/decision-agent/src/llm-client.ts) 通过 `api_format: "auto" | "responses" | "chat_completions"` 与 `stream` 覆写兼容中转/官方双协议：对 GPT/Codex 系列自动选用 `/v1/responses` + SSE，保持 `instructions`、`tools` 与固定历史消息前缀不变，并通过稳定 `prompt_cache_key` 提升服务端 KV 前缀缓存命中率。

## 3. 社会经济满意度与主权财政指令边界

在 [reproduction.ts](../../../../packages/core/src/reproduction.ts)、[production.ts](../../../../packages/core/src/production.ts)、[state-economy.ts](../../../../packages/core/src/state-economy.ts) 与 [commands.ts](../../../../packages/core/src/commands.ts) 中严格区分微观危机试局与持久化主权制度世界（`world.economy_month !== undefined && Boolean(world.state_economy?.[countryId])`）：保留 `economy-crises` 微测试自由放任速爆特征，同时保障 16 国 1936 十二月基线零异常与财政/关税命令可校验直达内核。
