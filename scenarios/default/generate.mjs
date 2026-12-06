import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { baselineFile, packageOpening } from "./baseline.mjs";
import { defaultOpening } from "./scenario.mjs";

const { values } = parseArgs({ options: { write: { type: "boolean", default: false } } });
const baseline = await packageOpening(defaultOpening());
if (values.write) {
  await writeFile(baselineFile, JSON.stringify(baseline, null, 2) + "\n");
  console.log(JSON.stringify({ scenario: baseline.scenario, date: baseline.date, ...baseline.provenance }, null, 2));
} else {
  console.log(JSON.stringify(baseline));
}
