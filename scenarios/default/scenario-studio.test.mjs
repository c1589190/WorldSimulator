import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { RuntimeMcpClient } from "@worldsim/runtime";

const json = async file => JSON.parse(await readFile(file,"utf8"));

function pilot(t,dir,...args) {
  const child = spawn(process.execPath,["scenarios/default/pilot-runner.mjs","--dir",dir,"--port","0",
    "--mock-llm","--no-ooc-feedback","--export-node",...args],
    {stdio:["ignore","ignore","pipe"],env:{...process.env,WORLDSIM_MAP_SUBSTRATE:""}});
  const done = once(child,"exit");
  const messages = createInterface({input:child.stderr});
  let tail = "";
  const first = Promise.withResolvers();
  messages.on("line",line => {
    tail = (tail+"\n"+line).slice(-900);
    if (line.includes('"phase":"authoring"')) first.resolve(JSON.parse(line));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  });
  const ended = async () => {
    const [rc] = await done;
    assert.equal(rc,0,tail);
  };
  return {ended,ready:() => Promise.race([first.promise,done.then(() => {throw new Error("建局服务未启动 "+tail);})])};
}

test("方案 A 公开建局 MCP 从空白到首回合，按剧本另开一局并接续原局", {timeout:120000}, async t => {
  await mkdir(".local",{recursive:true});
  const root = await mkdtemp(".local/studio-test-");
  const dir = join(root,"first");
  try {
    const editor = pilot(t,dir,"--author","--rounds","1");
    const {mcp,credentials} = await editor.ready();
    const {host} = await json(credentials);
    const gm = new RuntimeMcpClient(new URL(mcp),host,"studio-test");
    let file,opening_hash;
    try {
      await gm.connect();
      const call = (tool,input) => gm.call("gm_scenario_"+tool,input);
      const {example} = await call("guide");
      const {preview} = await call("preview",example);
      assert.ok(preview);
      await call("commit",{preview});
      const {validation} = await call("validate",{version:1});
      ({file,opening_hash} = await call("publish",{validation}));
      assert.equal((await call("launch",{validation,use_models:false})).launching,true);
    } finally { await gm.close(); }
    await editor.ended();
    const firstKey = (await json(join(dir,"credentials.json"))).host;
    assert.notEqual(host,firstKey);
    const finished = async (path,round,date) => {
      const files = (await readdir(path)).filter(file => file.startsWith("settlement-"));
      assert.equal(files.length,round);
      const all = await Promise.all(files.map(file => json(join(path,file))));
      assert.ok(all.some(s => s.sim_date === date));
      for (const s of all) {
        assert.ok(s.complete && s.published);
        assert.equal(s.report.submitted_seats,1);
        assert.equal(s.report.failed_seats,0);
        assert.equal(s.delivered.length,1);
      }
      assert.equal((await json(join(path,"opening-scenario.json"))).opening_hash,opening_hash);
    };
    await finished(dir,1,"1900-02-01");
    const rerun = join(root,"repeat");
    await pilot(t,rerun,"--scenario",join(dir,file),"--rounds","1").ended();
    await finished(rerun,1,"1900-02-01");
    assert.notEqual((await json(join(rerun,"credentials.json"))).host,firstKey);
    await pilot(t,dir,"--resume","--rounds","2").ended();
    await finished(dir,2,"1900-03-01");
  } finally { await rm(root,{recursive:true,force:true}); }
});
