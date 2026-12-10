import type { Id } from "./domain.js";
import type { CanonicalWorldSnapshot } from "./snapshot.js";
import { economicTick } from "./state.js";

export interface TradeAgreementTerms {
  readonly countries: readonly [Id, Id];
  readonly corridors: readonly Id[];
  readonly from_month: number;
  readonly through_month: number;
  readonly clearing?: { readonly buyer: Id; readonly seller: Id; readonly currency: Id; readonly goods: readonly Id[] } | undefined;
}

export interface EffectiveTradeAgreement extends TradeAgreementTerms {
  readonly agreement_id: Id;
}

export function activeTradeAgreements(world: Pick<CanonicalWorldSnapshot, "trade_agreements" | "tick" | "economy_month">) {
  const month = economicTick(world);
  return (world.trade_agreements ?? []).filter(row => row.from_month <= month && month <= row.through_month);
}
