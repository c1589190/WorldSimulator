# AI Agent 操作与开发指引

本文件面向进入 `WorldSimulator` 仓库协同开发或启动推演的 AI Agent。请严格遵守以下仓库约定：

## 1. 权威文档与规范源

- **产品与模块现行规范**：以 [openspec/specs/](./openspec/specs) 为准，遵循 [openspec/config.yaml](./openspec/config.yaml)（正文 `zh-CN`，OpenSpec 结构标题与 `SHALL`/`MUST` 保留英文）。所有规范变更需通过 `openspec validate --all --strict`。
- **架构与工作流索引**：[docs/README.md](./docs/README.md) 汇总 `docs/architecture/`、`docs/reviews/`、`docs/archive/` 及 [docs/simulation-algorithm-backlog.md](./docs/simulation-algorithm-backlog.md)。不要直接在仓库根目录堆放新散落文档。

## 2. 启动多 Agent 模拟（严格走方案 A）

- 统一使用 **方案 A（`npm run scenario:default:pilot`）** 驱动多国推演，完整操作见 [docs/multi-agent-guide.md](./docs/multi-agent-guide.md)。
- **禁止**自行编造或指引用户采用未经测试的外部手操多进程联机流程（所谓方案 B）。
- **无轮询阻塞等待**：后台运行 `pilot-runner` 时，禁止用 `sleep` 轮询检查进度，应使用配套事件等待触发器监听推演目录里程碑：
  ```bash
  npm run gm:wait -- --dir .local/<pilot-dir> --until any-milestone --timeout-ms 600000
  ```
- **安全与隐私红线**：API Key、凭证与运行存档一律保留在 gitignored 的 `.local/` 下，严禁把真实密钥、个人中转站地址或 `.local/` 大文件写入版本库（可参考无密钥模板 [scenarios/default/pilot-profiles.example.json](./scenarios/default/pilot-profiles.example.json)）。

## 3. 代码修改与提交前必过门禁

凡涉及 `packages/*`、`apps/workbench` 或 `scenarios/default` 的改动，完成后必须实测通过并据实报告结果：

1. `npm run typecheck`
2. `npm test`
3. `npm run build`
4. `npm run scenario:default:verify`
5. `npm run scenario:default:baseline`（确认 `anomalies: 0` 且 SFC 误差 `< 1e-5`）
6. 若调整文档或 OpenSpec：`openspec validate --all --strict`
