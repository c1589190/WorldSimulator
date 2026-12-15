# `default` — 1936 统一默认剧本（基线）

本目录是 WorldSimulator 的**统一默认剧本（`default`）**，开局日期锁定为 **1936-01-01（结算期次 0）**。
其定位是以同一套数据口径、同一张欧洲底板（`substrate_id: sha256:cce4b4d3...`）、同一套多币种结算与 `state_economy` 政经制度内核，统一承载 1936 年欧陆主要国家与美国的多国多代理长周期推演。

当前基线覆盖 **16 个历史国家 · 37 个市场区 · 13,181 条底图省控制 · 290 个生产单元 · 136 条运输通道 · 16 种本币**，并在 [baseline.json](./baseline.json) 与 [politics.mjs](./politics.mjs) 内置了 **37 个 AI 决策画像**（10 个执行内阁席位 + 27 个政党与地方政治席位；另有 6 个国家由 GM 按既定制度参数代管运行）。

以下席位数为基线收录的画像数。正式新局先经[具名代表名册](./decision-people.mjs)核对人物和受托范围，可独立启用 10 位行政决策人及 10 位政治代表。余下 17 个原组织席号待主持明确任期和代表权。已有存档和独立节点沿用其自身规则。[迁移步骤](../../docs/reviews/b01-identity.md)

## 当前基线覆盖范围（16 国）

| 国家 | 本土人口 | 市场区 | 纳入省份 | 本币 | 下院/单院席额 | 军事人力总表 | AI 席位定位 |
| --- | ---: | ---: | ---: | --- | ---: | ---: | --- |
| **美国 (US)** | 127,250,232 | 4 | 52 (+3 本土外区) | USD | 435 | 251,799 | AI 行政席 + 3 政治席 |
| **苏联 (SU)** | 132,000,000 | 4 | 6,402 | SUR | 600 | 1,300,000 | AI 行政席 + 1 政治席 |
| **德国 (DE)** | 67,105,000 | 3 | 1,426 | RM | 661 | 480,000 | AI 行政席 + 1 政治席 |
| **英国 (GB)** | 46,868,500 | 3 | 540 | GBP | 615 | 196,137 | AI 行政席 + 5 政治席 |
| **意大利 (IT)** | 42,621,000 | 3 | 528 | ITL | 400 | 350,000 | AI 行政席 + 1 政治席 |
| **法国 (FR)** | 41,834,923 | 3 | 931 | FRF | 615 | 642,875 | AI 行政席 + 6 政治席 |
| **波兰 (PL)** | 33,823,000 | 2 | 907 | PLN | 208 | 266,000 | AI 行政席 + 1 政治席 |
| **西班牙 (ES)** | 24,583,000 | 2 | 466 | ESP | 473 | 150,000 | AI 行政席 + 4 政治席 |
| **捷克斯洛伐克 (CS)** | 15,158,000 | 2 | 325 | CSK | 300 | 140,000 | AI 行政席 + 4 政治席 |
| **奥地利 (AT)** | 6,760,000 | 1 | 192 | ATS | 59 | 38,000 | AI 行政席 + 1 政治席 |
| **罗马尼亚 (RO)** | 19,088,000 | 2 | 542 | ROL | 387 | 140,000 | GM 规则代管 |
| **匈牙利 (HU)** | 8,944,000 | 1 | 198 | HUP | 245 | 35,000 | GM 规则代管 |
| **荷兰 (NL)** | 8,474,506 | 2 | 109 | NLG | 100 | 6,033 | GM 规则代管 |
| **比利时 (BE)** | 8,299,940 | 2 | 83 | BEF | 202 | 60,000 | GM 规则代管 |
| **瑞典 (SE)** | 6,250,500 | 2 | 474 | SEK | 230 | 33,000 | GM 规则代管 |
| **卢森堡 (LU)** | 296,913 | 1 | 6 | LUF | 54 | 176 | GM 规则代管 |

- **经济与社会制度**：统一 8 商品体系（小麦、煤、生铁、粗钢、原油、成品油、民用制成品、服务）、4 类住户阶层、各国中央国库 + 央行发行部 + 外汇清算账户 + 本币信贷池 + 地方公库 + 军务总账；全部接入 `WorldState.state_economy`（多税种、常态预算与 `target_cash_buffer_months` 主权债发行、央行政策利率/贴现窗/货币化上限/汇率制度、重工实物维护）以及物理 `l1_satisfaction` 与价值加权 `l2_satisfaction` 分离的社会经济满意度/骚乱反馈机制。
- **国际物流**：打通大西洋海运与欧陆跨国铁路/港口廊道共 **136 条**双向运输通道，所有国际通道已显式绑定各国海关接收组织与从价关税通道。
- **证据与可重算性**：所有史料与估算参数均登记于 [evidence.json](./evidence.json) 与 [geography.json](./geography.json)，由 [baseline.json](./baseline.json) 的 `provenance` 字段锁定全部 SHA-256 哈希。
- 德国开局的逐地块归属、市场调整和国内通道审计见[德国地图修订记录](../../docs/reviews/default-1936-germany-map-revision.md)。

## 启动、多 Agent 模拟与验收

### 1. 运行多 Agent 模拟（方案 A 主推入口）

完整参数、混合模型配置模板（[pilot-profiles.example.json](./pilot-profiles.example.json)）、断点续跑、事件等待触发器及只读复盘用法，请直接参考 [多 Agent 模拟使用指南（方案 A）](../../docs/multi-agent-guide.md)：

```bash
# 快速离线冒烟（DE+GB 两国、1 季度、含活动轮与混合协议测试）
npm run scenario:default:pilot -- \
  --mock-llm \
  --countries DE,GB \
  --quarters 1 \
  --profiles scenarios/default/pilot-profiles.example.json \
  --include-political-seats major \
  --max-political-per-country 1 \
  --dir .local/pilot-smoke
```

### 2. 基础运行、复建、基线审计与全量验收

```bash
# 仅启动 default 剧本静态开局运行时与 MCP 服务（默认端口 4140）
npm run scenario:default

# 重新生成并写入 baseline.json（纯离线可复建）
npm run scenario:default:generate

# 全量校验：来源哈希、16 国人口/兵力/产能/议会/state_economy 对账、
# GM MCP fixed-v1 两季推演与确定性重放 + dynamic-market-v2 守恒与 48 份财政报告
npm run scenario:default:verify

# 16 国 12 个自然月动态基线压力审计（验证零异常与严格 SFC 守恒）
npm run scenario:default:baseline
```

配合工作台只读观战或事后查验 `pilot-runner` 产物（见 [多 Agent 指南第 5 节](../../docs/multi-agent-guide.md#5-工作台联调与事后复盘)）：

```bash
npm run scenario:default:pilot -- --serve-only --dir .local/pilot-1936 --port 4140
npm run build
WORLDSIM_RUNTIME_URL=http://127.0.0.1:4140 WORLDSIM_MAP_DIR=local_maps/compiled/europe \
  npm run preview -w @worldsim/workbench -- --port 5175
```

## 后续扩展其余国家的接入规范

`default` 剧本采用按 ISO-2 国家键驱动的声明式结构，新增任意国家只需补齐以下 4 处并重新执行 `npm run scenario:default:generate && npm run scenario:default:verify && npm run scenario:default:baseline`：

1. [evidence.json](./evidence.json)：按同一 schema 登记该国 1936-01-01 人口、本币与 1935 兑美元汇率、元首/内阁/议会席额、煤/铁/钢/粮/原油年产、军事人力总表及出处。
2. [geography.json](./geography.json)：追加该国底图省份及其所属市场区，按底板重算 `neighbors`。
3. [calibration.mjs](./calibration.mjs)：在 `zoneCalibration`、`capitals`、`hubs`、`ports`、`currencyNames`、`stateEconomyCalibration` 登记市场区与政经制度参数。
4. [politics.mjs](./politics.mjs) 与 [scenario.mjs](./scenario.mjs)：登记宪制机关/政党/地方政府与对外交通走廊。

## 区域编制和争端

1936 新局将 16 国的军役人力分列到 37 个区域编组。人口份额用于估算分布，末区承接舍入差，人员仍由原征集账户登记。每区实编分直属和所属两组，直属占约一成。区域锚点作为示意位置，未确定的保留空值。空库存只表示开局未登记通用物资。该假设不能用于推断史实装备、驻地或战力。行政首脑按剧本假设获得各自根节点的指挥权和按编组限定的移动授权。
