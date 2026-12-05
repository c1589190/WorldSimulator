import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileHoi4Map } from "./index.js";

try {
  const [source, destination, ...extra] = process.argv.slice(2);
  if (!source || !destination || extra.length) {
    throw new Error("用法：npm run map:import -- <HOI4 源目录> <输出目录>");
  }
  const { substrate, report } = compileHoi4Map(source);
  mkdirSync(destination, { recursive: true });
  for (const [name, payload] of [["substrate.json", substrate], ["report.json", report]] as const) {
    const target = join(destination, name);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(payload) + "\n", { flag: "wx" });
    try {
      renameSync(temporary, target);
    } catch (error) {
      unlinkSync(temporary);
      throw error;
    }
  }
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
