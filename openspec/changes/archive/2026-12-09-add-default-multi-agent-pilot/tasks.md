# Tasks

## 1. 统一默认剧本与多代理方案 A 编排

- [x] 1.1 将 `scenarios/default` 扩编为 16 国、37 市场区、13,047 省控制、290 生产单元、136 通道与 37 席 AI 画像，并通过 `npm run scenario:default:verify`
- [x] 1.2 实现并完善 `scenarios/default/pilot-runner.mjs`，支持活动轮、决策工具循环、`--profiles` 分席覆写、`--resume`、GM 转译裁定、无席位国节点更新、`post_turn` OOC 反馈与 `--serve` / `--serve-only` 只读服务
- [x] 1.3 新增秘密隔离模板 `scenarios/default/pilot-profiles.example.json`，升级 `--mock-llm` 同时覆盖 Responses SSE 与 Chat Completions，并实现目录里程碑等待器 `scenarios/default/wait-trigger.mjs`

## 2. LLM 双协议流式缓存与指令映射

- [x] 2.1 在 `packages/decision-agent/src/llm-client.ts` 支持 `/v1/responses` SSE、稳定 `prompt_cache_key` 与退避重试，通过 `llm-protocol.test.mjs` 与实机 `gpt-6.1-terra` 缓存命中核验
- [x] 2.2 在 `packages/decision-agent/src/gm-translator.ts` 与 `decision-agents.ts` 接入 `SetTariff`（含从价税率与分商品清单）、`SetTaxRates`、`UpdateBudgetLine`、`scope_guide` 与状态保持/否决审批

## 3. 社会经济满意度与 1936 宏观校准验收

- [x] 3.1 在 `packages/core` 与 `packages/runtime` 落地 `l2_satisfaction`、`public_satisfaction`、`unrest` 反馈、`zone_satisfaction` 与 `target_cash_buffer_months`，并通过 `satisfaction-and-fiscal.test.mjs`、`gm-commands.test.mjs` 与 `pilot-runner-e2e.test.mjs`
- [x] 3.2 运行 `npm test`、`npm run typecheck`、`npm run scenario:default:verify` 与 12 月基线检查 `npm run scenario:default:baseline` 验证零异常与守恒闭合
