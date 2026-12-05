---
name: decision-seat-play
description: 使用获发席位令牌领取简报、查账、提交 WorldSimulator 回合决策并交班。
metadata:
  version: 0.3.0
---

# 决策席操作

通过运行时 `/mcp` 连接席位工具，使用本席凭证。席位驱动通过 MCP 读简报、查账和交单，模型服务负责生成意图。

1. 用 `seat_list_messages` 按游标领取实发消息，必要时用 `seat_get_message` 查确切正文。读取后用 `seat_mark_message_read` 留痕。交接与分叉延续以 GM 发出的邀请和获准材料为准。
2. 通过 `seat_query_scoped` 查获准账簿。核对正式开单的 `round_id`、分支、期次、基点和截止，以及行动权和情报来源。
3. 给每条意图稳定编号，写清动作、客体、数量和执行偏好。外交协商通过 `seat_make_offer` 与 `seat_respond` 留正式答复。
4. 带前提的意图填写触发依据、目标、判定时点与未决默认分支。提交整份 `DecisionSubmission`，主动弃权使用 `abstained` 与空条目。交单应答丢失时用 `seat_get_submission` 核对原单。
5. 收到正式投递的回执后更新计划。收到纠正时标记关联旧材料。真人可保留自己的笔记，模型通过决策人进程的独立记忆库存储。席位操作权撤回后，可用个人收件凭证查以前实际收到的材料。
