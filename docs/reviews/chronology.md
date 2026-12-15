# 按需推进与交接

| 时钟 | 决定什么 |
|---|---|
| 剧本时刻 | 事实、关系、通知可见、政治身份和付款到期。同刻按确认顺序，先结清上一期 |
| 经济日历 | 从节点的 period_start 和 calendar_day 算下一个期界，完整月各调用一次动态内核。财政、汇率按月，年度人口结转按年界。月报没有小时精度 |
| 经济 tick | 在自由推进中仅随完整经济期变化，既有按 tick 授权和延迟渠道继续按该计数判断 |
| 方案 A 正式轮 | 交单、审签、履职回执按实际发起的轮次。既有批量月数选项仍可用 |
| 存档 | 不自行创造经济期、授权、交单或消息 |

对照从 1 月 1 日起，用同日两次交接、迟到报告和到期款推进至 3 月 7 日。分别跨月不停、月中导出、月界重新导入，比对状态和逐月结果。原实现的 turn.ts 在 first 执行财政和汇率、末月执行人口，不能用任意存档切分作为 first 的依据。

## 首府与地方

通过 gm_preview_history 对当前 branch、base 提交 until 和有序 events。每件给 id、at、title、description、participants、locations、changes。capital 指定 region、tile、basis，allocate 指定 region、metric、total 和 exceptions（按国家指定数量），余数随州首府。control 每格给 tile、from、to，无主用 uncontrolled，未知用 unknown。claim 给 country、tile、active。变更实控不会移动资产。用 gm_commit_history 提交相同输入及 digest。gm_read_history 的 at 和可选 country 用来核查历史可见性。

大区可用空 slots 与 tasks 登记，也可只有一个席位。正式代表仍须按任务授予权限。地方意见单独办理，中央无须代签。

## GM 办理与核验

方案 A 启动见[多 Agent 指南](../multi-agent-guide.md)。运行中用同一主持连接操作。公开发布前，先在冻结轮用 `get_frozen_submissions` 取得原单的 content_hash。按常规流程完成该轮，再用 `round_status` 取当前 node_hash 作 base。没有决策轮也能直接记事。

1. 用 `gm_preview_history` 提交下例。替换 base、时刻和现场 ID。orders 可引用已发布祖先节点的冻结原单，主持自行裁定的事实可以省略。多件按时间先后排列，同刻按数组顺序。changes 为空即可只存文字。
2. 核对 results、months、payments。确认地点、原控制人、产权、第三方在途货物和通行变化，以及付款有无 blocked。改判须重新预览。签署文件发生任何修改须重签。
3. 用 `gm_commit_history` 在原参数顶层加入返回的 digest。回传 node_hash 后用 `read_chronicle` 核对 history、actual、receipts。整次发布原子写入。未变更输入和摘要可安全重试，分支头漂移则重新预览。
4. 用 `gm_history_at` 查询 `{"branch":"main","at":"1936-01-09T10:00","tile":420}`。controller 为 null 表示未覆盖。首府汇总、宣称和实际控制可分开读取。用 `gm_read_history` 加 country 查询当时可见事件。席位通过 `seat_read_events` 读取回执，未指定 delivery 的事件按公开处理。指定空数组仅保留主持记录，付款双方另有其本身的履约凭据。
5. 恢复同一局用原目录和 `--resume`。空库接续用新目录和 `--from-node`。独立节点带当前状态、待付款与定向通知。过去原单、旧节点间的历史查询仍需原库，早于导入点的查询拒绝。

```json
{
  "branch":"main",
  "base":"替换为当前节点摘要",
  "until":"1936-01-09T12:00",
  "events":[
    {"id":"handover-1","at":"1936-01-09T09:00","title":"临时交接","description":"主持现场裁定",
     "participants":["PL","DE"],"locations":[420],
     "changes":[{"kind":"control","tile":420,"from":"PL","to":"DE"}]},
    {"id":"handover-2","at":"1936-01-09T11:00","title":"交还","description":"恢复此前管理",
     "participants":["PL","DE"],"locations":[420],
     "changes":[{"kind":"control","tile":420,"from":"DE","to":"PL"}]}
  ]
}
```

## 文件及实绩

以一次多方文件为例，将下列事件交给三个有权席位。各席通过 `sign_history` 签同一份事件，或由模型用 `world_sign_document` 提交 body 中的 JSON 字符串。第一名签署者创建该版本。其余各席用 `seat_list_documents` 查阅原文，可拒签。GM 从 `gm_list_documents` 取 missing 为空的版本，核对正文后直接把 event 用作 events 元素。不得用书信、理由中的意向或另一版签名代替。选择生效时间时预留正式轮的结算时间。

```json
{
  "id":"terms-1","agreement":"第一版","at":"1936-03-01","title":"分项停火",
  "description":"德波停火，法方见证。既有德法关系维持，赔款另期办理。",
  "participants":["DE","PL","FR"],"locations":[],
  "changes":[
    {"kind":"relation","a":"DE","b":"PL","type":"truce","directional":false,"active":true},
    {"kind":"payment","from":"DE","to":"PL","currency":"RM","amount":1000,"due":"1936-04-01"}
  ]
}
```

交战、停火、和平分别为 war、truce、peace，使用对称关系。承认可用单向 recognize。国家终止需明确 terminate 且先清理实控地块。签署只确认文件，国库付款按经办机关当前任职和授权复核。缺权、余额不足或缺报价时保留应付并排下次复核。通用支付、条约专用拨款各自使用其原授权。

单场战斗用一个事件保存地点、参与方、经过和裁定。damage 按 fund、amount 减设施容量，stock_loss 按 account、good、amount 核减现场登记库存，withdraw 按 force、count 把离队人员转回原人口账户待业栏。离队人数不能用于表示死亡。超额、人地不符或库存不足会拒绝整批。控制变动另列 control。宣称用 claim，实际迁移用地图草稿的实体重定位和通道重绑。三者互不推定。第三方账户、线路及货权由当前状态计算，不能在叙事中另报一个余额。

## 审计

GM 可用 `gm_operation_log` 查询本库操作，默认读取前 50 条。可用 `{"after":42,"limit":100}` 从序号 42 之后读取。approval 可关联签署文档、试算与发布摘要，node_hash 可关联发布节点或试算基点。失败用状态码和请求摘要定位，具体输入由操作者在原会话核实。普通只读查询成功时不写日志，进入统一 HTTP/MCP 分发入口后抛错或返回校验失败时记录状态。通过 HTTP 连接的 MCP 客户端调用已授权工具，若参数在 SDK 分发前就不符合工具格式，日志记为 `invalid`。标准输入输出模式下由 SDK 提前拒绝的参数不在此范围。写操作、预览和权限拒绝仍通过统一分发入口记录，内部直接调用由各领域凭据核查。无效令牌在鉴权入口即被拒绝。

操作日志的 at 是机器时间，历史事件的 at 是剧本时间。日志未写入世界节点。出现 audit_write_failed 时先核对节点与实发回执，不能仅因缺日志再次付款。联机状态、模型超时和失败阶段另见试局私有目录中的 seat-attempts.jsonl 与 seat-request-metrics.jsonl。

### 调用关联与日志级别

`gm_operation_log` 中的 `span_id` 是该次调用的编号。用相同的 `span_id` 在 `gm_execution_log` 中查这次调用实际写入的裁定和命令回执。并发调用分别编号，重试同一请求也有新编号。嵌套调用通过 `parent_span_id` 指向上层并继承 `trace_id`。分开的 MCP 请求按 `round_id`、`approval` 和 `node_hash` 核对。`trace_id` 只标识一次调用链。没有统一入口的内部结算及升级前的历史行可以没有关联编号。

默认成功的写入、预览和重放记为 `INFO`，权限或校验拒绝记为 `WARN`，试算故障和未分类异常记为 `ERROR`。在启动运行时前设置 `WORLDSIM_LOG_LEVEL=DEBUG` 可记录成功的普通查询。设为 `TRACE` 时再计算可序列化输出的 `output_digest`。日志自身的成功读取不追加记录。调试完成后取消该环境变量，以免高频查询增加存档体积。日志不保存模型全文或原始凭证。

### 追溯一项决策

1. 从主持的 `gm_operation_log` 找到 `simulate_turn` 的 `approval`。返回 `validation` 表示校验退回，`fault` 表示试算故障。两者均不能发布。无有效试算摘要时，从原请求与失败记录查错。
2. 在 `gm_execution_log` 传入对应的 `bundle_digest`，默认每页 50 条，最大 200 条。用最后一条的 `sequence` 作为下一页的 `after`。核对 `ruling_digest`、`command_digest` 和 `phase`。无命令的条款保留裁定结果，命令与回执字段为空。状态 `no_receipt` 表示缺少回执，不能推定已办。每次成功试算均留记录，不能把多次试算累加为实付。
3. 只统计 `commit`，按 `node_hash` 用 `read_chronicle` 回查实际命令、原单和结算回执。执行日志与试算、发布各自使用同一事务。原数据库仍保留已有档案，独立节点不携带旧局操作日志。历史事件单独按前文的 `gm_read_history` 和 `read_chronicle` 查询。
4. 新试局的 `seat-request-metrics.jsonl` 中，`role=gm` 与 `phase=translation` 表示模型裁定请求，`phase=summary` 表示代管摘要。模型请求完成不表示裁定有效。核对轮次、请求编号和实际审批记录，避免把失败重试算作多次执行。
