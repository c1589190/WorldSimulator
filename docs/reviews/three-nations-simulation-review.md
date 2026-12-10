# WorldSimulator 三国模拟复审

2026-12-03 · 复核修复后归档的三国、十二市场区、十二季度运行。[分配与变迁草案](../archive/distribution-and-transition-draft.md) · [原型修复与验收报告](./prototype-fixes-and-acceptance.md) · [OpenSpec 设计](../../openspec/changes/general-multi-industry-model/design.md)

本轮可以保留三种经济现象。A 国的封锁会拖延交付，B 国的失地家庭会在有粮的市场上饿肚子，C 国的工业区会有钱却买不到粮。当前最应优先核查的是市场可交易量如何变成实际成交，以及在途物资最终归谁。回归探针和双基准合计十八项测试均通过，两次完整重跑的八份 CSV 均与存档逐字节一致，十一项守恒指标的最大误差为 `9.095e-12`。守恒检验对物资去向和权利归属仍需配合专门的行为断言。[守恒记录](../../prototype/output/conservation_audit_12ticks.csv)

## 一、国别结果及其成立条件

L1 为各人口群体基本品满足率中最低一项的国别人口加权均值。城镇及混合群体的基本篮子含粮和煤。下文分别注明粮食满足率和整篮子 L1。无事件组保留模型内置政策，T12 的 A、B、C 国 L1 分别为 `95.16%`、`80.35%`、`78.16%`。T5 对照从同一 T4 快照分叉，两支均保留 T7 转产、征兵等共同事件。该表的分支只执行前置钩子，主跑另执行战损钩子。主跑 A 国最低点是 T10 的 `40.91%`。[反事实存档](../../prototype/output/counterfactual_audit.csv) · [国别季表](../../prototype/output/sam_macro_audit.csv) · [分支入口](../../prototype/run_three_nations.py#L69)

### C 国 · 全国依赖进口，末季两个工业区的饥饿受调度支配

C4 岛田 T12 毛产 `108` 袋，四区基本口粮合计约 `188.8` 袋。当前产量、人口和库存结构构成对外依赖。T12 进入物流阶段时域外库存仍有 `141.19` 袋。C4 随后进入本地池的可售量为 `839.74` 袋，C2、C3 家庭则各有约 `33.92`、`49.52` 袋口粮缺口。这些缺口在两区当期市场上是实物缺口，规模取决于粮能否抵达当地。C3 在物流开始时有 `63.59` 袋组织库存，覆盖当地 `56.08` 袋居民需要，因此未形成缺口补货报价，随后净外流约 `57.04` 袋。C4 出岛干线实际仅占 `41.00/160` 运力，港口到 C2、C3 的两条干线均满载，承运的是煤、日用品和奢侈品，粮食货量均为零。[域外账户与本地农田](../../prototype/scenario_three_nations.py#L189) · [物流排序和供给口径](../../prototype/clearing.py#L142) · [家庭缺口](../../prototype/output/l1_household_breakdown.csv)

| 同一 T11 期末状态，单改 T12 条件 | C 国 L1 | C2 粮食满足率 | C3 粮食满足率 |
| --- | ---: | ---: | ---: |
| 存档条件 | 55.88% | 28.64% | 11.69% |
| 域外期初多放 1,000 袋粮 | 55.88% | 28.64% | 11.69% |
| C4→C1 运力 `160 → 320` | 55.88% | 28.64% | 11.69% |
| C1→C2 与 C1→C3 运力各 `160 → 260` | 48.52% | 24.61% | 11.69% |
| 暂停 C 国三个出境口岸路线的通行权，影响所有商品 | 66.59% | 63.41% | 18.34% |
| 跨区阶段只运粮，本地三轮照常结算 | 21.23% | 100.00% | 100.00% |

最后一支的煤炭短缺压低了整篮子指标。它仅用来验证两个工业区存在粮食可达的路径。把 `EXT-WORLD` 开局库存从 `1,800` 加到 `3,600` 或 `7,200`、维持出售参数，其余条件照旧，所查 T2、T6、T9–T12 的 C 国 L1 相同。域外补货可作为长期边界条件，单补库存无法解释或修好本轮末季。即使剧本要允许出口压过本地口粮，也应能查出买方、净价差和实际占用的运力，并用有授权的保供优先级作独立对照。[运输通道表](../../prototype/scenario_three_nations.py#L389) · [运力与价格规则](../../prototype/clearing.py#L161)

### B 国 · 有粮无购买力成立，失地日期和长期零消费取决于条款

正常季定额田毛收 `49.50` 袋，扣 `34` 袋定租只余 `15.50` 袋。T2 扣除留种等后该组口粮满足率已经只有 `86.62%`。旱季 T3 毛收 `10.89` 袋，租约实收 `10.89`、当季欠 `23.11` 袋，触发一期逾期即整宗收地。`22.12` 袋是 T12 剩下的旧欠。无事件组仍在 T8 被收地，当季毛收降至 `30.375`、形成约 `3.03` 袋欠租。T3 仅把租额改为 `10` 袋、T4 恢复 `34`，收地推迟到 T4。把 `10` 袋租额维持到 T12，租约仍有效，口粮满足率恢复至 `100%`。仅撤销收地令时，旱灾分支到 T12 仍欠 `212.36` 袋且消费为零。口粮侵蚀、种粮和劳动能力下降可先于收地出现。[租地和劳力开局](../../prototype/scenario_three_nations.py#L255) · [定租与收地条件](../../prototype/scenario_three_nations.py#L417) · [生计反馈](../../prototype/kernel.py#L1748)

T12 的 B2 市场有 `106.20` 袋可售，粮价 `0.50b`。在清算前由地主给两个失地群体各转 `10b`，两组口粮满足率从 `0% / 46.85%` 升到 `100% / 100%`。另一支从 T3 后分叉，在 T4 原脚本分群后接入改营操作，将收回的 `22` 亩中 `12` 亩转入庄园、保留 `10` 亩待安排，并为剩余原佃户签订 `3` 个保底岗位，两组 T12 也都达到 `100%`。该分支庄园 T12 实际开工规模只有 `13.60`，燃料成为约束，收入改善含保底工资的作用。分配结果能随权利和工资条件改变。原主跑的 50% 分群、一个新增用工绑定和整宗地继续闲置都是剧本配置，不能用来估计整个河湾的必然失地人口比例。下一轮宜分开扫租额、口粮或种粮保护、宽限期、改营条件和售后工资的到账时点。[市场缺口记录](../../prototype/output/l1_household_breakdown.csv) · [T4 分群与招工](../../prototype/scenario_three_nations.py#L493) · [改营操作](../../prototype/kernel.py#L183)

### A 国 · 封锁的延期成立，T12 的 T1 瓶颈主要来自有效工时设定

同 T4 快照下，撤销四条进口路权使战列舰由 T6 延至 T7，航校 T7 的有效席位由 `6.00` 降至 `1.44`。检查在训队列后，封锁支 T6–T10 无结业，下一次结业在 T11。对照支 T7 已有 `6` 人结业。T9 解封后，Stage 4 到货仍不能回填当季 Stage 2 用料，其后的复产速度受库存和路由影响。[封锁与复通钩子](../../prototype/scenario_three_nations.py#L505) · [六阶段顺序](../../prototype/kernel.py#L698) · [在训队列推进](../../prototype/kernel.py#L1190)

主跑 T12 的步兵装备 `15.34`、战机 `4.89`，取消 T7 的 A 国 T1 征召 `20` 人后仍为同样产量，两个瓶颈标签也相同。征走的这 `20` 人来自 A1 工人组，步兵装备厂绑定的是 A4 农机工。战机厂的 T1 合约仍核准 `8/8` 人、步兵装备厂 `9/9`，合约工时均未缩减。战机线当期开工时效率为 `0.55`，即 `80 × 0.55 / 9 = 4.89` 架。只在 T12 Stage 2 把 A 国劳动效率设为 `1`，战机升为 `8.89`，仍低于 `10.08` 装机，步兵装备升为 `17.16` 并转为缺钢。战机装机 `10.08` 需要约 `90.70` 个有效 T1 工时，当前绑定即使满效率也只有 `80`。因此应分别查实征人数、核准工时、再生产折损、固定岗位数与扩建设施增长。取消征召这一轮没有释放两条军工线的实际约束。[征兵来源规则](../../prototype/kernel.py#L287) · [有效工时公式](../../prototype/kernel.py#L963) · [战机工艺及岗位](../../prototype/scenario_three_nations.py#L139) · [末季产能表](../../prototype/output/strategic_capacity_4metrics.csv)

## 二、算法与统计口径待修项

### P0 · 交易与运输

1. **出清在最高愿付价的跳点处会漏掉九成交易。** 一市场出售 `10` 袋，甲需 `10` 袋、最高愿付价 `0.90`，乙需 `1` 袋、最高愿付价 `4.00`，双方预算各 `100b`。报价求成 `0.9000000037`，甲被排除，仅成交 `1` 袋。以 `0.90` 成交并对 `11` 袋需求配给可售完 `10` 袋。验收应把最高愿付价作为候选断点，验证报价边界、边际配给与成交量在不同迭代次数下仍然一致。[二分与需求判定](../../prototype/clearing.py#L398) · [自由市场出清规范](../../openspec/changes/general-multi-industry-model/specs/economy/pooled-market-clearing/spec.md#L22)
2. **同一主体同品多笔需求在配给时互相覆盖。** 限价 `1b`、供 `5` 袋，同一买方同顺位有 `8` 与 `1` 袋两笔有效申请。只交换两笔输入顺序，成交从 `2` 变为 `5` 袋。T12 河湾转移支付试验中也出现家庭 `desired_buy=0.12` 却显示合计买入 `9.69` 袋，因为同一主体的口粮和补种意向在不同位置汇总、覆盖。按主体、用途和顺位保存意向及子预算，分别结转满足量。以买方多用途、零现金、同顺位换序验证市场结果与报表。[配给与诊断写入](../../prototype/clearing.py#L433) · [家庭与生产购买意向](../../prototype/kernel.py#L1365)
3. **路由会丢失可行路径，在途分桶会丢失货权。** 四条边的探针中，A1→A2 有一条更便宜的延迟直达边，同时 A1→A3→A2→A4 有全即时路径。最短路径表以市场区单独作为状态键，保留了到 A2 的延迟终点，却漏掉可行的 A4 路径。另一个探针把 `83.33` 吨铁矿发往同一区，财政部购货并付款，次季钢企成为区内资金最多的主体，货物便全部进了钢企账。到货账户应由发运批次确定，线路受阻时也要保留承运方、所有人、收货人和资金承担者。路径试验应涵盖次优可行路径及竞争后尚可走的路径。[路径状态](../../prototype/clearing.py#L39) · [到货与区级收货人](../../prototype/clearing.py#L119) · [调度分桶](../../prototype/models.py#L81)
4. **物流排序缺少可审计的本地用量、有效买方和剩余报价。** 当前把上一季报价、一次性现金缺口、共享运力及自动选出的代理人资本混用。候选在一轮开始时固定，且目的地购买力按主体总流动资金比例粗估。C3 可先把满足居民的粮计作本地供给、随后卖出，系统也没有按通行授权中的行政顺位排运。域外 `sell_offers['grain']=160` 当前是每次取货的限量，T11 同主体粮库存净减约 `491.69` 袋。若 `160` 表示季配额，需跨本地池与各路线共用一个扣减账。若表示批量，需明确另有季发运账。先记录每区每品的本地已承诺、可售、外运、到货、有效需求与未发运原因，再比较两种显式制度条件下的结果，例如净利差自由调度与经授权的口粮优先。[目的地需求估计](../../prototype/clearing.py#L79) · [跨区卖方与需求上限](../../prototype/clearing.py#L203) · [运力与域外规范](../../openspec/changes/general-multi-industry-model/specs/economy/pooled-market-clearing/spec.md#L64)

### P1 · 测量与数值设计

- **动员上限需要区分可重配与可开工。** T12 A 国战机即时上限 `10.08` 使用全国库存和可重配技能人力，未约束本厂的现有绑定、工作效率、市场区可达性、权限和重新分配成本。多工艺共用产品时还只使用第一份配方。可把期末库存对应的下一季潜力作为单独指标，细分按现有合同与本地库存可立即开工、经授权可即时调拨、转产后可达到的产量。用两份同品配方、断路库存和实有工时各设一条验收条件。[计算实现](../../prototype/kernel.py#L2243) · [产能统计规范](../../openspec/changes/general-multi-industry-model/specs/economy/strategic-production-and-projects/spec.md#L67)
- **先核对财政与剩余的分类，再解释收入结构。** 三国产业残差由增加值减应计工资和折旧得到，包含自营劳动与经营所得，不能直接当作地主收入或剥削率。现金出口把租、税、军购和关税汇入同一 `rent_claim_*` 列。主跑 A 财政部该列收入 `2,761.60b`，关掉 A 企业税后仍有 `76.18b`。该分支财政于 T11 见底，T12 A 国 L1 从 `100%` 变为 `85.93%`。这说明税参与维持该开局的财政支付。两笔军购是固定款项，T9 战机产出为零仍付 `220b`，T12 战列舰完工后仍付 `260b`。分别记录工厂留置或战备补贴、按验收交付货款、前期欠款、税费和产权收入，并另报混合所得与家计分配。若要比较实际经济增长，固定价实物产量或增加值需要与当期参考价估值并列。[结算分类](../../prototype/accounting.py#L126) · [生产账户计算](../../prototype/accounting.py#L314) · [财政税基](../../prototype/kernel.py#L1635) · [军购合约](../../prototype/scenario_three_nations.py#L437)
- **平时基线需要检验参数稳定区间。** 把有无旱灾、有无封锁与本地贸易制度、财政和工资支付分别定为独立开关。先保存一个有代表性的平时基础场景，各区逐季列净产、可售库存、实际成交、居民现金缺口和实际工时。再扫 B 国租额和宽限、C 国初始库存和连续外部供给、干线运力、报价上限与阻尼，以及 A 国岗位和效率恢复速度。保留 B2 失地和 C 工业区受制于进口的场景作为压力组，同时记录在哪些条件下困难消失。`0.45` 效率下限、`0.35` 缺口降幅、每季 `0.10` 的恢复量和价格分支的涨跌常数都应列入试验条件。短缺时 `4.00` 与丰余时 `0.50` 是报价分支容易生成的数值，政策比较应同时报告成交量和口粮缺口。[价格分支](../../prototype/clearing.py#L405) · [再生产反馈](../../prototype/kernel.py#L1748)

## 三、复现

以下命令在项目根目录运行。临时目录保存重跑结果。同存档比较时，基准两次都应匹配八份 CSV。

```bash
openspec validate general-multi-industry-model --strict
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest \
  prototype.test_audit_probes prototype.benchmark_riverbend prototype.benchmark_coal_steel
PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory

from prototype.run_three_nations import run_verification

for _ in range(2):
    with TemporaryDirectory() as folder, redirect_stdout(StringIO()):
        world = run_verification(export_dir=folder)
        files = list(Path(folder).glob('*.csv'))
        assert len(files) == 8
        for file in files:
            assert file.read_bytes() == (Path('prototype/output') / file.name).read_bytes(), file.name
        assert max(v for row in world.conservation_reports for k, v in row.items() if k != 'tick') < 1e-6
PY
```

补充对照以主跑的前置和战损钩子为基础，明确标记的无事件组直接调用 `step_world`。C 国单季试验在 T11 期末深拷贝。增粮改 `EXT-WORLD.inventory['grain']`，扩容改相应 `TransportLink.phys_capacity`，停出境改 `L-C1-A2-XSEA`、`L-C2-A3-XSEA`、`L-C2-B1-XSEA` 的通行令，只运粮则在 Stage 4a 暂停其他商品的跨区交易后恢复。运量取 `TickAccountant.zone_transit_in/out` 和干线的 `last_flow`。B 国减租仅改 `CLM-B2-FIX-RENT.rate_or_amount`，转移采用 `transfer_money`。改营调用 `op_convert_reclaimed_land`，设备上限 `12` 亩、种子 `1.2` 袋、每亩用种 `0.10` 袋、工资预算 `7.20b`、`3` 岗共 `36` 工时、每亩 `3` 工时、时薪 `0.20b`、保底。A 国征兵对照只拦截 T7 的 A 国 T1 征召，效率对照只在 T12 Stage 2 开始时令 A 国群体 `labor_efficiency_mod=1`，财政对照从开局将 A 国企业 `tax_rate` 设为零。[重跑入口](../../prototype/run_three_nations.py#L103) · [分阶段执行](../../prototype/kernel.py#L680)
