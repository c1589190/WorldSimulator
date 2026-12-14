import {
  activeSanctions, canonicalizeJson, owesPayment, treatyPayer, validateTreatyClauses,
  type CanonicalWorldSnapshot, type EffectiveTradeAgreement, type Id, type TradeAgreementTerms, type TreatySignature,
} from "@worldsim/core";
import type { CampaignSettings, TimelineNode } from "./contracts.js";
import { politicalSeats } from "./government-seats.js";
import { readHandover } from "./independent-node.js";
import type { CampaignStore, Row } from "./store.js";
import { RuntimeError } from "./visibility.js";

export interface Party { seat: Id; participant: Id; country: Id }
export interface Approval extends TreatySignature { epoch:number; at:string }

export function agreementEntry(row:Row, month?:number) {
  const terms = JSON.parse(String(row.terms)) as TradeAgreementTerms;
  const parties = JSON.parse(String(row.parties)) as Party[];
  const approvals = JSON.parse(String(row.approvals)) as Approval[];
  return { agreement_id:String(row.agreement_id),branch:String(row.branch),phase_id:String(row.phase_id),
    base_node_hash:String(row.base_hash),parties,terms,approvals,signed_at:row.signed_at as string|null,
    status:row.signed_at === null ? approvals.length === 2 ? "awaiting_gm" : "awaiting_parties" :
      month === undefined || terms.from_month > month ? "scheduled" : terms.through_month < month ? "expired" : "effective" };
}

/** 限当事席查阅的签署事实，省略参与者、会话和系统时间。 */
export function partyEntry(entry:ReturnType<typeof agreementEntry>) {
  const {parties,approvals,signed_at,...header} = entry;
  return {...header,parties:parties.map(({seat,country})=>({seat,country})),
    approvals:approvals.map(({epoch:_epoch,at:_at,...authority})=>authority)};
}

/** 仅承接政府职务及其委托。参与者编号、客户端和墙钟不进入世界节点。 */
export function treatyAuthority(node:TimelineNode, settings:CampaignSettings, seatId:Id, country:Id,
  terms?:TradeAgreementTerms): TreatySignature | undefined {
  const seat = settings.seats.find(s => s.seat_id === seatId);
  const scope = settings.scopes.find(s => s.seat_id === seatId);
  if (!seat || !scope?.allowed_query_views.includes("mandates")) return;
  const world = node.snapshot;
  const tick = world.tick + 1;
  const mandate = seat.mandate_ids.find(id => {
    const m = Object.hasOwn(world.mandates,id) && world.mandates[id];
    return m && m.active && m.action === "ratify_trade_agreement" && m.target_ref === country &&
      seat.actor_ids.includes(m.agent_id) && world.actors[m.agent_id]?.country_id === country &&
      world.actors[m.principal_id]?.country_id === country && m.starts_at_tick <= tick &&
      (m.ends_before_tick === null || tick < m.ends_before_tick);
  });
  if (!mandate) return;
  const holder = politicalSeats(node,settings.identity_policy === "person").find(s => s.seat.seat_id === seatId);
  if (holder && (holder.country !== country || !world.government?.countries[country]?.nodes[holder.office]?.lawful)) return;
  const signature:TreatySignature = {country,seat:seatId,mandate,
    ...(holder && {office:holder.office,appointment:holder.appointment,person:holder.person})};
  if (!terms || !owesPayment(terms,country)) return signature;
  const payment = seat.mandate_ids.find(id => treatyPayer(world,{...signature,payment:id},node.sim_date,tick));
  if (payment) return {...signature,payment};
}

export function sameAuthority(approval:TreatySignature, current:TreatySignature) {
  return approval.country === current.country && approval.mandate === current.mandate &&
    approval.seat === current.seat && approval.office === current.office && approval.person === current.person &&
    approval.appointment === current.appointment && approval.payment === current.payment;
}

function revision(previous:EffectiveTradeAgreement, terms:TradeAgreementTerms, month:number) {
  const fail = () => { throw new RuntimeError("ERR_INVALID_INPUT","改约须保留双方、起始月、保密范围及既存金融条款，未付款须明确新的有效日期"); };
  if (canonicalizeJson(terms.countries) !== canonicalizeJson(previous.countries) ||
      (previous.visibility ?? "secret") !== (terms.visibility ?? "secret") || previous.from_month !== terms.from_month) fail();
  const rows = previous.performance ?? [];
  for (const c of previous.clauses ?? []) {
    const next = terms.clauses?.find(t => t.id === c.id);
    if (next && (next.kind !== c.kind || !!next.secret !== !!c.secret)) fail();
    if (c.kind === "sanction") continue;
    if (!next || next.kind === "sanction" || next.amount !== c.amount || next.payer !== c.payer || next.currency !== c.currency ||
        (c.kind === "loan" && (next.kind !== "loan" || next.interest !== c.interest))) return fail();
    const paid = (kind:Id) => rows.some(p=>p.clause_id === c.id && p.kind === kind && p.status === "paid");
    if (paid(c.kind) ? next.due_month !== c.due_month : next.due_month < month) fail();
    if (c.kind === "loan" && next.kind === "loan" &&
      (paid("repayment") ? next.repay_month !== c.repay_month : next.repay_month < month)) fail();
  }
  if (terms.clauses?.some(c => c.kind !== "sanction" && c.due_month < month &&
      !previous.clauses?.some(p => p.id === c.id))) fail();
}

export function checkAgreement(world:CanonicalWorldSnapshot, terms:TradeAgreementTerms, month:number,
  previous?:EffectiveTradeAgreement) {
  const { countries,clearing,clauses,corridors } = terms;
  if (countries[0] === countries[1] || terms.from_month > terms.through_month || terms.through_month < month ||
      (!terms.replaces && terms.from_month < month) || !corridors.length && (!clauses?.length || clearing) ||
      !corridors.length && terms.visibility === "public" && !clauses?.some(c => !c.secret) ||
      new Set(corridors).size !== corridors.length) throw new RuntimeError("ERR_INVALID_INPUT");
  if (terms.replaces) {
    if (!previous || previous.agreement_id !== terms.replaces) throw new RuntimeError("ERR_SCOPE");
    revision(previous,terms,month);
  }
  try { validateTreatyClauses(world,terms); }
  catch (error) { throw new RuntimeError("ERR_INVALID_INPUT",(error as Error).message); }
  const restricted = clauses?.flatMap(c => c.kind === "sanction" ? c.corridors : []) ?? [];
  for (const corridor of [...corridors,...restricted]) {
    const link = Object.hasOwn(world.transport_links,corridor) ? world.transport_links[corridor] : undefined;
    const from = link && world.market_zones[link.from_zone_id]?.country_id;
    const to = link && world.market_zones[link.to_zone_id]?.country_id;
    if (!from || !to || from === to || !countries.includes(from) || !countries.includes(to)) throw new RuntimeError("ERR_SCOPE");
  }
  if (clearing) {
    const buyer = Object.hasOwn(world.actors,clearing.buyer) ? world.actors[clearing.buyer] : undefined;
    const seller = Object.hasOwn(world.actors,clearing.seller) ? world.actors[clearing.seller] : undefined;
    if (!buyer || !seller || buyer.country_id === seller.country_id || !countries.includes(buyer.country_id) ||
        !countries.includes(seller.country_id) || !Object.hasOwn(world.monetary?.rates ?? {},clearing.currency) ||
        new Set(clearing.goods).size !== clearing.goods.length || clearing.goods.some(id => !Object.hasOwn(world.commodities,id))) {
      throw new RuntimeError("ERR_SCOPE");
    }
  }
}

export function enactedAgreements(store:CampaignStore, head:TimelineNode, branch:Id, includeLast=false):EffectiveTradeAgreement[] {
  const month = head.snapshot.economy_month ?? head.snapshot.tick*3;
  const agreements = new Map((readHandover(store,head)?.agreements ?? head.snapshot.trade_agreements ?? []).map(r=>[r.agreement_id,r]));
  for (const row of store.rows(`SELECT t.*,e.node_hash AS enacted FROM trade_agreements t
    LEFT JOIN trade_enactments e USING(agreement_id) WHERE t.branch=? AND t.signed_at IS NOT NULL ORDER BY t.rowid`,branch)) {
    if (agreements.has(String(row.agreement_id)) || !store.hasAncestor(head.node_hash,String(row.enacted ?? row.base_hash))) continue;
    const {agreement_id,terms,approvals} = agreementEntry(row);
    // 旧记录没有登记签署职务，不能推断签约人或取得新增付款权。
    const signatures = approvals.flatMap(({epoch:_epoch,at:_at,...s}) => s.seat ? [s] : []);
    const previous = terms.replaces && agreements.get(terms.replaces);
    const performance = previous && previous.performance?.map(p=>p.status === "breach" ? {...p,status:"rescheduled" as const} : p);
    agreements.set(agreement_id,{agreement_id,...terms,...(signatures.length && {signatures}),...(performance && {performance})});
  }
  const all = [...agreements.values()];
  const superseded = new Set(all.map(row=>row.replaces));
  return all.filter(row => !superseded.has(row.agreement_id) && (row.through_month > month ||
    includeLast && row.through_month === month || row.performance?.some(p=>p.status === "breach")))
    .sort((a,b)=>a.agreement_id.localeCompare(b.agreement_id));
}

/** 对外从公开条款重新计算实绩与限制，不返回隐藏条数、理由、签署凭据或会话。 */
export function treatyView(row:EffectiveTradeAgreement, month:number, privileged:boolean) {
  const {agreement_id,signatures,performance,clauses,...header} = row;
  if (!privileged && header.visibility !== "public") return;
  const visible = clauses?.filter(c=>privileged || !c.secret) ?? [];
  const ids = new Set(visible.map(c=>c.id));
  const terms:TradeAgreementTerms = {...header,...(visible.length && {clauses:visible})};
  const facts = (performance ?? []).filter(p=>ids.has(p.clause_id));
  // 过期后续存的唯一原因可能是未公开的欠款，不能借列表有无披露违约。
  if (!privileged && header.through_month + 1 < month && !facts.some(p => p.status === "breach")) return;
  const sanctions = activeSanctions({...terms,agreement_id,performance:facts},month).map(c=>c.id);
  return { agreement_id,terms,sanctions,month,
    status:header.from_month > month ? "scheduled" : header.through_month < month ? "expired" : "effective",
    ...(privileged && signatures && {signatures}),
    performance:privileged ? facts : facts.map(({clause_id,kind,month,currency,due,paid,status})=>({clause_id,kind,month,currency,due,paid,status})) };
}
