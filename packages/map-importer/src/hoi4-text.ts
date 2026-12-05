import { readFileSync, readdirSync } from "node:fs";
import { join, relative, basename } from "node:path";
import type { Point, ProvinceGroup, ProvinceKind, SpecialAdjacency } from "@worldsim/core";

export interface ProvinceDefinition {
  readonly id: number;
  readonly rgb: number;
  readonly kind: ProvinceKind;
  readonly terrain: string;
  readonly coastal: boolean;
  readonly continent: number;
}

export function rows(path: string): Array<{ text: string; source: string }> {
  return readFileSync(path, "utf8").split(/\r?\n/).flatMap((raw, index) => {
    const text = raw.trim();
    return text && !text.startsWith("#") ? [{ text, source: `${basename(path)}:${index + 1}` }] : [];
  });
}

export function integer(value: string | undefined, source: string, minimum = 0): number {
  if (value === undefined || !/^-?\d+$/.test(value.trim())) {
    throw new Error(`${source} 需要整数，实际值 ${JSON.stringify(value)}`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`${source} 整数越界 ${value}`);
  }
  return number;
}

export function readDefinitions(path: string): ProvinceDefinition[] {
  const definitions: ProvinceDefinition[] = [];
  const ids = new Set<number>();
  const colors = new Set<number>();
  for (const { text, source } of rows(path)) {
    const [idText, r, g, b, kind, coastal, terrain, continent] = text.split(";").map(field => field.trim());
    const id = integer(idText, source);
    const channels = [r, g, b].map(channel => integer(channel, source));
    if (
      id > 0x7ffffffe || channels.some(channel => channel > 255) ||
      (kind !== "land" && kind !== "sea" && kind !== "lake") ||
      (coastal !== "true" && coastal !== "false") || !terrain
    ) {
      throw new Error(`${source} 省份定义无效`);
    }
    const rgb = (channels[0]! << 16) | (channels[1]! << 8) | channels[2]!;
    if (ids.has(id) || colors.has(rgb)) throw new Error(`${source} 省号或颜色重复`);
    ids.add(id);
    colors.add(rgb);
    definitions.push({ id, rgb, kind, coastal: coastal === "true", terrain, continent: integer(continent, source) });
  }
  if (!definitions.length) throw new Error("definition.csv 缺少省份定义");
  return definitions.sort((a, b) => a.id - b.id);
}

function files(root: string, pattern: RegExp, recursive = false): string[] {
  const entries = readdirSync(root, { withFileTypes: true, recursive });
  return entries
    .filter(entry => entry.isFile() && pattern.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name))
    .sort();
}

function unquote(value: string): string {
  return value.startsWith('"') ? value.slice(1, -1).replace(/\\(["\\])/g, "$1") : value;
}

export function readLocalisation(directory: string, language: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const file of files(directory, /\.ya?ml$/i, true)) {
    let matchesLanguage = false;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const header = /^\s*l_([a-z_]+):\s*(?:#.*)?$/i.exec(line);
      if (header) matchesLanguage = header[1] === language;
      if (!matchesLanguage) continue;
      const match = /^\s*([\w.-]+):\s*\d*\s*("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/.exec(line);
      if (match && !names.has(match[1]!)) names.set(match[1]!, unquote(match[2]!));
    }
  }
  return names;
}

function fields(tokens: readonly string[], source: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (let i = 0; i < tokens.length;) {
    const key = tokens[i++]!;
    if (key === "}" || key === "{" || key === "=") throw new Error(`${source} 字段边界无效`);
    if (tokens[i] !== "=") continue;
    i++;
    const start = i;
    if (tokens[i] === "{") {
      let depth = 1;
      while (++i < tokens.length && depth) {
        if (tokens[i] === "{") depth++;
        if (tokens[i] === "}") depth--;
      }
      if (depth) throw new Error(`${source} ${key} 缺少闭合括号`);
      if (!result.has(key)) result.set(key, tokens.slice(start + 1, i - 1));
    } else {
      const value = tokens[i++];
      if (value === undefined || value === "}" || value === "=") throw new Error(`${source} ${key} 缺少值`);
      if (!result.has(key)) result.set(key, [value]);
    }
  }
  return result;
}

export function readGroups(
  directory: string, key: "state" | "strategic_region", names: ReadonlyMap<string, string>,
): ProvinceGroup[] {
  const groups = new Map<number, ProvinceGroup>();
  for (const file of files(directory, /\.txt$/i)) {
    const source = `${basename(directory)}/${relative(directory, file)}`;
    const tokens = (readFileSync(file, "utf8").match(/#[^\r\n]*|"(?:[^"\\]|\\.)*"|[{}=]|[^\s{}="#]+/g) ?? [])
      .filter(token => !token.startsWith("#"));
    const block = fields(tokens, source).get(key);
    if (!block) throw new Error(`${source} 缺少 ${key} 定义`);
    const record = fields(block, source);
    const id = integer(record.get("id")?.[0], source, 1);
    const provinceIds = record.get("provinces")?.map(token => integer(token, source));
    if (groups.has(id) || !provinceIds?.length) throw new Error(`${source} 分组编号重复或未声明省份 ${id}`);
    const nameKey = unquote(record.get("name")?.[0] ?? `${key.toUpperCase()}_${id}`);
    groups.set(id, { id, name: names.get(nameKey) ?? nameKey, province_ids: provinceIds.sort((a, b) => a - b) });
  }
  if (!groups.size) throw new Error(`${directory} 缺少 ${key} 文件`);
  return [...groups.values()].sort((a, b) => a.id - b.id);
}

export function readSpecialAdjacencies(path: string): Array<{ edge: SpecialAdjacency; source: string }> {
  return rows(path).flatMap(({ text, source }) => {
    const [fromText, toText, type, throughText, startX, startY, endX, endY, rule] = text.split(";").map(field => field.trim());
    if (fromText?.toLowerCase() === "from") return [];
    const from = integer(fromText, source, -1);
    const to = integer(toText, source, -1);
    if (from === -1 && to === -1) return []; // 文件末尾哨兵
    if (from < 0 || to < 0 || from === to) throw new Error(`${source} 特殊邻接起止省无效 ${from} → ${to}`);
    const through = integer(throughText || "-1", source, -1);
    const point = (x: string | undefined, y: string | undefined): Point | null => {
      const xp = integer(x || "-1", source, -1);
      const yp = integer(y || "-1", source, -1);
      if (xp === -1 || yp === -1) return null;
      return [xp, yp];
    };
    return [{
      source,
      edge: { from, to, type: type || "special", through: through < 0 ? null : through, rule: rule || null,
        start: point(startX, startY), end: point(endX, endY) },
    }];
  });
}
