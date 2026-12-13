import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { apiFormats, endpoint, identifier, modelEndpoint, resolveApiFormat, type LlmApiFormat, type ResolvedLlmApiFormat } from "./llm-client.js";

export const defaultLlmConfigPath = ".local/llm.json";

const apiFormat = z.enum(apiFormats);
const model = z.string().regex(identifier);
const llmConfigSchema = z.strictObject({
  version: z.literal(1),
  base_url: z.string().trim().min(1).optional(),
  api_key_file: z.string().trim().min(1).optional(),
  api_key_env: z.string().regex(/^[A-Z0-9_]{1,80}$/u).optional(),
  model: model.optional(),
  api_format: apiFormat.optional(),
  stream: z.boolean().optional(),
  gm_model: model.optional(),
  gm_api_format: apiFormat.optional(),
  political_model: model.optional(),
  model_routes: z.record(model, z.strictObject({ api_format: apiFormat, stream: z.boolean().optional() })).optional(),
  model_concurrency: z.array(z.strictObject({ models: z.array(model).min(1), max_in_flight: z.number().int().positive() })).optional(),
  profiles_file: z.string().trim().min(1).optional(),
}).refine(config => !(config.api_key_file && config.api_key_env), { path: ["api_key_file"] });

type LlmConfig = Partial<z.infer<typeof llmConfigSchema>>;

function validatedBaseUrl(value: string): URL {
  try {
    return endpoint(value);
  } catch {
    throw new Error("LLM 基地址须为不含凭据、查询参数和片段的 HTTP(S) URL。");
  }
}

export async function loadLlmConfig(configPath?: string): Promise<LlmConfig> {
  const filename = resolve(configPath ?? defaultLlmConfigPath);
  let contents: string;
  try {
    contents = await readFile(filename, "utf8");
  } catch (error) {
    if (configPath === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`无法读取 LLM 配置文件 ${filename}。`);
  }

  let data: unknown;
  try {
    data = JSON.parse(contents);
  } catch {
    throw new Error(`LLM 配置文件 ${filename} 的 JSON 格式无效。`);
  }
  const result = llmConfigSchema.safeParse(data);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join(".");
    throw new Error(`LLM 配置文件 ${filename} 字段无效${field ? `（${field}）` : ""}。`);
  }

  const config = result.data;
  if (config.base_url) validatedBaseUrl(config.base_url);
  if (config.api_key_file) config.api_key_file = resolve(dirname(filename), config.api_key_file);
  if (config.profiles_file) config.profiles_file = resolve(dirname(filename), config.profiles_file);
  return config;
}

export async function readLlmConnection(config: LlmConfig): Promise<{ baseUrl: string; apiKey: string }> {
  const envBaseUrl = process.env.WORLDSIM_LLM_BASE_URL?.trim();
  const baseUrl = envBaseUrl || config.base_url;
  if (!baseUrl) throw new Error(`缺少 LLM 基地址。请在 ${defaultLlmConfigPath} 设置 base_url，或设置 WORLDSIM_LLM_BASE_URL。`);
  const normalizedUrl = validatedBaseUrl(baseUrl);

  const envApiKey = process.env.WORLDSIM_LLM_API_KEY?.trim();
  const envKeyFile = process.env.WORLDSIM_LLM_KEY_FILE;
  // A different environment endpoint must use its own explicit credentials.
  const useConfigKey = !envBaseUrl || Boolean(config.base_url && normalizedUrl.href === validatedBaseUrl(config.base_url).href);
  const keyFile = envKeyFile || (useConfigKey && !envApiKey ? config.api_key_file : undefined);
  let apiKey = envApiKey ?? (useConfigKey && config.api_key_env ? process.env[config.api_key_env]?.trim() : undefined);
  if (keyFile) {
    try {
      apiKey = (await readFile(keyFile, "utf8")).trim();
    } catch {
      throw new Error("无法读取 LLM 密钥文件，请核对路径和读取权限。");
    }
  }
  if (!apiKey) throw new Error("缺少 LLM 凭据。请设置 api_key_file、api_key_env 或 WORLDSIM_LLM_KEY_FILE / WORLDSIM_LLM_API_KEY。");
  return { baseUrl, apiKey };
}

export { apiFormats };
type ModelCatalog = ReadonlyMap<string, readonly string[]>;

export async function discoverModelRoutes(connection: { baseUrl: string; apiKey: string },
  fetchImpl: typeof fetch = fetch): Promise<ModelCatalog> {
  const url = modelEndpoint(connection.baseUrl.replace(/\/v1beta\/?$/u, "")).replace(/chat\/completions$/u, "models");
  const response = await fetchImpl(url, {
    headers: { Authorization: "Bearer " + connection.apiKey }, redirect: "error",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error("无法连接模型列表，请核对基地址和网络。"); });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403 || response.status >= 500)
      throw new Error("中转站连通性预检失败: HTTP " + response.status);
    return new Map();
  }
  const catalog = new Map<string, string[]>();
  const data = (await response.json().catch(() => null) as { data?: unknown } | null)?.data;
  if (Array.isArray(data)) for (const row of data) {
    if (typeof row?.id === "string" && Array.isArray(row.supported_endpoint_types))
      catalog.set(row.id, row.supported_endpoint_types.filter((x: unknown) => typeof x === "string"));
  }
  return catalog;
}

const protocols: Record<ResolvedLlmApiFormat, string> = {
  chat_completions: "openai", responses: "openai-response", anthropic: "anthropic", gemini: "gemini",
};

export function modelRoute(model: string, config: LlmConfig, catalog: ModelCatalog,
  overrides: { apiFormat?: LlmApiFormat | undefined; stream?: boolean | undefined; baseUrl?: string | undefined } = {}) {
  const route = config.model_routes && Object.hasOwn(config.model_routes, model) ? config.model_routes[model] : undefined;
  const choice = overrides.apiFormat ?? route?.api_format ?? config.api_format ?? "auto";
  const stream = overrides.stream ?? route?.stream ?? config.stream;
  let apiFormat = resolveApiFormat(model, choice);
  // 仅使用同一连接声明的协议。无清单时保留原有 OpenAI 兼容路由。
  const available = !overrides.baseUrl && catalog.get(model);
  if (choice === "auto" && available && available.length) {
    const preferred = /^claude-/iu.test(model) ? "anthropic" : /^gemini-/iu.test(model) ? "gemini" : apiFormat;
    const formats: ResolvedLlmApiFormat[] = [preferred, "chat_completions", "responses", "anthropic", "gemini"];
    const selected = formats.find(format => available.includes(protocols[format]));
    if (!selected) throw new Error("模型未声明可用的生成协议，请配置 model_routes");
    apiFormat = selected;
  }
  return { apiFormat, ...(stream !== undefined && { stream }) };
}
