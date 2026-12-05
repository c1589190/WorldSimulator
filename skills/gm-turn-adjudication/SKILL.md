---
name: gm-turn-adjudication
description: 主持 WorldSimulator 季度回合，从冻结收单编译裁决、隔离试跑并审签发布。
metadata:
  version: 0.4.0
---

# 季度回合审签

测试轮由 Codex 担任 GM，按剧本、冻结收件、现行授权和试跑事实，自行裁定游戏内的优先级、条件分支、政治摩擦和发布。剧本内人物意见作为裁决证据。玩家按席位契约提交意图，用户可随时调整测试目标或终止推演。测试轮提交包以 `gm_mode = llm` 记档，保留选择理由和实际使用的 Skill 版本。

主持操作使用主持凭证经运行时的 GM MCP 工具完成。用 `npm run gm:mcp` 或 MCP 客户端连接已启动的 `/mcp`。对局数据通过 MCP 查询，存档和持久化由运行时管理。模型决策席使用独立席位凭证及其工具目录。

1. 用 `bind_seat` 换绑并保管令牌。用 `gm_prepare_round` 选受理席，检查候选节点和自动草稿。需要订正期初库存时，用 `gm_preview_preparation_amendment` 再用 `gm_commit_preparation_amendment` 审签，填写原数值、更正值、来源和理由。用 `gm_lock_round_base` 锁定基点。
2. 从 `gm_list_delivery_drafts` 读取各席草稿与版本，必要时修改说明并重审。先确认并投递分叉邀请或交接，再确认和投递行动简报。`gm_approve_delivery` 和 `gm_deliver` 逐项传相同的草稿编号、版本与摘要。用 `gm_open_intake` 传入 `round_id` 和正式截止，随后通过 `round_status` 与 `freeze_round` 获取实交、弃权和离线默认。
3. 用 `get_frozen_submissions` 读原始意图、提交摘要、实发简报与正式答复。逐条记录权源、证据、裁决结果与命令编号。同名条目并存时写明 `source_seat_id`。
4. 依据生效阶段排序命令。同阶段的竞争申请按剧本优先级审签，平级按稳定编号排列。每项命令填写五要素行动权与 `strict` 或 `best_effort`。数量上限以领域单位记录。
5. 构造 `TurnBundle`，填写原锚点、全体冻结提交摘要、规则版本、主持模式与实际使用的 `名称@版本`。用 `simulate_turn` 试跑。用经济、军事、外交 SOP 审阅结果。
6. 严格量不足与授权错误退回裁决。守恒或系统故障用 `read_preview_failure` 保留复现记录。已授权的尽力短缺照实发布。审签通过后将本次 `bundle_digest` 交给 `commit_turn`。改动命令后重新试跑。
7. 结算成功后从 `read_chronicle` 领取事实回执。叙事文本通过 `render_reports` 另存指定席位的新版本。结果和分席战报作为待审草稿，确认后正式投递。发件重试使用原草稿和版本。撤回或作废后，核对收件人和前件编号，再审签发送纠正。

## 政府节点与收单

1. 从工作台「政府编制」或通过 GM MCP 保存政府变更草稿。用 `gm_preview_government_change` 核对当前基点、具体版本、政治凭据、权限差异及需保留的原单，再用 `gm_commit_government_change` 发布。跨经济期的排期在条件满足后重新预览。
2. 政治发布保持经济期号。变更生效会使原受理计划失效，原单仍可查。按现任和权限重新绑定所需席位并整备。政府变更、纠正和交接通知先进入待审发件箱，逐份确认及正式投递后再开放新的受理。
