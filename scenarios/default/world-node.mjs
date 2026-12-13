import { realpath, readFile } from "node:fs/promises";
import { join, relative, resolve, isAbsolute, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { CampaignRuntime } from "@worldsim/runtime";
import { replaceFile } from "./pilot-settlement.mjs";

export async function localNodePath(path) {
  const base = await realpath(".local"), actual = await realpath(path);
  const part = relative(base, actual);
  if (part === ".." || part.startsWith(".." + sep) || isAbsolute(part)) throw new Error("独立节点须保存在 .local/ 内");
  return actual;
}

export async function readWorldNode(path) {
  return JSON.parse(await readFile(await localNodePath(path), "utf8"));
}

export async function writeWorldNode(directory, runtime, host, hash) {
  const node = runtime.exportNode(host, "main", hash);
  const target = join(await localNodePath(directory), "world-node-" + node.checksum.slice(7) + ".json");
  await replaceFile(target, JSON.stringify(node));
  return target;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const directory = await localNodePath(process.argv[2]);
  const { host } = JSON.parse(await readFile(join(directory, "credentials.json"), "utf8"));
  const runtime = new CampaignRuntime(await localNodePath(join(directory, "campaign.sqlite")));
  try { console.log(await writeWorldNode(directory, runtime, host, process.argv[3])); }
  finally { runtime.close(); }
}
