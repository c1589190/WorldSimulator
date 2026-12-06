import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Id, MapSubstrate } from "@worldsim/core";

export interface MountedMapSubstrate {
  readonly substrate_id: Id;
  readonly substrate: MapSubstrate;
}

export function readMapSubstrate(file: string): MountedMapSubstrate {
  const contents = readFileSync(file);
  const substrate = JSON.parse(contents.toString("utf8")) as MapSubstrate;
  if (substrate?.schema_version !== 1 || !Array.isArray(substrate.provinces) || !Array.isArray(substrate.states) ||
    !Array.isArray(substrate.railways)) throw new Error("地图底图格式无效");
  return { substrate_id: "sha256:" + createHash("sha256").update(contents).digest("hex"), substrate };
}
