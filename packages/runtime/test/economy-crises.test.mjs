import { verifySpeculation } from "../../../scenarios/economy-crises/speculation.mjs";
import test from "node:test";
import { verifyCoupled, verifyDisclosedConstruction, verifyDynamicLeverage, verifyDynamicReserveRequirement,
  verifyNamedFirmSpinout } from "../../../scenarios/economy-crises/coupled.mjs";
import { verifyDynamicFx, verifyHouseholdCurrencyChoice, verifyLegacyPortfolioTransfer, verifyQuarterScheduling, verifyTreasuryOperations,
  verifyUnifiedUses, verifyWalletPriority } from "../../../scenarios/economy-crises/dynamic-checks.mjs";
import { verifyWalloniaTrade } from "../../../scenarios/economy-crises/wallonia.mjs";
import { verifyDynamicWithholding, verifyOligopoly, verifyWithholding } from "../../../scenarios/economy-crises/withholding.mjs";
import { verifyDynamicWages, verifyFxRun, verifyLeverage, verifyWagePriority, verifyWages } from "../../../scenarios/economy-crises/remaining.mjs";

test("独立剧本由卖方惜售引发低购买力住户口粮缺口", verifyWithholding);
test("三家寡头和二十家分散卖方使用预算需求和实际成本", verifyOligopoly);
test("独立剧本由到期调薪传导至需求收缩与积货", verifyWages);
test("独立剧本由留存现金不足、扩张融资和集中投产传导至违约", verifyLeverage);
test("独立剧本由外储覆盖不足引发有资购汇、耗尽储备和进口中断", verifyFxRun);
test("有资商品持仓挤占口粮并在到货后经保证金触发抛售", verifySpeculation);
test("欠薪应付和家庭实收按工资优先制度形成差异", verifyWagePriority);
test("三个月同源分支回放行业违约、住户转持现货及口粮冲击", verifyCoupled);
test("动态市场优先使用同币钱包，清算窗口不足时部分交割", verifyWalletPriority);
test("动态国库发行与回笼闭合债权镜像，采购按季度实付额度", verifyTreasuryOperations);
test("瓦隆钢铁集合体用英煤到货投入生产，外汇缺口回退本地", verifyWalloniaTrade);
test("行业集合体真实控制权导致惜售，公开供给缓解缺粮", verifyDynamicWithholding);
test("按自然月续约降薪传导到住户消费下滑及行业积货", verifyDynamicWages);
test("外汇存量不足引发有资进口中断，双向卖汇与实额干预同时可核对", verifyDynamicFx);
test("扩建批次独立违约并真实折价转权，存量产线仍经营", verifyDynamicLeverage);
test("真实住户从同一余款择优持汇或存款，分别进入原币分账", verifyHouseholdCurrencyChoice);
test("披露已在建产能减少独立住户同月重复建设", verifyDisclosedConstruction);
test("季度审签指令在声明月度子步生效，跨月拒绝重复编号", verifyQuarterScheduling);
test("住户各层消费、商业持仓与政府采购和本地库存共用跨区撮合", verifyUnifiedUses);
test("GM 审签具名企业拆分后产线、资产与经营账户各计一次", verifyNamedFirmSpinout);
test("月度银行新增贷款受实有准备金约束并保留存款镜像", verifyDynamicReserveRequirement);
test("旧商业持仓经 GM 审签确权，保留现货、存款及外币钱包余额", verifyLegacyPortfolioTransfer);
