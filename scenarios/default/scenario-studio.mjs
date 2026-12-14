import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalizeJson } from "@worldsim/core";
import {
  createScenarioServer, gridSubstrate, loadScenario, readMapSubstrate, scenarioAtlas, ScenarioWorkspace,
} from "@worldsim/runtime";
import { localNodePath } from "./world-node.mjs";

function availableMaps(only) {
  const maps = [scenarioAtlas("grid",gridSubstrate())];
  if (only === maps[0].summary.substrate_id) return maps;
  const europe = "local_maps/compiled/europe/substrate.json";
  if (existsSync(europe)) maps.push(scenarioAtlas("europe",readMapSubstrate(europe)));
  const own = process.env.WORLDSIM_MAP_SUBSTRATE;
  if (own && !maps.some(a => a.summary.substrate_id === only)) {
    const mounted = readMapSubstrate(own);
    if (!maps.some(a => a.summary.substrate_id === mounted.substrate_id)) maps.push(scenarioAtlas("custom",mounted));
  }
  return maps;
}

export function installedSubstrate(id) {
  if (id) return availableMaps(id).find(a => a.summary.substrate_id === id)?.mounted;
}

function saveOnce(path,content) {
  try {
    writeFileSync(path,content,{flag:"wx",mode:0o600});
  } catch (error) {
    if (error.code !== "EEXIST" || !readFileSync(path).equals(content)) throw error;
  }
}

async function createDirectory(directory) {
  const part = relative(resolve(".local"),directory);
  if (!part || part === ".." || part.startsWith(".."+sep) || isAbsolute(part)) throw new Error("建局目录须在 .local/ 下");
  await mkdir(".local",{recursive:true,mode:0o700});
  let parent = resolve(".local");
  for (const segment of part.split(sep)) {
    const next = join(parent,segment);
    if (!existsSync(next)) await mkdir(next,{mode:0o700});
    parent = await localNodePath(next);
  }
}

async function readInput(path) {
  return JSON.parse(await readFile(await localNodePath(path),"utf8"));
}

const installed = "opening-scenario.json";
export async function studioOpening(values,directory,port,policy,rounds) {
  const previous = join(directory,installed);
  const resuming = values.resume || values["serve-only"];
  if (resuming && (values.author || values.scenario)) throw new Error("接续已开局世界时只用 --resume 或 --serve-only");
  if (!values.author && !values.scenario && !(resuming && existsSync(previous))) {
    if (!resuming && (existsSync(previous) || existsSync(join(directory,"author.sqlite"))))
      throw new Error("已有建局资料，须使用 --author 或 --resume 继续，另开推演请换目录");
    return undefined;
  }
  if (values["from-node"] || values["months-per-turn"] || values["economy-version"] !== "dynamic-market-v2" ||
      policy.offline || policy.personnel || policy.roster || !values["activity-round"])
    throw new Error("独立剧本沿用发布期长，须使用动态经济和活动轮，不叠加其它开局或固定夹具");
  await createDirectory(directory);
  if (!resuming && (existsSync(join(directory,"campaign.sqlite")) || existsSync(join(directory,"credentials.json"))))
    throw new Error("推演已启动，请在新目录建局或用 --resume");
  const input = resuming ? await readInput(previous) : values.scenario ? await readInput(values.scenario) : undefined;
  let publication = input;
  const maps = availableMaps(values.author ? undefined : input?.data?.substrate_id);
  if (values.author) {
    const path = join(directory,"author-credentials.json");
    if (!existsSync(path)) saveOnce(path,Buffer.from(JSON.stringify({host:randomBytes(32).toString("base64url")})+"\n"));
    const { host } = await readInput(path);
    if (typeof host !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(host)) throw new Error("建局凭证无效");
    const edit = new ScenarioWorkspace(join(directory,"author.sqlite"),maps,input);
    try {
      publication = await new Promise((accept,reject) => {
        const server = createScenarioServer(edit,host,{
          mock:values["mock-llm"],rounds,review:Boolean(policy.enabled),
          save:(file,content) => saveOnce(join(directory,file),content),
          launch:output => server.close(error => error ? reject(error) : accept(output)),
        });
        server.once("error",reject);
        server.listen(port,"127.0.0.1",() => {
          process.stderr.write(JSON.stringify({phase:"authoring",mcp:`http://127.0.0.1:${server.address().port}/mcp`,
            credentials:path,first_tool:"gm_scenario_status"})+"\n");
        });
      });
    } finally { edit.close(); }
  }
  const result = loadScenario(publication,maps);
  if (!resuming) saveOnce(previous,Buffer.from(canonicalizeJson(publication)));
  return result;
}
