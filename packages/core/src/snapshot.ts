import type {
  Actor, Amounts, Claim, Commodity, ExpansionOrder, FundAsset, Id, Mandate,
  MarketZone, MilitaryForce, Node, ProductionUnit, Project, Recipe, SchoolReservoir, TransportLink,
} from "./domain.js";
import type { PoliticalRegister } from "./politics.js";
import type { GovernmentRegister } from "./government.js";
import type { MonetarySystem } from "./monetary.js";
import type { ScenarioOverlay } from "./spatial.js";
import type { CountryEconomicRegime } from "./state-economy.js";
import type { MarketMonthlyReport } from "./market-decree.js";
import type { FreightNetwork, FreightReservation } from "./node-freight.js";
import type { WaterborneNetwork } from "./waterborne.js";

export type JsonValue = null | boolean | string | number | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }

export interface StateOp {
  op_id: Id;
  tick: number;
  actor_id: Id;
  mandate_id: Id | null;
  op_type: string;
  summary: string;
  payload: JsonObject;
}

export interface WorldState {
  chronology?: {
    at:string;
    ids:string[];
    notices?:{country:string;at:string;event:string;body:string}[];
    pending:{office?:string;retry?:string;id:string;due:string;from:string;to:string;amount:number;currency:string}[];
    relations:{a:string;b:string;type:string;directional:boolean;source:string;visible?:Record<string,string>}[];
    extinct:string[];
    claims:{country:string;tile:number}[] };
  schema_version: 1;
  tick: number;
  economy_month?: number;
  nodes: Record<Id, Node>;
  market_zones: Record<Id, MarketZone>;
  transport_links: Record<Id, TransportLink>;
  freight_network?: FreightNetwork;
  freight_reservations?: Record<Id, FreightReservation>;
  waterborne?: WaterborneNetwork;
  commodities: Record<Id, Commodity>;
  funds: Record<Id, FundAsset>;
  recipes: Record<Id, Recipe>;
  actors: Record<Id, Actor>;
  units: Record<Id, ProductionUnit>;
  projects: Record<Id, Project>;
  expansion_orders: Record<Id, ExpansionOrder>;
  school_reservoirs: Record<Id, SchoolReservoir>;
  military_forces: Record<Id, MilitaryForce>;
  mandates: Record<Id, Mandate>;
  claims: Record<Id, Claim>;
  overlay: ScenarioOverlay | null;
  monetary?: MonetarySystem;
  government?: GovernmentRegister;
  politics?: PoliticalRegister;
  support?: import("./political-support.js").PoliticalSupport;
  state_economy?: Record<Id, CountryEconomicRegime>;
  trade_agreements?: import("./trade-agreement.js").EffectiveTradeAgreement[];
  fiscal_reports?: JsonObject[];
  market_reports?: MarketMonthlyReport[];
  administration?: Record<Id, import("./administration.js").WorkBalance>;
  production_version?: 1 | 2;
  signal_version?: "window-v1" | "weighted-v1";
  period_state?: import("./period-state.js").PeriodBalances;
  op_log: StateOp[];
  political_effects?: Record<Id, { target: Id; effect: Id; starts_at_tick: number; ends_before_tick: number }>;
  conservation_reports: Amounts[];
  sam_snapshots: Record<Id, Amounts>[];
  sna_unit_logs: JsonObject[];
  sna_actor_logs: JsonObject[];
  l1_breakdown_logs: JsonObject[];
}

type ReadonlyJsonValue = null | boolean | string | number | readonly ReadonlyJsonValue[] | ReadonlyJsonObject;
interface ReadonlyJsonObject { readonly [key: string]: ReadonlyJsonValue }
type ReadonlyJson<T> = T extends object ?
  JsonObject extends T ? ReadonlyJsonObject : { readonly [K in keyof T]: ReadonlyJson<T[K]> } : T;
export type CanonicalWorldSnapshot = ReadonlyJson<WorldState>;

/** 固定 UTF-16 码元顺序，以免宿主语言环境改变同顺位竞争。 */
export function compareIds(left: Id, right: Id): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function canonicalizeJson(value: unknown): string {
  const seen = new Set<object>();
  function encode(item: unknown, path: string): string {
    if (item === null || typeof item === "string" || typeof item === "boolean") return JSON.stringify(item);
    if (typeof item === "number" && Number.isFinite(item)) return JSON.stringify(item);
    if (typeof item !== "object" || item === null) throw new TypeError(`${path} 必须是有限的 JSON 值`);
    if (seen.has(item)) throw new TypeError(`${path} 存在循环引用`);
    if (Object.getOwnPropertySymbols(item).length > 0) throw new TypeError(`${path} 存在 Symbol 键`);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} 必须是普通 JSON 对象`);
    }

    function field(key: string): string {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      const location = `${path}[${JSON.stringify(key)}]`;
      if (!descriptor || !("value" in descriptor)) throw new TypeError(`${location} 缺值或使用访问器`);
      return encode(descriptor.value, location);
    }

    seen.add(item);
    const keys = Object.keys(item);
    let result: string;
    if (Array.isArray(item)) {
      if (keys.length !== item.length || keys.some((key, index) => key !== String(index))) {
        throw new TypeError(`${path} 数组须连续且只含索引键`);
      }
      result = `[${Array.from({ length: item.length }, (_, index) => field(String(index))).join(",")}]`;
    } else {
      result = `{${keys.sort(compareIds).map(key => `${JSON.stringify(key)}:${field(key)}`).join(",")}}`;
    }
    seen.delete(item);
    return result;
  }
  return encode(value, "$");
}

export async function hashCanonicalJson(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeJson(value));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return `sha256:${hex}`;
}

export function canonicalStateHash(snapshot: CanonicalWorldSnapshot): Promise<string> {
  return hashCanonicalJson(snapshot);
}
