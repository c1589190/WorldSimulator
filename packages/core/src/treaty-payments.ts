import { isEffective } from "./authority.js";
import type { Id } from "./domain.js";
import { activeAppointment } from "./government-rules.js";
import type { Journal } from "./ledger.js";
import { quantizeMoney } from "./monetary.js";
import { settleFixedTransfer } from "./settlement.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { lookup } from "./state.js";
import type { AgreementClause, EffectiveTradeAgreement, TradeAgreementTerms, TreatyPayment, TreatySignature } from "./trade-agreement.js";

type Finance = Exclude<AgreementClause,{ kind:"sanction" }>;

function treasury(world: CanonicalWorldSnapshot, country: Id) {
  const id = lookup(world.state_economy ?? {},country)?.tax_code.treasury_id;
  const actor = id && lookup(world.actors,id);
  return actor && actor.country_id === country && actor.actor_type === "organization" && actor.org_kind === "state" ? actor : undefined;
}

export function owesPayment(terms: TradeAgreementTerms, country: Id) {
  return terms.clauses?.some(c => c.kind === "loan" || c.kind === "aid" && c.payer === country) ?? false;
}

/** 复核本期实际经办资格。签署人离任后，接任者须仍有单独的国库委托。 */
export function treatyPayer(world: CanonicalWorldSnapshot, signature: TreatySignature, date: string, tick: number) {
  const government = lookup(world.government?.countries ?? {},signature.country);
  const office = government && signature.office && lookup(government.nodes,signature.office);
  const grant = signature.payment && lookup(world.mandates,signature.payment);
  const payer = treasury(world,signature.country);
  if (!government || !office || !office.lawful || !office.operational || office.retired || !office.access ||
      !payer || !grant || !isEffective(grant,tick) || grant.action !== "treaty_payment" ||
      grant.principal_id !== payer.id || grant.agent_id !== payer.id || grant.target_ref !== payer.id ||
      !office.access.mandate_ids.includes(grant.id) || !office.access.actor_ids.includes(payer.id)) return;
  const source = lookup(government.mandate_sources,grant.id);
  if (source?.office && source.office !== office.id) return;
  const term = activeAppointment(government,office.id,date);
  const rep = office.access.representation;
  if (!term?.person || term.kind === "vacant" || term.kind === "acting" && !term.powers?.includes("execute") ||
      (rep && (rep.appointment !== term.id || rep.subject !== payer.id || rep.kind === "political" ||
        rep.from > date || rep.until && rep.until <= date))) return;
  return { payer:payer.id, mandate:grant.id, appointment:term.id };
}

function repayment(world: CanonicalWorldSnapshot, clause: Finance) {
  return quantizeMoney(world,clause.currency,clause.amount + (clause.kind === "loan" ? clause.interest : 0)).qty;
}

/** 开局、重放和新签协议使用同样的金额精度与双边约束。 */
export function validateTreatyClauses(world: CanonicalWorldSnapshot, terms: TradeAgreementTerms) {
  if (!terms.clauses?.length) return;
  const ids = new Set<Id>();
  const bilateral = (id:Id) => {
    const link = lookup(world.transport_links,id);
    const a = link && lookup(world.market_zones,link.from_zone_id)?.country_id;
    const b = link && lookup(world.market_zones,link.to_zone_id)?.country_id;
    return !!a && !!b && a !== b && terms.countries.includes(a) && terms.countries.includes(b);
  };
  const month = (value: number) => Number.isSafeInteger(value) && value >= terms.from_month && value <= terms.through_month;
  if (world.economy_month === undefined || terms.countries[0] === terms.countries[1] ||
    !Number.isSafeInteger(terms.from_month) || terms.from_month < 1 || !month(terms.through_month)) throw new Error("条约期界或国家无效");
  if (!terms.corridors.every(bilateral)) throw new Error("条约通行线路不在两国间");
  for (const c of terms.clauses) {
    if (!c.id || ids.has(c.id) || !c.text?.trim()) throw new Error("条款编号重复或正文为空");
    ids.add(c.id);
    if (c.kind === "sanction") {
      const trigger = c.if_breach && terms.clauses.find(t => t.id === c.if_breach);
      if (!month(c.from_month) || !c.corridors.length || !c.corridors.every(bilateral) ||
          new Set(c.corridors).size !== c.corridors.length ||
          (c.if_breach && (!trigger || trigger.kind === "sanction" || (trigger.secret && !c.secret)))) {
        throw new Error("通道制裁或违约条件无效");
      }
      continue;
    }
    const exact = (v:number) => {
      const q = quantizeMoney(world,c.currency,v);
      return q.minor_units !== undefined && v === q.qty;
    };
    if (!terms.countries.includes(c.payer) || !terms.countries.every(country => treasury(world,country)) ||
        treasury(world,c.payer)?.currency !== c.currency || !month(c.due_month) || c.amount <= 0 || !exact(c.amount) ||
        (c.kind === "loan" && (!month(c.repay_month) || c.repay_month <= c.due_month || c.interest < 0 ||
          !exact(c.interest) || !exact(repayment(world,c)))) || !["loan","aid"].includes(c.kind)) {
      throw new Error("条约付款方、币种、金额或期界无效");
    }
  }
}

export function auditTreaties(world: CanonicalWorldSnapshot) {
  const ids = new Set<Id>();
  for (const row of world.trade_agreements ?? []) {
    if (!row.agreement_id || ids.has(row.agreement_id)) throw new Error("协议编号重复");
    ids.add(row.agreement_id);
    validateTreatyClauses(world,row);
    const month = world.economy_month ?? 0;
    if (row.clauses?.length && (row.signatures?.length !== 2 || !row.countries.every(country =>
      row.signatures!.some(s => s.country === country && s.seat && s.mandate &&
        (!owesPayment(row,country) || (s.payment && s.office && s.appointment && s.person)))))) {
      throw new Error("条约缺少签署或支付权源");
    }
    const seen = new Set<string>();
    const history = row.performance ?? [];
    for (const payment of history) {
      const key = JSON.stringify([payment.clause_id,payment.kind]);
      const c = row.clauses?.find(c => c.id === payment.clause_id);
      const repay = payment.kind === "repayment";
      if (!c || c.kind === "sanction" || seen.has(key) || payment.month > (world.economy_month ?? 0) ||
          !Number.isSafeInteger(payment.month) || payment.month < 1 ||
          (repay ? c.kind !== "loan" || !history.some(p => p.clause_id === c.id && p.kind === "loan" &&
            p.status === "paid" && p.month < payment.month) : payment.kind !== c.kind) ||
          c.currency !== payment.currency || payment.due !== (repay ? repayment(world,c) : c.amount) ||
          !["paid","breach","rescheduled"].includes(payment.status) || payment.paid !== (payment.status === "paid" ? payment.due : 0)) {
        throw new Error("条约付款实绩与义务不符");
      }
      const deadline = repay && c.kind === "loan" ? c.repay_month : c.due_month;
      const payer = treasury(world,c.payer)!;
      const other = treasury(world,row.countries.find(id => id !== c.payer)!)!;
      if ((payment.status === "rescheduled" ? payment.month >= deadline || deadline <= month : payment.month !== deadline) ||
          payment.payer !== (repay ? other : payer).id || payment.recipient !== (repay ? payer : other).id ||
          (payment.status === "paid"
            ? payment.reason !== undefined || !payment.appointment || !payment.mandate ||
              !(payment.credit! > 0 && payment.debit! > 0) || payment.debit_currency !== (repay ? other : payer).currency ||
              payment.credit_currency !== (repay ? payer : other).currency
            : !payment.reason || !["authority","funds","clearing"].includes(payment.reason) ||
              payment.credit !== undefined || payment.debit !== undefined)) throw new Error("条约实绩的经办账户、期界或实付不符");
      seen.add(key);
    }
    for (const c of row.clauses ?? []) {
      if (c.kind === "sanction") continue;
      const paid = history.find(p => p.clause_id === c.id && p.kind === c.kind);
      if ((c.due_month <= month && !paid) || (c.kind === "loan" && paid?.status === "paid" && c.repay_month <= month &&
          !history.some(p => p.clause_id === c.id && p.kind === "repayment"))) throw new Error("条约缺少到期实绩");
    }
  }
}

function pay(world: WorldState, row: EffectiveTradeAgreement, c: Finance, repay: boolean, date: string, journal: Journal): TreatyPayment {
  const other = row.countries.find(country => country !== c.payer)!;
  const country = repay ? other : c.payer;
  const payer = world.actors[treasury(world,country)!.id]!;
  const recipient = world.actors[treasury(world,repay ? c.payer : other)!.id]!;
  const signature = row.signatures?.find(s => s.country === country);
  const authority = signature && treatyPayer(world,signature,date,world.tick);
  const due = repay ? repayment(world,c) : c.amount;
  const record = { clause_id:c.id,kind:repay ? "repayment" as const : c.kind, month:world.economy_month!,
    currency:c.currency, due, payer:payer.id,recipient:recipient.id, ...authority };
  if (!authority) return { ...record, status:"breach", paid:0,reason:"authority" };
  const ref = JSON.stringify([row.agreement_id,c.id,record.kind,record.month]);
  const posted = settleFixedTransfer(world,payer,recipient,c.currency,due,journal,ref);
  if (typeof posted === "string") return { ...record,status:"breach",paid:0,reason:posted === "buyer_budget" ? "funds" : "clearing" };
  return { ...record,status:"paid",paid:posted.invoice_amount,debit:posted.paid,debit_currency:posted.payer_currency,
    credit:posted.received,credit_currency:posted.recipient_currency };
}

/** 已失败的定额款须经重新签署改期。只在实际放款后才产生还本付息义务。 */
export function settleTreaties(world: WorldState, journal: Journal, date: string) {
  const month = world.economy_month!;
  if (!world.trade_agreements?.length) return;
  world.trade_agreements = world.trade_agreements.map(row => {
    if (!row.clauses?.length || row.from_month > month || row.through_month < month) return row;
    let history = [...row.performance ?? []];
    for (const c of row.clauses) {
      if (c.kind === "sanction") continue;
      const repay = c.kind === "loan" && c.repay_month === month;
      if (!repay && c.due_month !== month) continue;
      if (repay && !history.some(p => p.clause_id === c.id && p.kind === "loan" && p.status === "paid")) continue;
      const previous = history.find(p => p.clause_id === c.id && p.kind === (repay ? "repayment" : c.kind));
      if (previous && previous.status !== "rescheduled") continue;
      history = history.filter(p => p !== previous);
      history.push(pay(world,row,c,repay,date,journal));
    }
    return history.length ? { ...row,performance:history } : row;
  });
}
