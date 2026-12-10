# Proposal

## Why

前期原型与局部试点分别验证了比荷卢三国、英美法德四国与独立模型席位，但面向长周期推演的统一默认剧本仍缺少全欧主力国家规模、一键式多代理自动化编排器（方案 A），以及在动态市场与国家财政下可真实响应经济恶化的民生满意度与税费裁决接口。

## What Changes

- **统一默认剧本扩编至 16 国与 37 AI 席位配置**：[scenarios/default](../../../../scenarios/default/README.md) 收录 `AT, BE, CS, DE, ES, FR, GB, HU, IT, LU, NL, PL, RO, SE, SU, US` 共 16 国、37 市场区、13,047 条省控制、290 个生产单元、136 条跨境通道与 37 席 AI 画像（10 行政席 + 27 政党/地方政治席，其余 6 国由 GM 按规则代管并产出季度节点摘要）。
- **完善方案 A 多代理自动化编排（`scenario:default:pilot`）**：整合初始化/断点续跑（`--resume`）、回合前常规活动轮（`--activity-round`）、决策席工具循环与独立工作区/记忆、分席模型与协议覆写（`--profiles`，支持 OpenAI/Codex `/v1/responses` + SSE 流式 + `prompt_cache_key`）、GM 混合/确定性指令转译、试跑裁定、节点回执、`post_turn` OOC 反馈、离线冒烟（`--mock-llm`）、只读挂起复盘（`--serve` / `--serve-only`）以及目录里程碑等待触发器（`wait-trigger --dir`）。
- **社会经济民生传导与宏观财税关税命令补全**：在 `packages/core` 与运行时投影中加入物理 `l1_satisfaction` 与 `l2_satisfaction` 解耦、综合 `public_satisfaction` 与 `unrest` 反馈、`zone_satisfaction`、排除非劳动阶层的失业率统计，以及从价关税 `SetTariff`、税率 `SetTaxRates`、预算行 `UpdateBudgetLine` 与主权债现金缓冲 `target_cash_buffer_months`。

## Capabilities

### New Capabilities
- `workflow/default-multi-agent-pilot`: 方案 A 一键多代理编排运行、分席协议与缓存路由、活动轮互动、GM 自动转译与只读观战/触发器闭环。
- `economy/socio-economic-satisfaction`: 社会经济综合民生满意度与骚乱反馈、从价关税与宏观财税外部命令契约。

### Modified Capabilities
- 复用既有 `decision/agent-runtime`、`workflow/gm-controlled-delivery` 与 `economy/connected-market-rounds` 基础契约，不破坏现有 `fixed-v1` 与 `economy-crises` 基线。

## Impact

- 涉及 `packages/core`、`packages/runtime`、`packages/decision-agent`、`scenarios/default/` 与测试套件；不引入未经端到端验证的外部手操方案 B 规范。
