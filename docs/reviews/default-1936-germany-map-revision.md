# 1936 默认剧本德国地图修订

以 1936 年 1 月 1 日为基准，复核德国及其与奥地利、捷克斯洛伐克、波兰、荷兰、比利时、卢森堡、法国相邻的开局地图。新版德国有 **1,426 个控制地块**，十六国底册合计 **13,181 个**。德国三个市场分别有北部及东普鲁士 852 个、西部 418 个、中南部 156 个地块。

## 本批修订

- 补录 134 个德国地块。贝希特斯加登补录 `13586`、`13620` 后，原地块 `20793` 与德国中南部市场连通。东普鲁士隔着波兰走廊，北海、波罗的海沿岸岛岸也按底板陆地邻接保留分隔。
- 归并拜罗伊特、魏登、肯普滕和本特海姆四个跨区统计区。六个现有地块改归中南部市场，一个改归北部市场。市场区是剧本的经济区划，历史统计区成员和同侧陆地邻接提供本批市场归属依据。
- 柏林至西部、中南部的两组双向通道分别使用 24 和 28 个相邻地块。正反方向共享同一条几何路线；线路只约束连续陆地拓扑，开局的运输能力、运价、关税和通行授权沿用原基线。
- 新增地块进入市场区和统计区的空间叠层。人口、库存、资金、生产与军队仍由原有市场级开局数值和锚点承载。地图导出的叠层与重建开局逐项相等，状态摘要一致。

## 如何判断归属

1. 从完整欧洲底板调用 `gm_map_summary` 和分页 `gm_audit_map_topology`，以 `gm_query_map_region` 核对关键省份。将审计候选与 WorldSimulator 旧版 `runtime/scenario-1936/germany-detail/geo-data.json` 中的 1,428 个德国地块对照。旧版 `docs/superpowers/reports/2026-11-21-germany-1936-detail-recon.md` 记录了底册的整理方法。
2. 将 CShapes 2.0 的 1936 年断面投影到底板，复核地块几何。122 个补录地块按定位点落在德国断面内且覆盖率至少 60% 的规则判定。其余 12 个沿海地块采用旧底册、统计区名称和岛岸位置交叉判断。沿海覆盖率受历史多边形的海岸简化和配准精度影响。 [ETH CShapes 2.0](https://icr.ethz.ch/data/cshapes/) [1938 年《德国统计年鉴》地理表](https://sbc.org.pl/Content/675776/PDF/iii5024-1938-00-0001.pdf#page=61) [库克斯港档案](https://www.hamburg.de/politik-und-verwaltung/behoerden/behoerde-fuer-kultur-und-medien/zustaendigkeit-111148) [费马恩档案](https://www.stadtfehmarn.de/Stadt/Informationen-zur-Stadt/Geschichte/)
3. 先保存并预览 GM 草稿，核对四条有向通道的前后通行状态、实体锚点和守恒值，再用预览摘要提交并导出。将导出的控制区、统计区和通道写入 [geography.json](../../scenarios/default/geography.json)，重新生成 [baseline.json](../../scenarios/default/baseline.json)。逐地块的处理、来源和覆盖率见[复核明细](./default-1936-germany-map-evidence.csv)。

## 审计结果与待考项

同一底板、同一筛选条件下，八国审计条目从 353 降到 178，其中涉及德国的从 238 降到 63。审计以地块几何和拓扑为线索，地理归属以历史证据为准。

| 涉及德国的审计项 | 修订前 | 修订后 |
| --- | ---: | ---: |
| 内部空洞及边境缺口候选 | 113 | 6 |
| 跨市场或覆盖不全的统计区 | 85 | 15 |
| 窄边界候选 | 8 | 2 |
| 通道链不连续 | 30 | 26 |
| 陆路分离片区 | 2 | 14 |

- 余下 6 个边境候选属于丹麦、但泽自由市、立陶宛或瑞士的历史断面，均在当前十六国开局覆盖范围之外。另有 `19934`、`19936` 两个维斯瓦潟湖岸格待考，分别涉及海岸线配准和但泽、东普鲁士边界。 [丹麦国家图书馆的边界资料](https://www.kb.dk/en/inspiration/reunification/cultural-rearmament) [美国大屠杀纪念馆的但泽资料](https://encyclopedia.ushmm.org/content/en/article/danzig) [瑞士历史辞典的沙夫豪森条目](https://hls-dhs-dss.ch/de/articles/007388/2017-05-11) [1935–1939 历史地图](https://germanhistorydocs.org/en/nazi-germany-1933-1945/germany-territorial-expansion-1935-1939)
- 14 个陆路分离片区包括东普鲁士和 13 个岛岸片区。两处窄边界是希尔德斯海姆的既有市场边缘和本特海姆贴荷兰边界的一格，均有同市场陆地相连。
- 剩余 26 条通道需按口岸、跨国通行条件或水运航段补齐路径。其余市场边界复核可结合下批的交通、生产和人口证据进行。
