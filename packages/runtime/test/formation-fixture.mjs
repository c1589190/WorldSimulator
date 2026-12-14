import { compactWorld, newWorld } from "@worldsim/core";
import { actor, commodity, node, pop, zone } from "../../core/test/fixtures.mjs";

export const known = value => ({ status: "known", source: "合成清点单", value });
export const inventory = quantity => ({ coverage: "complete", evidence: { status: "known", source: "合成盘点" },
  items: [{ itemId: "box", name: "通用物资", quantity: known(quantity) }] });
const item = (nodeId, name, count, stock, children = []) =>
  ({ nodeId, name, personnel: known(count), equipment: inventory(stock), children });

export function entries() {
  return ["east", "west"].map(force_id => ({
    force_id, equipment_map: { box: "goods" },
    actual: { format: "orbat-native-v1", role: "actual", documentId: "list/" + force_id, date: "1936-01-01",
      root: item("root", force_id === "east" ? "东区办事处" : "西区办事处", 2, 1, [
        item("first", "第一组", 1, 0, [item("desk", "登记室", 3, 2)]), item("second", "第二组", 0, 0)]) },
    ideal: { format: "orbat-native-v1", role: "ideal", documentId: "model",
      root: item("root", "通用模板", 4, 2, [{ nodeId: "first", name: "待核人数", personnel: { status: "unknown" } }]) },
  }));
}

export function opening() {
  const world = newWorld();
  world.economy_month = 0;
  world.market_zones.A = zone("A", { goods: 1 });
  world.nodes.A = { ...node("A", "A"), province_id: 1 };
  world.commodities.goods = commodity("goods", "industrial", 1, { name: "通用物资" });
  world.commodities.private = commodity("private", "industrial", 1, { name: "未披露品类" });
  world.actors.cohort = pop("cohort", "A", { T0: 18 }, { name: "东区及西区人员" });
  world.actors.cohort.alloc_military.T0 = 12;
  world.actors.cohort.alloc_idle_domestic.T0 = 6;
  const owners = ["east", "west"];
  for (const [i, id] of owners.entries()) {
    const owner = "office/" + id;
    world.actors[owner] = actor(owner, "A", { inventory: { goods: 7 } });
    world.military_forces[id] = { id, name: i ? "西区单位" : "东区单位", country_id: "A", owner_org_id: owner,
      branch: "land", pop_id: "cohort", skill_tier: "T0", headcount: 6, equipment_stock: { goods: 3 }, province_id: i + 1 };
  }
  const settings = { spectators_enabled: true, months_per_turn: 1, measurements: { good_units: { goods: "箱" } },
    seats: owners.map(id => ({ seat_id: id, tier: 2, actor_ids: ["office/" + id], mandate_ids: [] })),
    scopes: owners.map(id => ({ seat_id: id, scope_id: "scope/" + id, owned_actor_ids: ["office/" + id],
      allowed_query_views: id === "east" ? ["map", "forces"] : ["map"], intel_channels: [] })),
  };
  return { settings, world: compactWorld(world) };
}
