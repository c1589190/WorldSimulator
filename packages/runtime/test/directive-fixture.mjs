import { applyGovernmentChange, importMilitaryFormation } from "@worldsim/core";
import { mandate } from "../../core/test/fixtures.mjs";
import { entries, opening } from "./formation-fixture.mjs";

export const date = "1936-01-01";
export const evidence = { source: "虚构组织章程", status: "verified" };
export const change = (operations, day = date, mode = "correction") =>
  ({ country: "A", date: day, reason: "核查组织负责人与办事权限", evidence, mode, operations });
const people = { finance: "林", chief: "林", first: "李", second: "何", desk: "明", west: "唐",
  inspector: "张", deputy: "吴", outsider: "冉", reviewer: "金" };
export const identity = office => ({ office, person: people[office], appointment: office + "-term" });
export const seat = office => "government:A/" + office;
export const power = (office, node_id, extra = {}, force = "east") =>
  ({ kind: "put_power", power: { id: "command-" + office, node: office, role: "command", subject: force,
    formation: { node_id, ...extra }, evidence } });
export function operations() {
  const all = Object.keys(people);
  return [
    { kind: "require_person_seats" },
    ...[...new Set(Object.values(people))].map(id => ({ kind: "put_person", person: { id, name: id + "某", evidence } })),
    ...all.flatMap(id => {
      const managed = id === "finance";
      const access = { mode: id === "first" ? "caretaker" : "human", actor_ids: managed ? ["office/east"] : [],
        read_actor_ids: ["office/east"], mandate_ids: managed ? ["pay"] : [], query_views: ["forces", "mandates", "map"],
        visible_node_ids: id === "outsider" ? [] : all, ...(managed ? { combined_offices: ["chief"] } : {}) };
      return [{ kind: "put_node", node: { id, name: "职务 " + id, kind: "office", parent: null, lawful: true,
        operational: true, evidence, ...(id !== "chief" && { access }) } },
      { kind: "assign", appointment: { id: id + "-term", person: people[id], office: id, kind: "incumbent", from: date, evidence } }];
    }),
    power("chief", "root"), power("first", "first"), power("second", "second"), power("desk", "desk"),
    power("west", "root", {}, "west"),
    ...[["finance", "propose"], ["reviewer", "approve"]].map(([node, role]) => ({
      kind: "put_power", power: { id: "discipline-" + role, node, role, subject: "review", evidence },
    })),
    { kind: "put_procedure", procedure: { id: "review", subject: "review", evidence,
      steps: [{ id: "sign", role: "approve", body: "reviewer", quorum: 1, threshold: 1 }] } },
  ];
}

export async function prepared() {
  const data = opening();
  let world = data.world;
  for (const entry of entries()) world = (await importMilitaryFormation(world, entry)).snapshot;
  world.actors["office/east"].cash = 100;
  world.mandates.pay = mandate("pay", "office/east", "transfer_money", "office/east", { principal_id: "office/east" });
  return { world, settings: { ...data.settings, economy_rules_version: "dynamic-market-v2" } };
}

export async function fixture() {
  const data = await prepared();
  return { ...data, world: applyGovernmentChange(data.world, change(operations(), date, "initialize")) };
}

export const order = (from, to, observers = []) => ({ kind: "order", actor: identity(from), recipient: identity(to),
  power_id: "command-" + from, force_id: "east", node_id: to, observers: observers.map(identity) });
