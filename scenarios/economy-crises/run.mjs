import { verifyHistoricalEconomy } from "./historical.mjs";
import { verifySpeculation } from "./speculation.mjs";
import { verifyCoupled, verifyDynamicLeverage } from "./coupled.mjs";
import { verifyDynamicFx, verifyTreasuryOperations, verifyWalletPriority } from "./dynamic-checks.mjs";
import { verifyWalloniaTrade } from "./wallonia.mjs";
import { verifyDynamicWithholding, verifyOligopoly, verifyWithholding } from "./withholding.mjs";
import { verifyDynamicWages, verifyWages, verifyLeverage, verifyFxRun, verifyWagePriority } from "./remaining.mjs";

const cases = { coupled: verifyCoupled, wallonia: verifyWalloniaTrade, dynamic_withholding: verifyDynamicWithholding,
  dynamic_wages: verifyDynamicWages, dynamic_leverage: verifyDynamicLeverage, dynamic_fx: verifyDynamicFx,
  invoice_wallet: verifyWalletPriority, treasury: verifyTreasuryOperations, wage_priority: verifyWagePriority, withholding: verifyWithholding,
  oligopoly: verifyOligopoly, speculation: verifySpeculation, wages: verifyWages, leverage: verifyLeverage, fx_run: verifyFxRun };
const selected = process.argv[2];
if (selected === "historical") {
  console.log(JSON.stringify(await verifyHistoricalEconomy(), null, 2));
  process.exit(0);
}
if (selected && !Object.hasOwn(cases, selected)) throw new Error("未知危机类型 " + selected);
const reports = {};
for (const [name, run] of Object.entries(cases)) {
  if (!selected || selected === name) reports[name] = await run();
}
console.log(JSON.stringify(reports, null, 2));
