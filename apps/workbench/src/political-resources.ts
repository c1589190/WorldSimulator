import type { CanonicalWorldSnapshot } from "@worldsim/core";
import type { CampaignRuntime } from "@worldsim/runtime";
import { disclosure, element, grid } from "./political-forms.js";

type HostView = Exclude<ReturnType<CampaignRuntime["queryPolitics"]>, { audience: "seat" }>;
type Support = NonNullable<CanonicalWorldSnapshot["support"]>;
const origins = { opening:"GM 估计", decision:"主体决定", custodian:"代管决定" };
const stances = { support:"支持", decline:"拒绝", oppose:"反对", neutral:"中立", withdraw:"撤回" };
const channels = { hours:"工时", volunteer:"志愿服务", print:"印刷" };
const reasons: Record<string,string> = { failed:"未送达", unverified:"未核实", capacity_shortfall:"超出可核实上限",
  unique_unknown:"去重人数未知", overlap_unknown:"跨批重叠未知", verified:"已核实" };
const actions: Record<string,string> = { record_support:"登记立场", political_commitment:"出资", record_outreach:"活动登记" };
const number = (value:number) => value.toLocaleString("zh-CN",{ maximumFractionDigits:6 });
const text = (...parts:(string | undefined)[]) => parts.filter(Boolean).join(" · ");

export function positionGrid(positions: Support["positions"], label = (id:string)=>id, current?:Set<string>) {
  return grid(["议题与主体","支持对象","来源与立场","资源意愿","答复原立场","依据"],positions.map(row=>[
    text(row.issue,label(row.subject)),label(row.beneficiary),
    text(origins[row.origin],stances[row.stance],current && !current.has(row.id) ? "已失效" : undefined),
    row.origin==="opening" ? "待主体决定" : row.contribute===undefined ? "未声明" : row.contribute ? "愿意投入" : "拒绝投入",
    row.responds_to ?? "—",disclosure(row.id,
      element("p",text(row.mandate && "委托 "+row.mandate,row.seat && "席位 "+row.seat,row.ruling && "裁定 "+row.ruling)),
      element("p",text("第 "+row.month+" 月登记","第 "+row.review_month+" 月复查","第 "+row.until_month+" 月起失效",
        row.strength && row.origin==="opening" ? "估计强度 "+row.strength+"/5" : undefined)),
      element("p",row.evidence)),
  ]));
}

/** 只接收 query_politics 的主持投影。历史节点按当时的账户、凭据和冻结响应展示。 */
export function politicalResources(view:HostView,country:string) {
  if (view.audience!=="host" || !view.support || !view.support_accounts) return;
  const support = view.support;
  const state: CanonicalWorldSnapshot["politics"] | null = view.politics;
  const accounts = view.support_accounts.filter(a=>!country || a.country===country);
  if (!accounts.length) return;
  const local = new Map(accounts.map(a=>[a.subject,a]));
  const label = (id:string) => local.get(id)?.name ?? state?.actors[id]?.name ?? state?.caucuses[id]?.name ??
    view.member_names[country]?.[id] ?? id;
  const positions = support.positions.filter(row=>local.has(row.subject));
  const commitments = (support.commitments ?? []).filter(row=>local.has(row.payer));
  const shortages = (view.support_shortfalls ?? []).filter(row=>local.has(row.subject));
  const outreach = (support.outreach ?? []).filter(row=>local.has(row.subject));
  const resources = (support.resources ?? []).filter(row=>row.subjects.some(id=>local.has(id)));
  const panel = disclosure("政治支持与履约 · "+positions.length+" 项立场 · "+commitments.length+" 项承诺 · "+outreach.length+" 批活动");
  panel.classList.add("political-resources");
  if (positions.length) panel.append(positionGrid(positions,label,new Set(accounts.flatMap(a=>a.current))));
  panel.append(disclosure("账户与委托",element("p","可用余额已扣除占款。新增承诺还须保护消费预算和到期债务，并按生效日期核对委托。"),
    grid(["主体","可用余额","委托编号与范围"],accounts.map(a=>[
      text(a.name,a.subject),text(number(a.spendable),a.currency),a.mandates.length ? disclosure(a.mandates.length+" 项",
        ...a.mandates.map(m=>element("p",text(actions[m.action],m.id,"受托 "+m.agent_id,
          m.active ? "从第 "+m.starts_at_tick+" 期起" : "已撤销",
          m.ends_before_tick===null ? undefined : "第 "+m.ends_before_tick+" 期前有效",
          m.commitment_terms && text(m.commitment_terms.issue,"受款 "+m.commitment_terms.recipient,"上限 "+m.params.maximum+" "+m.commitment_terms.currency))))) : "无",
    ]))));
  if (resources.length) panel.append(disclosure("待用工时和渠道",grid(["月份","资源","适用主体","容量","来源"],resources.map(row=>[
    String(row.month),text(channels[row.kind],row.id),row.subjects.map(label).join("、"),number(row.capacity),row.source,
  ]))));
  if (commitments.length) panel.append(element("h4","承诺与实付"),grid(["主体与承诺","币种","申请","批准","预留","实付","释放","余款"],
    commitments.map(c=>[disclosure(text(label(c.payer),c.id),element("p",text(c.issue,"原立场 "+c.position,"委托 "+c.mandate,
      "受款 "+label(c.recipient),c.purpose,"第 "+c.until_month+" 月到期"))),c.currency,
      ...[c.requested,c.approved,c.reserved,c.paid,c.released,c.remaining].map(number)])));
  if (shortages.length) panel.append(element("h4","本期出资缺口"),grid(["主体与办理号","动作","币种","批准","实际","原因"],
    shortages.map(s=>[text(label(s.subject),s.command),s.operation==="ReserveCommitment" ? "预留" : "付款",s.currency,
      number(s.approved),number(s.applied),s.reason==="restricted_source" ? "原资金受限" : "可处分资金不足"])));
  if (outreach.length) panel.append(element("h4","活动与送达"),grid(["主体与送达凭据","申报工时","实做工时","核实人次","批内去重","核验结果"],
    outreach.map(o=>[disclosure(text(label(o.subject),o.delivery_record),
      element("p",text(o.issue,o.position && "原立场 "+o.position,"工时 "+o.work_record,o.payment_request && "实付 "+o.payment_request,
        o.service_record && "服务 "+o.service_record,o.evidence))),
      ...[o.hours,o.applied_hours,o.verified_contacts,o.verified_unique].map(number),reasons[o.reason] ?? o.reason])));
  for (const e of Object.values(state?.elections ?? {})) {
    if (!("frozen_reach" in e) || !e.frozen_reach) continue;
    const inputs = e.frozen_reach.inputs.filter(i=>i.deliveries.some(id=>outreach.some(o=>o.delivery_record===id)));
    if (!inputs.length) continue;
    panel.append(element("h4",e.title+" · 冻结响应"),grid(["对象","群体","覆盖人数范围","参与变化（基点）","偏好权重变化"],
      inputs.map(i=>[i.list,i.group,number(i.lower)+" 至 "+number(i.upper),i.missing_response ? "缺少参数" : number(i.turnout_delta),
        i.missing_response ? "缺少参数" : number(i.preference_delta)])));
  }
  return panel;
}
