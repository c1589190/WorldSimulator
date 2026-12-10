# WorldSimulator

WorldSimulator 是面向多国政经沙盘推演的全栈系统，融合**确定性存量—流量守恒（SFC）硬内核**、**隔离工作区多代理决策运行时**与**交互式欧洲多边形地图工作台**。

- 行为规范真源见 [openspec/specs/](./openspec/specs)（按 `spec-driven` 归档管理，文档索引见 [docs/README.md](./docs/README.md)）。
- 默认开局为 **1936-01-01 统一剧本（16 国 · 37 市场区 · 13,047 控制省份 · 290 生产单元 · 136 条跨境通道）**，内置 37 席 AI 画像（10 国行政席 + 27 个政党与地方席，其余 6 国由 GM 按规则代管）。

## 仓库结构

- [packages/core](./packages/core)：纯确定性经济、财政、关税、市场、物流、社会再生产、政府编制、议会选举与地图编辑内核（零 I/O）。
- [packages/runtime](./packages/runtime)：SQLite 不可变时间线、分支与节点、三权分账、GM 整备投递与常规活动轮运行时、HTTP/WS 与 MCP 服务。
- [packages/decision-agent](./packages/decision-agent)：模型决策代理工具循环、常规活动轮、OOC 反馈、GM 指令转译官（`hybrid|llm|deterministic`）、双协议客户端（`/v1/responses` SSE + `/v1/chat/completions`）与 `prompt_cache_key` 前缀缓存。
- [packages/map-importer](./packages/map-importer)：HOI4 规范地图底板离线编译器。
- [apps/workbench](./apps/workbench)：Vite + TypeScript 地图工作台（法定归属/实控/市场区/价格热力图层、国家 6 分节经济图表与单位下钻、市场区检视窗与只读 Agent 上下文查看器）。
- [scenarios/default](./scenarios/default)：1936 统一默认剧本及方案 A 一键多代理编排器（[pilot-runner.mjs](./scenarios/default/pilot-runner.mjs)）。
- [openspec](./openspec) · [docs](./docs) · [skills](./skills)：OpenSpec 规格、架构与评审档案、GM/决策席操作规程。

## 快速开始：运行多 Agent 模拟（方案 A）

> 当前经过端到端验收的多 Agent 运行路径为 **方案 A（`scenario:default:pilot` 自动化编排器）**，完整参数、分席模型配置、缓存调优、工作台观战及 Agent 后台触发器配合规范请直接阅读 [多 Agent 模拟使用指南（方案 A）](./docs/multi-agent-guide.md)。

### 1. 环境准备与零开销离线冒烟测试

需要 Node.js >= 22.13。首次运行建议先用内置 `--mock-llm` 跑通完整闭环（无需任何外部 API Key）：

```bash
npm ci
npm run typecheck
npm run scenario:default:pilot -- \
  --mock-llm \
  --countries DE,GB \
  --quarters 1 \
  --profiles scenarios/default/pilot-profiles.example.json \
  --include-political-seats major \
  --max-political-per-country 1 \
  --dir .local/pilot-smoke
```

### 2. 使用真实 LLM 模型跑多国多季度模拟

默认从 `.local/llm.json` 读取供应商、凭据引用、默认模型及分席模型文件。首次配置可使用 [LLM 模板](./scenarios/default/llm.example.json) 和 [分席模板](./scenarios/default/pilot-profiles.example.json)。填写 `base_url`，并将 `api_key_file` 指向权限为 `0600` 的本地密钥文件。密钥和分席文件路径都相对于 `llm.json` 所在目录。配置完成后可直接启动。

```bash
npm run scenario:default:pilot -- \
  --dir .local/pilot-1936 \
  --quarters 4 \
  --include-political-seats major \
  --gm-mode hybrid \
  --serve --port 4140
```

若推演中断可用 `--resume` 断点续跑；推演结束后可随时用 `--serve-only` 重新挂载只读观战与工作区查看器。

## 地图工作台观战与底图导入

工作台默认绑定 `127.0.0.1`。如已编译本地欧洲地图底板（默认输出在 gitignored 目录 `local_maps/`）：

```bash
# 从 HOI4 源目录离线导入地图底板（仅首次）
npm run typecheck
npm run map:import -- local_maps/hoi4-source local_maps/compiled/europe

# 挂载已完成的推演目录进行只读观战与 Agent 上下文查看
npm run scenario:default:pilot -- --serve-only --dir .local/pilot-1936 --port 4140

# 另一终端构建并启动工作台预览（默认 5175）
npm run build
WORLDSIM_RUNTIME_URL=http://127.0.0.1:4140 WORLDSIM_MAP_DIR=local_maps/compiled/europe \
  npm run preview -w @worldsim/workbench -- --port 5175
```

仅使用合成示例底板浏览工作台，可执行 `npm run dev`。单独启动无 AI 编排的默认剧本运行时服务，可执行 `npm run scenario:default -- --dir .local/default-1936 --port 4140`。

## 验证与基线检查

修改任何引擎、运行时、决策代理或剧本数据后，按顺序运行以下检查：

```bash
npm run typecheck                 # 全仓 TypeScript 编译与前端类型检查
npm test                          # 全部单元测试与端到端集成测试
npm run build                     # 前端构建（含示例地图导入）
npm run scenario:default:verify   # 16 国初始档哈希、fixed-v1 重放与财政守恒验收
npm run scenario:default:baseline # 16 国 12 个自然月动态基线压力与零异常检查
openspec validate --all --strict  # OpenSpec 规范与活动变更严格校验
```

## 其他历史对照剧本

- [1936 默认统一剧本](./scenarios/default/README.md)（主力剧本）
- [三国十二季回归](./scenarios/three-nations/README.md)（`npm run scenario:three-nations`）
- [动态经济危机验收](./scenarios/economy-crises/README.md)（`npm run scenario:economy-crises`）
- [比荷卢 1936 试局](./scenarios/benelux-1936/README.md) · [法比煤钢试点](./scenarios/europe-pilot/README.md) · [美元清算对照](./scenarios/atlantic-fx/README.md) · [英美法德初始档](./scenarios/major-powers-1936/README.md)

## 文档与规范导航

- **Agent 指引与指南**：[AGENTS.md](./AGENTS.md) · [多 Agent 模拟使用指南（方案 A）](./docs/multi-agent-guide.md)
- **文档中心**：[docs/README.md](./docs/README.md)（现行架构、评审记录、算法整改记录与历史归档）
- **OpenSpec 规范**：[openspec/specs/](./openspec/specs) · [OpenSpec 配置](./openspec/config.yaml)
