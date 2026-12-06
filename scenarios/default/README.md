# `default` — 1936 统一默认剧本（基线）

本目录是 WorldSimulator 的**统一默认剧本（`default`）**，开局日期锁定为 **1936-01-01（结算期次 0）**。  
其定位是以同一套数据口径、同一张欧洲底板（`substrate_id: sha256:cce4b4d3...`）、同一套多币种结算与 `state_economy` 政经制度内核，逐步容纳所使用底图中的全部国家。

本基线版本先行整合了仓库中已有的 **7 个历史国家**（由原 `major-powers-1936` 四大国与 `benelux-1936` 低地三国合并而来），并全部接入了持久化政府—市场制度层（`WorldState.state_economy`）。

## 当前基线覆盖范围（7 国 · 18 市场区 · 3,013 底图省份 · 7 种本币）

| 国家 | 本土人口 | 市场区 | 底图省份 | 本币（1935 兑美元） | 议会与宪制特色 | 军事人力总表 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| **英国 (GB)** | 46,868,500 | 3 | 540 | GBP (4.9018) | 下院 615 席、上院机构、国民政府内阁、利物浦/格拉斯哥市 | 陆军 196,137 |
| **美国 (US)** | 127,250,232 | 4 | 52 (+3 本土区) | USD (1.0000) | 众院 435 席 + 参院 96 席、罗斯福内阁、纽约州/市 | 三军 251,799 |
| **法国 (FR)** | 41,834,923 | 3 | 931 | FRF (0.0660) | 众院 615 席 + 参院 314 席额、赖伐尔内阁、里尔/马赛市 | 陆军 642,875 |
| **德国 (DE)** | 67,105,000 | 3 | 1,292 | RM (0.4026) | 帝国国会 661 席（单一名单）、帝国政府 | 陆军 480,000 |
| **比利时 (BE)** | 8,299,940 | 2 | 83 | BEF (0.0337) | 1932 众院 187 席 + **1936-05-24 30 选区 202 席换届公告**、参院 167 席额、王室批准+首相副署程序、安特卫普/列日市 | 陆军 60,000（估） |
| **荷兰 (NL)** | 8,474,506 | 2 | 109 | NLG (0.6777) | 第二院 14 党 100 席 + 第一院 50 席额、兼任防长/殖民大臣与独立自然人内阁表决程序、阿姆斯特丹/鹿特丹市 | 常勤 6,033（代） |
| **卢森堡 (LU)** | 296,913 | 1 | 6 | LUF (0.0421) | 众院 54 席 + **国务委员会二读豁免程序**、卢森堡/埃施市 | 志愿连 176（代） |

- **底图进度**：当前欧洲底板（`local_maps/compiled/europe/substrate.json`）共 19,866 个陆地省份，本基线已纳入 **3,013 个省份（15.2%）** 并重算了完整跨境邻接边（含法比、德比、德荷、德卢、比荷、比卢、法卢边界）。
- **经济与金融**：统一 8 商品体系（小麦、煤、生铁、粗钢、原油、成品油、民用制成品、服务）、4 类住户阶层、各国中央国库 + 央行发行部 + 外汇清算账户 + 本币信贷池 + 地方公库 + 军务总账，并全部配置 `WorldState.state_economy`（多税种、常态预算、央行政策利率/贴现窗/货币化上限/汇率制度、市场监管与重工实物维护）。
- **国际物流**：打通大西洋海运（1 季在途）与欧陆煤钢铁路网（含比卢零关税经济同盟、鲁尔/洛林/瓦隆/米内特/鹿特丹/安特卫普走廊）。
- **证据与透明性**：所有史料与公开估算代理均标注于 [evidence.json](./evidence.json) 与 [geography.json](./geography.json)，由 [baseline.json](./baseline.json) 的 `provenance` 字段锁定全部 SHA-256 哈希。

## 启动、复建与验收

```bash
# 从锁定的 baseline.json 启动默认剧本运行时（默认端口 4140）
npm run scenario:default

# 重新生成并写入 baseline.json（纯离线可复建）
npm run scenario:default:generate

# 全量校验：来源哈希、7 国人口/兵力/产能/议会/state_economy 对账、
# GM MCP fixed-v1 两季推演与确定性重放 + dynamic-market-v2 守恒与财政报告
npm run scenario:default:verify
```

配合工作台观战/推演：

```bash
npm run build
WORLDSIM_RUNTIME_URL=http://127.0.0.1:4140 WORLDSIM_MAP_DIR=local_maps/compiled/europe \
  npm run preview -w @worldsim/workbench -- --port 5175
```

## 后续补齐底图其余国家的接入规范

`default` 剧本采用按国家键（ISO-2）驱动的声明式结构，新增任意底图国家只需补齐以下 4 处数据并重新执行 `npm run scenario:default:generate && npm run scenario:default:verify`：

1. [evidence.json](./evidence.json)：按同一 schema 登记该国 1936-01-01 人口、本币与 1935 兑美元汇率、元首/内阁/议会席额、煤/铁/钢/粮/原油年产、军事人力总表及出处。
2. [geography.json](./geography.json)：追加该国底图省份及其所属市场区，按底板重算 `neighbors`。
3. [calibration.mjs](./calibration.mjs)：在 `zoneCalibration`、`capitals`、`hubs`、`ports`、`currencyNames`、`stateEconomyCalibration` 登记市场区与政经制度参数。
4. [politics.mjs](./politics.mjs) 与 [scenario.mjs](./scenario.mjs)：登记宪制机关/政党/地方政府与对外交通走廊。

待按优先级陆续并入的主要欧洲与地中海国家：意大利 (IT)、苏联 (SU)、波兰 (PL)、捷克斯洛伐克 (CS)、西班牙 (ES)、奥地利 (AT)、匈牙利 (HU)、罗马尼亚 (RO)、瑞典 (SE)、瑞士 (CH)、南斯拉夫 (YU)、土耳其 (TR)、丹麦/挪威/芬兰、爱尔兰、葡萄牙、希腊、保加利亚、波罗的海三国等。
