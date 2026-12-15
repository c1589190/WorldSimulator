import { canonicalizeJson } from "@worldsim/core";
import { RuntimeError } from "./visibility.js";
import type { Row } from "./store.js";
export function json<T>(row: Row, key: string): T {
  return JSON.parse(String(row[key])) as T;
}
export function clone<T>(value: T): T {
  try {
    return JSON.parse(canonicalizeJson(value)) as T;
  } catch {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
}
