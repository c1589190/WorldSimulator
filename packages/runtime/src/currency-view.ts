import type { CanonicalWorldSnapshot, Id, LogisticsResult } from "@worldsim/core";
import type { TradeSettlement, WorkbenchCurrency } from "./contracts.js";

export function currenciesAt(world: CanonicalWorldSnapshot): WorkbenchCurrency | undefined {
  const money = world.monetary;
  return money && { reference: money.reference_currency, rates: money.rates, currencies: money.currencies,
    ...(money.reporting_currency && { reporting_currency: money.reporting_currency }) };
}

export function settlementsAt(world: CanonicalWorldSnapshot, logistics?: LogisticsResult,
  actorIds?: ReadonlySet<Id>, includeWaterborne = true): TradeSettlement[] {
  const dispatches = new Map(logistics?.dispatches.map(batch => [batch.batch_id, batch]));
  const published = new Set(world.trade_agreements?.filter(row=>row.visibility === "public").map(row=>row.agreement_id));
  return (logistics?.settlements ?? []).flatMap(settlement => {
    const batch = dispatches.get(settlement.batch_id);
    if (!batch || (!includeWaterborne && batch.journey?.legs.some(leg => leg.voyage_id))) return [];
    const payer = world.actors[batch.payer_id];
    const seller = world.actors[batch.shipper_id];
    if (!payer || !seller) return [];
    const permitted = actorIds && !actorIds.has(payer.id)
      ? settlement.payments.filter(line => actorIds.has(line.recipient_id)) : settlement.payments;
    const payments = actorIds || !includeWaterborne ? permitted.map(({agreement_id,...line}) =>
      agreement_id && published.has(agreement_id) ? {...line,agreement_id} : line) : permitted;
    return payments.length ? [{ batch_id: batch.batch_id, good_id: batch.good_id, qty: batch.qty,
      from_country: seller.country_id, to_country: payer.country_id, payments }] : [];
  });
}
