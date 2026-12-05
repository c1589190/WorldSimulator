---
name: decision-seat-play
description: 使用获发席位令牌领取简报、查账、提交 WorldSimulator 回合决策并交班。
metadata:
  version: 0.2.0
---

# 决策席操作

通过运行时 `/mcp` 连接席位工具，使用本席凭证。席位驱动通过 MCP 读简报、查账和交单，模型服务负责生成意图。

1. 通过 `seat_get_briefing` 读取分支、期次、基点和截止时间。交班时用 `seat_get_history` 与 `seat_get_receipt` 核对本席祖先链的简报、回执和在途事项。
2. 通过 `seat_query_scoped` 查获准账簿。行动前核对有效授权，判断预计到货期以及延迟情报的观察期、来源与置信度。
3. 给每条意图稳定编号，写清动作、客体、数量和执行偏好。外交协商通过 `seat_make_offer` 与 `seat_respond` 留正式答复。
4. 带前提的意图填写触发依据、目标、判定时点与未决默认分支。一次提交整份 `DecisionSubmission`。主动弃权使用 `abstained` 与空条目。
5. 保存提交摘要。发布后读取所属节点的事实回执。发生交班、撤回或分叉时使用新令牌提取上下文。
