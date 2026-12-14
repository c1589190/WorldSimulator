import assert from "node:assert/strict";
import test from "node:test";
import { CampaignRuntime } from "@worldsim/runtime";
import { readBaseline } from "./baseline.mjs";
import { personOpening, representativeRoster } from "./decision-people.mjs";

test("1936 开局只启用在任者，十位受托人各凭一份原有职务委托，其余组织待登记", async t => {
  const source = await readBaseline();
  const { settings, world, date, profiles } = personOpening(source);
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const host = rt.initialize(settings,world,date);
  const result = rt.querySeatIdentities(host,"main");
  assert.equal(result.policy,"person");
  assert.equal(result.seats.length,20);
  assert.equal(result.seats.filter(row=>row.seat_id.startsWith("government:")).length,10);
  assert.equal(result.unrepresented.length,17);
  assert.equal(new Set(result.seats.map(row=>row.person)).size,20);
  assert.equal(Object.keys(profiles).length,20);
  for (const actor of representativeRoster) {
    const code = actor.split("/")[0];
    const row = result.seats.find(item=>item.seat_id==="actor:"+actor);
    const office = code+"/finance";
    assert.equal(row.office,office);
    assert.equal(row.representation.appointment,row.appointment);
    assert.deepEqual(row.political_grant_ids,[code+"/grant/finance"]);
    assert.deepEqual(row.mandate_ids,[]);
    assert.equal(source.world.government.countries[code].nodes[office].access,undefined);
  }
  assert.throws(()=>rt.bindSeat(host,"main",result.unrepresented[0],"unappointed","ai_agent"));
  const changed = {...source.world.politics.grants["SU/grant/finance"], actor:"SU/other"};
  const politics = source.world.politics;
  assert.throws(()=>personOpening({...source,world:{...source.world,politics:{...politics,
    grants:{...politics.grants,[changed.id]:changed}}}}),/委托不符/);
});
