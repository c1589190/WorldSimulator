import { type CanonicalWorldSnapshot, compareIds } from "../snapshot.js";
import { type MapEditOperation, type ProvinceOperation, type EntityPolicy } from "./edit-types.js";
import { type MapIndex, controlAt, neighboringAssignment, bindingProvinces, type MapEndpoint, findMapPath, sortedProvinces, linkPathIssues, topologyDelta, mergeMapTopology, createMapIndex } from "../map-topology.js";
import { type MapTopology, type ProvinceControl } from "../spatial.js";
import { copyWorld, lookup, orderedValues, economicTick } from "../state.js";
import { fail, type PendingAnchor, requireSubstrate, withProvinces, selectMapProvinces, withEntities, write, different, makePatch, finalWorld } from "./patch.js";
import { type Id } from "../domain.js";
import { infrastructureMonth } from "../infrastructure.js";
import { firstFreightDay } from "../waterborne.js";
import { summarize } from "./summary.js";

export function previewMapEdit(snapshot: CanonicalWorldSnapshot, operations: readonly MapEditOperation[], index: MapIndex, base?: MapTopology) {
  const draft = copyWorld(snapshot);
  const overlay = draft.overlay;
  if (!overlay) fail("ERR_MAP_SUBSTRATE_REQUIRED", "当前节点没有地图叠层", "选择已有地图叠层的剧本。", null);
  const pending = new Map<number, PendingAnchor>();
  const bindingsEdited = new Map<Id, number>();
  const relocated = new Map<string, number>();
  const infrastructureProvinces = new Set<number>();
  const explicitlyRemoved = new Map<number, number>();
  const countries = new Set([...Object.values(draft.market_zones).map(zone => zone.country_id),
    ...Object.values(overlay.province_controls).flatMap(control => [control.controller_id])]);
  function land(id: number, op: number) {
    if (!Number.isSafeInteger(id) || id < 0) fail("ERR_MAP_VALIDATION", "无效省份编号", "提供非负整数省份编号。", op);
    const province = index.provinces.get(id);
    if (!province && !controlAt(draft, id)) {
      requireSubstrate(index, op);
      fail("ERR_MAP_UNKNOWN_REFERENCE", "未知省份 " + id, "从底图检索省份编号。", op, withProvinces([id]));
    }
    if (province && province.kind !== "land") fail("ERR_MAP_WATER_PROVINCE", "海域或湖泊不可登记实控 " + id,
      "选择陆地省份。海域可在通道路径内使用。", op, withProvinces([id]));
  }

  function select(selection: ProvinceOperation, op: number) {
    const ids = selectMapProvinces(draft, index, selection.selector, op);
    const limit = selection.max_provinces ?? 500;
    if (!ids.length) fail("ERR_MAP_EMPTY_SELECTION", "选择器未命中省份", "查询当前叠层并缩小或修订选择条件。", op);
    if (ids.length > limit) fail("ERR_MAP_CAP_EXCEEDED", `选中 ${ids.length} 省，超过上限 ${limit}`,
      "缩小选择范围，或核对覆盖范围后调高 max_provinces。", op);
    for (const id of ids) land(id, op);
    return ids;
  }

  function zone(id: Id, op: number) {
    return lookup(draft.market_zones, id) ?? fail("ERR_MAP_UNKNOWN_REFERENCE", "未知市场区 " + id,
      "指定已有市场区，或先新增该市场区。", op, withEntities([id]));
  }

  function recordLocations(provinces: readonly number[], op: number) {
    requireSubstrate(index, op, false);
    for (const province of provinces) {
      if (!index.provinces.has(province)) fail("ERR_MAP_UNKNOWN_REFERENCE", "设施或河段所在省份未见于底图",
        "核对底图省份编号。", op, withProvinces([province]));
      infrastructureProvinces.add(province);
    }
  }

  function changeControl(id: number, control: ProvinceControl, op: number, policy?: EntityPolicy) {
    zone(control.market_zone_id,op);
    if (!countries.has(control.controller_id)&&!["unknown","uncontrolled"].includes(control.controller_id)) {
      fail("ERR_MAP_ZONE_COUNTRY_MISMATCH", "实控方须已登记",
        "核对 controller_id 和 market_zone_id。", op, withProvinces([id]));
    }
    if (control.stat_region_id !== null && !lookup(overlay!.stat_regions, control.stat_region_id)) {
      fail("ERR_MAP_UNKNOWN_REFERENCE", "未知统计区 " + control.stat_region_id, "先新增统计区或将 stat_region_id 设为 null。", op);
    }
    const before = controlAt(draft, id);
    if (before && (before.market_zone_id !== control.market_zone_id ||
      before.controller_id !== control.controller_id)) {
      pending.set(id, { index: op, allowTransfer: policy === "cascade_with_transfer", allowRelocate: true });
    }
    write(overlay!.province_controls, String(id), control);
  }

  function merge(source: Id, target: Id, op: number) {
    const from = zone(source, op);
    const to = zone(target, op);
    if (source === target || from.country_id !== to.country_id || from.currency !== to.currency) {
      fail("ERR_MAP_ZONE_COUNTRY_MISMATCH", "合并须指定两个同国同币种市场区",
        "改选同一国家与同一币种的目标市场区。", op, withEntities([source, target]));
    }
    const remap = (id: Id) => id === source ? target : id;
    for (const [id, control] of Object.entries(overlay!.province_controls)) {
      if (control.market_zone_id === source) changeControl(Number(id), { ...control, market_zone_id: target }, op, "cascade_with_transfer");
    }
    for (const node of orderedValues(draft.nodes)) node.market_zone_id = remap(node.market_zone_id);
    for (const link of orderedValues(draft.transport_links)) {
      const changed = link.from_zone_id === source || link.to_zone_id === source;
      link.from_zone_id = remap(link.from_zone_id);
      link.to_zone_id = remap(link.to_zone_id);
      if (changed && link.from_zone_id === link.to_zone_id) {
        fail("ERR_MAP_NONCONTIGUOUS_PATH", "合并会产生通道自环 " + link.id,
          "改选无直接通道相连的市场区，保留在途货物及通道授权。", op, withEntities([link.id]));
      }
      for (const batch of link.in_transit) {
        batch.origin_zone = remap(batch.origin_zone);
        batch.target_zone = remap(batch.target_zone);
      }
    }
    to.prices = { ...from.prices, ...to.prices };
    to.price_caps = { ...from.price_caps, ...to.price_caps };
    for (const [good, priorities] of Object.entries(from.ration_tiers)) {
      write(to.ration_tiers, good, { ...priorities, ...lookup(to.ration_tiers, good) });
    }
    if (from.funded_shortfall) {
      to.funded_shortfall ??= {};
      for (const [good, amount] of Object.entries(from.funded_shortfall)) write(to.funded_shortfall, good,
        (lookup(to.funded_shortfall, good) ?? 0) + amount);
    }
    if (draft.monetary?.invoices) {
      const invoices = new Map<string, NonNullable<typeof draft.monetary.invoices>[number]>();
      for (const invoice of draft.monetary.invoices) {
        const adjusted = { ...invoice, from_zone: remap(invoice.from_zone), to_zone: remap(invoice.to_zone) };
        if (adjusted.from_zone === adjusted.to_zone) continue;
        const key = JSON.stringify([adjusted.from_zone, adjusted.to_zone, adjusted.good_id ?? null]);
        const prior = invoices.get(key);
        if (prior && different(prior, adjusted)) fail("ERR_MAP_VALIDATION", "合并后的跨区报价冲突",
          "选用报价条款一致的市场区。", op, withEntities([source, target]));
        invoices.set(key, adjusted);
      }
      draft.monetary.invoices = [...invoices.values()];
    }
    for (const state of Object.values(draft.state_economy ?? {})) {
      const regulation = state.regulation;
      if (regulation.wage_priority_zones?.includes(source)) regulation.wage_priority_zones = [...new Set(regulation.wage_priority_zones.map(remap))];
      const wage = lookup(regulation.minimum_wages, source);
      if (wage !== undefined) {
        write(regulation.minimum_wages, target, Math.max(lookup(regulation.minimum_wages, target) ?? 0, wage));
        delete regulation.minimum_wages[source];
      }
    }
    delete draft.market_zones[source];
  }

  operations.forEach((operation, i) => {
    switch (operation.kind) {
      case "assign_provinces": {
        const selected = select(operation, i);
        const assignments = selected.map(id => {
          const existing = controlAt(draft, id);
          const inferred = operation.infer_from_neighbors ? neighboringAssignment(draft, index, id,
            () => true) : undefined;
          const market = operation.market_zone_id ?? inferred?.market_zone_id ?? existing?.market_zone_id;
          if (!market) fail("ERR_MAP_UNKNOWN_REFERENCE", "缺少市场区，邻接归属无唯一多数",
            "显式指定 market_zone_id，或缩小推断范围。", i, withProvinces([id]));
          return { market_zone_id: market,
            controller_id: operation.controller_id ?? inferred?.controller_id ?? zone(market, i).country_id,
            stat_region_id: operation.stat_region_id === undefined ? existing?.stat_region_id ?? null : operation.stat_region_id };
        });
        selected.forEach((id, index) => changeControl(id, assignments[index]!, i, operation.entity_policy));
        break;
      }
      case "unassign_provinces":
        for (const id of select(operation, i)) {
          if (!controlAt(draft, id)) continue;
          if (operation.anchor_guard !== "relocate") {
            const links = Object.entries(overlay.transport_link_bindings).filter(([, binding]) =>
              bindingProvinces(index, binding).includes(id)).map(([key]) => key);
            if (links.length) fail("ERR_MAP_ENTITY_ANCHORED", "省份锚定了运输通道",
              "设置 anchor_guard: relocate 并为受影响通道绑定新路径。", i, { ...withProvinces([id]), ...withEntities(links) });
          }
          pending.set(id, { index: i, allowTransfer: false, allowRelocate: operation.anchor_guard === "relocate" });
          explicitlyRemoved.set(id, i);
          delete overlay.province_controls[String(id)];
        }
        break;
      case "reassign_zone":
        for (const id of select(operation, i)) {
          const control = controlAt(draft, id);
          if (!control) fail("ERR_MAP_UNKNOWN_REFERENCE", "待改划省份未登记归属 " + id, "先执行 assign_provinces。", i, withProvinces([id]));
          changeControl(id, { ...control,
            controller_id: operation.controller_id ?? zone(operation.market_zone_id, i).country_id,
            market_zone_id: operation.market_zone_id }, i, operation.entity_policy);
        }
        break;
      case "upsert_market_zone": {
        const id = operation.market_zone_id;
        const before = lookup(draft.market_zones, id);
        if (!countries.has(operation.country_id)) fail("ERR_MAP_UNKNOWN_REFERENCE", "市场区的国家未登记",
          "指定已存在的国家。", i, withEntities([operation.country_id]));
        if (before && (before.country_id !== operation.country_id || before.currency !== operation.currency)) {
          fail("ERR_MAP_ZONE_COUNTRY_MISMATCH", "既有市场区包含原币账簿和国家引用",
            "新增目标市场区，再显式迁移获准省份。", i, withEntities([id]));
        }
        const prices = operation.prices ?? before?.prices ?? {};
        if (Object.entries(prices).some(([good, price]) => !lookup(draft.commodities, good) || !Number.isFinite(price) || price <= 0)) {
          fail("ERR_MAP_VALIDATION", "市场标价引用未知商品或包含无效价格", "仅填写已登记商品的正数报价。", i, withEntities([id]));
        }
        const rate = operation.exchange_rate ?? before?.exchange_rate ?? lookup(draft.monetary?.rates ?? {}, operation.currency)?.rate ?? 1;
        if (!Number.isFinite(rate) || rate <= 0) fail("ERR_MAP_VALIDATION", "汇率须为正数", "检查 exchange_rate。", i);
        write(draft.market_zones, id, { price_caps: {}, ration_tiers: {}, price_history: [], ...before,
          id, name: operation.name, country_id: operation.country_id, currency: operation.currency, exchange_rate: rate, prices });
        break;
      }
      case "merge_market_zones": merge(operation.source_zone_id, operation.target_zone_id, i); break;
      case "upsert_stat_region": {
        const id = operation.stat_region_id;
        const old = lookup(overlay.stat_regions, id);
        if (operation.selector) {
          const provinces = new Set(select({ selector: operation.selector, max_provinces: operation.max_provinces }, i));
          for (const province of provinces) if (!controlAt(draft, province)) fail("ERR_MAP_UNKNOWN_REFERENCE",
            "统计区包含未归属省份", "先登记归属，或调整统计区选择器。", i, withProvinces([province]));
          for (const [key, control] of Object.entries(overlay.province_controls)) {
            if (provinces.has(Number(key))) control.stat_region_id = id;
            else if (control.stat_region_id === id) control.stat_region_id = null;
          }
        }
        write(overlay.stat_regions, id, { id, name: operation.name, evidence_level: operation.evidence_level, source: operation.source,
          province_ids: old?.province_ids ?? [] });
        break;
      }
      case "delete_stat_region":
        if (!lookup(overlay.stat_regions, operation.stat_region_id)) fail("ERR_MAP_UNKNOWN_REFERENCE", "待删除统计区不存在",
          "查询后指定有效的统计区编号。", i, withEntities([operation.stat_region_id]));
        delete overlay.stat_regions[operation.stat_region_id];
        for (const control of Object.values(overlay.province_controls)) {
          if (control.stat_region_id === operation.stat_region_id) control.stat_region_id = null;
        }
        break;
      case "upsert_river_segment": {
        const { river } = operation;
        recordLocations(river.province_ids, i);
        const infrastructure = overlay.infrastructure ??= { schema_version: 1 };
        const rivers = infrastructure.rivers ??= {};
        const prior = lookup(rivers, river.id);
        if (prior && river.version <= prior.version) fail("ERR_MAP_VALIDATION", "河段修订须使用更高版本",
          "读取现有河段版本后重新提交草稿。", i, withEntities([river.id]));
        write(rivers, river.id, structuredClone(river));
        break;
      }
      case "upsert_transport_facility": {
        const { facility, revision } = operation;
        recordLocations(facility.province_ids, i);
        const infrastructure = overlay.infrastructure ??= { schema_version: 1 };
        const facilities = infrastructure.facilities ??= {};
        const old = lookup(facilities, facility.id);
        if (revision.effective_from_month < infrastructureMonth(draft)) fail("ERR_MAP_VALIDATION",
          "设施的新修订须在当前或未来月份生效", "从更早的节点分支，或指定当前及未来的月份。", i, withEntities([facility.id]));
        write(facilities, facility.id, { ...structuredClone(facility),
          revisions: [...old?.revisions ?? [], structuredClone(revision)] });
        break;
      }
      case "configure_waterborne": {
        if (!draft.freight_network || (draft.waterborne && draft.waterborne.epoch_day !== operation.epoch_day)) fail("ERR_MAP_VALIDATION",
          "须启用实体运输，并沿用已登记的水运日历", "选用实体履约剧本并核对开局日期。", i);
        draft.waterborne ??= { schema_version: 1, epoch_day: operation.epoch_day, waterways: {}, vessels: {}, voyages: {}, berths: {} };
        break;
      }
      case "set_waterborne_port":
      case "upsert_waterway":
      case "upsert_vessel":
      case "set_vessel_service":
      case "upsert_voyage_candidate": {
        const fleet = draft.waterborne;
        if (!fleet) fail("ERR_MAP_VALIDATION", "当前剧本尚未登记水运日历", "在同一草稿先登记水运日历。", i);
        if (operation.kind === "set_waterborne_port") {
          write(fleet.berths, operation.port_id, operation.berths);
          if (operation.storage_limit !== undefined) write(fleet.storage ??= {}, operation.port_id, operation.storage_limit);
        } else if (operation.kind === "upsert_waterway") {
          const route = operation.waterway;
          if (different(route, lookup(fleet.waterways, route.id)) && Object.values(fleet.voyages).some(voyage =>
            voyage.link_id === route.id && voyage.stage !== "candidate" && voyage.stage !== "cancelled")) fail("ERR_MAP_VALIDATION",
            "航段已有承诺或履约记录", "登记新航段以保留历史通道。", i, withEntities([route.id]));
          write(fleet.waterways, route.id, structuredClone(route));
        } else if (operation.kind === "upsert_vessel") {
          const ship = operation.vessel;
          if (different(ship, lookup(fleet.vessels, ship.id)) && Object.values(fleet.voyages).some(voyage =>
            voyage.vessel_id === ship.id && voyage.stage !== "candidate" && voyage.stage !== "cancelled")) fail("ERR_MAP_VALIDATION",
            "船舶已有承诺或履约记录", "使用船舶工况操作，船位沿航次更新。", i, withEntities([ship.id]));
          write(fleet.vessels, ship.id, structuredClone(ship));
        } else if (operation.kind === "set_vessel_service") {
          const ship = lookup(fleet.vessels, operation.vessel_id);
          if (!ship) fail("ERR_MAP_UNKNOWN_REFERENCE", "船舶未登记", "查询船舶台账。", i, withEntities([operation.vessel_id]));
          ship.out_of_service = operation.out_of_service;
        } else {
          const { public_service, ...data } = operation.voyage;
          const previous = lookup(fleet.voyages, data.id);
          const nextDay = firstFreightDay(fleet.epoch_day, economicTick(draft) + 1);
          if ((previous && previous.stage !== "candidate") || data.departure_day < nextDay) fail("ERR_MAP_VALIDATION",
            "仅可修改尚未承诺且未过期的候选班次", "已承诺航次通过运营命令取消。", i, withEntities([data.id]));
          write(fleet.voyages, data.id, { ...structuredClone(data), stage: "candidate",
            ...(public_service === undefined ? {} : { public_service }) });
        }
        break;
      }
      case "bind_transport_link": {
        requireSubstrate(index, i, false);
        const id = operation.link_id;
        const link = lookup(draft.transport_links, id);
        if (!link) fail("ERR_MAP_UNKNOWN_REFERENCE", "未知通道 " + id, "从地图摘要或通道审计取得编号。", i, withEntities([id]));
        const prior = lookup(overlay.transport_link_bindings, id);
        const route = operation.auto_route;
        const endpoint = (market_zone_id: Id, province_id: number | undefined): MapEndpoint =>
          province_id !== undefined && controlAt(draft, province_id)?.market_zone_id === market_zone_id
            ? { province_id } : { market_zone_id };
        const result = route ? findMapPath(draft, index, route.from ?? endpoint(link.from_zone_id, prior?.province_chain[0]),
          route.to ?? endpoint(link.to_zone_id, prior?.province_chain.at(-1)), route.mode, route.prefer_rail, true) : undefined;
        if (result && !result.reachable) fail("ERR_MAP_NONCONTIGUOUS_PATH", "自动寻路失败 " + result.reason,
          "核对起止点、地图覆盖和路径模式。", i, withEntities([id]));
        const path = operation.province_chain ?? result?.province_chain ?? prior?.province_chain;
        if (!path || Boolean(operation.province_chain && route)) fail("ERR_MAP_NONCONTIGUOUS_PATH",
          "须指定一种路径来源", "提供 province_chain 或 auto_route。", i, withEntities([id]));
        const allowed = operation.allowed_controller_ids ?? prior?.allowed_controller_ids;
        const required = operation.required_controller_ids ?? prior?.required_controller_ids;
        if ((allowed ?? []).some(country => !countries.has(country)) || Object.values(required ?? {}).some(country => !countries.has(country))) {
          fail("ERR_MAP_UNKNOWN_REFERENCE", "通行条件引用未登记的实控国", "核对允许或必需的实控国编号。", i, withEntities([id]));
        }
        write(overlay.transport_link_bindings, id, { railway_ids: [...new Set(operation.railway_ids ?? result?.railway_ids ??
          (operation.province_chain ? [] : prior?.railway_ids ?? []))].sort(compareIds),
          railway_scope: "segments", province_chain: [...path], through_province_ids: sortedProvinces(operation.through_province_ids ??
            prior?.through_province_ids ?? []), mandate_id: operation.mandate_id === undefined ? prior?.mandate_id ?? null : operation.mandate_id,
          ...(allowed ? { allowed_controller_ids: [...new Set(allowed)].sort(compareIds) } : {}),
          ...(required ? { required_controller_ids: { ...required } } : {}) });
        bindingsEdited.set(id, i);
        break;
      }
      case "relocate_anchor": {
        const { entity_id: id, province_id: province, entity_type: type } = operation;
        land(province, i);
        const entity = type === "node" ? lookup(draft.nodes, id) : lookup(draft.military_forces, id);
        if (!entity) fail("ERR_MAP_UNKNOWN_REFERENCE", "未知锚定实体 " + id, "核对实体类型和编号。", i, withEntities([id]));
        const control = controlAt(draft, province);
        if (!control) fail("ERR_MAP_ENTITY_ANCHORED", "新锚点未登记归属", "先为目标省份登记归属。", i, withProvinces([province]));
        if (type === "node" && draft.nodes[id]!.market_zone_id !== control.market_zone_id &&
          operation.entity_policy !== "cascade_with_transfer") fail("ERR_MAP_ENTITY_ANCHORED", "重定位会跨市场区迁移节点",
          "改选本市场区锚点，或明确 cascade_with_transfer。", i, { ...withProvinces([province]), ...withEntities([id]) });
        if (entity.province_id !== province) relocated.set(type + "/" + id, i);
        entity.province_id = province;
        break;
      }
    }
  });

  const anchors = [
    ...orderedValues(draft.nodes).map(node => ({ type: "node", id: node.id, province: node.province_id, zone: node.market_zone_id,
      original: snapshot.nodes[node.id]?.province_id })),
    ...orderedValues(draft.military_forces).map(force => ({ type: "military_force", id: force.id, province: force.province_id, zone: null,
      original: snapshot.military_forces[force.id]?.province_id })),
  ];
  for (const { type, id, province, zone, original } of anchors) {
    const moved = relocated.get(type + "/" + id);
    const last = original != null ? pending.get(original) : undefined;
    if (moved === undefined && !last) continue;
    const previous = original == null ? undefined : controlAt(snapshot, original);
    const control = province === null ? undefined : controlAt(draft, province);
    if (!control || (last && moved !== undefined && !last.allowRelocate) ||
      (last && moved === undefined && ((type === "military_force" && previous?.controller_id !== control.controller_id) ||
        (zone && zone !== control.market_zone_id && !last.allowTransfer)))) {
      fail("ERR_MAP_ENTITY_ANCHORED", "地图改划仍影响锚定实体 " + id,
        "显式重定位实体。节点同国跨区可选择 cascade_with_transfer；撤销归属需声明 anchor_guard: relocate。", last?.index ?? moved ?? null,
        { ...withProvinces(sortedProvinces([original, province].filter((value): value is number => value != null))), ...withEntities([id]) });
    }
  }
  const memberships = new Map<Id, number[]>();
  for (const [key, control] of Object.entries(overlay.province_controls)) {
    if (control.stat_region_id === null) continue;
    if (!lookup(overlay.stat_regions, control.stat_region_id)) fail("ERR_MAP_UNKNOWN_REFERENCE", "省份引用未登记统计区",
      "补充统计区或清除省份引用。", null, withProvinces([Number(key)]));
    const group = memberships.get(control.stat_region_id) ?? [];
    group.push(Number(key));
    memberships.set(control.stat_region_id, group);
  }
  for (const region of Object.values(overlay.stat_regions)) region.province_ids = sortedProvinces(memberships.get(region.id) ?? []);
  const referenced = new Set([...Object.keys(overlay.province_controls).map(Number), ...infrastructureProvinces]);
  const rails = new Set<Id>();
  for (const [id, binding] of Object.entries(overlay.transport_link_bindings)) {
    const provinces = bindingProvinces(index, binding);
    const edited = bindingsEdited.get(id);
    for (const province of provinces) {
      const removed = explicitlyRemoved.get(province);
      if (removed !== undefined && !controlAt(draft, province)) fail("ERR_MAP_ENTITY_ANCHORED", "省份仍锚定通道 " + id,
        "在同一草稿中先为通道绑定新的连续路径。", removed, { ...withProvinces([province]), ...withEntities([id]) });
    }
    if (edited !== undefined) {
      const issues = linkPathIssues(draft, index, id);
      if (issues.length) fail("ERR_MAP_NONCONTIGUOUS_PATH", "通道绑定不符合完整性规则 " + issues.join("、"),
        "核对通道端点市场区、连续邻接、铁路区段和通行关口。", edited,
        { ...withProvinces(provinces), ...withEntities([id]) });
    }
    for (const province of provinces) referenced.add(province);
    for (const rail of binding.railway_ids) rails.add(rail);
  }
  const delta = topologyDelta(base, index, referenced, rails);
  const topology = delta.provinces.length || delta.railways.length ? mergeMapTopology(base, delta) : base;
  const patch = makePatch(snapshot, draft);
  if (![patch.controls, patch.regions, patch.zones, patch.links, patch.bindings, patch.nodes, patch.forces, patch.regulation]
    .some(updates => updates.length) && !patch.invoices && !patch.infrastructure_delta && !patch.waterborne_delta) fail("ERR_MAP_NO_CHANGE", "草稿没有产生地图变更",
    "核对当前叠层或调整操作。", null);
  const final = finalWorld(snapshot, patch, topology);
  const summary = summarize(snapshot, final, patch, index.provinces.size ? index : createMapIndex(topology));
  const introduced = summary.defects.introduced.filter(finding => finding.severity === "error");
  if (introduced.length) {
    const first = introduced[0]!;
    const operation = first.entity_ids?.map(id => bindingsEdited.get(id)).find(index => index !== undefined) ??
      first.province_ids.map(id => pending.get(id)?.index).find(index => index !== undefined);
    fail(first.kind === "link_path_integrity" ? "ERR_MAP_NONCONTIGUOUS_PATH" : "ERR_MAP_ENTITY_ANCHORED",
      "地图编辑新增引用缺陷 " + first.reason, "根据审计重新绑定通道或重定位实体。", operation ?? null,
      { ...withProvinces(first.province_ids), ...(first.entity_ids ? withEntities(first.entity_ids) : {}) }, summary);
  }
  return { snapshot: final.snapshot, resolved_patch: patch, topology_delta: delta, diff_summary: summary };
}
