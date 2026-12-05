import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Connect, type Plugin } from "vite";

function mountLocalMap(directory: string): Plugin {
  const serve: Connect.NextHandleFunction = (req, res, next) => {
    const path = req.url?.split("?")[0];
    const file = path === "/map/substrate.json" ? "substrate.json"
      : path === "/map/terrain.png" ? "terrain.png" : undefined;
    if (req.method !== "GET" || !file) {
      next();
      return;
    }
    const stream = createReadStream(resolve(directory, file));
    stream.once("error", () => {
      if (res.headersSent) res.destroy();
      else {
        res.statusCode = 404;
        res.end("本地底板读取失败。请核对 WORLDSIM_MAP_DIR 和编译输出。");
      }
    });
    stream.once("open", () => {
      res.setHeader("Content-Type", file === "terrain.png" ? "image/png" : "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Worldsim-Map-Source", "local");
      stream.pipe(res);
    });
    res.once("close", () => stream.destroy());
  };
  return {
    name: "worldsim-local-map",
    configureServer: server => { server.middlewares.use(serve); },
    configurePreviewServer: server => { server.middlewares.use(serve); },
  };
}

const localMap = process.env.WORLDSIM_MAP_DIR;
const runtime = process.env.WORLDSIM_RUNTIME_URL ?? "http://127.0.0.1:4140";
const proxy = { "/api/": { target: runtime }, "/observe/": { target: runtime }, "/events": { target: runtime, ws: true } };
export default defineConfig({
  plugins: localMap ? [mountLocalMap(resolve(process.env.INIT_CWD ?? process.cwd(), localMap))] : [],
  server: { host: "127.0.0.1", proxy },
  preview: { host: "127.0.0.1", proxy },
});
