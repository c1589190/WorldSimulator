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

## 政府编制和政治程序

- 用 `gm_query_government` 查看国家、历史节点、有效任职和职权，用 `gm_search_government_nodes` 查稳定编号。兼任者按正在行使的职务和任期核对。
- 推演内的任免、改组和赋权先用 `open_case` 登记拟议操作。依适用程序记录表决、签署、等待或共同豁免。`gm_record_procedure_step` 返回待审草稿。缺票、签署身份冲突或权限不足时保留其待办或否决结果。
- 程序获准后，按原案的效果保存 `enact` 草稿，预览人员、机构和执行授权，再审签发布。追溯 `Mandate` 时同时检查政治事项、执行期限和当前合法操作者。资料勘误走 `correction` 并注明史料和理由。

## 政治主体、议会和选举

- 用 `query_politics` 核对分支、节点、辖区、党团席额和生效委托。决策人使用 `actor:<主体编号>`，在事项中选择明确的法定身份。党团票权、部长任职、地方承诺和经济执行权各自核对。
- 以 `gm_save_government_draft` 保存议案、名册、选举或职权调整。用 `gm_preview_government_change` 核对原单、受影响参与者和摘要，通过 `gm_commit_government_change` 发布。政治日期沿时间线推进，同期结算仍按经济窗口办理。
- 用 `gm_stage_political_agenda` 起草针对本事项与阶段的通知。核对正文和身份，必要时用 `gm_revise_delivery_draft` 修改说明。用 `gm_approve_delivery` 确认版本，再用 `gm_deliver` 正式投递。换任产生的交接通知也走发件箱。
- 从 `gm_list_political_requests` 核对原单，选择本版适用的记录交给 `gm_save_political_intake`。修案时复核新正文、截止和地方配套义务。各院独立表决，生效前确认签署权和预算。实际拨款引用生效后的 `Mandate`，按结算回执登记已付金额和余款。
- 选举分别发布公告、资格输入、冻结、认证及就职。逐项记录票数与席额来源、当选人资料缺口和计票规则版本。参见 [比荷卢政治模块试局](../../scenarios/benelux-1936/README.md#议会与选举验收)。
