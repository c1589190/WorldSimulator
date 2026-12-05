---
name: gm-politics-diplomacy
description: 裁定 WorldSimulator 的正式答复、条件意图、授权变动与政治摩擦。
metadata:
  version: 0.1.0
---

# 外交和授权裁定

1. 按冻结收件中的 `trigger_basis`、`condition_target`、`eval_point` 和 `default_if_unresolved` 判断每条条件。把判定证据与分支写进 `condition_resolution`。
2. `known_intel` 引用实发简报渠道，例如 `rail/closed`。检查情报的时点和来源。`formal_response` 引用参与方的正式提议编号。无答复执行预定默认，明确拒绝单独记载。
3. `objective_event` 引用已登记的独立剧本事件。核对事件早于依赖命令并由试跑验证生效。互为先决的意图按未决默认处理。
4. 对超授权请求记录拒绝或有授权的专门政治动作，注明作用对象、效果与期限。普通转款、征用和调拨仍逐项校验有效 `Mandate`。
5. 对外战报引用对应席位已获准的答复、情报或事实回执。
