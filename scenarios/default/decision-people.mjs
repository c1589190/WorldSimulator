import { activeAppointment } from "@worldsim/core";

// 本剧本对开局发言人的选择。各人只沿用财政职务已有的政治委托。
// 不推断党籍、全国代言权或同组织其他官员的签署权。
export const representativeRoster = [
  "AT/VF","CS/Agrarian","DE/NSDAP","ES/CEDA","FR/cabinet","GB/Conservative",
  "IT/PNF","PL/Sanacja","SU/VKP_b","US/Democratic",
];

export function personOpening(baseline) {
  const {world,date,settings,profiles} = baseline;
  const countries = {...world.government.countries};
  const selected = { ...profiles };
  for (const actor of representativeRoster) {
    const country = actor.split("/")[0];
    const gov = countries[country];
    const office = country+"/finance";
    const node = gov.nodes[office];
    const term = activeAppointment(gov,office,date);
    const label = term?.person && gov.people[term.person]?.name;
    const grant = world.politics.grants[country+"/grant/finance"];
    if (!label || term.kind !== "incumbent" || node.access || grant?.actor !== actor ||
        grant.target.kind !== "office" || grant.target.id !== office || grant.target.appointment !== term.id)
      throw new Error(country+" 的初始代表与财政职务委托不符，请复核代表名册");
    const seat_id = "actor:"+actor;
    const access = { mode:"ai_agent",actor_ids:[],mandate_ids:[],query_views:[],
      representation:{kind:"political",subject:actor,seat_id,appointment:term.id,from:date,
        source:"1936 推演名册，财政职务政治受托人。沿用 "+grant.id+"，仅限该任期的既有委托。",
        political_grant_ids:[grant.id]} };
    countries[country] = { ...gov,nodes:{...gov.nodes,[office]:{...node,access}} };
    selected[seat_id] = { ...profiles[seat_id],role:label+" · "+node.name+" · "+world.politics.actors[actor].name+"的受托人",
      objective:"依本人判断参与协商。仅在有效财政职务委托范围内代表该主体，不能代其他职位或党团投票。"};
  }
  for (const id of Object.keys(selected)) {
    if (id.startsWith("actor:") && !representativeRoster.includes(id.slice(6))) delete selected[id];
  }
  return { ...baseline,profiles:selected,settings:{...settings,identity_policy:"person"},
    world:{ ...world,government:{...world.government,identity_policy:"person",countries} } };
}
