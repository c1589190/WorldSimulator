import { AgentError } from "./contracts.js";

export async function modelFailure(response: Response, apiKey: string): Promise<AgentError> {
  let code: unknown;
  try {
    const body = await response.json() as { error?: { code?: unknown; type?: unknown } };
    code = body.error?.code ?? body.error?.type;
  } catch {
    code = undefined;
  }
  const category = typeof code === "string" && /^[a-z0-9_-]{1,64}$/iu.test(code) && !code.includes(apiKey)
    ? " (" + code + ")"
    : "";
  return new AgentError("中转服务 HTTP " + response.status + category,
    response.status === 429 ? "provider_rate_limit" : "provider_error");
}
