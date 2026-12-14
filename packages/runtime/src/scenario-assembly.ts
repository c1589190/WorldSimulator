import { applyGovernmentChange, compactWorld, validateOpening, type GovernmentChange, type PoliticalAction, type WorldState } from "@worldsim/core";
import { governmentSeatId } from "./government-seats.js";
import type { CampaignSettings } from "./contracts.js";
import { assembleEconomy } from "./scenario-economy.js";
import { assembleGeography, geographySummary } from "./scenario-geography.js";
import type { ScenarioData } from "./scenario-data.js";
import type { ScenarioAtlas } from "./scenario-atlas.js";
import { digest } from "./store.js";

type Profiles = Record<string,{ role:string; objective:string; model?:string }>;
type Configure = Extract<PoliticalAction,{kind:"configure"}>;
const systems = { executive:"行政首长", parliament:"议会", council:"委员会" };

function establishGovernment(world:WorldState, data:ScenarioData, row:ScenarioData["countries"][number], profiles:Profiles) {
  const { date } = data.scenario;
  const country = row.id, treasury = country + "/treasury", chamber = country + "/chamber";
  const evidence = row.evidence!;
  const operations:GovernmentChange["operations"] = [];
  const state = country + "/government";
  const name = row.name + systems[row.system];
  const offices = data.offices.filter(o => o.country === country);
  const approval = offices.filter(o => o.approval_weight);
  const collective = row.system !== "executive";
  const max = collective ? row.chamber_size! : 1;
  const weight = approval.reduce((sum,o) => sum + o.approval_weight!,0);
  if (weight > max) throw new Error(country + " 人事审批权重总数超过法定席额 " + max);
  if (offices.some(o => o.proposer) && weight <= max / 2) throw new Error(country + " 人事提案须配足过半审批权重");
  operations.push({ kind:"put_node",node:{ id:state,kind:"institution",name:row.name + "政府",
    parent:null,lawful:true,operational:true,evidence } });
  if (row.chamber_size) operations.push({ kind:"put_node",node:{ id:chamber,name,kind:"body",
    parent:state,lawful:true,operational:true,seats:row.chamber_size,evidence } });
  if (offices.some(o => o.authority.includes("trade"))) {
    const id = country + "/trade";
    world.mandates[id] = { id,action:"ratify_trade_agreement",target_ref:country,
      principal_id:treasury,agent_id:treasury,active:true,starts_at_tick:1,ends_before_tick:null,priority:10,fee_rate:0,params:{} };
  }
  if (offices.some(o => o.authority.includes("treaty_payment"))) {
    const id = country + "/treaty_payment";
    world.mandates[id] = { id,action:"treaty_payment",target_ref:treasury,
      principal_id:treasury,agent_id:treasury,active:true,starts_at_tick:1,ends_before_tick:null,priority:10,fee_rate:0,params:{} };
  }
  const people = new Map<string,string>();
  const seatHolders = new Set<string>();
  const voters = new Set<string>();
  const officeId = (id:string) => country + "/office/" + id;
  for (const o of offices) {
    const office = officeId(o.id), person = country + "/person/" + (o.person_id ?? o.id);
    const proof = o.evidence!;
    if (!people.has(person)) {
      people.set(person,o.person);
      operations.push({ kind:"put_person",person:{ id:person,name:o.person,evidence:proof } });
    } else if (people.get(person) !== o.person) throw new Error(person + " 同一人物有多个姓名");
    const assigned = Object.values(world.mandates).filter(m => m.agent_id === treasury &&
      o.authority.includes(m.action === "ratify_trade_agreement" ? "trade" :
        m.action === "treaty_payment" ? "treaty_payment" : "fiscal")).map(m => m.id);
    operations.push({ kind:"put_node",node:{ id:office, name:o.title,kind:"office",parent:state,lawful:true,
      operational:true,evidence:proof,access:{ mode:o.mode,actor_ids:assigned.length ? [treasury] : [],
        mandate_ids:assigned,query_views:o.authority.includes("fiscal") ? ["accounts","mandates","map"] : ["mandates","map"],
        visible_province_ids:Object.entries(world.overlay!.province_controls)
          .filter(([,p]) => p.controller_id === country).map(([p]) => Number(p)), visible_node_ids:[state,...(row.chamber_size ? [chamber] : [])] } } },
      { kind:"assign",appointment:{ id:country + "/term/" + o.id,office,person,kind:"incumbent",
        from:date,...(o.until && {until:o.until}),evidence:proof } });
    if (o.proposer) operations.push({kind:"put_power",power:{ id:office + "/propose",node:office,role:"propose",
      subject:"personnel",evidence:proof }});
    if (o.approval_weight) {
      if (voters.has(person)) throw new Error(person + " 不能通过兼任重复取得审批票");
      voters.add(person);
      if (collective) operations.push({ kind:"put_relation",relation:{ id:office + "/member",type:"member",
        from:office,to:chamber,weight:o.approval_weight,evidence:proof } });
    }
    if (o.mode === "ai_agent") {
      if (seatHolders.has(person)) throw new Error(person + " 兼任时请只开启一个决策席");
      seatHolders.add(person);
      profiles[governmentSeatId(country,office)] = {
        role:row.name + " · " + o.title + " · " + o.person,
        objective:o.objective ?? "在当前委托内处理本国事务，必要时向主持求证。",
        ...(o.model && { model:o.model }),
      };
    }
  }
  if (approval.length) {
    const body = collective ? chamber : officeId(approval[0]!.id);
    const role = collective ? "vote" : "approve";
    const threshold = Math.floor(max / 2) + 1;
    operations.push({kind:"put_power",power:{ id:country + "/approve",node:body,role,subject:"personnel",evidence }},
      {kind:"put_procedure",procedure:{ id:country + "/personnel",subject:"personnel",evidence,
        steps:[{ id:"decide",role,body,quorum:threshold,threshold,distinct_people:true }] }});
  }
  const political: Configure = { kind:"configure",
    jurisdictions:[{ id:country,country,name:row.name,parent:null,treasury },
      ...data.districts.filter(r => r.country === country).map(r => ({
        id:country + "/district/" + r.id,country,name:r.name,parent:country,
        provinces:world.overlay!.stat_regions[r.id]!.province_ids,
      }))],
    actors:[],chambers:row.chamber_size ? [{id:chamber,name,jurisdiction:country,capacity:row.chamber_size}] : [],
    seats:[],terms:[],caucuses:[],grants:[],
  };
  for (const p of data.parties.filter(p => p.country === country)) {
    const actor = country + "/party/" + p.id, caucus = country + "/bloc/" + p.id;
    political.actors!.push({id:actor,name:p.name,kind:"party",jurisdiction:country,mode:"rule"});
    if (!p.seats) continue;
    political.caucuses!.push({ id:caucus,name:p.name,chamber,party:actor });
    political.grants!.push({id:caucus + "/grant",actor,jurisdiction:country,target:{ kind:"caucus",id:caucus },
      permissions:["amend","vote","sign"],from:date,source:p.evidence!.source });
    for (let i=1;i<=p.seats;i++) {
      const seat = caucus + "/" + i;
      political.seats!.push({ id:seat, chamber,district:country });
      political.terms!.push({id:seat + "/term",seat,person:seat + "/anonymous",caucus,from:date,
        origin:row.system === "council" ? "indirect" : "elected", source:p.evidence!.source });
    }
  }
  return applyGovernmentChange(world,{ country,date,mode:"initialize",reason:"剧本建局",evidence,operations,political:[political] });
}

export function assembleScenario(data:ScenarioData, atlas:ScenarioAtlas) {
  const geo = assembleGeography(data,atlas);
  const { world,topology,missing,findings } = geo;
  const summary = geographySummary(data,world);
  const review = { summary,missing, warnings:findings.length,
    sample:findings.slice(0,10).map(f => ({kind:f.kind,reason:f.reason,key:f.key,sample:f.province_ids.slice(0,6)})) };
  if (missing.length) return { geo,review,opening:null };
  const zones = data.zones.map(z => ({ ...z,population:z.population!,industries:z.industries! }));
  const { date, months_per_turn } = data.scenario;
  assembleEconomy(world,data.countries,zones,date);
  if (data.agreements.length) world.trade_agreements = data.agreements.map(a => ({agreement_id:a.id,countries:a.countries,
    corridors:a.corridors,from_month:a.from_month,through_month:a.through_month}));
  const profiles:Profiles = {};
  let snapshot = world;
  for (const c of data.countries) snapshot = compactWorld(establishGovernment(snapshot,data,c,profiles));
  validateOpening(snapshot);
  const specified = new Map(zones.flatMap(z => z.industries.flatMap(i => i.unit ? [[i.good,i.unit] as const] : [])));
  const settings:CampaignSettings = { identity_policy:"person",seats:[], scopes:[],spectators_enabled:true,topology,months_per_turn,
    economy_rules_version:"dynamic-market-v2", measurements:{ good_units:Object.fromEntries(Object.keys(snapshot.commodities)
      .map(id => [id,specified.get(id) ?? "标准单位"])) } };
  const hash = digest(snapshot);
  return { geo,review:{...review,opening_hash:hash, seat_ids:Object.keys(profiles),
    accounts:Object.keys(snapshot.actors).length, production_units:Object.keys(snapshot.units).length },
    opening:{ date,world:snapshot,settings,profiles } };
}
