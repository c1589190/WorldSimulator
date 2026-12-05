# 三国十二季回归

`opening.json` 来自 Python 原型 `build_three_nations_world()` 的 T0。转换保留主体、库存、设施、配方、贷款与通道记录，为用工条目补齐稳定编号，将在途列表和项目投入改为内核原生结构。企业税接收方、限价生效区间和保留职业授权在剧本数据里显式登记。原型的两笔固定军购款按战备留置费分类。通行权记录沿用原直接权源与授权编号，受托方对应线路的实际承运主体。

TypeScript 剧本把旱灾、放储、撤权、征召和人口结转换成经门禁审查的命令。T3 原型曾直接把 45 袋储粮划入 B4。原拓扑没有 B4 的入向通道，正式内核记录该笔申请实发零袋，B1 本地应急放储仍实发 65 袋。T7 的转产须实际支付改造费用。多期数值受这些条件及市场修复影响，旧版 CSV 用于对照行为。

```bash
npm run scenario:three-nations
npm run scenario:three-nations -- --quarters 4 --out .local/three-nations-t4
```

默认写入 `.local/three-nations/`，包括八份 CSV、冻结命令与回执、T4 快照和最后一期快照。重放测试只重演归档的输入命令和规则参数，逐季比对状态哈希及预览摘要。回归用例见 [Phase 1 审计测试](../../packages/core/test/phase1.test.mjs) 和 [双基准与工作流测试](../../packages/core/test/turn.test.mjs)。

## 从 T4 开桌

```bash
npm run scenario:three-nations:table
node packages/runtime/dist/cli.js serve .local/three-nations-table.sqlite 4140
```

准备命令重放 T0 到 T4 并校验经济快照与十二季基准一致。存档另含五条从 T5 生效的试桌授权，供 A 军务与 A 财政共同使用国库和航油、B 运矿并管理跨境铁路、C 发运燃油。终端输出主持人与四席令牌。A 军务在 T5 只收到 T3 的铁路通报和 C 库存区间。命令可接收一个新存档路径作为参数。

Codex 按 GM Skill 主持测试轮的裁定和发布。T6 通过 `bind_seat` 颁发新令牌，主持提交包填写 `gm_mode = llm` 和实际使用的 Skill 版本。验收时检查 T5 的资源竞争和转产费用、T6 的铁路滞留和燃油到货，再试一次离线重放和从 T5 分叉。自动化用例中的两轮交单与裁决由测试脚本驱动。见 [四席验收用例](../../packages/runtime/test/three-nations-workflow.test.mjs)。

## T5 示例首轮审签

```bash
npm run scenario:three-nations:review -- prepare
npm run scenario:three-nations:review -- brief A-war
npm run scenario:three-nations:review -- review
npm run scenario:three-nations:review -- publish <选定方案的提交摘要>
```

审签台使用独立的 `.local/three-nations-review/` 存档。可通过 `--dir` 指定其他目录。准备命令开出 T5，令牌保存在该目录的本地凭据文件。审签命令以四席令牌提交各自的示例单，冻结后试跑军务优先和财政优先。两席争用同一国库和 25 吨航油。Codex 核对两案的实发回执，选定摘要后发布。发布后可用 `status` 查看分支状态，后续交班使用运行时的 MCP 或 HTTP。
