import type { ActivitySeatStatusResult, CampaignRuntime } from "@worldsim/runtime";
import { action, disclosure, element, entry, options } from "./political-forms.js";
import type { RuntimeClient } from "./runtime-client.js";

const choices = { file: "签办", decline: "拒绝", defer: "延期" } as const;
type Work = ReturnType<CampaignRuntime["officeWork"]>;

export function seatOfficeWork(client: RuntimeClient, state: ActivitySeatStatusResult, run: (fn: () => Promise<unknown>) => void) {
  const brief = state.briefing;
  if (!brief?.office_work?.length) return;
  const block = element("section", "", "office-work");
  block.append(element("h3", "本期经办 · " + brief.office_work.length + " 项"));
  if (state.submitted) {
    block.append(element("p", "活动原单已提交，等待主持核验。"));
    return block;
  }
  const rows = brief.office_work.map((notice, i) => {
    const { requirement, applications, payroll } = notice.material;
    const box = disclosure(requirement + " · " + notice.office);
    box.open = true;
    box.append(element("p", [notice.title, "第 " + notice.revision + " 版", "需 " + notice.hours + " 小时",
      "可用 " + notice.available + " 小时", "经济月 " + notice.month].join(" · ")));
    if (notice.returned) box.append(element("p", "上次退件理由　" + notice.returned));
    if (applications) for (const item of applications)
      box.append(element("p", [item.id, "待复核 " + item.pending, "应付 " + item.payable].join(" · ")));
    if (payroll) box.append(element("p", [payroll.budget, "排期 " + payroll.required, "工资额度 " + payroll.wage_ceiling].join(" · ")));
    box.append(element("p", "尚待签收　" + notice.pending_offices.join("、")));
    const choice = options("经办选择", [["","本轮暂不表态"], ...Object.entries(choices)]);
    const date = entry("复办经济月", "number", String(notice.month+1));
    date.box.hidden = true;
    choice.select.onchange = () => { date.box.hidden = choice.select.value !== "defer"; };
    const detail = entry("经办理由", "textarea");
    detail.input.maxLength = 4000;
    box.append(choice.box,date.box,detail.box);
    block.append(box);
    return () => {
      const answer = choice.select.value as keyof typeof choices;
      if (!answer) return [];
      if (!detail.input.value.trim()) throw new Error("请填写经办理由");
      const month = Number(date.input.value);
      if (answer === "defer" && (!Number.isSafeInteger(month) || month<=notice.month)) throw new Error("请填写后续复办经济月");
      const {matter,revision,task,appointment}=notice;
      return [{item_id:"office-"+(i+1),kind:"office_work",title:requirement.slice(0,200),detail:detail.input.value.trim(),
        visibility:"gm_only",office_work:{matter,revision,task,appointment,choice:answer,...(answer==="defer"&&{revisit_month:month})}}];
    };
  });
  const initiative = entry("附带动议（选填，仅交主持）","textarea","",false);
  initiative.input.maxLength=4000;
  block.append(initiative.box,element("p","本期活动只交一次。签办不会替他人签字，也不会直接扣款。"),
    action("提交活动原单",()=>run(async()=>{
      const {activity_round_id,turn,branch,base_node_hash,seat_id}=brief;
      const items:unknown[]=rows.flatMap(read=>read());
      const extra=initiative.input.value.trim();
      if (extra) items.push({item_id:"initiative",kind:"policy_initiative",title:"附带动议",detail:extra,visibility:"gm_only"});
      if (!items.length || items.length>12) throw new Error("每次请选 1 至 12 项。");
      await client.call("seat_submit_activity",{activity:{activity_round_id,turn,branch,base_node_hash,seat_id,
        submission_id:"office-"+crypto.randomUUID(),activity_status:"active",items}});
    })));
  return block;
}

export function hostOfficeWork(client:RuntimeClient,country:string,count:number,
  run:(fn:()=>Promise<unknown>,message?:string,reload?:boolean)=>void) {
  const block=element("section","","office-work");
  const body=element("div"),branch=client.branch;
  block.append(action("核对经办原单 · "+country+" · "+count+" 件",()=>run(async()=>{
    const pending=await client.call<Work>("gm_query_office_work",{branch,country});
    body.replaceChildren();
    for (const row of pending.status) {
      const stage=row.stage==="before"?"生效前":"生效后";
      const by=row.officers.map(o=>o.office+" "+(o.response?.returned ? "退件" :
        o.response ? choices[o.response.choice]+(o.current===o.response.appointment?"":"（任期失效）") : "待签"));
      body.append(element("p",[stage,row.requirement,row.done?"已核验":row.blocked??(row.changed?"材料有变化":by.join("、"))].join(" · ")));
    }
    const preview=element("div");
    const selected=pending.responses.map(row=>{
      const label=element("label"), input=element("input");
      input.type="checkbox";
      const a=row.action, response=a.response;
      label.append(input,[a.material.requirement,response.office,choices[response.choice],
        response.revisit_month ? "复办月 "+response.revisit_month : "",row.detail].filter(Boolean).join(" · "));
      input.onchange=()=>preview.replaceChildren();
      body.append(label);
      return {input,source:response.source};
    });
    const reason=entry("退件理由（登记原单时留空）","text","",false);
    reason.input.oninput=()=>preview.replaceChildren();
    body.append(reason.box,action("预览选中原单",()=>run(async()=>{
      const sources=selected.filter(r=>r.input.checked).map(r=>r.source);
      if (!sources.length) throw new Error("请先选取需办理的原单");
      const reasonText=reason.input.value.trim();
      const {draft_id,version}=await client.call<{draft_id:string;version:number}>("gm_save_office_work",
        {branch,country,sources,...(reasonText&&{return_reason:reasonText})});
      const result=await client.call<ReturnType<CampaignRuntime["previewGovernmentChange"]>>("gm_preview_government_change",{draft_id,version});
      preview.replaceChildren(element("p",result.blockers.length ? result.blockers.map(r=>r.message).join("、") :
        (reasonText?"退回签办":"登记原意")+" · "+sources.length+" 项 · "+result.delta.length+" 处变更"));
      if (result.digest) preview.append(disclosure("查看变更",element("pre",JSON.stringify(result.delta,null,2))),
        action("审签经办结果",()=>run(()=>client.call("gm_commit_government_change",{draft_id,version,digest:result.digest}),"经办结果已发布")));
    },"",false)),preview);
  },"",false)),body);
  return block;
}
