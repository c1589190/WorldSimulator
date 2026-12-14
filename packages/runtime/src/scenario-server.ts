import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { canonicalizeJson } from "@worldsim/core";
import { createSetupServer } from "./http.js";
import { page, atlasQuery, imageQuery, queryGeography, scenarioImage, pageOf } from "./scenario-atlas.js";
import { scenarioChange, tableName } from "./scenario-data.js";
import { selectLand } from "./scenario-geography.js";
import { ScenarioWorkspace, scenarioGuide, scenarioHash, type PublishedScenario } from "./scenario-workspace.js";

type StudioOptions = {
  mock: boolean;
  rounds: number;
  review: boolean;
  save:(name:string,content:Buffer) => void;
  launch:(scenario:PublishedScenario) => void;
};

export function createScenarioServer(workspace:ScenarioWorkspace, token:string, options:StudioOptions) {
  const confirmation = z.strictObject({validation:scenarioHash});
  let launching = false;
  return createSetupServer(token,response => {
    const server = new McpServer({ name:"worldsimulator-setup",version:"1.0.0" },{maxToolInputElements:100_000});
    function tool<S extends z.ZodObject>(name:string,description:string,schema:S,readOnly:boolean,
        execute:(input:z.output<S>) => unknown) {
      const inputSchema:z.ZodObject = schema;
      server.registerTool(name,{description,inputSchema,annotations:{readOnlyHint:readOnly}},async (input:unknown) => {
        try {
          if (launching) throw new Error("正在进入推演，请以新局主持凭证重新连接");
          const result = await execute(schema.parse(input));
          if (result && typeof result === "object" && "png" in result && Buffer.isBuffer(result.png)) {
            const {png,...detail} = result;
            return { content:[{type:"text" as const,text:JSON.stringify(detail)},
              {type:"image" as const,mimeType:"image/png",data:png.toString("base64")}] };
          }
          return {content:[{type:"text" as const,text:JSON.stringify(result)}]};
        } catch (error) {
          const message = error instanceof z.ZodError ? error.issues.slice(0,8).map(i => i.path.join(".")+" "+i.message).join("，") :
            error instanceof Error && !("code" in error) ? error.message.slice(0,1200) : "建局操作未完成，请检查输入、工作目录和有效版本";
          // Return domain errors to the authenticated editor, including CLI clients.
          return {content:[{type:"text" as const,text:JSON.stringify({ error:message,committable:false,
            publishable:false,next:"gm_scenario_status" })}]};
        }
      });
    }
    tool("gm_scenario_status","第一步。查看可用底图、已确认版本、缺项、席位和下一步。",z.strictObject({}),true,
      () => ({...workspace.status(),mock_llm:options.mock,rounds:options.rounds,political_review:options.review,
        guide:"gm_scenario_guide"}));
    tool("gm_scenario_guide","建局顺序、单位、估计、模板和最小示例。连接和凭证禁止填入剧本。",z.strictObject({}),true,
      () => scenarioGuide);
    tool("gm_scenario_geography","按底图、州、地区、法定归属或名称分页查询。指定 map 或 preview。selection 可按地块标注点框选并排除，选区字段可直接用于录入。",
      atlasQuery.extend({preview:scenarioHash.optional()}),true, args => {
        const {atlas,overlay} = workspace.geography(args.map,args.preview);
        return {map:atlas.summary.id,...queryGeography(atlas,args,overlay)};
      });
    tool("gm_scenario_map","绘制所选底图、归属、实控或区域 PNG。支持未提交的 preview。selection 高亮同一批选范围，bounds 仅控制视窗。返回图片及本局文件名。",
      imageQuery.extend({preview:scenarioHash.optional()}),false, async args => {
        const {atlas,overlay} = workspace.geography(args.map,args.preview);
        const land=args.selection && new Set(selectLand(atlas,{id:"选区",...args.selection}));
        const output = await scenarioImage(atlas.mounted.substrate,overlay,args,land);
        const file = "map-" + createHash("sha256").update(output.png).digest("hex") + ".png";
        options.save(file,output.png);
        return { file,...output };
      });
    tool("gm_scenario_audit","分页查询地块、分区、经济锚点和通道的拓扑提示。",z.strictObject({...page,
      preview:scenarioHash.optional()}),true,args => {
        const {findings} = workspace.geography(undefined,args.preview);
        const result = pageOf(findings,args);
        return {...result,rows:result.rows.map(({suggested_ops,province_ids,...row}) => ({
          ...row,count:province_ids.length,sample:province_ids.slice(0,30),
        }))};
      });
    tool("gm_scenario_records","分页读取已确认版本或指定预览的某张表，供修订、恢复和核对来源。",z.strictObject({
      ...page,table:tableName,version:z.int().positive().optional(),preview:scenarioHash.optional(),
    }),true,args => workspace.records(args.table,args.offset,args.limit,args.version,args.preview));
    tool("gm_scenario_preview","首批附 scenario。预览整批修改，upsert 按编号替换完整记录。可单独传 restore_version 预览撤销。失败不改当前版本。",
      scenarioChange,false,args => workspace.preview(args));
    tool("gm_scenario_commit","按预览摘要原子确认批次，相同预览可重试。",z.strictObject({preview:scenarioHash}),false,
      args => workspace.commit(args.preview));
    tool("gm_scenario_validate","在隔离世界核对开局、席位和空命令试算，返回发布依据。",z.strictObject({version:z.int().positive()}),false,
      args => workspace.validate(args.version));
    tool("gm_scenario_publish","确认当前校验，导出无凭证的可复用剧本。不会启动模型。",confirmation,false,({validation}) => {
      const result = workspace.publication(validation);
      const file = "scenario-" + result.checksum.slice(7) + ".json";
      options.save(file,Buffer.from(canonicalizeJson(result)));
      workspace.markPublished(validation);
      return { file,validation,opening_hash:result.opening_hash,checksum:result.checksum,next:"gm_scenario_launch" };
    });
    tool("gm_scenario_launch","结束建局并启动方案 A。先核对 status。使用真实供应商时须显式传 use_models=true，离线替身填 false。",
      confirmation.extend({use_models:z.boolean()}),false,({validation,use_models}) => {
        if (use_models !== !options.mock) throw new Error("模型调用确认与启动选项不符，请先查看 gm_scenario_status");
        const result = workspace.publication(validation,true);
        launching = true;
        response.once("finish",() => options.launch(result));
        response.once("close",() => { if (!response.writableFinished) launching = false; });
        return {launching:true,rounds:options.rounds,next:"用 credentials.json 连接局内 MCP；按方案 A 用 gm:wait 监听"};
      });
    return server;
  });
}
