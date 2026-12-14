import { effectiveFiscalMonth, eligibleFiling, filingMaterial, filingOffice, type PoliticalAction, type TaskMaterial } from "@worldsim/core";
import type { ActivityItem, ActivitySubmission, TimelineNode } from "./contracts.js";
import { officeWorkSchema } from "./decision-intent.js";
import { politicalSeats } from "./government-seats.js";
import { type CampaignStore, digest } from "./store.js";
import { RuntimeError } from "./visibility.js";

type Action = Extract<PoliticalAction,{kind:"handle_task"}>;
export interface OfficeNotice {
  matter:string; title:string; revision:number; task:string; stage:"before"|"after";
  office:string; appointment:string; month:number; hours:number; available:number;
  pending_offices:string[]; returned?:string; material:TaskMaterial; due_month?:number;
}
type Response = {seat_id:string;detail:string;item_id:string;submission_id:string;action:Action};

export function officeNotices(head:TimelineNode,start:string,seatId:string):OfficeNotice[] {
  const world=head.snapshot;
  if (!world.politics) return [];
  const seat = politicalSeats(head).find(s=>s.seat.seat_id===seatId);
  if (!seat) return [];
  const {country,office,appointment} = seat;
  const gov=world.government!.countries[country]!;
  const official=filingOffice(gov,office,head.sim_date);
  if (!official || official.appointment !== appointment) return [];
  const month=effectiveFiscalMonth(world,start,head.sim_date);
  const load=gov.office_load?.[month];
  const available=Math.max(0,Math.min(official.available-(load?.people[official.person]??0),official.hours-(load?.offices[office]??0)));
  const notices:OfficeNotice[]=[];
  for (const matter of Object.values(world.politics.matters)) {
    if (world.politics.jurisdictions[matter.jurisdiction]?.country!==country) continue;
    for (const task of matter.implementation?.tasks ?? []) {
      if (task.stage==="together" || !task.filing || !eligibleFiling(matter,task,office,month,appointment)) continue;
      let material;
      try { material=filingMaterial(world,country,task); } catch { continue; }
      const record=matter.filings?.find(row=>row.task===task.id);
      const prior=record && digest(record.material)===digest(material) ? record.responses : [];
      const pending_offices=[task.office,...(task.filing.cosigners??[])].filter(id=>
        !prior.some(r=>r.office===id && r.choice==="file" && !r.returned && filingOffice(gov,id,head.sim_date)?.appointment===r.appointment));
      if (!pending_offices.includes(office)) continue;
      const returned=prior.find(r=>r.office===office && r.appointment===appointment)?.returned;
      notices.push({...(returned && {returned}),matter:matter.id,title:matter.title,revision:matter.revision,task:task.id,stage:task.stage,
        office,appointment,month,hours:task.filing.hours,available,pending_offices,material,
        ...(task.stage==="after" && {due_month:task.due_month})});
    }
  }
  return notices;
}

export function checkOfficeItem(item:ActivityItem,notices:readonly OfficeNotice[]) {
  const parsed=officeWorkSchema.safeParse(item.office_work);
  if (!parsed.success || item.kind!=="office_work" || item.target_seat_id!==undefined || item.visibility!=="gm_only")
    throw new RuntimeError("ERR_INVALID_INPUT","经办须为仅主持可见的本人原单");
  const work=parsed.data;
  const notice=notices.find(row=>row.matter===work.matter && row.task===work.task && row.revision===work.revision &&
    row.appointment===work.appointment);
  if (!notice) throw new RuntimeError("ERR_SCOPE","未签收此项或原经办任期、材料已变");
  if (work.revisit_month!==undefined && work.revisit_month<=notice.month)
    throw new RuntimeError("ERR_INVALID_INPUT","延期须指定晚于本月的复办经济月");
  return {notice,work};
}

export function officeStatus(head:TimelineNode,country:string,matter?:string) {
  const world=head.snapshot;
  return Object.values(world.politics?.matters??{}).filter(m=>(!matter || matter===m.id) &&
    world.politics!.jurisdictions[m.jurisdiction]?.country===country && m.implementation?.tasks.some(t=>t.stage!=="together" && t.filing))
    .flatMap(m=>m.implementation!.tasks.flatMap(task=>{
      if (task.stage==="together" || !task.filing) return [];
      const entry=m.filings?.find(r=>r.task===task.id);
      const certified=m.certificates?.find(c=>c.task===task.id);
      const officers=[task.office,...(task.filing.cosigners??[])].map(office=>({office,
        current:filingOffice(world.government!.countries[country]!,office,head.sim_date)?.appointment??null,
        response:entry?.responses.find(r=>r.office===office)??null}));
      let changed=false,blocked:string|undefined;
      try {
        const current=filingMaterial(world,country,task);
        changed=!!entry && digest(current)!==digest(entry.material);
      } catch { blocked="经办材料引用已失效"; }
      const done=Boolean(certified && (task.stage==="before" && m.implemented_by || !changed && !blocked &&
        officers.every(s=>s.current===s.response?.appointment && s.response?.choice==="file" && !s.response.returned)));
      return [{matter:m.id,revision:m.revision,task:task.id,requirement:task.requirement,stage:task.stage,
        implemented:m.implemented_by??null,done,officers,changed,...(blocked&&{blocked})}];
    }));
}

export function collectOfficeWork(store:CampaignStore,head:TimelineNode,start:string,country:string) {
  const world=head.snapshot;
  if (!Object.hasOwn(world.government?.countries??{},country)) throw new RuntimeError("ERR_INVALID_INPUT","缺少该国建制");
  const seatTasks=politicalSeats(head).filter(s=>s.country===country).map(s=>({
    seat_id:s.seat.seat_id,notices:officeNotices(head,start,s.seat.seat_id),
  })).filter(row=>row.notices.length);
  const status=officeStatus(head,country);
  const responses:Response[]=[];
  const included=new Set<string>();
  const submissions=store.rows(`SELECT s.submission_json,s.content_hash FROM activity_submissions s
    JOIN activity_rounds r ON s.activity_round_id=r.activity_round_id
    WHERE r.branch=? AND r.state='closed' AND r.turn=? ORDER BY r.rowid DESC,s.seat`,head.branch,world.tick+1);
  for (const row of submissions) {
    const sub=JSON.parse(String(row.submission_json)) as ActivitySubmission;
    const notices=seatTasks.find(r=>r.seat_id===sub.seat_id)?.notices;
    if (!notices || !sub.items.some(i=>i.office_work) || !store.hasAncestor(head.node_hash,sub.base_node_hash)) continue;
    const base=store.lookupNode(sub.base_node_hash);
    if (!base || digest(sub)!==row.content_hash) continue;
    // 原单通过实发检查后才入库。材料或任期改变时，原有签字不能用于新清单。
    const before=officeNotices(base,start,sub.seat_id);
    for (const item of sub.items) {
      if (!item.office_work) continue;
      const {work,notice}=checkOfficeItem(item,before);
      const valid=notices.find(n=>n.appointment===notice.appointment && n.office===notice.office &&
        n.matter===notice.matter && n.revision===notice.revision && n.task===notice.task && n.month===notice.month &&
        digest(n.material)===digest(notice.material));
      if (!valid) continue;
      const key=digest([notice.matter,notice.task,notice.office]);
      if (included.has(key)) continue;
      included.add(key);
      const source=digest([sub.activity_round_id,row.content_hash,item.item_id]);
      const state=status.find(s=>s.matter===notice.matter && s.task===notice.task);
      if (state?.officers.some(o=>o.response?.source===source)) continue;
      const action:Action={kind:"handle_task",matter:notice.matter,task:notice.task,revision:notice.revision,
        material:notice.material,response:{source,office:notice.office,appointment:notice.appointment,date:head.sim_date,
          choice:work.choice,...(work.revisit_month!==undefined && {revisit_month:work.revisit_month})}};
      responses.push({seat_id:sub.seat_id,item_id:item.item_id,submission_id:sub.submission_id,detail:item.detail,action});
    }
  }
  return {branch:head.branch,node_hash:head.node_hash,country,status,seat_tasks:seatTasks,responses};
}
