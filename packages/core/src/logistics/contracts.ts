import { type Id, type TransitBatch } from "../domain.js";
import { type NodeFreightRoute } from "../node-freight.js";
import { type SellOffer, type BuyIntent } from "../market.js";
import { type CurrencyPayment } from "../settlement.js";
import { type VoyageEvent } from "../waterborne.js";
import { type TransportOperation } from "../transport-records.js";
import { type UnitSupplyReceipt, type UnitSupplyPeriod } from "../military-supply.js";

export interface Route {
  readonly zone: Id;
  readonly ended_with_delay: boolean;
  readonly cost: number;
  readonly links: readonly Id[];
  readonly physical?: NodeFreightRoute;
}

export type LogisticsPolicy = "net_margin" | "mandated_food_priority";

export interface FreightOffer extends SellOffer {
  readonly good_id: Id;
  /** 已预留本地用途的量。qty 只含可外运库存。 */
  readonly committed_local?: number;
  readonly minimum_price?: number;
  readonly offer_id?: Id;
  readonly quote?: number;
  readonly origin_node_id?: Id;
}

export interface FreightBid extends BuyIntent {
  readonly good_id: Id;
  readonly restock_within_ticks?: number;
  readonly destination_bucket?: "trading_inventory";
  readonly destination_node_id?: Id;
}

export interface LogisticsDiagnostic {
  readonly zone_id: Id;
  readonly good_id: Id;
  committed_local: number;
  sellable: number;
  exported: number;
  arrived: number;
  effective_demand: number;
  unshipped_reason: "no_effective_demand" | "passage_or_capacity" | "price_or_priority" | "fx_liquidity" | "buyer_budget" | "missing_quote" | null;
}

export interface LogisticsResult {
  readonly dispatches: TransitBatch[];
  readonly arrivals: TransitBatch[];
  readonly diagnostics: LogisticsDiagnostic[];
  readonly route_flows?: RouteFlow[];
  facility_loads?: { facility_id: Id; batch_id: Id; load: number; operation_id?: Id }[];
  readonly settlements?: { batch_id: Id; payments: CurrencyPayment[] }[];
  reservations?: { batch_id: Id; qty: number; departure_month: number; arrival_month: number }[];
  journey_events?: { batch_id: Id; month: number; day?: number; link_id: Id;
    kind: "reservation" | "departure" | "handoff" | "waiting" | "stranded" | "reservation_cancelled" | "redirected";
    reason?: "invalidated" | "capacity_unavailable" | "missed_departure" }[];
  candidates_examined?: number;
  voyage_events?: VoyageEvent[];
  transport_operations?: TransportOperation[];
  transport_commitments?: TransportOperation[];
  supply_receipts?: UnitSupplyReceipt[];
  unit_supply?: UnitSupplyPeriod[];
}

interface RouteFlow {
  readonly link_id: Id;
  readonly good_id: Id;
  readonly qty: number;
  readonly kind: "dispatch" | "arrival";
  readonly load?: number;
}

export type PassageBlocker =
  | { readonly reason: "no_capacity" | "missing_permit" | "veto" | "required_permit" }
  | { readonly reason: "facility"; readonly facility_id: Id }
  | { readonly reason: "province"; readonly province_id: number };
