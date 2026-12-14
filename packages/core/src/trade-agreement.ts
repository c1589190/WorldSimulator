import type { Id } from "./domain.js";
import type { CanonicalWorldSnapshot } from "./snapshot.js";
import { economicTick } from "./state.js";

interface Clause {
  readonly id: Id;
  readonly text: string;
  readonly secret?: boolean | undefined;
}
interface PaymentClause extends Clause {
  readonly payer: Id;
  readonly currency: Id;
  readonly amount: number;
  readonly due_month: number;
}

export type AgreementClause =
  | PaymentClause & { readonly kind: "aid" }
  | PaymentClause & { readonly kind: "loan"; readonly repay_month: number; readonly interest: number }
  | Clause & { readonly kind: "sanction"; readonly from_month: number; readonly corridors: readonly Id[];
    readonly if_breach?: Id | undefined };

export interface TradeAgreementTerms {
  readonly countries: readonly [Id, Id];
  readonly corridors: readonly Id[];
  readonly from_month: number;
  readonly through_month: number;
  readonly clearing?: { readonly buyer: Id; readonly seller: Id; readonly currency: Id; readonly goods: readonly Id[] } | undefined;
  /** 未注明的旧约沿用仅签约方可见。 */
  readonly visibility?: "public" | "secret" | undefined;
  readonly clauses?: readonly AgreementClause[] | undefined;
  readonly replaces?: Id | undefined;
}

/** 签署时世界内的职务和委托。会话、操作者与往来私信均不随节点携带。 */
export interface TreatySignature {
  readonly country: Id;
  readonly seat: Id;
  readonly mandate: Id;
  readonly office?: Id;
  readonly appointment?: Id;
  readonly person?: Id;
  readonly payment?: Id;
}

export interface TreatyPayment {
  readonly clause_id: Id;
  readonly kind: "aid" | "loan" | "repayment";
  readonly month: number;
  readonly currency: Id;
  readonly due: number;
  readonly paid: number;
  readonly payer: Id;
  readonly recipient: Id;
  readonly status: "paid" | "breach" | "rescheduled";
  readonly reason?: "authority" | "funds" | "clearing";
  readonly appointment?: Id;
  readonly mandate?: Id;
  readonly debit?: number;
  readonly debit_currency?: Id;
  readonly credit?: number;
  readonly credit_currency?: Id;
}

export interface EffectiveTradeAgreement extends TradeAgreementTerms {
  readonly agreement_id: Id;
  readonly signatures?: readonly TreatySignature[];
  readonly performance?: readonly TreatyPayment[];
}

export function activeTradeAgreements(world: Pick<CanonicalWorldSnapshot, "trade_agreements" | "tick" | "economy_month">) {
  const month = economicTick(world);
  return (world.trade_agreements ?? []).filter(row => row.from_month <= month && month <= row.through_month);
}

export function activeSanctions(row: EffectiveTradeAgreement, month: number) {
  if (month < row.from_month || month > row.through_month) return [];
  return (row.clauses ?? []).flatMap(c => c.kind === "sanction" && c.from_month <= month &&
    (!c.if_breach || row.performance?.some(p => p.clause_id === c.if_breach && p.status === "breach")) ? [c] : []);
}
