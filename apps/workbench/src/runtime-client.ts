import type { RoundStatus } from "@worldsim/runtime";

export class RuntimeClient {
  readonly branch: string;
  readonly #token: string | null;

  constructor(branch: string, token: string | null) {
    this.branch = branch;
    this.#token = token;
  }

  inBranch(branch: string): RuntimeClient { return new RuntimeClient(branch, this.#token); }

  get isObserver(): boolean { return this.#token === null; }

  async call<T>(operation: string, input: Record<string, unknown> = { branch: this.branch }): Promise<T> {
    const response = await fetch((this.isObserver ? "/observe/" : "/api/") + operation, {
      method: "POST", headers: { "Content-Type": "application/json", ...(this.#token ? { Authorization: "Bearer " + this.#token } : {}) },
      body: JSON.stringify(input), cache: "no-store",
    });
    const result: unknown = await response.json();
    if (!response.ok && !(result && typeof result === "object" && "kind" in result)) {
      const message = result && typeof result === "object" && "message" in result ? String(result.message) : "请求失败";
      throw new Error(message);
    }
    return result as T;
  }

  async get<T>(path: string): Promise<T> {
    const clean = path.replace(/^\/+/u, "");
    const response = await fetch((this.isObserver ? "/observe/" : "/api/") + clean, {
      method: "GET",
      headers: { ...(this.#token ? { Authorization: "Bearer " + this.#token } : {}) },
      cache: "no-store",
    });
    const result: unknown = await response.json();
    if (!response.ok) {
      const message = result && typeof result === "object" && "message" in result ? String(result.message) : "请求失败";
      throw new Error(message);
    }
    return result as T;
  }

  listen(update: (value: RoundStatus) => void, disconnect: (code: number) => void): WebSocket {
    if (this.isObserver) throw new Error("观战读取使用只读接口。");
    const url = new URL("/events", window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const connection = new WebSocket(url);
    connection.addEventListener("open", () => connection.send(JSON.stringify({ token: this.#token, branch: this.branch })));
    connection.addEventListener("message", event => { update(JSON.parse(String(event.data))); });
    connection.addEventListener("close", event => disconnect(event.code));
    return connection;
  }
}

