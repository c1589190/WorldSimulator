# GM 裁定与受理的现行约束 Specification

## Purpose

定义 WorldSimulator 的四步推演工作流主链、含四要素条件边界的极简并行交单、三层裁决与统一有序命令契约、越权政治摩擦分流、模块化可版本化 GM/席位 Skill 流程以及首演默认开关规范。

四步主链的受理前置流程已同步到整备、审发和显式受理规范。草稿版本留在通信，不进入冻结命令及确定性结算。 [决策人运行规范](../../decision/agent-runtime/spec.md) · [GM 审发规范](../../workflow/gm-controlled-delivery/spec.md)

## Requirements

### Requirement: 四步推演主链与固定锚点极简并行收单
每个推演回合 MUST 按“视角简报 → 并行收单 → GM Skill 推演编译 → 隔离试跑与原子提交”四步主链执行，不再引入逐条排队预执行队列或持久化多版本草稿锁。每席每回合提交一份绑定固定开局锚点（`branch`、`turn`、`base_node_hash`）的 `DecisionSubmission`，并为每条原始意图分配稳定 `item_id`，提交冻结后 MUST NOT 被试跑预览反向修改。

#### Scenario: 四席同基点并行交单并在冻结后进入统一裁定
- **GIVEN** 回合 5 冻结开局节点 `base_node_hash = H4` 并向 4 个常驻席位发出简报
- **WHEN** 4 个席位并行提交各自携带 `base_node_hash = H4` 与稳定 `item_id` 的 `DecisionSubmission` 并完成截止冻结
- **THEN** 系统校验所有有效提交均绑定同一 `H4` 锚点并计算 `frozen_submission_hashes`，拒绝绑定陈旧节点 `H3` 的过期提交，随后将完整冻结收件一次性交付 Step 3 裁定

### Requirement: 结构化四要素条件意图与外交互锁解析
任何带有前提条件的决策条目 MUST 声明四个结构化边界字段：`trigger_basis`（`known_intel`、`formal_response` 或 `objective_event`）、`condition_target`、`eval_point` 与 `default_if_unresolved`。涉及双方承诺的外交条约 MUST 以对方明示答复或既有条约为凭据；未进入本席有效情报的秘密动作 MUST NOT 触发 `known_intel` 条件；互为前提的互锁条件 MUST 按 `default_if_unresolved` 处理或交由 GM 明示裁定，且落账时固化条件原文、判定证据与所选分支。

#### Scenario: 未获答复、明确拒绝与路权已撤触发不同条件分支
- **GIVEN** A 国提交条件命令“若 B 国撤销跨境铁路通行权则启动 A4 厂转产步兵装备”，并配置 `trigger_basis = known_intel`、`eval_point = pre_stage1` 与 `default_if_unresolved = hold_civilian_production`
- **WHEN** 分别在三种对照情形下执行裁定：（1）B 国截止前未答复且路权仍激活；（2）B 国明确拒绝新约但未撤销现有路权；（3）B 国撤销路权且该事实已进入 A 国有效情报
- **THEN** 情形（1）执行 `hold_civilian_production`，情形（2）仅记录拒签不误触发转产，情形（3）依据已获情报触发转产并固化判定证据与所选分支

#### Scenario: 秘密行动未进入本席有效情报时不得抢跑触发
- **GIVEN** B 国在同轮秘密下达撤权指令且该信息对 A 国存在 1 季情报延迟，A 国命令声明 `trigger_basis = known_intel`
- **WHEN** 系统在当期 `pre_stage1` 评估 A 国条件意图
- **THEN** 因该秘密行动尚未进入 A 国当期有效情报，条件判定为未触发并执行 `default_if_unresolved`，杜绝情报穿帮

### Requirement: 三层分离契约与禁止万能执行百分比
系统 MUST 严格分离“席位想做（`SubmissionItem`）”、“GM 裁定可做（`AdjudicationRuling`）”与“内核实做（`commands[]` 与 `CommandReceipt`）”三层数据结构。每条裁决 MUST 标明 `source_type`（`seat_item`、`scenario_event` 或 `gm_override`）、引用权源、实账证据与显式领域上限或摩擦效果，MUST NOT 使用泛化百分比 `execution_ratio` 统一折算不同领域的裁定结果。

#### Scenario: 跨区航油调拨与剧本旱灾分别按三层契约留痕
- **GIVEN** A 国军务席原始条目 `ITEM-01` 申请调拨 30 吨航油，但期初实有库存仅 8.98 吨，同时本轮引入一条外部旱灾剧本事件
- **WHEN** GM 完成裁定并生成 `TurnCommitBundle`
- **THEN** 航油条目保留原始申请 30 吨，裁决记录 `source_type = seat_item`、`outcome = approved_capped` 与证据“实有 8.98 吨”并编译对应物流命令；旱灾记录 `source_type = scenario_event` 与独立生效命令，两类来源彻底分离且不包含 `execution_ratio` 字段

### Requirement: 越权请求的政治摩擦分流
当决策席提交超出其当前有效 `Mandate` 范围的请求时，GM MUST NOT 直接编译普通资产调拨、财政划转或军事调动命令予以放行；GM SHALL 将其裁定为越权拒绝，或按剧本规则编译为具有明确对象与时效的专门政治动作（如抗命、部门争执、政治动荡或权源变更提案）。在新权力依法或依规则正式生效前，所有普通资源命令 MUST 仍受原 `Mandate` 门禁约束。

#### Scenario: 越权征用指令转为政治摩擦而非直接扣减他部门库存
- **GIVEN** A 国军务席未持有民用粮仓调度 `Mandate`，却在决策单中下令强行征用财政部管辖的 50 袋战略粮
- **WHEN** GM 依据政治外交 Skill 裁定该越权请求
- **THEN** 裁决标记 `outcome = political_friction`，不生成直接划扣粮食的普通调拨命令，而是生成记录对象与时效的政治摩擦/部门冲突命令；若尝试直接塞入越权调拨命令，内核门禁亦会拦截拒收

### Requirement: 统一有序命令总线、生效阶段与数量策略
经济、治理、军事、外交与外部剧本冲击的所有输入操作 MUST 并入同一条有序 `commands[]` 总线。每条命令 MUST 显式声明五要素 `authority_claim`、生效阶段 `apply_phase`（`pre_stage1`、`stage4_logistics` 或 `post_stage6`）与数量策略 `quantity_policy`（`strict` 或 `best_effort`）。跨市场区实物调拨 MUST 经 `stage4_logistics` 受通行权、运力与时滞约束（到货供后续期使用），严禁绕过物流瞬移进当季 Stage 2 生产；内核执行后 MUST 为每条命令输出确定性 `CommandReceipt`。

#### Scenario: strict 与 best_effort 数量策略产生可区分的校验与回执
- **GIVEN** `ORG-A-STATE` 实有可调航油 8.98 吨，两项对照测试分别提交请求量 15 吨的 `strict` 命令与 `best_effort` 命令
- **WHEN** 内核在隔离试跑中执行这两条合法授权命令
- **THEN** `strict` 命令因精确量不足触发校验拦截错误并退回 GM 重裁；`best_effort` 命令合法执行并产出确定性 `CommandReceipt`，如实记载核准上限、实发 8.98 吨、起运与预计到货期次

#### Scenario: 跨区调拨遵循 stage4_logistics 时滞而不污染当季 Stage 2 开工
- **GIVEN** A1 区向 A3 区下达合法的跨区航油调拨命令（`apply_phase = stage4_logistics`）
- **WHEN** 内核推进当季六阶段结算
- **THEN** 当季 Stage 2 生产仅使用 A3 区期初既有库存，该批航油在 Stage 4 按通道运力发运并在约定到达期入账供下一期使用

### Requirement: 模块化可版本化 Skill 推演 SOP 与人机同构主持
软推演流程 MUST 封装为独立可版本化的 `SKILL.md` 模块集合（`gm-turn-adjudication`、`gm-economy-audit`、`gm-military-operations`、`gm-politics-diplomacy`、`decision-seat-play`）。`TurnCommitBundle` MUST 记录本轮实际采用的 Skill 名称与版本号及主持模式（`human | llm | hybrid`）；AI GM 与真人 GM MUST 复用同一套输入输出契约以支持同局无缝交班；GM Skill 规范 MUST 明令禁止 GM 手工改写市场出清价格或绕过硬内核代算经济结算。

测试轮 MUST 由 Codex 担任 GM，依据冻结收件、权源证据与试跑结果主持游戏内裁定和发布，按 `gm_mode = llm` 记录。剧本人物意见可作为裁定证据。

#### Scenario: 真人 GM 与 AI GM 按同一提交包契约跨轮无缝交班
- **GIVEN** 第 1 轮由真人 GM 参照 `gm-turn-adjudication@0.2` 审签并提交 `TurnCommitBundle`（`gm_mode = human`）
- **WHEN** 第 2 轮切换为 AI GM 加载同一 Skill 集合生成并校验第 2 轮 `TurnCommitBundle`（`gm_mode = llm` 或 `hybrid`）
- **THEN** 第 2 轮无缝读取第 1 轮归档的冻结收件、裁决与确定性事实回执，并通过完全一致的 `simulateTurn` / `commitTurn` 门禁推进世界

### Requirement: 首演默认推进开关与确定性重现扩展边界
首演默认 MUST 采用固定季度时钟、一轮并行盲交与确定性裁定输入。系统 SHALL 保留剧本级配置开关以支持后续按需开启季内子回合、额外协商窗或随机检定；若启用季内子回合，六阶段 SFC 经济结算仍 MUST 仅在到达经济期界时调用一次；若启用随机检定，裁决归档 MUST 完整记录检定规则版本、随机种子与抽样结果。

#### Scenario: 启用随机检定开关时归档检定版本与种子以支持复核
- **GIVEN** 某剧本开启可选的军事战役随机检定开关并配置固定种子与检定规则版本
- **WHEN** GM 在裁定阶段执行检定并将结果写入 `AdjudicationRuling`
- **THEN** 提交包归档保存检定规则版本、随机种子、抽样结果与生效命令，使离线复核无需猜测隐含随机性

### Requirement: 续办议案和复核支持估计

系统 SHALL 保留转询及暂缓事项的议案引用。同一议案已有在办事项时，新动议可合入已有案号并保留独立来源。续办 MUST 采用当前版本，更正旧通知，交接只保留该案的当前处置。

#### Scenario: 同一调任案跨月

- **WHEN** 主持将新意见并入暂缓案并更新复查条件
- **THEN** 系统 MUST 沿用原案编号，未重新立案时不得仅因暂缓而重复召集表决

#### Scenario: 支持估计达到复查月或现金变化阈值

- **WHEN** 试算后仍有到期的开局支持估计
- **THEN** 主持 MUST 以依据和后续复查安排重算后才能批准，可维持、增强、削弱、转向、撤回或延期
- **AND** 调整估计 SHALL 不改变主体的正式授权、资金或投票权
- **AND** 系统 MUST 拒绝以通用提醒的确认或关闭替代到期的开局估计复核

### Requirement: 主持负责语义与工具调用
DM SHALL 审核决策人原单。主持助手 MUST 审核 DM 给出的结构化裁定或根据 DM 的自然语言裁定组织工具调用。程序 MUST 只据明确的字段验证资格、约束与结果，不从原文猜测意图、政策数值、月份、期限或待寄事项。原文保留用于追溯与引文核对。预检 MUST 只使用本席已获准并实发的数据。自动主持 MUST 如实记录载入的规程名与版本。

#### Scenario: 同条款调整一项并保持其余税率
- **GIVEN** 原单明确提交公司利润税率 0.1，附言其他税率不变
- **WHEN** DM 批准原参数，委托有效
- **THEN** 系统 MUST 仅对该字段试算，文字不构成拦截条件

#### Scenario: 显式表态与执行命令冲突
- **WHEN** 结构化意图声明维持或表态，同时附带执行命令
- **THEN** 系统 MUST 拒绝执行。主持不得以手工提交绕过检查

#### Scenario: 缺少主持的结构化裁定
- **WHEN** 未启用模型，原单只含利率数字或嵌入命令文本
- **THEN** 系统 MUST 保留待审原单并暂缓，不得从原文生成命令

#### Scenario: 逐项查证执行
- **WHEN** 主持试算并发布同一摘要
- **THEN** 系统 MUST 允许主持按摘要查到试算与发布两个阶段的裁定、命令类型和回执状态。未发布的试算不得标记为已执行
