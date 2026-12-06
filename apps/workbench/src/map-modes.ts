import type { ProvinceControl, ProvinceKind } from "@worldsim/core";

export type Surface = "terrain" | "owner" | "controller" | "market" | "price";
export type Mode = "province" | "state" | "railway" | "supply" | "market" | "link" | "force" | "country";
export type Selection = { readonly mode: Mode; readonly id: string; readonly province?: number };

type ProvincePick = { id: number; kind: ProvinceKind };
type MapModeSpec = {
  readonly target: "province" | "country" | "market";
  readonly control?: "owner_id" | "controller_id" | "market_zone_id";
  readonly preview: "place" | "ownership" | "control" | "market" | "price";
};

export const mapModes: Readonly<Record<Surface, MapModeSpec>> = {
  terrain: { target: "province", preview: "place" },
  owner: { target: "country", control: "owner_id", preview: "ownership" },
  controller: { target: "country", control: "controller_id", preview: "control" },
  market: { target: "market", control: "market_zone_id", preview: "market" },
  price: { target: "market", control: "market_zone_id", preview: "price" },
};

export function surfacePick(surface: Surface, province: ProvincePick, control?: Readonly<ProvinceControl>, drill = false): Selection | null {
  const spec = mapModes[surface];
  if (drill || spec.target === "province") return { mode: "province", id: String(province.id), province: province.id };
  const id = province.kind === "land" && spec.control ? control?.[spec.control] : undefined;
  return id ? { mode: spec.target, id, province: province.id } : null;
}
