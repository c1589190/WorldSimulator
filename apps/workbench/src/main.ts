import type { MapSubstrate, ProvinceKind } from "@worldsim/core";
import type { AtlasTimeline, AtlasView, MapMarket, RoundStatus } from "@worldsim/runtime";
import {
  action, amount, appendDecisions, appendNextRound, countriesFor, countryName, decisionDetails, forceNames, geographicName, renderEntities, routeStatus, seatName, showFields, text,
  timelineControls, type CountryEntity, type Entity, type EntityTab, type Field, type OpenAction, type RouteFilter,
} from "./atlas-windows.js";
import { mountDashboard } from "./dashboard.js";
import { MapView, type Mode, type Selection, type Surface } from "./map-view.js";
import { RuntimeClient } from "./runtime-client.js";
import { mapWindows } from "./windows.js";
import "./style.css";

const byId = <T extends HTMLElement>(id: string) => document.querySelector<T>("#" + id)!;
const count = new Intl.NumberFormat("zh-CN");
const kinds: Record<ProvinceKind, string> = { land: "陆地", sea: "海域", lake: "湖泊" };
const terrainNames: Readonly<Record<string, string>> = {
  plains: "平原", forest: "森林", hills: "丘陵", mountain: "山地", desert: "荒漠", marsh: "沼泽",
  urban: "城市", jungle: "丛林", lakes: "湖泊", ocean: "海洋",
};
const modeNames: Record<Mode, string> = { province: "省份", state: "州", railway: "铁路", supply: "补给节点",
  market: "市场区", link: "通道", force: "部队" };
const tabs: Record<EntityTab, string> = { countries: "国家", forces: "部队", seats: "决策席", logistics: "运输通道" };
const audiences = { host: "主持", spectator: "观战", seat: "席位" };
const batchStatus = { stranded: "滞留", unavailable: "到货受阻", in_transit: "在途", arrived: "到货" };
type Inspection = Entity | { kind: "place"; selection: Selection };

function index<T extends { readonly id: number | string }>(values: readonly T[]) {
  return new Map(values.map(item => [String(item.id), item]));
}

interface SceneSession {
  client: RuntimeClient;
  timeline?: AtlasTimeline;
  selected?: string;
  status?: RoundStatus;
  panels?: ReturnType<typeof mountDashboard>;
  socket?: WebSocket;
  poll?: number;
  reads: number;
}

function attach(map: MapSubstrate) {
  const windows = mapWindows(document.querySelector<HTMLElement>("main")!);
  const canvas = byId<HTMLCanvasElement>("map");
  const details = byId("inspection");
  const search = byId<HTMLFormElement>("lookup");
  const lookup = byId<HTMLInputElement>("lookup-id");
  const searchResult = byId("search-hits");
  const searchStatus = byId("lookup-status");
  const connection = byId<HTMLFormElement>("connection");
  const connStatus = byId("connection-status");
  const errorStatus = byId("connection-error");
  const disconnect = byId<HTMLButtonElement>("disconnect");
  const ledger = byId<HTMLButtonElement>("open-ledger");
  const adjudication = byId<HTMLButtonElement>("open-adjudication");
  const tabButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-entities]")];
  const modeButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-mode]")];
  const surface = byId<HTMLSelectElement>("surface");
  const good = byId<HTMLSelectElement>("price-good");
  const priceCurrency = byId<HTMLSelectElement>("price-currency");
  const priceField = byId("price-field");
  const priceLegend = byId("price-legend");
  const terrainBorders = byId<HTMLInputElement>("terrain-borders");
  const routeMarker = byId<HTMLInputElement>("routes-layer");
  const routeFilter = byId<HTMLSelectElement>("route-filter");
  const forceMarker = byId<HTMLInputElement>("forces-layer");
  const focus = byId<HTMLButtonElement>("focus-scenario");

  const provinces = index(map.provinces);
  const states = index(map.states);
  const regions = index(map.strategic_regions);
  const tracks = index(map.railways);
  const hubs = index(map.supply_nodes);
  let scene: AtlasView | null = null;
  let countries = new Map<string, CountryEntity>();
  let selected: Inspection | null = null;
  let tab: EntityTab = "countries";
  let mode: Mode = "province";
  let live: SceneSession | null = null;
  let framed = false;
  let firstEntityList = true;
  let observerAvailable = false;

  const placeName = (id: number) => geographicName(provinces.get(String(id))?.name ?? String(id));
  const marketName = (id: string) => scene?.map.markets[id]?.name ?? id;
  const goodName = (id: string) => scene?.map.goods[id] ?? id;
  const goodUnit = (id: string) => scene?.map.good_units?.[id];
  const priceUnit = (currency: string, id: string) => `${currency || "币种未登记"}/${goodUnit(id) ?? "实物单位未登记"}`;
  const goodQuantity = (id: string, qty: number) => `${goodName(id)} ${amount.format(qty)} ${goodUnit(id) ?? "单位未登记"}`;
  const quantities = (items: Readonly<Record<string, number>> | null, empty: string) =>
    items === null ? "旧档案缺少分段记录" :
      Object.entries(items).map(([id, qty]) => goodQuantity(id, qty)).join("、") || empty;
  const prices = (market: MapMarket): Field[] => Object.entries(market.prices ?? {}).map(([id, price]) =>
    [goodName(id), `${amount.format(price)} ${priceUnit(market.currency, id)}`]);
  const open = (entity: Entity) => {
    if (entity.kind === "force" || entity.kind === "link") {
      chooseMode("province");
      view.selectEntity(entity.kind, entity.id);
    } else view.clearSelection();
    view.selectCountry(entity.kind === "country" ? entity.id : null);
    selected = entity;
    updateBorderLegend();
    drawDetail();
    windows.show("details-window");
  };

  function drawDetail() {
    if (!selected) { details.replaceChildren(text("p", "点击地块、兵牌或通道查看详情。", "empty")); return; }
    const geo = selected.kind === "place" ? selected.selection : undefined;
    if (selected.kind === "country") {
      const country = countries.get(selected.id);
      if (country) {
        const parcels = [...new Set([...country.territory, ...country.controls])];
        const actions: OpenAction[] = parcels.length ? [{ label: "定位辖区", run: () => view.frameProvinces(parcels) }] : [];
        for (const seat of country.seats) actions.push({ label: seatName(seat), run: () => open({ kind: "seat", id: seat.seat_id }) });
        showFields(details, country.name, [["国家标识", country.id], ["法定归属", count.format(country.territory.length) + " 省"],
          ["战时实控", count.format(country.controls.length) + " 省"], ["范围", "当前节点可见辖区"],
          ["可见部队", String(country.forces.length)]], actions,
        [{ title: "市场区", entries: country.markets.map(market => market.name) }]);
        return;
      }
    } else if (selected.kind === "seat") {
      const seat = scene?.seats.find(item => item.seat_id === (selected?.kind === "seat" ? selected.id : ""));
      if (seat && scene) {
        const fields = decisionDetails(seat, scene.decision_turn);
        const actions = seat.countries.map(id => ({ label: countryName(id), run: () => open({ kind: "country", id }) }));
        showFields(details, seatName(seat), fields, actions);
        appendDecisions(details, seat, goodUnit);
        if (scene.next_round) appendNextRound(details, scene.next_round, seat);
        return;
      }
    } else {
      const kind = geo?.mode ?? selected.kind;
      const id = geo?.id ?? (selected.kind === "place" ? selected.selection.id : selected.id);
      if (kind === "force") {
        const force = scene?.map.forces.find(item => item.id === id);
        if (force) {
          showFields(details, force.name, [["所属国", countryName(force.country_id)], ["兵种", forceNames[force.branch] ?? force.branch],
            ["驻地", placeName(force.province_id)], ["兵力", count.format(force.headcount) + " 人"],
            ...Object.entries(force.equipment_stock).map(([goodId, qty]) => [goodName(goodId), amount.format(qty)] as const)],
          [{ label: "定位驻地", run: () => locate("force", id) }, { label: "所属国", run: () => open({ kind: "country", id: force.country_id }) }]);
          return;
        }
      } else if (kind === "link") {
        const link = scene?.map.links.find(item => item.id === id);
        if (link) {
          const fields: Field[] = [["通行状态", routeStatus(link)], ["观察期", `T${link.as_of_turn}`]];
          const loadUnit = scene?.map.transport_load_unit ?? "载荷单位";
          if (link.capacity !== undefined) fields.push(["当期运力上限", `${amount.format(link.capacity)} ${loadUnit}/季`]);
          if (link.blocker) {
            const blocker = link.blocker;
            const labels = { no_capacity: "无有效运力", missing_permit: "缺少生效的通行授权",
              required_permit: "指定通行授权失效", veto: "通行权被否决" };
            fields.push(["阻断原因", blocker.reason === "province"
              ? `${placeName(blocker.province_id)}的实控状态不满足通行条件` : labels[blocker.reason]]);
          }
          if (link.source) fields.push(["情报来源", link.source]);
          if (link.confidence !== undefined) fields.push(["置信度", amount.format(link.confidence)]);
          if (link.through_province_ids.length) fields.push(["通行判定关口", link.through_province_ids.map(placeName).join("、")]);
          if (link.activity) {
            fields.push(["本期发运", quantities(link.activity.dispatched, "无发运")],
              ["本期到货", quantities(link.activity.arrived, "无到货")]);
            fields.push(["发运占用", link.activity.load_used === null ? "旧档案未登记" :
              `${amount.format(link.activity.load_used)} ${loadUnit}/季`]);
          }
          const backlog = new Map<string, number>();
          for (const batch of link.batches) if (batch.status === "stranded") {
            backlog.set(batch.good_id, (backlog.get(batch.good_id) ?? 0) + batch.qty);
          }
          if (backlog.size || link.activity) fields.push(["期末滞留", quantities(Object.fromEntries(backlog), "无滞留")]);
          showFields(details, marketName(link.from_zone_id) + " → " + marketName(link.to_zone_id), fields,
            [{ label: "定位通道", run: () => locate("link", id) }],
            [{ title: "待运抵货单", entries: link.batches.map(batch => {
              const when = batch.status === "in_transit" ? `预计 T${batch.eta_tick}` :
                `原计划 T${batch.eta_tick} · 当前到货时间待定`;
              return `${goodQuantity(batch.good_id, batch.qty)} · ${batchStatus[batch.status]} · ${when}`;
            }) }]);
          return;
        }
      } else if (kind === "province") {
        const province = provinces.get(id);
        if (province) {
          const control = scene?.map.provinces[id];
          const fields: Field[] = [["省份编号", id], ["地形", terrainNames[province.terrain] ?? kinds[province.kind]],
            ["所属州", states.get(String(province.state_id))?.name ?? "—"],
            ["战略区", regions.get(String(province.strategic_region_id))?.name ?? "—"]];
          const actions: OpenAction[] = [];
          if (control) {
            fields.push(["法定归属", countryName(control.owner_id)], ["战时实控", countryName(control.controller_id)],
              ["市场区", marketName(control.market_zone_id)]);
            actions.push({ label: "查看国家", run: () => open({ kind: "country", id: control.controller_id }) },
              { label: "查看市场", run: () => locate("market", control.market_zone_id) });
            const stat = control.stat_region_id && scene?.map.regions[control.stat_region_id];
            if (stat) fields.push(["统计区", stat.name], ["证据级别", { verified: "有文献", estimated: "估计", stylized: "演练设定" }[stat.evidence_level]]);
          }
          showFields(details, geographicName(province.name), fields, actions);
          return;
        }
      } else if (kind === "state") {
        const state = states.get(id);
        if (state) {
          const visible = [...new Set(state.province_ids.flatMap(province => {
            const zone = scene?.map.provinces[String(province)]?.market_zone_id;
            return zone ? [marketName(zone)] : [];
          }))];
          const fields: Field[] = [["州编号", id], ["包含省份", String(state.province_ids.length)]];
          if (visible.length) fields.push(["可见市场区", visible.join("、")]);
          showFields(details, state.name, fields);
          return;
        }
      } else if (kind === "railway") {
        const rail = tracks.get(id);
        if (rail) {
          showFields(details, "铁路 " + id, [["等级", String(rail.level)], ["起点", placeName(rail.province_ids[0]!)],
            ["终点", placeName(rail.province_ids.at(-1)!)]],
          (scene?.map.links ?? []).filter(link => link.railway_ids.includes(id))
            .map(link => ({ label: "查看 " + link.id, run: () => open({ kind: "link", id: link.id }) })));
          return;
        }
      } else if (kind === "supply") {
        const hub = hubs.get(id);
        if (hub) { showFields(details, "补给节点", [["编号", id], ["省份", placeName(hub.province_id)]]); return; }
      } else {
        const market = scene?.map.markets[id];
        if (market) { showFields(details, market.name, [["市场区编号", id], ["计价单位", market.currency], ...prices(market)]); return; }
      }
    }
    details.replaceChildren(text("p", "这个节点没有该实体的可见记录。", "empty"));
  }

  const view = new MapView(canvas, map, selection => {
    if (!selection) return;
    view.selectCountry(null);
    selected = { kind: "place", selection };
    updateBorderLegend();
    drawDetail();
    windows.show("details-window");
  });

  function chooseMode(next: Mode) {
    mode = next;
    modeButtons.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.mode === mode)));
    lookup.placeholder = mode === "province" ? "地名或编号" : modeNames[mode] + "名称或编号";
    byId("lookup-label").textContent = lookup.placeholder;
    view.setMode(mode);
  }

  function clearSearch() {
    searchResult.hidden = searchStatus.hidden = true;
    searchResult.replaceChildren();
  }

  function locate(kind: Mode, id: string): boolean {
    const old = mode;
    if (mode !== kind) chooseMode(kind);
    const found = view.locate(id);
    if (old !== kind) chooseMode(old);
    if (found) clearSearch();
    return found;
  }

  const searchEntries: readonly { id: string; mode: Mode; name: string; query: string }[] = [
    ...map.provinces.map(item => ({ id: String(item.id), mode: "province" as const,
      name: geographicName(item.name), query: geographicName(item.name).toLocaleLowerCase() })),
    ...map.states.map(item => ({ id: String(item.id), mode: "state" as const,
      name: geographicName(item.name), query: geographicName(item.name).toLocaleLowerCase() })),
  ];
  const searchNames: readonly [string, string][] = [["莫伯日", "Maubeuge"], ["沙勒罗瓦", "Charleroi"], ["梅斯", "Metz"],
    ["里尔", "Lille"], ["柏林", "Berlin"], ["巴黎", "Paris"], ["布鲁塞尔", "Bruxelles"]];
  search.addEventListener("submit", event => {
    event.preventDefault();
    clearSearch();
    const value = lookup.value.trim();
    if (!value) return;
    if (view.locate(value)) return;
    const translated = searchNames.find(([zh]) => zh === value)?.[1] ?? value;
    const lower = translated.toLocaleLowerCase();
    const found = searchEntries.filter(item => item.query === lower);
    const options = (found.length ? found : searchEntries.filter(item => item.query.includes(lower))).slice(0, 10);
    if (options.length === 1) { locate(options[0]!.mode, options[0]!.id); return; }
    if (options.length) {
      searchResult.replaceChildren(...options.map(item => action(
        `${item.name} · ${modeNames[item.mode]} ${item.id}`, () => locate(item.mode, item.id))));
      searchResult.hidden = false;
    } else {
      searchStatus.textContent = "找不到这个地名或编号。";
      searchStatus.hidden = false;
    }
  });
  lookup.addEventListener("input", clearSearch);
  modeButtons.forEach(button => button.addEventListener("click", () => {
    chooseMode(button.dataset.mode as Mode);
    windows.hide("location-window");
    lookup.focus();
  }));
  byId("open-locations").addEventListener("click", () => windows.toggle("location-window"));
  byId("zoom-in").addEventListener("click", () => view.zoom(1.37));
  byId("zoom-out").addEventListener("click", () => view.zoom(1 / 1.37));
  byId("reset-view").addEventListener("click", () => view.reset());
  focus.addEventListener("click", () => view.frameProvinces(Object.keys(scene?.map.provinces ?? {}).map(Number)));

  function updateBorderLegend() {
    const hasProvinces = Object.keys(scene?.map.provinces ?? {}).length > 0;
    terrainBorders.disabled = surface.value !== "terrain" || !hasProvinces;
    byId("border-legend").hidden = !hasProvinces ||
      (surface.value === "terrain" && !terrainBorders.checked && selected?.kind !== "country");
  }

  function changeSurface() {
    updateBorderLegend();
    priceField.hidden = surface.value !== "price";
    priceLegend.hidden = priceField.hidden;
    const markets = Object.values(scene?.map.markets ?? {}).filter(market => market.prices?.[good.value] !== undefined);
    const currencies = [...new Set(markets.map(market => market.currency))].sort();
    const previousCurrency = priceCurrency.value;
    priceCurrency.replaceChildren(...currencies.map(currency => new Option(currency || "币种未登记", currency)));
    if (currencies.includes(previousCurrency)) priceCurrency.value = previousCurrency;
    byId("price-currency-field").hidden = priceField.hidden || currencies.length < 2;
    view.setSurface(surface.value as Surface, good.value, priceCurrency.value);
    if (!priceLegend.hidden) {
      const values = markets.filter(market => market.currency === priceCurrency.value).map(market => market.prices![good.value]!);
      priceLegend.textContent = values.length ? `${amount.format(Math.min(...values))}–${amount.format(Math.max(...values))} ${priceUnit(priceCurrency.value, good.value)}` : "暂无价格";
    }
  }
  surface.addEventListener("change", changeSurface);
  good.addEventListener("change", changeSurface);
  priceCurrency.addEventListener("change", changeSurface);
  terrainBorders.addEventListener("change", () => {
    view.showTerrainBorders(terrainBorders.checked);
    changeSurface();
  });
  for (const input of [routeMarker, forceMarker]) input.addEventListener("change", () => view.setMarkers(routeMarker.checked, forceMarker.checked));

  function drawEntityList() {
    byId("entity-title").textContent = tabs[tab];
    byId("route-filter-field").hidden = tab !== "logistics";
    if (scene) renderEntities(byId("entity-list"), scene, tab, countries, placeName, open, routeFilter.value as RouteFilter);
    for (const button of tabButtons) button.setAttribute("aria-pressed", String(!byId("entities-window").hidden && button.dataset.entities === tab));
  }
  routeFilter.addEventListener("change", () => {
    view.setRouteFilter(routeFilter.value as RouteFilter);
    drawEntityList();
  });
  for (const button of tabButtons) button.addEventListener("click", () => {
    const next = button.dataset.entities as EntityTab;
    if (next === tab) windows.toggle("entities-window");
    else windows.show("entities-window");
    tab = next;
    drawEntityList();
  });
  byId("entities-window").querySelector("[data-close-window]")!.addEventListener("click", drawEntityList);
  ledger.addEventListener("click", () => windows.toggle("ledger-window"));
  adjudication.addEventListener("click", () => windows.toggle("adjudication-window"));
  byId("open-connection").addEventListener("click", () => windows.toggle("connection-window"));

  function drawScene(next: AtlasView | null) {
    scene = next;
    countries = next ? countriesFor(next) : new Map();
    const projection = scene?.map;
    const ids = Object.keys(projection?.provinces ?? {});
    const hasLinks = Boolean(projection?.links.length);
    const hasForces = Boolean(projection?.forces.length);
    focus.hidden = !ids.length;
    byId("map-layers").hidden = !ids.length && !hasLinks && !hasForces;
    routeMarker.disabled = !hasLinks;
    forceMarker.disabled = !hasForces;
    const available = new Set(Object.values(projection?.markets ?? {}).flatMap(market => Object.keys(market.prices ?? {})));
    const before = good.value;
    good.replaceChildren(...[...available].map(id => new Option(goodName(id), id)));
    if (available.has(before)) good.value = before;
    for (const option of surface.options) option.disabled = option.value === "price" ? !available.size
      : option.value !== "terrain" && !ids.length;
    if (surface.selectedOptions[0]?.disabled) surface.value = "terrain";
    for (const button of modeButtons) {
      button.hidden = button.dataset.mode === "market" ? !ids.length : button.dataset.mode === "link" ? !hasLinks
        : button.dataset.mode === "force" ? !hasForces : false;
    }
    if (modeButtons.some(button => button.dataset.mode === mode && button.hidden)) chooseMode("province");
    view.setProjection(projection ?? null);
    changeSurface();
    tabButtons.forEach(button => { button.disabled = !next; });
    ledger.disabled = !next;
    const role = projection?.audience ?? live?.status?.audience;
    adjudication.hidden = role !== "host" && role !== "seat";
    adjudication.textContent = role === "seat" ? "收件箱" : "主持";
    byId("adjudication-window-title").textContent = adjudication.textContent;
    if (next && !framed && ids.length) {
      view.frameProvinces(ids.map(Number));
      framed = true;
    }
    if (next && firstEntityList && window.innerWidth > 810) {
      windows.show("entities-window");
      firstEntityList = false;
    }
    drawEntityList();
    drawDetail();
  }

  const timeline = timelineControls(hash => {
    if (!live?.timeline) return;
    const session = live;
    const chosen = hash === session.timeline?.head_node_hash ? undefined : hash;
    if (chosen === undefined) delete session.selected;
    else session.selected = chosen;
    void refresh(session).catch(error => {
      if (live === session && session.selected === chosen) {
        connStatus.textContent = error instanceof Error ? error.message : "无法读取此节点";
      }
    });
  }, branch => {
    if (live && live.client.branch !== branch) void connect(live.client.inBranch(branch));
  });

  function release() {
    const session = live;
    live = null;
    if (session?.poll !== undefined) window.clearInterval(session.poll);
    session?.socket?.close();
    session?.panels?.close();
    for (const id of ["entities-window", "details-window", "adjudication-window", "ledger-window"]) windows.hide(id);
    selected = null;
    view.clearSelection();
    view.selectCountry(null);
    drawScene(null);
    timeline();
    disconnect.hidden = true;
  }

  async function refresh(session: SceneSession): Promise<void> {
    const serial = ++session.reads;
    if (session.status?.audience === "seat" && (!session.status.node_hash || session.status.map_available === false)) {
      session.panels ??= mountDashboard(session.client, "seat", () => {});
      session.panels.update(session.status);
      drawScene(null);
      connStatus.textContent = session.status.node_hash ? "席位 · 无地图查阅权限" : "席位 · 等待 GM 投递";
      adjudication.disabled = false;
      return;
    }
    const picture = await session.client.call<AtlasView>("query_atlas", {
      branch: session.client.branch, ...(session.selected ? { node_hash: session.selected } : {}),
    });
    if (live !== session || session.reads !== serial) return;
    drawScene(picture);
    session.panels ??= mountDashboard(session.client, picture.map.audience, branch => { void connect(session.client.inBranch(branch)); });
    session.panels.inspect(picture.node.node_hash);
    if (session.status) session.panels.update(session.status);
    timeline(session.timeline, picture.node.node_hash);
    adjudication.disabled = picture.map.audience === "host" && Boolean(session.selected);
    if (adjudication.disabled) windows.hide("adjudication-window");
    connStatus.textContent = `${audiences[picture.map.audience]} · ${picture.node.sim_date} · T${picture.node.tick}`;
  }

  const revision = (status: RoundStatus) => JSON.stringify([status.node_hash, status.map_available, status.inbox_sequence, status.round?.round_id, status.round?.frozen, status.round?.states]);
  async function readLatest(session: SceneSession, status: RoundStatus) {
    if (live !== session || session.status && revision(session.status) === revision(status)) return;
    const lineChanged = session.status?.node_hash !== status.node_hash || session.status?.round?.turn !== status.round?.turn;
    session.status = status;
    session.panels?.update(status);
    if (lineChanged) {
      const ancestry = await session.client.call<AtlasTimeline>("query_atlas_timeline");
      if (live !== session || session.status !== status) return;
      session.timeline = ancestry;
      if (session.selected && !ancestry.nodes.some(node => node.node_hash === session.selected)) delete session.selected;
      timeline(ancestry, session.selected);
    }
    if (!session.selected) await refresh(session);
  }

  async function connect(client: RuntimeClient) {
    release();
    const session: SceneSession = { client, reads: 0 };
    live = session;
    errorStatus.textContent = "";
    connStatus.textContent = "正在连接…";
    try {
      await readLatest(session, await client.call<RoundStatus>("round_status"));
      if (live !== session) return;
      const field = connection.elements.namedItem("token");
      if (field instanceof HTMLInputElement) field.value = "";
      const branchField = connection.elements.namedItem("branch");
      if (branchField instanceof HTMLInputElement) branchField.value = client.branch;
      windows.hide("connection-window");
      disconnect.hidden = client.isObserver || !observerAvailable;
      if (client.isObserver) {
        observerAvailable = true;
        session.poll = window.setInterval(() => {
          void client.call<RoundStatus>("round_status").then(status => readLatest(session, status))
            .catch(() => { if (live === session) connStatus.textContent = "观战服务暂时不可用"; });
        }, 2500);
      } else {
        session.socket = client.listen(status => {
          void readLatest(session, status).catch(error => {
            if (live === session) connStatus.textContent = error instanceof Error ? error.message : "无法更新地图";
          });
        }, () => {
          if (live !== session) return;
          release();
          connStatus.textContent = "连接结束";
        });
      }
    } catch (error) {
      if (live !== session) return;
      release();
      connStatus.textContent = "地图浏览";
      if (!client.isObserver) {
        errorStatus.textContent = error instanceof Error ? error.message : "无法连接运行时";
        windows.show("connection-window");
      }
    }
  }

  disconnect.addEventListener("click", () => { void connect(new RuntimeClient("main", null)); });
  connection.addEventListener("submit", event => {
    event.preventDefault();
    const values = new FormData(connection);
    const branch = String(values.get("branch") ?? "").trim();
    const token = String(values.get("token") ?? "").trim();
    if (branch && token) void connect(new RuntimeClient(branch, token));
  });

  drawScene(null);
  return { view, startObserver: () => connect(new RuntimeClient("main", null)) };
}

async function start() {
  const response = await fetch(`${import.meta.env.BASE_URL}map/substrate.json`);
  if (!response.ok) throw new Error(`底板读取失败（HTTP ${response.status}）`);
  const map = await response.json() as MapSubstrate;
  if (map.schema_version !== 1 || !map.provinces?.length || !map.arcs?.length) throw new Error("地图底板版本或结构无效");
  const { view, startObserver } = attach(map);
  const local = response.headers.get("X-Worldsim-Map-Source") === "local";
  byId("map-source").textContent = local ? "本地欧洲底图" : "合成地图";
  byId("map-summary").hidden = true;
  if (local) {
    const terrain = new Image();
    terrain.addEventListener("load", () => view.setTerrain(terrain), { once: true });
    terrain.src = `${import.meta.env.BASE_URL}map/terrain.png`;
  }
  void startObserver();
}

start().catch(error => {
  byId("map-summary").textContent = error instanceof Error ? error.message : String(error);
});
