import { DatabaseSync } from "node:sqlite";
import { canonicalizeJson, simulateTurn } from "@worldsim/core";
import { z } from "zod";
import { CampaignRuntime } from "./service.js";
import { digest } from "./store.js";
import { assembleScenario } from "./scenario-assembly.js";
import { checkScenarioData, checkSources, editScenario, type ScenarioChange, type ScenarioData, type ScenarioTable } from "./scenario-data.js";
import { pageOf, type ScenarioAtlas } from "./scenario-atlas.js";
import { assembleGeography } from "./scenario-geography.js";
import { economyAssumptions } from "./scenario-economy.js";
import { activeSettlementVersions } from "./node-archive.js";

export const scenarioHash = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const published = z.strictObject({ format:z.literal("world-scenario/1"), data:z.unknown(),
  opening_hash:scenarioHash, checksum:scenarioHash });
export type PublishedScenario = z.output<typeof published>;
const seal = (data:ScenarioData,opening_hash:string) => {
  const body = { format:"world-scenario/1" as const, data, opening_hash };
  return { ...body, checksum:digest(body) };
};

export function loadScenario(input:unknown, atlases: readonly ScenarioAtlas[]) {
  const {checksum,...body} = published.parse(input);
  if (checksum !== digest(body)) throw new Error("剧本校验摘要不符");
  const data = checkScenarioData(body.data);
  const atlas = atlases.find(a => a.summary.substrate_id === data.substrate_id);
  if (!atlas) throw new Error("请挂载与剧本内容标识一致的地理底图 " + data.substrate_id);
  const {opening} = assembleScenario(data,atlas);
  if (!opening || digest(opening.world) !== body.opening_hash) throw new Error("剧本重建的开局发生变化，请检查版本与输入");
  return { data,opening,mounted:atlas.mounted,checksum };
}

type Version = { version:number; data:ScenarioData };
const read = (raw:unknown) => checkScenarioData(JSON.parse(String(raw)));
const unavailable = "请先创建剧本，调用 gm_scenario_preview 并传 base_version=0、scenario 和 evidence";
const stale = "资料版本已变化，请读取 gm_scenario_status 后重新预览";

export class ScenarioWorkspace {
  readonly #db:DatabaseSync;
  readonly #atlases:readonly ScenarioAtlas[];

  constructor(file:string, atlases: readonly ScenarioAtlas[], imported?:unknown) {
    this.#atlases = atlases;
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout=3000;
        CREATE TABLE IF NOT EXISTS previews (hash TEXT PRIMARY KEY, base INTEGER NOT NULL, data TEXT NOT NULL, reason TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS accepted (version INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE REFERENCES previews(hash));
        CREATE TABLE IF NOT EXISTS checks (hash TEXT PRIMARY KEY, version INTEGER NOT NULL REFERENCES accepted(version),
          opening_hash TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0, rules TEXT);
      `);
      if (!this.#db.prepare("PRAGMA table_info(checks)").all().some(c => c.name === "rules"))
        this.#db.exec("ALTER TABLE checks ADD COLUMN rules TEXT");
      if (imported) {
        const { data,checksum } = loadScenario(imported,atlases);
        if (this.version()) throw new Error("导入须使用空白工作区");
        this.#db.exec("BEGIN IMMEDIATE");
        this.#db.prepare("INSERT INTO previews VALUES(?,0,?,?)").run(checksum,canonicalizeJson(data),"导入已发布剧本");
        this.#db.prepare("INSERT INTO accepted VALUES(1,?)").run(checksum);
        this.#db.exec("COMMIT");
      }
    } catch (error) { this.close(); throw error; }
  }

  close() { this.#db.close(); }
  version() {
    return Number(this.#db.prepare("SELECT COALESCE(MAX(version),0) AS v FROM accepted").get()!.v);
  }
  current(version=this.version()): Version {
    const row = this.#db.prepare("SELECT data FROM accepted JOIN previews USING(hash) WHERE version=?").get(version);
    if (!row) throw new Error(version ? "没有该已确认版本 " + version : unavailable);
    return { version,data:read(row.data) };
  }
  #draft(hash:string) {
    const draft = this.#db.prepare("SELECT base,data FROM previews WHERE hash=?").get(hash);
    if (!draft) throw new Error("预览不存在，请重新预览");
    return { version:Number(draft.base),data:read(draft.data) };
  }
  #atlas(key?:string) {
    const found = this.#atlases.find(a => a.summary.id === key || a.summary.substrate_id === key);
    if (!found) throw new Error("请选择已安装底图 " + this.#atlases.map(a => a.summary.id).join("、"));
    return found;
  }
  geography(map?:string,preview?:string) {
    const { data } = preview ? this.#draft(preview) : this.version() ? this.current() : { data:undefined };
    const atlas = this.#atlas(map ?? data?.substrate_id);
    if (data && atlas.summary.substrate_id === data.substrate_id) {
      const geo = assembleGeography(data,atlas);
      return { atlas,overlay:geo.world.overlay,findings:geo.findings };
    }
    if (preview) throw new Error("预览与所选底图不一致");
    return { atlas,overlay:null,findings:[] };
  }

  status() {
    const version = this.version();
    const current = version ? this.current() : undefined;
    const data = current?.data;
    const last = this.#db.prepare("SELECT hash,published FROM checks WHERE version=? AND rules=? ORDER BY rowid DESC LIMIT 1")
      .get(version,digest(activeSettlementVersions));
    const review = data && assembleScenario(data,this.#atlas(data.substrate_id)).review;
    const next = !data ? unavailable : review?.missing.length ? "补齐缺项，按需使用 gm_scenario_records 读取原行" :
      !last ? "gm_scenario_validate" : last.published ? "gm_scenario_launch" : "gm_scenario_publish";
    return { version, maps:this.#atlases.map(a => a.summary), scenario:data?.scenario ?? null,
      ...(review ?? { summary:{countries:0,zones:0,provinces:0,population:0,industries:0,seats:0} }),
      ...(last && { validation:last.hash, published:Boolean(last.published) }),next,
      revisions:this.#db.prepare(`SELECT version,reason FROM accepted JOIN previews USING(hash)
        ORDER BY version DESC LIMIT 10`).all() };
  }

  records(table:ScenarioTable,offset:number,limit:number,version?:number,preview?:string) {
    if (version && preview) throw new Error("请选择版本或预览摘要之一");
    const v = preview ? this.#draft(preview) : this.current(version);
    return { version:v.version,...(preview && {preview}),table,...pageOf<ScenarioData[ScenarioTable][number]>(v.data[table],{offset,limit}) };
  }

  preview(patch:ScenarioChange) {
    const base = this.version();
    if (base !== patch.base_version) throw new Error(stale);
    checkSources(patch.evidence.source);
    const current = base ? this.current().data : undefined;
    if (patch.restore_version && (patch.scenario || patch.upsert || patch.remove || patch.restore_version >= base))
      throw new Error("撤销只需指定当前版本、依据和较早的 restore_version");
    const atlas = this.#atlas(patch.scenario?.map ?? current?.substrate_id);
    const { data,changes } = patch.restore_version ?
      { data:this.current(patch.restore_version).data,changes:[{ action:"restore",version:patch.restore_version }] } :
      editScenario(current,patch,atlas.mounted.substrate_id);
    const { review } = assembleScenario(data,atlas);
    const reason = patch.evidence.source;
    const hash = digest({base,data,reason,review});
    this.#db.prepare("INSERT OR IGNORE INTO previews VALUES(?,?,?,?)").run(hash,base,canonicalizeJson(data),reason);
    return { committable:true, base_version:base, preview:hash,
      changed:changes.length, changes:changes.slice(0,100),
      ...(current && { before:assembleScenario(current,atlas).review.summary }),
      ...review, next:"可用 preview 查看地图和记录，再用 gm_scenario_commit 确认本批" };
  }

  commit(hash:string) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const accepted = this.#db.prepare("SELECT version FROM accepted WHERE hash=?").get(hash);
      let version = accepted && Number(accepted.version);
      if (!version) {
        const row = this.#draft(hash);
        if (this.version() !== row.version) throw new Error(stale);
        const { review } = assembleScenario(row.data,this.#atlas(row.data.substrate_id));
        const reason = this.#db.prepare("SELECT reason FROM previews WHERE hash=?").get(hash)!.reason;
        if (digest({base:row.version,data:row.data,reason,review}) !== hash) throw new Error("预览结果已变，请重新预览");
        version = row.version + 1;
        this.#db.prepare("INSERT INTO accepted VALUES(?,?)").run(version,hash);
      }
      this.#db.exec("COMMIT");
      return { version, preview:hash, next:"gm_scenario_status" };
    } catch (error) { this.#db.exec("ROLLBACK"); throw error; }
  }

  async validate(version:number) {
    if (version !== this.version()) throw new Error(stale);
    const { data } = this.current(version);
    const atlas = this.#atlas(data.substrate_id);
    const { opening,review } = assembleScenario(data,atlas);
    if (!opening) return { publishable:false,...review };
    const { world,settings,date,profiles } = opening;
    const rt = new CampaignRuntime(":memory:",undefined,undefined,atlas.mounted);
    try {
      const host = rt.initialize(settings,world,date);
      const seats = rt.atlasView(host,"main").seats.map(row => row.seat_id).sort();
      if (!seats.length || digest(seats) !== digest(Object.keys(profiles).sort())) throw new Error("当前任期和可绑定的行政席不一致");
    } finally { rt.close(); }
    const trial = await simulateTurn(world,{...activeSettlementVersions,recordRouteFlows:true,
      economy_version:"dynamic-market-v2",months:settings.months_per_turn!,start_date:date,
      substrate:settings.topology!,trade_agreements:world.trade_agreements ?? []});
    const residual = Math.max(0,...Object.entries(trial.conservation).filter(([k]) => k !== "tick").map(([,n]) => Math.abs(n)));
    if (!(residual < 1e-5)) throw new Error("开局试算守恒误差超限");
    if (version !== this.version()) throw new Error(stale);
    const hash = digest({ version,data,review,versions:activeSettlementVersions,trial:trial.state_hash });
    this.#db.prepare("INSERT OR IGNORE INTO checks(hash,version,opening_hash,rules) VALUES(?,?,?,?)")
      .run(hash,version,digest(world),digest(activeSettlementVersions));
    return { publishable:true,version,validation:hash,...review,trial:{ period_end:trial.months?.at(-1)?.date,max_residual:residual },
      next:"核对估计和地图后 gm_scenario_publish" };
  }

  publication(validation:string,forLaunch=false) {
    const check = this.#db.prepare("SELECT version,opening_hash,published FROM checks WHERE hash=? AND rules=?")
      .get(validation,digest(activeSettlementVersions));
    if (!check || Number(check.version) !== this.version()) throw new Error(stale);
    if (forLaunch && !check.published) throw new Error("须先发布剧本");
    const data = this.current().data;
    const output = seal(data,String(check.opening_hash));
    loadScenario(output,this.#atlases);
    return output;
  }
  markPublished(validation:string) {
    const result = this.#db.prepare("UPDATE checks SET published=1 WHERE hash=? AND version=(SELECT MAX(version) FROM accepted)").run(validation);
    if (!result.changes) throw new Error(stale);
  }
}

export const scenarioGuide = {
  flow:["gm_scenario_status","gm_scenario_geography","gm_scenario_preview","gm_scenario_map","gm_scenario_commit",
    "gm_scenario_validate","gm_scenario_publish","gm_scenario_launch"],
  skills:{dm:["decision-seat-play"],gm:["gm-turn-adjudication","gm-economy-audit"],political_review:"gm-politics-diplomacy"},
  batch:"同表 id 唯一，upsert 按完整行替换。每批要有 evidence，行内可覆盖。跨表引用须在同一批或之前存在。先提交不完整版本再补人口、产业及任职。撤销用 restore_version 预览历史版本，再确认生成新版。",
  map:"市场区 zones 是经济区，必选不重复的陆地。state_ids、province_ids、areas 取并集，依次排除 exclude_areas、exclude_states、exclude_provinces。areas 为多个 [左,上,右,下] 底图坐标框，地块标注点 label_point 在框内时选中，左上含右下不含。先将这些字段放在 gm_scenario_geography 的 selection 内配 view=provinces 核对数量和地块，gm_scenario_map 同参数高亮。录入时把 selection 内的字段放到 zones、districts、controls 行上。bounds 仅用于视窗相交检索。法定归属和实控默认同经济区国家，例外用 controls。行政区 districts 单独登记。每区一个经济节点，anchor 默认编号最小的地块。",
  offices:"每个 office 需明确人物。ai_agent 为方案 A 的行政席，rule 由规则或主持代管。默认无财政权，authority 的 fiscal 授予税率、预算和利率调节，trade 可签署双边协议。国库援助和贷款的付款国还需在签署职务授予 treaty_payment，贷款双方都要有。model 可引用本地模型编号，连接只从本机解析。各席共用 decision-seat-play 及本地主持规程。",
  government:"executive 最多一名人事审批者，parliament 或 council 需 chamber_size。人事变更的提案人须显式设置 proposer。参与审批的职位填写 approval_weight，集体制按法定过半。parties 为议会构成，席额按匿名任期登记，不直接开放组织席。",
  trade:"links 是单向，反向另填，capacity 为每月运输量，freight 为单位本币运费，tariff 为目的地本币单位关税，delay 为月份。agreements 引用连接两国的路线与从 1 开始的经济月序。",
  unknown:"未知项写 gaps，说明采用的估计。未知人口或产业未提供替代估计前不得发布。人口 0 和产业 [] 是显式事实。",
  economy:economyAssumptions,
  example:{ base_version:0, scenario:{title:"河谷",map:"grid",date:"1900-01-01"}, evidence:{status:"estimated",source:"合成示例"},
    upsert:{countries:[{id:"AA",name:"甲",system:"executive",currency:"A",exchange_rate:1}],
      zones:[{id:"west",country:"AA",name:"西区",state_ids:[1],population:1000,industries:[{good:"grain",monthly_output:1000}]}],
      offices:[{id:"chair",country:"AA",title:"主席",person:"李甲",authority:["fiscal","trade"]}] } },
};
