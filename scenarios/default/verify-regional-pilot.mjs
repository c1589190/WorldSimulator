import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CampaignRuntime } from "@worldsim/runtime";

const root = process.argv[2];
if (!root) throw new Error("请指定含 full、demand 和 resume 三份方案 A 存档的目录");
const representatives = ["regional:US/2","regional:US/5"];
const votes = ["factory/investment","faction/appointment","party/appointment","party/investment"];
const payments = ["GM-auto/contract","Ford/contract"];

async function inspect(name) {
  const dir = join(root,name);
  const read = file => readFile(join(dir,file),"utf8");
  const load = async file => JSON.parse(await read(file));
  const { host } = await load("credentials.json");
  const tokens = await load("seat-tokens.json");
  const usage = await load("regional-usage.json");
  const records = (await read("seat-request-metrics.jsonl")).trim().split("\n").map(line => JSON.parse(line))
    .filter(r => r.kind === "model");
  const counts = name === "full" ? [10,10,10,10] : [0,5,3,1];
  const rt = new CampaignRuntime(join(dir,"campaign.sqlite"));
  try {
    const deliveries = rt.deliveries(host,"main");
    const activity = rt.listActivityRounds(host,"main");
    const replay = await rt.replay(host,"main");
    const last = rt.worldView(host,"main");
    assert.equal(last.state_hash,replay.at(-1).state_hash);
    assert.equal(last.sim_date,"1936-05-01");
    assert.deepEqual(rt.deliveries(host,"main"),deliveries);
    assert.equal(replay.length,5);
    assert.equal(usage.length,4);
    assert.equal(activity.length,4);
    const heard = rt.seatActivityFeed(tokens["central:US/head"],"main",100).public_statements;
    for (const [id,pattern] of [[1,/反对本次人事/],[2,/保留扩建/],[5,/支持该项人事/]]) {
      assert.match(heard.find(m=>m.turn===2 && m.seat_id==="regional:SU/"+id).item.detail,pattern);
    }
    const operations = [];
    for (const [i, count] of counts.entries()) {
      const turn = i+1;
      const { node_hash, state_hash } = replay[turn];
      const { snapshot } = rt.readArchivedNode(host,"main",node_hash);
      const { archive } = rt.chronicle(host,node_hash);
      const { regional: plan, submissions, bundle, adjudication } = archive;
      const checkpoint = await load("settlement-" + node_hash + ".json");
      assert.ok(checkpoint.published && checkpoint.complete);
      assert.equal(checkpoint.state_hash,state_hash);
      assert.equal(checkpoint.report.unmapped_orders,0);
      assert.equal(checkpoint.report.failed_seats,0);
      assert.equal(adjudication.decision.decision,"approve");
      assert.ok(bundle.skill_uses.some(s=>s.name==="gm-turn-adjudication" && s.version==="0.6.1"));
      assert.ok(submissions.every(s=>s.decision.model_source.skill_uses.some(u=>
        u.name==="decision-seat-play" && u.version==="0.5.1")));
      assert.equal(adjudication.decision.review_digest,adjudication.review_digest);
      assert.equal(plan.request.base_node_hash,replay[i].node_hash);
      assert.equal(plan.active.length,count);
      const ids = [...plan.active,"central:SU/head","central:US/head"].sort();
      const debate = activity.find(r=>r.turn===turn);
      assert.equal(debate.state,"closed");
      assert.deepEqual(debate.submitted_seats.slice().sort(),ids);
      assert.deepEqual(submissions.map(s=>s.decision.seat_id).sort(),ids);
      for (const kind of ["briefing","receipt"]) {
        const at = kind==="briefing" ? replay[i].node_hash : node_hash;
        assert.deepEqual(deliveries.filter(d=>d.kind===kind && d.base_node_hash===at).map(d=>d.seat_id).sort(),ids);
      }

      const u = usage[i];
      assert.deepEqual(u,checkpoint.report.regional_usage);
      assert.equal(u.measurement,"mock");
      assert.equal(u.cost,null);
      assert.ok(Number.isSafeInteger(u.dm.duration_ms) && Number.isSafeInteger(u.dm.queue_ms));
      assert.deepEqual(u.regions.map(r=>r.capacity),[5,5]);
      assert.deepEqual([u.local.selected,u.local.participants,u.local.submitted,u.local.offline],[count,count,[0,4,2,1][i],0]);
      assert.deepEqual([u.local.requests,u.other.requests,u.gm.total_requests],[count*2,4,0]);
      assert.equal(u.dm.requests,(count+2)*2);
      const observed = records.filter(row=>row.turn===turn);
      assert.equal(observed.length,u.dm.requests);
      for (const phase of ["activity","decision"]) {
        assert.deepEqual(observed.filter(r=>r.phase===phase).map(r=>r.seat).sort(),ids);
      }

      const expected = turn===1 ? [] : turn===2 ? [...payments,...votes] : [...payments];
      assert.deepEqual(bundle.commands.map(c=>c.authority_claim.mandate_id).sort(),expected.sort());
      operations.push(...rt.readSettlementOperations(host,"main",node_hash));
      assert.deepEqual(operations.map(r=>r.mandate_id).sort(),[...Array(i).fill(payments).flat(),...(i?votes:[])].sort());
      const ford = plan.assignments.find(t=>t.subject==="Ford");
      assert.ok(ford.pending.includes("contract-review"));
      if (i) {
        const appointment = plan.assignments.find(t=>t.subject==="faction");
        assert.ok(appointment.pending.includes("independent/faction/appointment"));
        assert.deepEqual(adjudication.support.positions.filter(p=>p.issue==="appointment").map(p=>p.stance).sort(),["oppose","support"]);
        assert.equal(adjudication.support.positions.filter(p=>p.issue==="investment" && p.stance==="support").length,2);
        assert.equal(ford.seat_id,representatives[Number(turn===3)]);
        if (turn>=3) {
          assert.equal(ford.action,"transfer");
          assert.equal(ford.previous,representatives[Number(turn===4)]);
        }
        for (const [subject,qty] of [["Ford",3],["GM-auto",2]]) {
          const command = bundle.commands.find(c=>c.authority_claim.principal_id===subject);
          assert.equal(command.authority_claim.seat_id,subject==="Ford" ? ford.seat_id : representatives[0]);
          assert.deepEqual(command.payload,{recipient:"union",qty});
        }
      }
      assert.equal(snapshot.actors.union.cash,120+5*i);
      assert.equal(snapshot.actors.Ford.cash,120-3*i);
      if (i===0) {
        assert.equal(snapshot.actors["Flint-workers"].cash,2);
        assert.equal(snapshot.claims["US-due"].last_paid,1);
        assert.ok(snapshot.actors["GM-auto"].inventory.parts>0);
      }
    }
    const sum = (role,key) => usage.reduce((n,r)=>n+r[role][key],0);
    console.log(name, { local:sum("local","requests"), dm:sum("dm","requests"), gm:sum("gm","total_requests"),
      elapsed_model_ms:sum("dm","duration_ms"), queued_ms:sum("dm","queue_ms"), operations:operations.length });
    return replay.map(r=>r.state_hash);
  } finally {
    rt.close();
  }
}

const reference = await inspect("full");
for (const mode of ["demand","resume"]) assert.deepEqual(await inspect(mode),reference);
console.log("开局和四次结算状态哈希一致，未漏办或重复办理。");
