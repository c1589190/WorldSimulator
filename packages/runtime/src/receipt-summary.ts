import type { CountryFiscalSnapshot, Id, TurnPreview } from "@worldsim/core";
import type { BriefingPacket, SeatReceiptSummary, TimelineNode, TradeSettlement, VisibilityScope } from "./contracts.js";
import { economyAccess } from "./economy-projection.js";

export function projectReceiptSummary(node: TimelineNode, scope: VisibilityScope, packet: BriefingPacket,
  opening: BriefingPacket | undefined, months: readonly number[], settlements: readonly TradeSettlement[],
  coverage: NonNullable<TurnPreview["budget_coverage"]>): SeatReceiptSummary {
  const world = node.snapshot;
  const access = economyAccess(world, "seat", scope, packet);
  const openingAccounts = new Map((opening?.views.accounts ?? []).map(row => [row.id, row.value as ReceiptAccount]));
  const closingAccounts = new Map((packet.views.accounts ?? []).map(row => [row.id, row.value as ReceiptAccount]));
  const fiscal = ((world.fiscal_reports ?? []) as unknown as readonly CountryFiscalSnapshot[])
    .filter(row => months.includes(row.month));
  const nationalFiscal = fiscal.filter(row => access.fiscal(row.country_id))
    .map(row => ({
      country_id: row.country_id, month: row.month, currency: row.currency, tax: row.tax_total,
      spending: row.spend_total, balance: row.fiscal_balance, shortfall: row.fiscal_shortfall,
      debt: row.sovereign_debt_outstanding, military_pay: row.spend_military, relief_paid: row.spend_social_transfer,
    }));
  const treasuryCash = [...new Set(nationalFiscal.map(row => row.country_id))].flatMap(country => {
    const treasury = world.state_economy?.[country]?.tax_code.treasury_id;
    const end = treasury && closingAccounts.get(treasury);
    if (!treasury || !end) return [];
    return [{ country_id: country, currency: end.currency ?? null,
      opening: openingAccounts.get(treasury)?.cash ?? null, closing: end.cash }];
  });
  const marketRows = fiscal.flatMap(row => Object.entries(row.zone_satisfaction ?? {}).flatMap(([id, zone]) => access.market(id)
      ? [{ market_id: id, month: row.month, unemployment_rate: zone.unemployment_rate }] : []));
  const stocks = new Map<Id, { good_id: Id; opening: number; closing: number }>();
  for (const [id, account] of closingAccounts) {
    const former = openingAccounts.get(id);
    if (!former) continue;
    const goods = new Set([...Object.keys(former.inventory), ...Object.keys(account.inventory)]);
    for (const good of goods) {
      const total = stocks.get(good) ?? { good_id: good, opening: 0, closing: 0 };
      total.opening += former.inventory[good] ?? 0;
      total.closing += account.inventory[good] ?? 0;
      stocks.set(good, total);
    }
  }
  const trade = new Map<string, SeatReceiptSummary["trade"][number]>();
  for (const batch of settlements) {
    // One entry per visible batch and value, in the invoice currency.
    for (const line of batch.payments) {
      if (line.category !== "market_trade") continue;
      const key = JSON.stringify([batch.from_country, batch.to_country, line.invoice_currency]);
      const total = trade.get(key) ?? { from_country: batch.from_country, to_country: batch.to_country,
        currency: line.invoice_currency, invoice_value: 0 };
      total.invoice_value += line.invoice_amount;
      trade.set(key, total);
    }
  }
  return {
    fiscal: nationalFiscal, treasury_cash: treasuryCash, markets: marketRows,
    inventories: [...stocks.values()].filter(row => row.opening !== row.closing),
    trade: [...trade.values()],
    budget_coverage: coverage.filter(row => access.fiscal(row.country_id) && closingAccounts.has(row.treasury_id))
      .map(({ treasury_id: _, ...row }) => row),
  };
}

interface ReceiptAccount {
  cash: number;
  currency?: Id;
  inventory: Readonly<Record<Id, number>>;
}
