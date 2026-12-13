# Proposal

## Why

同一中转站可按模型提供不同的接口。仅根据模型名前缀选用两种 OpenAI 格式，无法接入原生 Messages 和 Gemini 工具循环。席位规程校验也须识别对应的系统字段。

## What Changes

- 从现有模型清单读取协议能力，支持精确模型配置和分席覆写。
- 使用 AI SDK 的 Anthropic 和 Google 适配器处理原生协议，沿用项目的并发、重试、时限和收件校验。
- 补充离线测试与一轮真实三席人事试局。

## Capabilities

### Modified Capabilities

- `workflow/default-multi-agent-pilot` 支持同局多协议、规程校验及凭据隔离。

## Impact

决策代理、方案 A、配置样例和验收工具。沿用现有 OpenAI 编解码和存档格式。
