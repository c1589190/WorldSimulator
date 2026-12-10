import type { Id } from "./domain.js";

export type MoneyCategory =
  | "wage" | "claim" | "property_income" | "readiness_subsidy" | "tax" | "market_trade" | "freight" | "tariff"
  | "fx" | "loan_origination" | "loan_interest" | "loan_repayment" | "deposit_interest"
  | "deposit_haircut" | "deposit_placement" | "deposit_withdrawal" | "transfer" | "tuition" | "capital_spending"
  | "maintenance" | "procurement" | "dividend" | "freight_reserve"
  | "bond_purchase" | "bond_interest" | "bond_redemption" | "lolr_advance" | "lolr_repayment"
  | "social_transfer" | "public_payroll";

export type LedgerEntry =
  | { readonly type: "money"; readonly category: MoneyCategory; readonly payer: Id | null; readonly payee: Id | null;
      readonly qty: number; readonly minor_units?: number; readonly reference: Id | null; readonly currency?: Id;
      readonly payer_liquid_delta: number; readonly payee_liquid_delta: number; readonly base_delta?: number }
  | { readonly type: "flow"; readonly category: "production" | "input" | "consumption" | "shipment" | "receipt" |
      "transfer" | "reserve" | "spoilage" | "salvage" | "service";
      readonly good: Id; readonly from_zone: Id | null; readonly to_zone: Id | null;
      readonly qty: number; readonly reference: Id }
  | { readonly type: "fund"; readonly fund_type: string; readonly node: Id; readonly delta: number; readonly reference: Id }
  | { readonly type: "population"; readonly pop: Id; readonly delta: number; readonly reference: Id }
  | { readonly type: "project"; readonly project: Id; readonly delta: number; readonly reference: Id };

export type Journal = LedgerEntry[];

export function moneyEntry(
  journal: Journal | undefined, category: MoneyCategory, payer: Id | null, payee: Id | null,
  qty: number, reference: Id | null = null, payerDelta = -qty, payeeDelta = qty, currency?: Id, minorUnits?: number,
): void {
  if (qty > 0) journal?.push({ type: "money", category, payer, payee, qty,
    ...(minorUnits !== undefined ? { minor_units: minorUnits } : {}),
    reference, ...(currency ? { currency } : {}),
    payer_liquid_delta: payer === null ? 0 : payerDelta, payee_liquid_delta: payee === null ? 0 : payeeDelta });
}
