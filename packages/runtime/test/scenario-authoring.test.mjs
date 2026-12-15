import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createScenarioServer, gridSubstrate, loadScenario, RuntimeMcpClient, scenarioAtlas, ScenarioWorkspace } from "../dist/index.js";
import { scenarioChange } from "../dist/scenario-data.js";

const maps = [scenarioAtlas("grid",gridSubstrate())];
const evidence = { source:"合成台账",status:"estimated" };
function setup() {
  return { base_version:0, scenario:{map:"grid",title:"河谷",date:"1901-01-01"}, evidence,
    upsert:{
      countries:[
        {id:"XA",name:"上游",currency:"A",exchange_rate:1,system:"executive"},
        {id:"XB",name:"下游",currency:"B",exchange_rate:2,system:"parliament",chamber_size:5},
      ],
      zones:["West","Center","East"].map((id,i) => ({id,name:id,country:i === 2 ? "XB" : "XA",state_ids:[i+1],
        population:1000*(i+1),industries:[{good:"grain",unit:"袋",monthly_output:500*(i+1)},
          {good:"coal",tier:"industrial",monthly_output:175}]})),
      districts:[{id:"dA",country:"XA",name:"郡",state_ids:[1,2]}],
      controls:[{id:"border",province_ids:[1],controller:"XB"}],
      links:[{id:"AX",from:"Center",to:"East",capacity:100,freight:0.1}],
      offices:[
        {id:"ah",country:"XA",title:"主席",person:"董甲",authority:["fiscal","trade"],proposer:true,approval_weight:1},
        {id:"bh",country:"XB",title:"首相",person:"孟乙",authority:["fiscal","trade"],proposer:true,approval_weight:3}
      ],
      parties:[{id:"xp",name:"蓝党",country:"XB",seats:3}],
      agreements:[{id:"deal",countries:["XA","XB"],corridors:["AX"],from_month:1,through_month:4}],
      gaps:[{id:"trade",subject:"往年通行量",assumption:"以线路额定容量为上限",evidence:{status:"unknown",source:"无测量档案"}}],
    } };
}

function open(t,file=":memory:",publication) {
  const db = new ScenarioWorkspace(file,maps,publication);
  t.after(() => db.close());
  return db;
}

test("基础地理可独立查询，缺数草稿不能发布，整批失败不污染当前或重启版本", async t => {
  const db = open(t);
  const init = setup();
  delete init.upsert.zones[0].population;
  const draft = db.preview(scenarioChange.parse(init));
  assert.equal(draft.summary.unknown_population,1);
  db.commit(draft.preview);
  assert.equal((await db.validate(1)).publishable,false);
  const missing = db.records("zones",0,10).rows.find(r => r.id === "West");
  assert.equal(Object.hasOwn(missing,"population"),false);
  const fixed = setup().upsert.zones[0];
  const attempt = upsert => db.preview(scenarioChange.parse({base_version:1,evidence,upsert:{zones:[fixed],...upsert}}));
  assert.throws(() => attempt({zones:[{...fixed,country:"XZ"}]}),/未登记国家 XZ/);
  assert.throws(() => attempt({zones:[{...fixed,state_ids:[1,2]}]}),/重复划给/);
  assert.throws(() => attempt({links:[{...init.upsert.links[0],path:[3,5]}]}),/通道|路径|地块|连续/);
  assert.throws(() => attempt({zones:[{...fixed,anchor:9}]}),/经济节点/);
  assert.doesNotThrow(() => attempt({districts:[{...init.upsert.districts[0],country:"XB"}]}));
  assert.throws(() => attempt({agreements:[{...init.upsert.agreements[0],corridors:["missing"]}]}),/通道/);
  assert.throws(() => attempt({parties:[{...init.upsert.parties[0],seats:6}]}),/议事机关容量/);
  assert.throws(() => attempt({offices:[{...init.upsert.offices[0],approval_weight:2}]}),/权重/);
  assert.throws(() => attempt({zones:[{...fixed,industries:[{good:"grain",unit:"吨",monthly_output:5}]}]}),/单位/);
  assert.throws(() => attempt({offices:[{...init.upsert.offices[0],objective:"sk-"+"z".repeat(30)}]}),/凭证/);
  assert.throws(() => db.preview({base_version:1,evidence:{...evidence,source:"password=sample"},remove:[{table:"offices",id:"ah"}]}),/凭证/);
  assert.equal(db.version(),1);
  assert.equal(db.status().summary.unknown_population,1);
  assert.equal(attempt({}).summary.population,6000);
});

test("跨连接提交、拒绝过期、撤销、校验绑定、重开及异地导入都沿用同一份资料", async t => {
  const dir = mkdtempSync(join(tmpdir(),"author-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,"author.sqlite");
  const db = open(t,file);
  const second = open(t,file);
  const draft = db.preview(scenarioChange.parse(setup()));
  const stale = second.preview(scenarioChange.parse({...setup(),evidence:{...evidence,source:"另一份假设"}}));
  assert.deepEqual(db.commit(draft.preview),second.commit(draft.preview));
  assert.throws(() => second.commit(stale.preview),/资料版本/);
  assert.equal(second.status().opening_hash,draft.opening_hash);
  const a = await second.validate(1);
  assert.ok(a.publishable && a.trial.max_residual < 1e-5);
  assert.throws(() => db.publication(a.validation,true),/先发布/);
  const snapshot = db.publication(a.validation);
  db.markPublished(a.validation);
  assert.deepEqual(open(t,file).publication(a.validation,true),snapshot);
  const updated = second.preview(scenarioChange.parse({base_version:1,evidence,remove:[{table:"controls",id:"border"}]}));
  db.commit(updated.preview);
  assert.equal(db.geography().overlay.province_controls[1].controller_id,"XA");
  assert.throws(() => db.publication(a.validation),/资料版本/);
  const restore = db.preview(scenarioChange.parse({base_version:2,evidence,restore_version:1}));
  assert.equal(restore.opening_hash,a.opening_hash);
  assert.equal(second.commit(restore.preview).version,3);
  assert.equal(db.geography().overlay.province_controls[1].controller_id,"XB");
  const restored = open(t,":memory:",snapshot);
  assert.equal(restored.status().opening_hash,a.opening_hash);
  assert.equal(restored.records("gaps",0,1).rows[0].evidence.status,"unknown");
  assert.throws(() => loadScenario(snapshot,[]),/地理底图/);
  const bad = structuredClone(snapshot);
  bad.data.zones[0].population++;
  assert.throws(() => loadScenario(bad,maps),/摘要/);
  const {opening} = loadScenario(snapshot,maps);
  assert.equal(Object.keys(opening.world.units).length,6);
  assert.equal(opening.settings.measurements.good_units.grain,"袋");
  assert.deepEqual(Object.keys(opening.profiles),a.seat_ids);
  assert.equal(opening.world.trade_agreements[0].agreement_id,"deal");
});
test("真实 HTTP MCP 拒绝外部令牌，分页、图像、预览和发布可由一名主持完成", async t => {
  const token = "isolated-test-token", saved = new Map();
  const db = open(t);
  const launched = Promise.withResolvers();
  const server = createScenarioServer(db,token,{
    mock:true,rounds:1,review:false,save:(file,content) => saved.set(file,content),launch:launched.resolve,
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  const url = new URL("http://127.0.0.1:"+server.address().port+"/mcp");
  const bad = await fetch(url,{method:"POST",headers:{Authorization:"Bearer seat-token"},body:"{}"});
  assert.equal(bad.status,401);
  assert.doesNotMatch(await bad.text(),/government|credentials|gm_scenario/);
  const client = new RuntimeMcpClient(url,token,"gm");
  await client.connect();
  t.after(() => client.close());
  const call = (method,input={}) => client.call("gm_scenario_"+method,input);
  const {tools} = await client.list();
  assert.ok(tools.every(t => t.name.startsWith("gm_scenario_")));
  const start = await call("status");
  assert.equal(start.version,0);
  assert.equal(start.summary.countries,0);
  assert.equal(start.maps[0].land,24);
  const geo = await call("geography",{map:"grid",view:"provinces",state_ids:[1],limit:2});
  assert.equal(geo.total,8);
  assert.equal(geo.next_offset,2);
  assert.equal(geo.rows[0].control,null);
  assert.deepEqual(geo.rows[0].label_point,[50,50]);
  const selection={areas:[[50,50,250,400],[100,0,180,100],[200,0,300,100]],exclude_areas:[[250,50,350,150]]};
  const area=await call("geography",{map:"grid",view:"provinces",selection});
  assert.deepEqual(area.rows.map(p=>p.id),[1,2,7,8,13,14,19,20]);
  assert.equal(area.selected,8);
  const ink=await call("map",{map:"grid",selection,layer:"states"});
  assert.equal(ink.selected,8);
  assert.equal(ink.categories,1);
  const invalidArea=await call("geography",{map:"grid",view:"provinces",selection:{areas:[[0,0,700,400]]}});
  assert.match(invalidArea.error,/超出/);
  const byBox=setup();
  const first=byBox.upsert.zones[0];
  delete first.state_ids;
  Object.assign(first,selection);
  byBox.upsert.districts[0]={...byBox.upsert.districts[0],state_ids:[1,2,3],exclude_states:[3]};
  const alt=await call("preview",byBox);
  assert.equal(alt.committable,true,alt.error);
  const same=await call("geography",{preview:alt.preview,view:"provinces",zone:first.id});
  assert.deepEqual(same.rows.map(p=>p.id),area.rows.map(p=>p.id));
  assert.equal((await call("status")).version,0);
  const wrong = setup();
  wrong.upsert.zones[0].country = "XX";
  const failure = await call("preview",wrong);
  assert.equal(failure.committable,false);
  assert.equal((await call("status")).version,0);
  const {preview} = await call("preview",setup());
  const map = await call("map",{preview,layer:"controllers"});
  assert.equal(map.categories,2);
  assert.deepEqual(Buffer.from(map.png_base64,"base64"),saved.get(map.file));
  const hues = Object.values(map.legend).map(hsl => Number(hsl.match(/^hsl\((\d+),/)[1]));
  assert.equal(Math.abs(hues[0]-hues[1]),180);
  const crop = await call("map",{preview,layer:"controllers",bounds:[0,0,128,128]});
  for (const [id,value] of Object.entries(crop.legend)) assert.equal(value,map.legend[id]);
  assert.ok(saved.get(map.file).subarray(1,4).equals(Buffer.from("PNG")));
  const rows = await call("geography",{preview,view:"provinces",province_ids:[1]});
  assert.equal(rows.rows[0].control.controller_id,"XB");
  assert.equal((await call("records",{preview,table:"offices"})).total,2);
  assert.equal((await call("status")).version,0);
  await call("commit",{preview});
  assert.equal((await call("map",{layer:"controllers"})).file,map.file);
  const {validation} = await call("validate",{version:1});
  assert.match((await call("launch",{validation,use_models:false})).error,/先发布/);
  const publication = await call("publish",{validation});
  assert.deepEqual(await call("publish",{validation}),publication);
  assert.doesNotMatch(saved.get(publication.file).toString(),/isolated-test-token|credentials|base_url|api_key|session_token/);
  assert.match((await call("launch",{validation,use_models:true})).error,/确认/);
  assert.equal((await call("launch",{validation,use_models:false})).launching,true);
  assert.deepEqual(await launched.promise,JSON.parse(saved.get(publication.file).toString()));
});
