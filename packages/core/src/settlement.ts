import type { Actor, Id, TransportLink } from "./domain.js";
import { spendableMoney, transferMoney } from "./finance.js";
import type { Journal, MoneyCategory } from "./ledger.js";
import { exchange } from "./monetary.js";
import type { WorldState } from "./snapshot.js";
import { lookup, QUANTITY_EPSILON, requireEntry } from "./state.js";

export interface Payment {
  recipient: Actor;
  category: MoneyCategory;
  currency: Id;
  perUnit: number;
}

export interface CurrencyPayment {
  readonly recipient_id: Id;
  readonly category: MoneyCategory;
  readonly payer_currency: Id;
  readonly paid: number;
  readonly recipient_currency: Id;
  readonly received: number;
  readonly invoice_currency: Id;
  readonly invoice_amount: number;
  readonly minor_units?: { readonly paid: number; readonly received: number; readonly invoiced: number };
  readonly conversions: readonly { from: Id; to: Id; sold: number; bought: number; versions: readonly Id[] }[];
}

interface Leg {
  payer: Actor;
  payee: Actor;
  amount: number;
  category: MoneyCategory;
}
interface Plan {
  legs: Leg[];
  payments: CurrencyPayment[];
  cost: number;
  paidBills: number;
}

function invoiceWallet(world: WorldState, payer: Actor, currency: Id): Actor | undefined {
  if (world.economy_month === undefined || (payer.invoice_wallets && !payer.invoice_wallets.includes(currency))) return undefined;
  const wallet = payer.foreign_wallets?.[currency];
  return wallet ? lookup(world.actors, wallet) : undefined;
}

export function settlementBudget(world: WorldState, payer: Actor): number {
  let budget = spendableMoney(payer, world);
  for (const code of Object.keys(payer.foreign_wallets ?? {})) {
    const wallet = invoiceWallet(world, payer, code);
    if (wallet) budget += exchange(world, spendableMoney(wallet, world), code, payer.currency!) ?? 0;
  }
  return budget;
}

export function shippingPayments(world: WorldState, payer: Actor, path: readonly TransportLink[]): Payment[] {
  return path.flatMap(link => {
    const fee = (id: Id | null, perUnit: number, category: MoneyCategory): Payment[] => {
      if (!perUnit || payer.id === id) return [];
      const recipient = requireEntry(world.actors, id ?? "", "收费账户");
      return [{ recipient, category, currency: recipient.currency!, perUnit }];
    };
    return [...fee(link.carrier_org_id, link.unit_freight_cost, "freight"), ...fee(link.customs_org_id, link.unit_tariff, "tariff")];
  });
}

function channel(world: WorldState, from: Id, to: Id) {
  const money = world.monetary!;
  const directed = money.channels?.find(row => row.from === from && row.to === to);
  const receive = money.channels ? directed?.receive_account : lookup(money.reserves, from);
  const pay = money.channels ? directed?.pay_account : lookup(money.reserves, to);
  return receive && pay ? { receive: requireEntry(world.actors, receive, "清算收款"), pay: requireEntry(world.actors, pay, "清算付款") } : undefined;
}

function rounded(world: WorldState, value: number, currency: Id): number | undefined {
  const scale = 10 ** requireEntry(world.monetary!.currencies, currency, "币种").decimals;
  const units = Math.round(value * scale);
  return Number.isSafeInteger(units) ? units / scale : undefined;
}

function planPayments(world: WorldState, payer: Actor, payments: readonly Payment[], qty: number, round = true): Plan | undefined {
  const denominate = (value: number, currency: Id) => round ? rounded(world, value, currency) : value;
  const legs: Leg[] = [];
  const facts: CurrencyPayment[] = [];
  let cost = 0;
  let paidBills = 0;
  for (const line of payments) {
    const bill = denominate(qty * line.perUnit, line.currency);
    if (bill === undefined) return undefined;
    if (bill === 0) continue;
    paidBills++;
    const wallet = line.category === "fx" || line.category === "transfer" || line.category === "property_income" || line.category === "dividend"
      ? undefined : invoiceWallet(world, payer, line.currency);
    const quantum = round ? 10 ** requireEntry(world.monetary!.currencies, line.currency, "币种").decimals : 1;
    const available = wallet ? Math.max(0, spendableMoney(wallet, world) - legs.reduce((used, leg) =>
      used + (leg.payer.id === wallet.id ? leg.amount : 0), 0)) : 0;
    const walletPaid = Math.min(bill, round ? Math.floor(available * quantum + QUANTITY_EPSILON) / quantum : available);
    const portions = wallet && walletPaid > 0 ? [{ account: wallet, invoice: walletPaid }, { account: payer, invoice: bill - walletPaid }]
      : [{ account: payer, invoice: bill }];
    for (const { account, invoice } of portions) {
      if (invoice <= 0) continue;
      const source = account.currency!;
      const destination = line.recipient.currency!;
      const currencyPath = [source, line.currency, destination].filter((code, index, list) => index === 0 || list[index - 1] !== code);
      const conversions: CurrencyPayment["conversions"][number][] = [];
      let actor = account;
      let paid = invoice;
      let received = invoice;
      const add = (from: Actor, to: Actor, amount: number, category: MoneyCategory) => {
        if (from.id !== to.id) legs.push({ payer: from, payee: to, amount, category });
      };
      for (const [i, from] of currencyPath.slice(0, -1).entries()) {
        const to = currencyPath[i + 1]!;
        const venue = channel(world, from, to);
        const fromAmount = exchange(world, invoice, line.currency, from);
        const toAmount = exchange(world, invoice, line.currency, to);
        if (!venue || exchange(world, 1, from, to) === undefined || fromAmount === undefined || toAmount === undefined) return undefined;
        const sold = denominate(fromAmount, from);
        const bought = denominate(toAmount, to);
        if (sold === undefined || bought === undefined || sold <= 0 || bought <= 0) return undefined;
        add(actor, venue.receive, sold, "fx");
        actor = venue.pay;
        if (i === 0) paid = sold;
        received = bought;
        const rates = world.monetary!.rates;
        conversions.push({ from, to, sold, bought, versions: [rates[from]!.version, rates[to]!.version] });
      }
      add(actor, line.recipient, received, line.category);
      cost += exchange(world, paid, source, payer.currency!) ?? Infinity;
      const minor = (amount: number, currency: Id) => Math.round(amount * 10 ** world.monetary!.currencies[currency]!.decimals);
      facts.push({ recipient_id: line.recipient.id, category: line.category, payer_currency: source, paid,
        recipient_currency: destination, received, invoice_currency: line.currency, invoice_amount: invoice, conversions,
        ...(world.economy_month !== undefined && round && { minor_units: {
          paid: minor(paid, source), received: minor(received, destination), invoiced: minor(invoice, line.currency),
        } }),
      });
    }
  }
  return { legs, payments: facts, cost, paidBills };
}

/** Lay out all legs chronologically in memory. The same liquidity cannot be promised twice. */
type PaymentBlock = "fx_liquidity" | "buyer_budget" | "missing_quote";

function paymentBlock(world: WorldState, plan: Plan, budget: number, payer: Actor): PaymentBlock | undefined {
  if (plan.cost > budget + QUANTITY_EPSILON) return "buyer_budget";
  const balances = new Map<Id, number>();
  const balance = (actor: Actor) => balances.get(actor.id) ?? spendableMoney(actor, world);
  for (const leg of plan.legs) {
    const cash = balance(leg.payer);
    if (leg.amount > cash + QUANTITY_EPSILON) return leg.payer.id === payer.id ? "buyer_budget" : "fx_liquidity";
    balances.set(leg.payer.id, cash - leg.amount);
    balances.set(leg.payee.id, balance(leg.payee) + leg.amount);
  }
  return undefined;
}

export function payableQuantity(world: WorldState, payer: Actor, lines: readonly Payment[], maximum: number, budget: number):
  { qty: number; payments: CurrencyPayment[]; cost: number; reason?: PaymentBlock } {
  let low = 0;
  let high = maximum;
  let best: Plan | undefined;
  let reason: PaymentBlock | undefined;
  let qty = maximum;
  for (let attempt = 0; attempt < 46; attempt++) {
    const plan = planPayments(world, payer, lines, qty);
    const nominal = planPayments(world, payer, lines, qty, false);
    const blocked = nominal && plan ? paymentBlock(world, nominal, budget, payer) ?? paymentBlock(world, plan, budget, payer) : "missing_quote";
    if (attempt === 0) reason = blocked;
    if (plan && !blocked) {
      low = qty;
      best = plan;
      if (qty === maximum) break;
    } else high = qty;
    if (high - low < QUANTITY_EPSILON) break;
    qty = (low + high) / 2;
  }
  // A positive-priced consignment cannot be released entirely below currency precision.
  if (!best || best.paidBills < lines.length) return { qty: 0, payments: [], cost: 0, reason: reason ?? "buyer_budget" };
  return { qty: low, payments: best.payments, cost: best.cost };
}


export function shippingReserveDemand(world: WorldState, payer: Actor, link: TransportLink): ReadonlyMap<Id, number> | undefined {
  const plan = planPayments(world, payer, shippingPayments(world, payer, [link]), 1, false);
  if (!plan) return undefined;
  const usage = new Map<Id, number>();
  for (const leg of plan.legs) {
    if (leg.payer.id !== payer.id) usage.set(leg.payer.id, (usage.get(leg.payer.id) ?? 0) + leg.amount);
  }
  return usage;
}

export function settlePayments(world: WorldState, payer: Actor, lines: readonly Payment[], qty: number,
  journal: Journal, reference: Id): { payments: CurrencyPayment[]; cost: number } {
  const plan = planPayments(world, payer, lines, qty);
  if (!plan || paymentBlock(world, plan, settlementBudget(world, payer), payer)) throw new Error(`清算资金不足 ${reference}`);
  for (const leg of plan.legs) {
    const paid = transferMoney(world, leg.payer, leg.payee, leg.amount, leg.category, journal, reference);
    if (leg.amount - paid > QUANTITY_EPSILON) throw new Error(`清算扣款不一致 ${reference}`);
  }
  for (const line of plan.payments) {
    const actor = requireEntry(world.actors, line.recipient_id, "收款人");
    if (line.category === "market_trade" || line.category === "procurement" || line.category === "freight") actor.tick_operating_income += line.received;
    else if (line.category === "tariff") actor.tick_claim_income += line.received;
  }
  return plan;
}
