import type { Actor, Id, TransportLink } from "./domain.js";
import { cashInCurrency, spendableMoney, spendableMoneyInCurrency, transferCashInCurrency } from "./finance.js";
import type { Journal, MoneyCategory } from "./ledger.js";
import { currencyScale, effectiveUnitTariff, exchange, quantizeMoney } from "./monetary.js";
import type { WorldState } from "./snapshot.js";
import { economicTick, lookup, QUANTITY_EPSILON, requireEntry } from "./state.js";

export interface Payment {
  recipient: Actor;
  category: MoneyCategory;
  currency: Id;
  perUnit: number;
  agreement_id?: Id;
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
  readonly agreement_id?: Id;
  readonly minor_units?: { readonly paid: number; readonly received: number; readonly invoiced: number };
  readonly conversions: readonly { from: Id; to: Id; sold: number; bought: number; versions: readonly Id[] }[];
}

interface Leg {
  payer: Actor;
  payee: Actor;
  amount: number;
  category: MoneyCategory;
  currency: Id;
}
interface Plan {
  legs: Leg[];
  payments: CurrencyPayment[];
  cost: number;
  paidBills: number;
}

const journalChannelUsage = new WeakMap<Journal, Map<string, number>>();

function channelKey(from: Id, to: Id): string {
  return JSON.stringify([from, to]);
}

function recordChannelUsage(journal: Journal | undefined, from: Id, to: Id, sold: number): void {
  if (!journal || sold <= 0) return;
  let usage = journalChannelUsage.get(journal);
  if (!usage) {
    usage = new Map();
    journalChannelUsage.set(journal, usage);
  }
  const key = channelKey(from, to);
  usage.set(key, (usage.get(key) ?? 0) + sold);
}

export function channelRemainingQuota(world: WorldState, from: Id, to: Id, journal?: Journal): number {
  const row = world.monetary?.channels?.find(item => item.from === from && item.to === to);
  if (!row || row.monthly_quota === undefined) return Infinity;
  const month = economicTick(world);
  const opUsed = world.op_log
    .filter(op => op.op_type === "ExchangeCurrency" &&
      op.payload.from_currency === from && op.payload.to_currency === to &&
      Number(op.payload.month) === month)
    .reduce((sum, op) => sum + Number(op.payload.sold ?? 0), 0);
  const journalUsed = journal ? (journalChannelUsage.get(journal)?.get(channelKey(from, to)) ?? 0) : 0;
  return Math.max(0, row.monthly_quota - opUsed - journalUsed);
}

function invoiceWallet(world: WorldState, payer: Actor, currency: Id): Actor | undefined {
  if (world.economy_month === undefined || (payer.invoice_wallets && !payer.invoice_wallets.includes(currency))) return undefined;
  const wallet = payer.foreign_wallets?.[currency];
  return wallet ? lookup(world.actors, wallet) : undefined;
}

export function settlementBudget(world: WorldState, payer: Actor): number {
  let budget = spendableMoney(payer, world);
  for (const [code, qty] of Object.entries(payer.cash_by_currency ?? {})) {
    if (qty > QUANTITY_EPSILON) budget += exchange(world, qty, code, payer.currency!) ?? 0;
  }
  for (const code of Object.keys(payer.foreign_wallets ?? {})) {
    const wallet = invoiceWallet(world, payer, code);
    if (wallet) budget += exchange(world, spendableMoney(wallet, world), code, payer.currency!) ?? 0;
  }
  return budget;
}

export function shippingPayments(
  world: WorldState,
  payer: Actor,
  path: readonly TransportLink[],
  goodId?: Id,
  unitPrice?: number,
  priceCurrency?: Id,
): Payment[] {
  return path.flatMap(link => {
    const fee = (id: Id | null, perUnit: number, category: MoneyCategory): Payment[] => {
      if (!perUnit || payer.id === id) return [];
      const recipient = requireEntry(world.actors, id ?? "", "收费账户");
      return [{ recipient, category, currency: recipient.currency!, perUnit }];
    };
    const tariff = effectiveUnitTariff(world, link, goodId, unitPrice, priceCurrency);
    return [...fee(link.carrier_org_id, link.unit_freight_cost, "freight"), ...fee(link.customs_org_id, tariff, "tariff")];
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
    const directAllowed = line.category !== "fx" && line.category !== "transfer" &&
      line.category !== "property_income" && line.category !== "dividend";
    const directCash = directAllowed && line.currency !== payer.currency ? cashInCurrency(payer, line.currency) : 0;
    const directUsed = directAllowed ? legs.reduce((used, leg) =>
      used + (leg.payer.id === payer.id && leg.currency === line.currency ? leg.amount : 0), 0) : 0;
    const directAvail = Math.max(0, directCash - directUsed);
    const wallet = directAllowed ? invoiceWallet(world, payer, line.currency) : undefined;
    const quantum = round ? 10 ** requireEntry(world.monetary!.currencies, line.currency, "币种").decimals : 1;
    const directPaid = Math.min(bill, round ? Math.floor(directAvail * quantum + QUANTITY_EPSILON) / quantum : directAvail);
    const afterDirect = Math.max(0, bill - directPaid);
    const available = wallet ? Math.max(0, spendableMoney(wallet, world) - legs.reduce((used, leg) =>
      used + (leg.payer.id === wallet.id && leg.currency === line.currency ? leg.amount : 0), 0)) : 0;
    const walletPaid = Math.min(afterDirect, round ? Math.floor(available * quantum + QUANTITY_EPSILON) / quantum : available);
    const portions: { account: Actor; invoice: number; sourceCurrency: Id }[] = [];
    if (directPaid > 0) portions.push({ account: payer, invoice: directPaid, sourceCurrency: line.currency });
    if (wallet && walletPaid > 0) portions.push({ account: wallet, invoice: walletPaid, sourceCurrency: line.currency });
    if (afterDirect - walletPaid > 0) portions.push({ account: payer, invoice: afterDirect - walletPaid, sourceCurrency: payer.currency! });
    for (const { account, invoice, sourceCurrency } of portions) {
      if (invoice <= 0) continue;
      const source = sourceCurrency;
      const destination = line.recipient.currency!;
      const currencyPath = [source, line.currency, destination].filter((code, index, list) => index === 0 || list[index - 1] !== code);
      const conversions: CurrencyPayment["conversions"][number][] = [];
      let actor = account;
      let actorCurr = source;
      let paid = invoice;
      let received = invoice;
      const add = (from: Actor, to: Actor, amount: number, category: MoneyCategory, currency: Id) => {
        if (from.id !== to.id) legs.push({ payer: from, payee: to, amount, category, currency });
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
        add(actor, venue.receive, sold, "fx", from);
        actor = venue.pay;
        actorCurr = to;
        if (i === 0) paid = sold;
        received = bought;
        const rates = world.monetary!.rates;
        conversions.push({ from, to, sold, bought, versions: [rates[from]!.version, rates[to]!.version] });
      }
      add(actor, line.recipient, received, line.category, actorCurr);
      cost += exchange(world, paid, source, payer.currency!) ?? Infinity;
      const minor = (amount: number, currency: Id) => Math.round(amount * 10 ** world.monetary!.currencies[currency]!.decimals);
      facts.push({ recipient_id: line.recipient.id, category: line.category, payer_currency: source, paid,
        recipient_currency: destination, received, invoice_currency: line.currency, invoice_amount: invoice, conversions,
        ...(line.agreement_id ? { agreement_id: line.agreement_id } : {}),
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

function paymentBlock(world: WorldState, plan: Plan, budget: number, payer: Actor, journal?: Journal): PaymentBlock | undefined {
  if (plan.cost > budget + QUANTITY_EPSILON) return "buyer_budget";
  const balances = new Map<string, number>();
  const key = (actor: Actor, currency: Id) => JSON.stringify([actor.id, currency]);
  const balance = (actor: Actor, currency: Id) => balances.get(key(actor, currency)) ?? spendableMoneyInCurrency(actor, currency, world);
  for (const leg of plan.legs) {
    const cash = balance(leg.payer, leg.currency);
    if (leg.amount > cash + QUANTITY_EPSILON) return leg.payer.id === payer.id ? "buyer_budget" : "fx_liquidity";
    balances.set(key(leg.payer, leg.currency), cash - leg.amount);
    balances.set(key(leg.payee, leg.currency), balance(leg.payee, leg.currency) + leg.amount);
  }
  const quotaLeft = new Map<string, number>();
  for (const payment of plan.payments) {
    for (const conv of payment.conversions) {
      const ck = channelKey(conv.from, conv.to);
      const rem = quotaLeft.get(ck) ?? channelRemainingQuota(world, conv.from, conv.to, journal);
      if (conv.sold > rem + QUANTITY_EPSILON) return "fx_liquidity";
      quotaLeft.set(ck, rem - conv.sold);
    }
  }
  return undefined;
}

export function payableQuantity(world: WorldState, payer: Actor, lines: readonly Payment[], maximum: number, budget: number, journal?: Journal):
  { qty: number; payments: CurrencyPayment[]; cost: number; reason?: PaymentBlock } {
  let low = 0;
  let high = maximum;
  let best: Plan | undefined;
  let reason: PaymentBlock | undefined;
  let qty = maximum;
  for (let attempt = 0; attempt < 46; attempt++) {
    const plan = planPayments(world, payer, lines, qty);
    const nominal = planPayments(world, payer, lines, qty, false);
    const blocked = nominal && plan ? paymentBlock(world, nominal, budget, payer, journal) ?? paymentBlock(world, plan, budget, payer, journal) : "missing_quote";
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
  if (!plan || paymentBlock(world, plan, settlementBudget(world, payer), payer, journal)) throw new Error(`清算资金不足 ${reference}`);
  return postPayments(world,plan,journal,reference);
}

/** 按完整票面一次交割。定额承诺不能套用允许缩减数量的现货撮合。 */
export function settleFixedTransfer(world: WorldState, payer: Actor, recipient: Actor, currency: Id, qty: number,
  journal: Journal, reference: Id): CurrencyPayment | PaymentBlock {
  const plan = planPayments(world,payer,[{recipient,category:"transfer",currency,perUnit:qty}],1);
  if (!plan?.paidBills) return "missing_quote";
  const reason = paymentBlock(world,plan,settlementBudget(world,payer),payer,journal);
  return reason ?? postPayments(world,plan,journal,reference).payments[0]!;
}

function postPayments(world: WorldState, plan: Plan, journal: Journal, reference: Id) {
  for (const leg of plan.legs) {
    const paid = transferCashInCurrency(world, leg.payer, leg.payee, leg.currency, leg.amount, leg.category, journal, reference);
    if (leg.amount - paid > QUANTITY_EPSILON) throw new Error(`清算扣款不一致 ${reference}`);
  }
  for (const line of plan.payments) {
    for (const conv of line.conversions) recordChannelUsage(journal, conv.from, conv.to, conv.sold);
    const actor = requireEntry(world.actors, line.recipient_id, "收款人");
    if (line.category === "market_trade" || line.category === "procurement" || line.category === "freight") actor.tick_operating_income += line.received;
    else if (line.category === "tariff") actor.tick_claim_income += line.received;
  }
  return plan;
}

export function executeCurrencyExchange(
  world: WorldState, actor: Actor, fromCurrency: Id, toCurrency: Id, requestedToQty: number,
  journal: Journal, reference: Id,
): { sold: number; bought: number; reserveId?: Id; reason?: string } {
  const money = world.monetary;
  if (!money) return { sold: 0, bought: 0, reason: "missing_monetary" };
  if (!lookup(money.currencies, fromCurrency) || !lookup(money.currencies, toCurrency) || fromCurrency === toCurrency) {
    return { sold: 0, bought: 0, reason: "invalid_currency" };
  }
  const venue = channel(world, fromCurrency, toCurrency);
  const rate = exchange(world, 1, fromCurrency, toCurrency);
  if (!venue || rate === undefined) return { sold: 0, bought: 0, reason: "channel_blocked" };

  const quota = channelRemainingQuota(world, fromCurrency, toCurrency, journal);
  if (quota <= QUANTITY_EPSILON) return { sold: 0, bought: 0, reserveId: venue.pay.id, reason: "quota_exhausted" };

  const availFrom = spendableMoneyInCurrency(actor, fromCurrency, world);
  if (availFrom <= QUANTITY_EPSILON) return { sold: 0, bought: 0, reserveId: venue.pay.id, reason: "insufficient_funds" };

  const availReserve = spendableMoneyInCurrency(venue.pay, toCurrency, world);
  if (availReserve <= QUANTITY_EPSILON) return { sold: 0, bought: 0, reserveId: venue.pay.id, reason: "fx_liquidity" };

  const maxFrom = Math.min(availFrom, quota);
  const maxTo = Math.min(requestedToQty, availReserve, exchange(world, maxFrom, fromCurrency, toCurrency) ?? 0);
  let bought = quantizeMoney(world, toCurrency, maxTo, "floor").qty;
  let sold = quantizeMoney(world, fromCurrency, exchange(world, bought, toCurrency, fromCurrency) ?? 0, "round").qty;
  if (sold > maxFrom + QUANTITY_EPSILON) {
    const scaleTo = currencyScale(world, toCurrency);
    const step = scaleTo ? 1 / scaleTo : QUANTITY_EPSILON;
    let lo = 0;
    let hi = bought;
    for (let i = 0; i < 40 && hi - lo > step * 0.5; i++) {
      const mid = quantizeMoney(world, toCurrency, (lo + hi) / 2, "floor").qty;
      const needed = quantizeMoney(world, fromCurrency, exchange(world, mid, toCurrency, fromCurrency) ?? 0, "round").qty;
      if (needed <= maxFrom + QUANTITY_EPSILON) lo = mid;
      else hi = mid;
    }
    bought = lo;
    sold = quantizeMoney(world, fromCurrency, exchange(world, bought, toCurrency, fromCurrency) ?? 0, "round").qty;
  }
  if (bought <= QUANTITY_EPSILON || sold <= QUANTITY_EPSILON) {
    return { sold: 0, bought: 0, reserveId: venue.pay.id, reason: "insufficient_quantity" };
  }
  const paidFrom = transferCashInCurrency(world, actor, venue.receive, fromCurrency, sold, "fx", journal, reference);
  if (paidFrom <= QUANTITY_EPSILON) {
    return { sold: 0, bought: 0, reserveId: venue.pay.id, reason: "insufficient_funds" };
  }
  const adjustedTo = paidFrom + QUANTITY_EPSILON < sold
    ? quantizeMoney(world, toCurrency, exchange(world, paidFrom, fromCurrency, toCurrency) ?? 0, "floor").qty
    : bought;
  const paidTo = transferCashInCurrency(world, venue.pay, actor, toCurrency, Math.min(adjustedTo, availReserve), "fx", journal, reference);
  return { sold: paidFrom, bought: paidTo, reserveId: venue.pay.id };
}
