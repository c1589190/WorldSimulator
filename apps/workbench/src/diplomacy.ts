import type { AgreementClause } from "@worldsim/core";
import type { CampaignRuntime } from "@worldsim/runtime";
import { action, text } from "./atlas-windows.js";
import type { RuntimeClient } from "./runtime-client.js";
import "./diplomacy.css";

type Agreements = ReturnType<CampaignRuntime["tradeAgreements"]>;
type Pact = Agreements[number];
type CountryLabel = (country:string)=>string;
const stages: Record<string,string> = {
  awaiting_parties:"待双方签署", awaiting_gm:"待主持审签", scheduled:"尚未生效", effective:"生效中", expired:"已到期",
};
const types = { aid:"援助", loan:"贷款", repayment:"到期本息", sanction:"通道制裁" };
const results = { paid:"已付", breach:"违约", rescheduled:"已改期" };
const reasons = { authority:"付款授权不足", funds:"余额不足", clearing:"清算受阻" };
const sum = new Intl.NumberFormat("zh-CN",{maximumFractionDigits:12});

function clauseContent(row:Pact, c:AgreementClause, countryName:CountryLabel) {
  const section = text("section","","pact-clause");
  const title = text("div","","country-actions");
  title.append(text("small",types[c.kind]), text("strong",c.text));
  if (c.secret) title.prepend(text("small","保密","pact-private"));
  section.append(title);
  if (c.kind === "sanction") {
    const trigger = c.if_breach ? row.terms.clauses?.find(t=>t.id === c.if_breach)?.text : undefined;
    section.append(text("p","第 " + c.from_month + " 月起" + (trigger ? "，若“" + trigger + "”违约" : "") +
      "，暂停 " + c.corridors.join("、") + " 通行。"));
    if ("sanctions" in row && row.sanctions.includes(c.id)) section.append(text("strong","限制生效","pact-breach"));
    return section;
  }
  const other = row.terms.countries.find(country=>country !== c.payer)!;
  section.append(text("p","第 " + c.due_month + " 月 · " + countryName(c.payer) + " → " + countryName(other) + " " +
    sum.format(c.amount) + " " + c.currency + (c.kind === "loan"
      ? " · 第 " + c.repay_month + " 月还本，另付利息 " + sum.format(c.interest) + " " + c.currency : "")));
  if ("performance" in row) for (const p of row.performance.filter(fact=>fact.clause_id === c.id)) {
    const line = text("div","","pact-fact");
    const reason = "reason" in p && p.reason ? " · " + reasons[p.reason] : "";
    line.append(text("strong",results[p.status]+reason,"pact-"+p.status),
      text("span","第 " + p.month + " 月 · " + types[p.kind] + " · 实付 " + sum.format(p.paid) + " / 应付 " + sum.format(p.due) + " " + p.currency));
    if ("debit" in p && p.debit !== undefined && p.credit !== undefined) {
      line.append(text("span","支出 " + sum.format(p.debit) + " " + p.debit_currency + " · 入账 " + sum.format(p.credit) + " " + p.credit_currency));
    }
    if ("appointment" in p && p.appointment) line.append(text("small","经办任期 " + p.appointment + " · " + p.mandate));
    section.append(line);
  }
  return section;
}

function pactCard(row:Pact, countryName:CountryLabel) {
  const {terms} = row;
  const card = text("article","","pact");
  const heading = text("header","","country-actions");
  const published = "performance" in row;
  const label = terms.visibility === "public" ? (published ? "公开" : "拟公开") : "秘密";
  heading.append(text("strong",terms.countries.map(countryName).join(" ↔ ")), text("span",label + " · " + stages[row.status]),
    text("small","第 " + terms.from_month + " 至 " + terms.through_month + " 月"));
  card.append(heading);
  if (terms.corridors.length) card.append(text("p","通行授权 · " + terms.corridors.join("、")));
  const clear = terms.clearing;
  if (clear) card.append(text("p",clear.buyer + " 向 " + clear.seller + " 采购 " + clear.goods.join("、") + "，以 " + clear.currency + " 结算。"));
  for (const c of terms.clauses ?? []) card.append(clauseContent(row,c,countryName));
  const record = text("details");
  const signatures = published ? row.signatures : row.approvals;
  record.append(text("summary", signatures ? "协议编号与签署依据" : "协议编号"),text("p",row.agreement_id));
  if (terms.replaces) record.append(text("p","替代原约 " + terms.replaces));
  for (const s of signatures ?? []) record.append(text("p",[s.country,s.office ?? s.seat,s.person,s.appointment,s.mandate,s.payment].filter(Boolean).join(" · ")));
  card.append(record);
  return card;
}

export async function openDiplomacy(root:HTMLElement, client:RuntimeClient, country:string,
  audience:string, node:string, active:()=>boolean, names:Readonly<Record<string,string>> = {}) {
  const bar = text("div","","country-actions");
  const panel = text("div");
  const refresh = action("刷新",()=>void load());
  bar.append(text("h3","双边协议与履约"),refresh);
  root.replaceChildren(bar,panel);
  async function load() {
    if (!active() || !root.contains(panel)) return;
    refresh.disabled = true;
    panel.replaceChildren(text("p","正在核对本节点可见的协议…","empty"));
    try {
      const list = await client.call<Agreements>("list_trade_agreements",{branch:client.branch,node_hash:node});
      if (!active() || !root.contains(panel)) return;
      const rows = list.filter(r=>r.terms.countries.includes(country));
      const current = rows.find(r=>"month" in r);
      panel.replaceChildren(text("p",!rows.length ? "本节点没有可查阅的协议。" :
        (current && "month" in current ? "按第 " + current.month + " 个经济月核对效力。已付金额以发布账本为准。" :
          "草案仅供双方核对，经双方签署和主持审签后生效。"),"empty"));
      for (const row of rows) {
        const card = pactCard(row,id=>Object.hasOwn(names,id) ? names[id]! : id);
        panel.append(card);
        if ("performance" in row) continue;
        const sign = audience === "seat" && "can_sign" in row && row.can_sign;
        if (!sign && !(audience === "host" && row.status === "awaiting_gm")) continue;
        const label = sign ? "签署本约" : "审签生效";
        const button = action(label,async ()=>{
          if (!active() || !panel.contains(button) || !window.confirm("请核对全部条款及付款义务。确认" + label + "？")) return;
          button.disabled = true;
          try {
            await client.call(sign ? "seat_sign_trade_agreement" : "gm_approve_trade_agreement",{agreement_id:row.agreement_id});
            await load();
          } catch (error) {
            notice.textContent = error instanceof Error ? error.message : "签署失败";
            button.disabled = false;
          }
        });
        const notice = text("p","","pact-breach");
        notice.setAttribute("role","alert");
        card.append(button,notice);
      }
    } catch {
      panel.replaceChildren(text("p","无法读取此节点的协议，请核对访问权限后刷新。","empty"));
    } finally { refresh.disabled = false; }
  }
  await load();
}
