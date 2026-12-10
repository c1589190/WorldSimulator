# WorldSimulator 政治经济学原型审查

2026-12-03 · 三国十二季度模拟与下一轮验收

这套沙盘要能追踪一条完整的因果链。谁掌握土地、设施和通行权，决定谁能组织劳动、取得产品或提出索取。实际分到的粮、钱和债务，改变家庭下季的生计、企业的开工条件和各方能施加的约束。现有原型已经把产权、经营权、工艺、投工和索取分别入账。下一步应优先验证这些关系怎样改变实际结果，从河湾的租约与改营和法比煤钢的运输与工资两组基准开始。[分配与变迁草案](../archive/distribution-and-transition-draft.md#L7) · [产业结算与变迁试算表](../archive/industry-settlement-spreadsheet.xlsx) · [OpenSpec 验收任务](../../openspec/changes/general-multi-industry-model/tasks.md#L36)

## 三国十二季度的运行记录

2026 年 12 月 3 日存档的三国、12 市场区、12 季度运行可复现。用当前源码重跑，四份 CSV 与存档逐字节一致，八列误差中最大值为 **7.28×10⁻¹²**。OpenSpec 的规划文档通过严格校验，实施清单仍为 **0/29**。这轮可作为集成冒烟基线，河湾和法比煤钢各自的多期验收仍待建立。[运行入口](../../prototype/run_three_nations.py#L14) · [守恒记录](../../prototype/output/conservation_audit_12ticks.csv) · [市场报价](../../prototype/output/market_prices_12zones.csv) · [产能记录](../../prototype/output/strategic_capacity_4metrics.csv) · [国别摘要](../../prototype/output/sam_macro_audit.csv)

| 对照 | 操作 | 结果 |
| --- | --- | --- |
| T3 开仓 | 从相同的 T2 期末状态分叉，保留 B2/B4 歉收，对照 B1 放储 90 袋和零放储 | 两组 B1/B2 粮价均为 **1.143 / 0.762**，B 国基础生活篮子满足率均为 **93.51%**。原场景中的 90 袋转入流通库存，两组所测指标相同。[T3 开仓](../../prototype/scenario_three_nations.py#L463) |
| T5 封锁 | 从相同的 T4 期末状态分叉。原场景同时撤销两条通道的通行权并调走航校现有航油和船坞部分钢材。对照组只撤通行权，再设一组保留通行、库存也维持原状 | 单独撤权会扣住约 **160.8** 单位在途铁矿和 **33.3** 单位在途航油。航校 T5 开工规模仍为 **6**，建造项目仍在 **T6** 完工，与 T5 无冲击组相同。加上调走库存后，航校开工降为 **0**，项目到 **T7** 完工。原场景停招当季仍有 **6 人**结业，说明招生与在训进度需要分别核算。[T5 封锁与调拨](../../prototype/scenario_three_nations.py#L481) · [在途处理](../../prototype/clearing.py#L93) · [结业规则](../../prototype/kernel.py#L1427) |
| 无剧情冲击基线 | 从同一开局走 12 季，关闭全部剧情钩子，保留自动放储、信贷、投资等内核规则 | C 国在首个剧情冲击前的 T2 已降至 **49.85%**。T12 原场景为 **22.59%**，无剧情冲击为 **23.4%**。原场景 T12 的 A、B 两国分别为 **41.02%** 和 **77.48%**。应先查明平时哪些家庭已无法维持生计，再评估危机政策。[基础生活汇总](../../prototype/output/sam_macro_audit.csv#L6) · [自动政策及结算顺序](../../prototype/kernel.py#L524) |

基础生活满足率取每个群体各项 L1 必需品满足率中的最低一项，再按人口加权汇总到国家。其下降可能来自口粮、取暖燃料或两者叠加。按商品和群体补齐实得量，才可判断是实物总量、地区到货、现金购买力还是配给资格造成缺口。[家庭消费口径](../../prototype/kernel.py#L1279) · [国别加权口径](../../prototype/kernel.py#L1721)

## 土地、用工和权力如何改变下一季

### 租约到期、旧欠和改营分别落账

河湾 T3 因当季欠租约 **19 袋**收回全部 **22 单位**土地经营权。T4 由脚本拆出 **50%** 的佃户群体并增加庄园雇工绑定。原租约仍每季产生 **38 袋**新租，T12 累计欠额达到 **360.51 袋**。这里要把租约法效、征收权限、原债追索和改营决定写成可分别校验的记录。租约终止后停计新租，旧欠按原合同保留。土地、工时、招工预算和配套物资按实际可转数量同步变更。对局部失地，用有依据的家庭分布判断仍能耕种的人数，资料稀少时可在多个明确标注的分布假设下试算。[欠租与收地](../../prototype/finance.py#L481) · [T4 群体分化](../../prototype/scenario_three_nations.py#L470) · [河湾手算草案](../archive/distribution-and-transition-draft.md#L37)

权力须落到具体客体、执行人、有效期和否决范围。一个最小探针给同一支付方设定 **10 袋库存、4 袋口粮保护、两笔各 6 袋的同级索取**。现有结算逐条应用保护上限，合计仍收走 **10 袋**。按保护令的适用范围先约束共同可扣余额，这里应最多扣 **6 袋**，再按同级规则分摊。减租令改变应计，暂停代理权改变当期可执行额。主持人、自动策略和决策席提交的收地、调拨与裁定共用一套执行入口，每笔保留权源、数量和生效时间。[索取结算](../../prototype/finance.py#L244) · [权力和索取规范](../../openspec/changes/general-multi-industry-model/specs/governance/authority-and-claims/spec.md#L22) · [统一状态变迁规范](../../openspec/changes/general-multi-industry-model/specs/simulation/state-transitions/spec.md#L9)

### 按可持续生计和剩余支配推导阶级

在分类探针中，只提高首府工人群体的现金，其生产资料、劳动绑定和权力关系保持原值，分类便由「无产阶级」跳到「地主/资产所有者阶级」。现金储备适合衡量能待工多久、能否拒绝低薪或购买生产资料。阶级判定应立足可执行的生产资料控制、是否主要依赖出售劳动力、是否雇佣他人，以及是否持续支配他人劳动形成的剩余。用一段时间的所得构成辅助区分兼业和主业，单期价格和地价变化可先影响家庭的再生产能力。[原型阶级推导](../../prototype/kernel.py#L1596) · [项目对阶级与阶层的口径](../archive/exploration-notes.md#L112) · [《资本论》第一卷第六章](https://www.marxists.org/archive/marx/works/1867-c1/ch06.htm)

项目所说的「垄断生产资料」可落实为劳动者面对的有效排他控制。一个地区即使有多家雇主，劳动者仍可能因为缺乏可持续自营生计、通勤昂贵或岗位难以替代而接受不利条件。现有用工按预设绑定和顺位核定，常年工保底和临时工实做计薪也未进入发薪规则。延期工资探针中，上一季庄园应计 **28.4b**。下一季把岗位请求全部置零，两笔条款仍合计产生 **28.4b** 新工资。先分别记约定工时、实做工时、保底金额、本期应付和原欠，再接入替代生计、通勤费用、实收风险与依法征发。议价结果可以改变合同与履约，给下季的生产和权力关系留下可追踪的变化。[投工和工资](../../prototype/kernel.py#L584) · [延期工资](../../prototype/kernel.py#L681) · [实际工时](../../prototype/kernel.py#L793) · [现代劳动市场势力研究](https://www.aeaweb.org/articles?id=10.1257%2Faer.20191521)

## 市场、产业链和融资如何传导冲击

### 把市场报价、实际成交和口粮缺口一起记录

必需品市场目前允许家庭和工业补库同轮争购。最小限价探针设煤价上限 **1.25b**、前价 **1.50b**、供应 100 单位和需求 1 单位，仍以 **1.38b** 成交。价格上限应同时约束充足供给、缺货报价与实际成交结果。按市场区、商品和群体记录可售库存、可负担需求、配给顺位、真实支付与实际交割。放储出售、定向发粮和现金补助分别检验，特别关注同一批存粮能否到达居民所在市场，居民能否购买，以及煤炭保供的成本由哪些家庭或部门承担。[必需品市场](../../prototype/kernel.py#L975) · [单品出清](../../prototype/clearing.py#L319) · [阿马蒂亚·森《贫困与饥荒》](https://academic.oup.com/book/32827)

### 统一开工、交付和扩产的实物时点

将 C3 同一经营者的期初钢材设为零，先运行钢厂、再运行部件厂，部件厂仍当季产出 **25.6** 单位。生产阶段把上游当季产出直接写入经营者可用库存，工艺间时滞因而取决于遍历顺序。可用期初库存开工，生产完集中入账。需要允许企业内部当期连续工序时，由剧本显式定义工序和交付时点。[生产与入库](../../prototype/kernel.py#L719) · [交付时点规范](../../openspec/changes/general-multi-industry-model/specs/economy/strategic-production-and-projects/spec.md#L25)

原场景另有 **82 次**自动扩产。扩产以产值和原料成本估算收益，并通过支付资金直接增加设施能力。设备、施工工时和安装期限应成为实物约束，扩产收益还应计入工资、折旧、利息和可实现的销售。四口径产能的全国上限目前把库存与当季产出相加，也让高技能人员同时进入数个技能档的可用人力上限。估算可动员能力时，按同一时点的可调拨物资与可用工时净额计算，计入转产时间、在训人员和已有生产占用。[扩产策略](../../prototype/kernel.py#L1523) · [产能统计](../../prototype/kernel.py#L1653) · [《资本论》第一卷第二十三章](https://www.marxists.org/archive/marx/works/1867-c1/ch23.htm)

### 按借款合同、资产来源和风险承担者做账

商业银行发贷已同时创造存款。同一银行对同一主体的长期贷与周转贷目前会合并。探针先借长期贷 **100b**，再借周转贷 **25b**，合并后的 **125b** 按周转贷处理。另一探针中，标为 **100% 准备**的钱庄发贷后，库现为 **50b**，吸收存款仍为 **150b**。按合同保存本金、期数、偿付表、抵押、担保及各自顺位。传统实币放贷要明确可贷资金与应兑付存款。现代银行分别处理资本约束、流动性和跨机构支付。财政至少把税费、采购、转移、担保记到付款方与收款方，使保供、赈济和金融救助引起的损失有可查的承担者。[贷款建立与偿付](../../prototype/finance.py#L119) · [信贷额度](../../prototype/models.py#L266) · [英格兰银行《现代经济中的货币创造》](https://www.bankofengland.co.uk/quarterly-bulletin/2014/q1/money-creation-in%20the-modern-economy)

## 社会核算与下一轮验收

国别汇总可继续作看板。另从逐笔流水生成一张能回到主体和生产单位的社会核算表。生产账户列产出、已耗中间品、自产自用、库存变动、劳动报酬、混合收入或经营盈余，再用分配账户列地租、利息、税费和转移。工资应计、实付、偿旧欠和新欠分别保留。现金流量与资产负债表记录借款和偿还，存货估价变动单列。这样既能按现代国民账户计算增加值，也能追踪经营剩余和索取所得由哪些群体控制。守恒检查宜在现有全局总量上加做逐主体、逐合同和逐节点复核，避免两处相反的错记在全局汇总中抵消。[现有社会核算摘要](../../prototype/kernel.py#L1721) · [守恒实现](../../prototype/kernel.py#L376) · [《2025 年国民账户体系》](https://unstats.un.org/Unsd/nationalaccount/docs/2025_SNA_Pre-edit.pdf#page=87)

1. **河湾农业。** 用同一批家庭、土地、工艺和歉收，在定额实物租、分成租与雇佣制之间切换。核对收成、口粮、当期应付、实际支付和旧欠。再逐一切换保护令、减租、续租和部分收地。改营验收以土地、种子、薪资预算和岗位实际转移量为准。用试算表「分配」「生产账」「下季变迁」三页的手算作为期初基准。[河湾试算表](../archive/industry-settlement-spreadsheet.xlsx) · [河湾基准任务](../../openspec/changes/general-multi-industry-model/tasks.md#L38)
2. **法比煤钢。** 从同一个期初快照分别更换工资体制、通行权和库存调拨，每次只改一项。逐期核对日常工资、库存、在途、到货、开工和补库。断路验收同时涵盖已有安全库存、库存耗尽和恢复通行后的交付时点。[煤钢基准任务](../../openspec/changes/general-multi-industry-model/tasks.md#L39)
3. **三国无剧情冲击基线。** 用同一开局追查 C 国从 T2 起的基础生活缺口，按区、按商品、按群体报告实物供给、收入、支付与配给。验收重点是能由账目解释基线变化。基线仍可设为脆弱经济，但要能指出脆弱来自哪项开局假设或机制。此后再叠加多重冲击，保留各项单独冲击的对照结果。[政治经济学候选基准](../archive/exploration-notes.md#L159) · [原场景的事件设置](../../prototype/scenario_three_nations.py#L454)

## 复现入口

从项目根目录运行下面的命令。原始四份 CSV 用作比对，复跑写入临时目录。

```bash
PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
from pathlib import Path
from tempfile import TemporaryDirectory

from prototype.run_three_nations import run_verification

archived = Path("prototype/output")
with TemporaryDirectory(prefix="worldsim-audit-") as directory:
    run_verification(export_dir=directory)
    for path in sorted(archived.glob("*.csv")):
        reproduced = Path(directory) / path.name
        assert reproduced.read_bytes() == path.read_bytes(), path.name
        print(path.name)
PY
```

重做对照时，用 `build_three_nations_world()` 初始化，以 `step_world()` 推进。T3 对照只省略开仓调用。T5 单独封锁只停用 `M-PASS-L-B3-A1-XRAIL` 和 `M-PASS-L-C2-A3-XSEA`，T5 无冲击组跳过整个当季钩子分支。无剧情冲击组对全程省略 `pre_tick_hook` 和 `combat_hook`。分叉均从对应上一季末的世界状态开始。[开局与事件钩子](../../prototype/scenario_three_nations.py#L454) · [推进接口](../../prototype/kernel.py#L498)
