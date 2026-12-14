import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SkillUse, TurnBundle } from "@worldsim/runtime";
import { AgentError } from "./llm-client.js";
import { formatCharterMarkdown } from "./workspace.js";
import type { DecisionAgentSeat } from "./decision-agents.js";

const names = ["decision-seat-play", "gm-turn-adjudication", "gm-politics-diplomacy", "gm-economy-audit", "gm-military-operations"] as const;
type ProjectSkillName = typeof names[number];
export type ArchivedSkill = {readonly name:string;readonly version:string;readonly content_hash:string;readonly content:string};

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// 只读项目固定目录。配置可选择规程，不能指定路径或向系统提示注入其他文件。
function loadSkill(name: ProjectSkillName, regional = false) {
  if (!names.includes(name)) throw new AgentError("未知项目规程");
  let content: string;
  try {
    const directory = new URL(`../../../skills/${name}/`, import.meta.url);
    content = readFileSync(new URL("SKILL.md", directory), "utf8");
    // 旧局已签发的规程按全文摘要校验。仅在大区局合成、存档并实发带附录的版本。
    if (regional && (name === "decision-seat-play" || name === "gm-turn-adjudication")) {
      const extra = readFileSync(new URL("REGIONAL.md", directory), "utf8");
      const header = /^---\r?\nversion: (\d+\.\d+\.\d+)\r?\n---\r?\n/u.exec(extra);
      if (!header || !extra.slice(header[0].length).trim()) throw new AgentError("大区规程附录无效");
      content = content.replace(/^  version: \d+\.\d+\.\d+$/mu, "  version: " + header[1]) + extra.slice(header[0].length);
    }
  } catch {
    throw new AgentError(`未加载必需规程 ${name}`);
  }
  return verifySkill(name, content);
}

function verifySkill(name: ProjectSkillName, content:string) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(content)?.[0] ?? "";
  const version = /^metadata:\r?\n  version: (\d+\.\d+\.\d+)$/mu.exec(header)?.[1];
  if (!version || /^name: ([\w-]+)$/mu.exec(header)?.[1] !== name || !content.slice(header.length).trim()) {
    throw new AgentError(`规程 ${name} 的名称、版本或正文无效`);
  }
  return { name, version, content_hash: "sha256:" + sha256(content), content };
}

function archived(name:ProjectSkillName, entries:readonly ArchivedSkill[]) {
  const matches=entries.filter(s=>s.name===name);
  const entry=matches[0];
  if(!names.includes(name) || !entry || matches.length!==1) throw new AgentError("分支归档规程缺失或重复 "+name);
  const checked=verifySkill(name,entry.content);
  if(checked.content_hash!==entry.content_hash || checked.version!==entry.version)
    throw new AgentError("分支归档规程校验失败 "+name);
  return checked;
}

export function verifyArchivedSkills(entries: readonly ArchivedSkill[]) {
  return names.map(name=>archived(name,entries));
}

/** 开局时归档可选规程。仅配置文件不构成任何使用记录。 */
export function loadProjectSkills(selection: readonly ProjectSkillName[] = names, regional = false) {
  if (new Set(selection).size !== selection.length) throw new AgentError("规程选择重复");
  return selection.map(name => loadSkill(name, regional));
}

/** 初裁记录随试算包保存。最终复核记录另附于主持签字，以免依赖自身摘要。 */
export function attachGmSkills(bundle: TurnBundle, uses: readonly SkillUse[], gmMode: TurnBundle["gm_mode"], regional = false, confirmed?:readonly ArchivedSkill[]): TurnBundle {
  if (!uses.some(use => use.name === "gm-turn-adjudication") || new Set(uses.map(use => use.name)).size !== uses.length) {
    throw new AgentError("初裁缺少总主持规程或规程重复");
  }
  for (const use of uses) {
    if (!use.name.startsWith("gm-") || use.stage !== "initial" || !use.reference.trim() ||
      !use.actor_id || use.actor_id !== uses[0]!.actor_id || !/^sha256:[a-f0-9]{64}$/u.test(use.input_hash)) {
      throw new AgentError(`初裁规程 ${use.name} 缺少有效主持确认或模型调用记录`);
    }
    const loaded = confirmed ? archived(use.name as ProjectSkillName,confirmed) : loadSkill(use.name as ProjectSkillName, regional);
    if (loaded.version !== use.version || loaded.content_hash !== use.content_hash) {
      throw new AgentError(`初裁规程 ${use.name} 的版本或内容摘要已改变，请重新核对`);
    }
  }
  return { ...bundle, gm_mode: gmMode, loaded_skills: uses.map(use => `${use.name}@${use.version}`), skill_uses: structuredClone(uses) };
}

export function seatProcedure(seat: DecisionAgentSeat, stage: "activity" | "decision" | "political", confirmed?:ArchivedSkill) {
  const { content, ...skill } = confirmed ? archived("decision-seat-play",[confirmed]) : loadSkill("decision-seat-play", seat.regional);
  const charter = formatCharterMarkdown({ seat_id: seat.id, role: seat.role, objective: seat.objective,
    country: seat.country, office: seat.office });
  let promptVersion: string | undefined;
  return {
    charter,
    prompt: (system: string) => `${system}\n\n${content}\n当前阶段为 ${stage}，仅使用本阶段允许的工具和应答格式。`,
    // 在收件提醒、工具历史折叠和协议转换完成后取最终请求摘要。仅保留成功应答的版本。
    observeInput(body: Record<string, unknown>) {
      promptVersion = undefined;
      const system = body.system ?? (body.systemInstruction as { parts?: unknown } | undefined)?.parts;
      const instructions = body.instructions ?? (Array.isArray(system)
        ? system.filter(part => typeof part?.text === "string").map(part => part.text).join("\n")
        : system ?? (Array.isArray(body.messages) && body.messages[0]?.role === "system" && body.messages[0].content));
      if (typeof instructions !== "string" || !instructions.includes(content)) {
        throw new AgentError("席位规程正文未进入本次模型请求");
      }
      promptVersion = sha256(JSON.stringify(body));
    },
    evidence(requestId?: string) {
      if (!promptVersion) throw new AgentError("缺少实发模型输入的版本");
      const use: SkillUse = { ...skill, actor_id: seat.id, stage, method: "model",
        reference: requestId ?? "local/" + randomUUID(), input_hash: "sha256:" + promptVersion };
      return { prompt_version: promptVersion, skill_uses: [use] };
    },
  };
}
