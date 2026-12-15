import type { MapSubstrate, ProvinceKind } from "@worldsim/core";
import type { AtlasTimeline, AtlasView, CampaignRuntime, RoundStatus } from "@worldsim/runtime";
import {
  action, amount, countriesFor, countryName, forceNames, geographicName, routeStatus, showFields, text,
  timelineControls, type CountryEntity, type Entity, type Field, type OpenAction, type RouteFilter,
} from "./atlas-windows.js";
import { isCountryTab, mountCountryWorkbench, type CountryTab } from "./country-workbench.js";
import { priceIn, referenceSelection } from "./currency-display.js";
import { mountFormationWorkspace } from "./formation-workbench.js";
import { mountCountryPopulation } from "./country-population.js";
import { isEconomySection, mountCountryLedger, type EconomySection } from "./country-ledger.js";
import { isMarketTab, mountMarketInspector, type MarketTab } from "./market-inspector.js";
import { mountDecisionPanel } from "./decision-panel.js";
import { mountDashboard } from "./dashboard.js";
import { openDiplomacy } from "./diplomacy.js";
import { mountGovernmentEditor } from "./government-editor.js";
import { mountFreightWorkbench } from "./freight-workbench.js";
import { mountTransportMap } from "./transport-map.js";
import { mountPolitics } from "./politics-workbench.js";
import { MapView, type Mode, type Selection, type Surface } from "./map-view.js";
import { mapModes } from "./map-modes.js";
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
  market: "市场区", link: "通道", force: "部队", country: "国家" };
const audiences = { host: "主持", spectator: "观战", seat: "席位" };
const batchStatus = { stranded: "滞留", unavailable: "到货受阻", in_transit: "在途", arrived: "到货" };
type Inspection = Entity | { kind: "place"; selection: Selection };
type CountryContext = { id: string; tab: CountryTab; force?: string; province?: number };
type MarketContext = { id: string; tab: MarketTab; entity: string | null; province?: number };
type NavigationEntry =
  | { view: "country"; context: CountryContext; section: EconomySection; entity: string | null }
  | { view: "market"; context: MarketContext };

function index<T extends { readonly id: number | string }>(values: readonly T[]) {
  return new Map(values.map(item => [String(item.id), item]));
}

interface SceneSession {
  client: RuntimeClient;
  timeline?: AtlasTimeline;
  selected?: string;
  status?: RoundStatus;
  panels?: ReturnType<typeof mountDashboard>;
  government?: ReturnType<typeof mountGovernmentEditor>;
  politics?: ReturnType<typeof mountPolitics>;
  seatPolitics?: ReturnType<typeof mountPolitics>;
  ledger?: ReturnType<typeof mountCountryLedger>;
  market?: ReturnType<typeof mountMarketInspector>;
  population?: ReturnType<typeof mountCountryPopulation>;
  formations?: ReturnType<typeof mountFormationWorkspace>;
  decisions?: ReturnType<typeof mountDecisionPanel>;
  countryKey?: string;
  seatPoliticsKey?: string;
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
  const mapButton = byId<HTMLButtonElement>("open-map");
  const countryButton = byId<HTMLButtonElement>("open-country");
  const decisionButton = byId<HTMLButtonElement>("open-decisions");
  const freightButton = byId<HTMLButtonElement>("open-freight");
  const freightWindow = byId("freight-window");
  const transportWindow = byId("transport-map-window");
  const riverMarker = byId<HTMLInputElement>("river-layer");
  const freightMarker = byId<HTMLInputElement>("freight-layer");
  const countryWindow = byId("country-window");
  const marketWindow = byId("market-window");
  const hover = byId("map-hover");
  const adjudication = byId<HTMLButtonElement>("open-adjudication");
  const surface = byId<HTMLSelectElement>("surface");
  const good = byId<HTMLSelectElement>("price-good");
  const priceCurrency = byId<HTMLSelectElement>("price-currency");
  const priceControls = byId("price-controls");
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
  let countrySelection: CountryContext | undefined;
  let countrySection: EconomySection = "overview";
  let countryEntity: string | null = null;
  let marketSelection: MarketContext | undefined;
  let detailReturnMarket = false;
  const navigation: NavigationEntry[] = [];
  let manualPriceCurrency: string | undefined;
  let focusMapDetail = false;
  let live: SceneSession | null = null;
  let framed = false;
  let observerAvailable = false;
  const freightWorkbench = mountFreightWorkbench(byId("freight-workbench"), ids => {
    view.frameProvinces(ids);
  });

  const placeName = (id: number) => geographicName(provinces.get(String(id))?.name ?? String(id));
  const marketName = (id: string) => scene?.map.markets[id]?.name ?? id;
  const goodName = (id: string) => scene?.map.goods[id] ?? id;
  const goodUnit = (id: string) => scene?.map.good_units?.[id];
  const priceUnit = (currency: string, id: string) => `${currency || "币种未登记"}/${goodUnit(id) ?? "实物单位未登记"}`;
  const goodQuantity = (id: string, qty: number) => `${goodName(id)} ${amount.format(qty)} ${goodUnit(id) ?? "单位未登记"}`;
  const quantities = (items: Readonly<Record<string, number>> | null, empty: string) =>
    items === null ? "旧档案缺少分段记录" :
      Object.entries(items).map(([id, qty]) => goodQuantity(id, qty)).join("、") || empty;
  const open = (entity: Entity) => {
    if (entity.kind === "country") { openCountry(entity.id); return; }
    if (entity.kind === "force") {
      const force = scene?.map.forces.find(item => item.id === entity.id);
      if (force) {
        view.selectEntity("force", force.id);
        openCountry(force.country_id, "military", force.id);
      }
      return;
    }
    showMap();
    view.selectEntity("link", entity.id);
    selected = entity;
    drawDetail();
    windows.show("details-window");
  };

  const workspace = mountCountryWorkbench(countryWindow, {
    open: openCountry,
    frame(country) { showMap(); view.selectCountry(country.id); view.frameProvinces([...country.territory, ...country.controls]); },
    openSeat: openDecisions,
  });

  function toggleParam(url: URL, name: string, value?: string | null) {
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
  }

  function rememberCountry() {
    const url = new URL(window.location.href);
    if (live) url.searchParams.set("branch", live.client.branch);
    if (live?.selected) url.searchParams.set("node", live.selected);
    else url.searchParams.delete("node");
    for (const key of ["government", "politics"]) url.searchParams.delete(key);
    if (countrySelection && !countryWindow.hidden) {
      url.searchParams.set("country", countrySelection.id);
      url.searchParams.set("tab", countrySelection.tab);
      toggleParam(url, "force", countrySelection.force);
      toggleParam(url, "section", countrySelection.tab === "economy" ? countrySection : null);
    } else for (const key of ["country", "tab", "force", "section"]) url.searchParams.delete(key);
    const market = !marketWindow.hidden || detailReturnMarket ? marketSelection : undefined;
    toggleParam(url, "market", market?.id);
    toggleParam(url, "market_tab", market?.tab);
    const returning = navigation.at(-1);
    toggleParam(url, "return_market", !market && returning?.view === "market" ? returning.context.id : null);
    toggleParam(url, "return_market_tab", !market && returning?.view === "market" ? returning.context.tab : null);
    const place = !byId("details-window").hidden && selected?.kind === "place"
      ? selected.selection.mode + ":" + selected.selection.id : null;
    toggleParam(url, "entity", place ?? (market ? market.entity : !countryWindow.hidden ? countryEntity : null));
    toggleParam(url, "country_entity", market && !countryWindow.hidden ? countryEntity : null);
    if (url.href !== window.location.href) window.history.replaceState(null, "", url);
  }

  function showMap() {
    navigation.length = 0;
    marketSelection = undefined;
    detailReturnMarket = false;
    windows.hide("country-window");
    windows.hide("decisions-window");
    windows.hide("adjudication-window");
    windows.hide("details-window");
    windows.hide("market-window");
    closeTransport();
    mapButton.setAttribute("aria-pressed", "true");
    rememberCountry();
  }

  function openCountry(country?: string, tab: CountryTab = "overview", force?: string, province?: number) {
    if (!live || !scene) return;
    closeTransport();
    const id = country || countrySelection?.id || countries.keys().next().value;
    if (!id) return;
    const same = countrySelection?.id === id;
    const selectedForce = force || (same && tab === "military" ? countrySelection?.force : undefined);
    const pointed = province ?? (same ? countrySelection?.province : undefined);
    if (!same) {
      countrySection = "overview";
      countryEntity = null;
    }
    countrySelection = { id, tab, ...(selectedForce ? { force: selectedForce } : {}), ...(pointed === undefined ? {} : { province: pointed }) };
    selected = { kind: "country", id };
    if (!selectedForce) view.clearSelection();
    view.selectCountry(id);
    updateBorderLegend();
    windows.hide("details-window");
    windows.hide("market-window");
    windows.hide("decisions-window");
    windows.show("country-window");
    byId("inspect-country-province").hidden = pointed === undefined;
    byId("return-to-market").hidden = navigation.at(-1)?.view !== "market";
    mapButton.setAttribute("aria-pressed", "false");
    rememberCountry();
    renderCountry(live, scene);
  }

  function restoreNavigation() {
    const entry = navigation.pop();
    detailReturnMarket = false;
    if (!entry) { showMap(); return; }
    if (entry.view === "market") {
      windows.hide("country-window");
      marketSelection = entry.context;
      openMarket(entry.context.id, entry.context.province, entry.context.tab, false);
    } else {
      countrySelection = entry.context;
      countrySection = entry.section;
      countryEntity = entry.entity;
      openCountry(entry.context.id, entry.context.tab, entry.context.force);
    }
  }

  function openMarket(id: string, province?: number, tab: MarketTab = "prices", record = true) {
    if (!live || !scene || !scene.map.markets[id]) return;
    closeTransport();
    if (record && countrySelection && !countryWindow.hidden && marketWindow.hidden) {
      navigation.push({ view: "country", context: countrySelection, section: countrySection, entity: countryEntity });
    }
    const existing = marketSelection?.id === id ? marketSelection : undefined;
    marketSelection = { id, tab, entity: existing?.entity ?? null, ...(province === undefined ? {} : { province }) };
    detailReturnMarket = false;
    windows.hide("details-window");
    windows.hide("decisions-window");
    windows.show("market-window");
    view.selectMarket(id);
    updateBorderLegend();
    renderMarket(live, scene);
    rememberCountry();
  }

  function renderMarket(session: SceneSession, picture: AtlasView) {
    if (!marketSelection || marketWindow.hidden) return;
    session.market ??= mountMarketInspector(byId("market-inspector"), byId("market-title"), session.client, {
      node: chooseTimelineNode,
      tab(tab) {
        if (!marketSelection || !scene) return;
        marketSelection = { ...marketSelection, tab, entity: null };
        renderMarket(session, scene);
        rememberCountry();
      },
      entity(entity) {
        if (!marketSelection || !scene) return;
        marketSelection = { ...marketSelection, entity };
        renderMarket(session, scene);
        rememberCountry();
      },
      country(id) {
        if (!marketSelection) return;
        const previous = navigation.at(-1);
        if (previous?.view === "country" && previous.context.id === id && previous.context.tab === "economy") { restoreNavigation(); return; }
        navigation.push({ view: "market", context: marketSelection });
        openCountry(id, "economy");
      },
      frame(id) {
        view.frameProvinces(Object.entries(scene?.map.provinces ?? {})
          .flatMap(([province, control]) => control.market_zone_id === id ? [Number(province)] : []));
        view.selectMarket(id);
      },
      province(id) { inspectLocation({ mode: "province", id: String(id) }, true); },
      link(link) {
        view.setMode("link");
        view.locate(link.id, false);
        view.setMode("province");
        view.selectEntity("link", link.id);
        inspectLocation({ mode: "link", id: link.id }, true);
      },
      marketName,
    });
    const returning = navigation.at(-1);
    session.market.open({ ...marketSelection, ...(returning?.view === "country" ? { origin: {
      label: (countries.get(returning.context.id)?.name ?? countryName(returning.context.id)) + (returning.context.tab === "economy" ? " / 经济" : ""),
      run: restoreNavigation,
    } } : {}) }, picture.node.node_hash, marketName(marketSelection.id));
  }

  function inspectLocation(selection: Selection, fromMarket = false) {
    if (fromMarket) {
      detailReturnMarket = true;
      windows.hide("market-window");
    }
    view.selectCountry(null);
    selected = { kind: "place", selection };
    updateBorderLegend();
    drawDetail();
    windows.show("details-window");
    rememberCountry();
  }

  windows.onClose("market-window", restoreNavigation);
  windows.onClose("country-window", () => {
    if (navigation.length) restoreNavigation();
    else showMap();
  });
  windows.onClose("decisions-window", showMap);
  windows.onClose("details-window", () => {
    windows.hide("details-window");
    if (detailReturnMarket && marketSelection) openMarket(marketSelection.id, marketSelection.province, marketSelection.tab, false);
    else rememberCountry();
  });
  byId("return-to-market").addEventListener("click", restoreNavigation);
  byId("inspect-country-province").addEventListener("click", () => {
    if (countrySelection?.province !== undefined) inspectLocation({ mode: "province", id: String(countrySelection.province) });
  });

  function renderCountry(session: SceneSession, picture: AtlasView) {
    if (!countrySelection || countryWindow.hidden) return;
    const { id, tab, force } = countrySelection;
    workspace.update(countries, { ...countrySelection, date: picture.node.sim_date, node: picture.node.node_hash, historical: Boolean(session.selected) });
    const key = [id, tab, picture.node.node_hash, force, Boolean(session.selected), countrySection, countryEntity,
      ...(tab === "military" ? [session.timeline?.head_node_hash,
        picture.map.audience === "seat" ? session.status?.transport_access : ""] : [])].join("/");
    if (session.countryKey === key) return;
    session.countryKey = key;
    if (tab === "economy") {
      session.ledger ??= mountCountryLedger(byId("ledger-panel"), session.client, {
        node: chooseTimelineNode,
        market: market => openMarket(market),
        section(section) {
          countrySection = section;
          countryEntity = null;
          countryWindow.querySelector(".country-scroll")?.scrollTo(0, 0);
          if (scene) renderCountry(session, scene);
          rememberCountry();
        },
        entity(entity) {
          countryEntity = entity;
          if (entity) countryWindow.querySelector(".country-scroll")?.scrollTo(0, 0);
          if (scene) renderCountry(session, scene);
          rememberCountry();
        },
      });
      session.ledger.open(id, picture.node.node_hash, countrySection, countryEntity);
    } else if (tab === "military") {
      session.formations ??= mountFormationWorkspace(byId("country-military"), session.client, {
        placeName,
        locate(forceId) { showMap(); locate("force", forceId, true); },
        select(country, forceId) { openCountry(country, "military", forceId); },
        refresh() {
          if (live === session) void session.client.call<RoundStatus>("round_status").then(status => readLatest(session, status))
            .catch(() => { connStatus.textContent = "编制已提交，请重新连接读取节点"; });
        },
      });
      void session.formations.open(id, picture.node.node_hash, force, session.timeline,
        () => live === session && session.countryKey === key);
    } else if (tab === "population") {
      session.population ??= mountCountryPopulation(byId("country-population"), session.client);
      void session.population.open(id, picture.node.node_hash,
        () => live === session && session.countryKey === key);
    } else if (tab === "diplomacy") {
      void openDiplomacy(byId("country-diplomacy"), session.client, id, picture.map.audience,
        picture.node.node_hash, () => live === session && session.countryKey === key, picture.country_names);
    } else if (tab === "government") {
      session.government ??= mountGovernmentEditor(byId("government-editor"), session.client, picture.map.audience,
        () => openHost(), country => openCountry(country, "legislature"));
      session.government.open(id, session.selected);
    } else if (tab === "legislature" || tab === "elections") {
      session.politics ??= mountPolitics(byId("country-politics-editor"), session.client, () => {
        if (live === session) void refresh(session).catch(() => undefined);
      }, ids => { showMap(); view.frameProvinces(ids); });
      session.politics.open(tab, session.selected, id);
    } else if (tab === "overview") {
      const summary = byId("country-political-summary");
      void session.client.call<ReturnType<CampaignRuntime["queryPolitics"]>>("query_politics", {
        branch: session.client.branch, node_hash: picture.node.node_hash,
      }).then(result => {
        if (live !== session || session.countryKey !== key || result.audience === "seat" || !result.politics || !summary.isConnected) return;
        const state = result.politics;
        const inCountry = (jurisdiction: string) => state.jurisdictions[jurisdiction]?.country === id;
        const matters = Object.values(state.matters).filter(item => inCountry(item.jurisdiction) &&
          !["rejected", "enacted"].includes(item.phase));
        const election = Object.values(state.elections).filter(item => inCountry(item.jurisdiction))
          .sort((a, b) => b.election_day.localeCompare(a.election_day))[0];
        if (matters.length) summary.append(text("h3", "在办议案"), ...matters.map(item => action(item.title, () => {
          const url = new URL(window.location.href);
          url.searchParams.set("matter", item.id);
          url.searchParams.set("jurisdiction", item.jurisdiction);
          window.history.replaceState(null, "", url);
          openCountry(id, "legislature");
        })));
        if (election) summary.append(text("h3", "最近的选举"), action(election.title + " · " + election.election_day, () => {
          const url = new URL(window.location.href);
          url.searchParams.set("election", election.id);
          url.searchParams.set("jurisdiction", election.jurisdiction);
          window.history.replaceState(null, "", url);
          openCountry(id, "elections");
        }));
      }).catch(() => { if (summary.isConnected) summary.textContent = "政治概览暂不可用。"; });
    }
  }

  function openHost() {
    if (live?.status?.audience !== "host" || live.selected) return;
    windows.show("adjudication-window");
    live.panels?.refreshHost();
  }

  function openDecisions(seat?: string) {
    const session = live;
    const role = session?.status?.audience;
    if (!session || !role) return;
    closeTransport();
    windows.hide("country-window");
    windows.hide("details-window");
    windows.hide("market-window");
    windows.show("decisions-window");
    mapButton.setAttribute("aria-pressed", "false");
    rememberCountry();
    session.decisions ??= mountDecisionPanel(byId("decisions-window"), session.client, role,
      id => openCountry(id), () => { openHost(); byId("host-workflow").scrollIntoView({ block: "start" }); },
      page => {
        const political = byId("seat-politics-editor");
        political.hidden = page !== "tasks";
        byId("seat-workflow").hidden = page === "archive" || page === "context";
        if (page === "tasks" || page === "messages") session.panels?.setSeatPage(page);
        if (page === "tasks") {
          session.seatPolitics ??= mountPolitics(political, session.client, () => {}, () => {});
          const stamp = [session.selected ?? session.status?.node_hash, session.status?.inbox_sequence].join("/");
          if (session.seatPoliticsKey !== stamp) {
            session.seatPoliticsKey = stamp;
            session.seatPolitics.open("legislature", session.selected);
          }
        }
      }, goodUnit);
    session.decisions.open(scene, seat, Boolean(session.selected));
  }

  function drawDetail() {
    if (!selected) { details.replaceChildren(text("p", "点击地块、兵牌或通道查看详情。", "empty")); return; }
    const geo = selected.kind === "place" ? selected.selection : undefined;
    if (selected.kind === "country") return;
    {
      const kind = geo?.mode ?? selected.kind;
      const id = geo?.id ?? (selected.kind === "place" ? selected.selection.id : selected.id);
      if (kind === "force") {
        const force = scene?.map.forces.find(item => item.id === id);
        if (force) {
          showFields(details, force.name, [["所属国", countryName(force.country_id)], ["兵种", forceNames[force.branch] ?? force.branch],
            ["驻地", placeName(force.province_id)], ["兵力", count.format(force.headcount) + " 人"],
            ...Object.entries(force.equipment_stock).map(([goodId, qty]) => [goodName(goodId), amount.format(qty)] as const)],
          [{ label: "本国军事", run: () => openCountry(force.country_id, "military", force.id) },
            ...(!freightButton.hidden ? [{ label: "查看部队运输", run: () => inspectTransport({ section: "forces", id }) }] : [])]);
          return;
        }
      } else if (kind === "link") {
        const link = scene?.map.links.find(item => item.id === id);
        if (link) {
          const fields: Field[] = [["通行状态", routeStatus(link)], ["观察期", `T${link.as_of_turn}`]];
          const loadUnit = scene?.map.transport_load_unit ?? "载荷单位";
          if (link.capacity !== undefined) fields.push(["当期运力上限", `${amount.format(link.capacity)} ${loadUnit}/期`]);
          if (link.blocker) {
            const blocker = link.blocker;
            const labels = { no_capacity: "无有效运力", missing_permit: "缺少生效的通行授权",
              required_permit: "指定通行授权失效", veto: "通行权被否决" };
            const reason = blocker.reason === "province" ? `${placeName(blocker.province_id)}的实控状态不满足通行条件`
              : blocker.reason === "facility" ? `设施 ${blocker.facility_id} 停运` : labels[blocker.reason];
            fields.push(["阻断原因", reason]);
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
            [{ label: "定位通道", run: () => locate("link", id) },
              ...(!freightButton.hidden ? [{ label: "查看运输", run: () => inspectTransport({ section: "corridors", id }) }] : [])],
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
            const cc = control.controller_id;
            const special = cc==="uncontrolled" ? "无人控制" : cc==="unknown" ? "资料未知" : null;
            fields.push(["实际控制", special ?? countryName(cc)], ["市场区", marketName(control.market_zone_id)]);
            if (!special) actions.push({label:"查看实控国",run:()=>openCountry(cc)});
            actions.push({ label: "查看市场", run: () => locate("market", control.market_zone_id) });
            const stat = control.stat_region_id && scene?.map.regions[control.stat_region_id];
            if (stat && stat.capital) fields.push(["州首府格",String(stat.capital)]);
            if (stat && stat.capital_basis) fields.push(["首府依据",stat.capital_basis]);
            if (stat && stat.capital) for(const [metric,entry] of Object.entries(stat.aggregates??{})){
              const holder=scene?.map.provinces[stat.capital]?.controller_id;
              if(!holder)continue;
              const shares={...entry.exceptions};
              shares[holder]=(shares[holder]??0)+entry.total-Object.values(entry.exceptions).reduce((a,b)=>a+b,0);
              fields.push([metric,Object.entries(shares).map(([k,v])=>k+" "+v.toLocaleString()).join(" · ")]);
            }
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
      }
    }
    details.replaceChildren(text("p", "这个节点没有该实体的可见记录。", "empty"));
  }

  const view = new MapView(canvas, map, selection => {
    if (!selection) return;
    if (transportMap.active()) { transportMap.pick(selection); return; }
    if (selection.mode === "country") { openCountry(selection.id, "overview", undefined, selection.province); return; }
    if (selection.mode === "market") { openMarket(selection.id, selection.province); return; }
    if (selection.mode === "force" && !focusMapDetail) {
      const force = scene?.map.forces.find(item => item.id === selection.id);
      if (force) { openCountry(force.country_id, "military", force.id); return; }
    }
    inspectLocation(selection, !marketWindow.hidden);
  }, (selection, event) => {
    if (!selection || !event) { hover.hidden = true; return; }
    const { id, mode } = selection;
    const displayMode = mapModes[surface.value as Surface].preview;
    let summary = "";
    if (mode === "market") {
      const market = scene?.map.markets[id];
      if (market) {
        const money = scene?.map.monetary;
        const native = market.prices?.[good.value];
        const converted = priceIn(market, good.value, referenceSelection, money);
        summary = [market.name, market.country_id ? (countries.get(market.country_id)?.name ?? countryName(market.country_id)) : "",
          displayMode === "price" && native !== undefined
            ? `${goodName(good.value)} ${amount.format(native)} ${market.currency}${converted === undefined ? "" : " / " +
              amount.format(converted) + " " + money?.reference}` : market.currency].filter(Boolean).join(" · ");
      }
    } else if (mode === "country") {
      const country = countries.get(id);
      const isControl = displayMode === "control";
      summary = [country?.name ?? countryName(id), "实际控制",
        country ? `${isControl ? country.controls.length : country.territory.length} 省 · ${country.markets.length} 市场区` : ""].join(" · ");
    } else if (mode === "province") {
      const province = provinces.get(id);
      const owner = scene?.map.provinces[id]?.controller_id;
      if (province) summary = [placeName(province.id), terrainNames[province.terrain] ?? kinds[province.kind],
        owner ? (countries.get(owner)?.name ?? countryName(owner)) : ""].filter(Boolean).join(" · ");
    } else if (mode === "force") {
      summary = scene?.map.forces.find(force => force.id === id)?.name ?? "";
    } else if (mode === "link") {
      const link = scene?.map.links.find(item => item.id === id);
      if (link) summary = `${marketName(link.from_zone_id)} → ${marketName(link.to_zone_id)} · ${routeStatus(link)}`;
    }
    if (!summary) { hover.hidden = true; return; }
    hover.textContent = summary;
    hover.hidden = false;
    const bounds = canvas.getBoundingClientRect();
    hover.style.left = Math.max(6, Math.min(event.clientX - bounds.left + 13, bounds.width - hover.offsetWidth - 6)) + "px";
    hover.style.top = Math.max(6, event.clientY - bounds.top - hover.offsetHeight - 12) + "px";
  });

  const transportMap = mountTransportMap(byId("transport-map-content"), view, inspectTransport, placeName);
  windows.onClose("transport-map-window", closeTransport);
  windows.onClose("freight-window", () => { windows.hide("freight-window"); freightWorkbench.close(); });

  function clearSearch() {
    searchResult.hidden = searchStatus.hidden = true;
    searchResult.replaceChildren();
  }

  function locate(kind: Mode, id: string, showDetails = false): boolean {
    focusMapDetail = showDetails;
    view.setMode(kind);
    const found = view.locate(id);
    view.setMode("province");
    focusMapDetail = false;
    if (found) clearSearch();
    else if (kind === "market" && scene?.map.markets[id]) { openMarket(id); clearSearch(); return true; }
    return found;
  }

  type SearchEntry = { id: string; mode: Mode | "country"; name: string };
  const searchEntries: readonly SearchEntry[] = [
    ...map.provinces.map(item => ({ id: String(item.id), mode: "province" as const, name: geographicName(item.name) })),
    ...map.states.map(item => ({ id: String(item.id), mode: "state" as const, name: geographicName(item.name) })),
    ...map.railways.map(item => ({ id: item.id, mode: "railway" as const, name: "铁路 " + item.id })),
    ...map.supply_nodes.map(item => ({ id: item.id, mode: "supply" as const, name: placeName(item.province_id) })),
  ];
  const searchNames: readonly [string, string][] = [["莫伯日", "Maubeuge"], ["沙勒罗瓦", "Charleroi"], ["梅斯", "Metz"],
    ["里尔", "Lille"], ["柏林", "Berlin"], ["巴黎", "Paris"], ["布鲁塞尔", "Bruxelles"]];
  search.addEventListener("submit", event => {
    event.preventDefault();
    clearSearch();
    const value = lookup.value.trim();
    if (!value) return;
    const terms = [value, searchNames.find(([zh]) => zh === value)?.[1] ?? value].map(item => item.toLocaleLowerCase());
    const entries: SearchEntry[] = [
      ...[...countries.values()].map(item => ({ id: item.id, mode: "country" as const, name: item.name })),
      ...(scene?.map.forces ?? []).map(item => ({ id: item.id, mode: "force" as const, name: item.name })),
      ...Object.values(scene?.map.markets ?? {}).map(item => ({ id: item.id, mode: "market" as const, name: item.name })),
      ...(scene?.map.links ?? []).map(item => ({ id: item.id, mode: "link" as const,
        name: marketName(item.from_zone_id) + " → " + marketName(item.to_zone_id) })),
      ...searchEntries,
    ];
    const exact = entries.filter(item => [item.id, item.name].some(part => terms.includes(part.toLocaleLowerCase())));
    const choices = (exact.length ? exact : entries.filter(item =>
      [item.id, item.name].some(part => terms.some(term => part.toLocaleLowerCase().includes(term))))).slice(0, 12);
    const show = (entry: SearchEntry) => {
      if (entry.mode === "country") {
        openCountry(entry.id);
        const country = countries.get(entry.id);
        if (country) view.frameProvinces([...country.territory, ...country.controls]);
        clearSearch();
      } else if (!locate(entry.mode, entry.id)) {
        searchStatus.textContent = "该记录暂无可定位的地图位置。";
        searchStatus.hidden = false;
      }
    };
    if (choices.length === 1) { show(choices[0]!); return; }
    if (choices.length) {
      searchResult.replaceChildren(...choices.map(item => action(
        `${item.name} · ${item.mode === "country" ? "国家" : modeNames[item.mode]}`, () => show(item))));
      searchResult.hidden = false;
    } else {
      searchStatus.textContent = "找不到这个名称或编号。";
      searchStatus.hidden = false;
    }
  });
  lookup.addEventListener("input", clearSearch);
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
    priceControls.hidden = surface.value !== "price";
    const markets = Object.values(scene?.map.markets ?? {}).filter(market => market.prices?.[good.value] !== undefined);
    const currencies = [...new Set(markets.map(market => market.currency))].sort();
    const money = scene?.map.monetary;
    const options = currencies.map(currency => new Option(currency || "币种未登记", currency));
    if (money) options.unshift(new Option("统一折算基准币（" + money.reference + "）", referenceSelection));
    priceCurrency.replaceChildren(...options);
    if (manualPriceCurrency !== undefined && options.some(option => option.value === manualPriceCurrency)) {
      priceCurrency.value = manualPriceCurrency;
    }
    byId("price-currency-field").hidden = options.length < 2;
    view.setSurface(surface.value as Surface, good.value, priceCurrency.value);
    if (!priceControls.hidden) {
      const values = markets.flatMap(market => {
        const value = priceIn(market, good.value, priceCurrency.value, money);
        return value === undefined ? [] : [value];
      });
      priceLegend.textContent = values.length ? `${amount.format(Math.min(...values))}–${amount.format(Math.max(...values))} ${priceUnit(priceCurrency.value === referenceSelection ? money!.reference : priceCurrency.value, good.value)}` : "暂无价格";
    }
  }
  surface.addEventListener("change", changeSurface);
  good.addEventListener("change", changeSurface);
  priceCurrency.addEventListener("change", () => { manualPriceCurrency = priceCurrency.value; changeSurface(); });
  terrainBorders.addEventListener("change", () => {
    view.showTerrainBorders(terrainBorders.checked);
    changeSurface();
  });
  for (const input of [routeMarker, forceMarker]) input.addEventListener("change", () => {
    view.setMarkers(routeMarker.checked, forceMarker.checked);
    byId("route-filter-field").hidden = !routeMarker.checked || !scene?.map.links.length;
  });

  routeFilter.addEventListener("change", () => view.setRouteFilter(routeFilter.value as RouteFilter));
  for (const marker of [riverMarker, freightMarker]) marker.addEventListener("change", () =>
    view.setWaterLayers(riverMarker.checked, freightMarker.checked));
  freightButton.addEventListener("click", () => {
    if (!transportWindow.hidden) { closeTransport(); return; }
    openTransport();
  });
  byId("market-transport").addEventListener("click", () => {
    if (marketSelection) openTransport({ market_id: marketSelection.id });
  });
  mapButton.addEventListener("click", showMap);
  countryButton.addEventListener("click", () => {
    if (countryWindow.hidden) openCountry(undefined, countrySelection?.tab);
    else showMap();
  });
  decisionButton.addEventListener("click", () => {
    if (byId("decisions-window").hidden) openDecisions();
    else showMap();
  });
  adjudication.addEventListener("click", () => {
    if (byId("adjudication-window").hidden) openHost();
    else windows.hide("adjudication-window");
  });
  byId("open-connection").addEventListener("click", () => windows.toggle("connection-window"));

  function drawScene(next: AtlasView | null) {
    scene = next;
    countries = next ? countriesFor(next) : new Map();
    const projection = scene?.map;
    const ids = Object.keys(projection?.provinces ?? {});
    const hasLinks = Boolean(projection?.links.length);
    const hasForces = Boolean(projection?.forces.length);
    const hasRivers = Boolean(Object.keys(projection?.rivers ?? {}).length);
    const hasWater = Boolean(projection?.freight?.routes.length || projection?.freight?.ports.length);
    focus.hidden = !ids.length;
    byId("map-layers").hidden = !ids.length && !hasLinks && !hasForces && !hasRivers && !hasWater;
    byId("river-layer-field").hidden = !hasRivers;
    byId("freight-layer-field").hidden = !hasWater;
    routeMarker.disabled = !hasLinks;
    byId("route-filter-field").hidden = !hasLinks || !routeMarker.checked;
    forceMarker.disabled = !hasForces;
    const available = new Set(Object.values(projection?.markets ?? {}).flatMap(market => Object.keys(market.prices ?? {})));
    const before = good.value;
    good.replaceChildren(...[...available].map(id => new Option(goodName(id), id)));
    if (available.has(before)) good.value = before;
    for (const option of surface.options) option.disabled = option.value === "price" ? !available.size
      : option.value !== "terrain" && !ids.length;
    if (surface.selectedOptions[0]?.disabled) surface.value = "terrain";
    view.setProjection(projection ?? null);
    changeSurface();
    const role = projection?.audience ?? live?.status?.audience;
    countryButton.disabled = !next || countries.size === 0;
    decisionButton.disabled = !role;
    adjudication.hidden = role !== "host";
    freightButton.hidden = !(role === "host" || role === "spectator" || live?.status?.transport_available);
    byId("market-transport").hidden = freightButton.hidden;
    if (freightButton.hidden) closeTransport();
    else {
      const context = transportContext();
      if (context && !transportWindow.hidden) transportMap.show(context);
      if (!freightWindow.hidden) renderFreight();
    }
    if (next && !framed && ids.length) {
      view.frameProvinces(ids.map(Number));
      framed = true;
    }
    drawDetail();
  }

  function transportContext() {
    if (!live) return;
    const hash = live.selected ?? live.status?.transport_node_hash ?? scene?.node.node_hash ?? live.status?.node_hash;
    if (hash) return { client: live.client, hash, map: scene?.map.freight, access: live.status?.transport_access };
  }

  function renderFreight(target?: Parameters<typeof freightWorkbench.focus>[0]) {
    const context = transportContext();
    if (context) freightWorkbench.show(context, target);
  }

  function inspectTransport(target: Parameters<typeof freightWorkbench.focus>[0]) {
    if (!live || freightButton.hidden) return;
    windows.show("freight-window");
    renderFreight(target);
  }

  function closeTransport() {
    if (!transportWindow.hidden) transportMap.close();
    windows.hide("transport-map-window");
    windows.hide("freight-window");
    freightWorkbench.close();
  }

  function openTransport(target?: { market_id?: string }) {
    const context = transportContext();
    if (!context || freightButton.hidden) return;
    for (const id of ["country-window", "market-window", "details-window", "decisions-window"]) windows.hide(id);
    windows.show("transport-map-window");
    transportMap.show(context, target?.market_id);
  }

  function chooseTimelineNode(hash?: string) {
    if (!live?.timeline) return;
    const session = live;
    const chosen = hash === session.timeline?.head_node_hash ? undefined : hash;
    if (chosen === undefined) delete session.selected;
    else session.selected = chosen;
    rememberCountry();
    void refresh(session).catch(error => {
      if (live === session && session.selected === chosen) {
        connStatus.textContent = error instanceof Error ? error.message : "无法读取此节点";
      }
    });
  }

  const timeline = timelineControls(chooseTimelineNode, branch => {
    if (live && live.client.branch !== branch) {
      const restore = !countryWindow.hidden ? countrySelection : undefined;
      const market = marketWindow.hidden ? undefined : marketSelection;
      const entries = [...navigation];
      void connect(live.client.inBranch(branch)).then(() => {
        if (live?.client.branch !== branch) return;
        navigation.push(...entries);
        if (restore) openCountry(restore.id, restore.tab, restore.force);
        if (market) {
          marketSelection = market;
          openMarket(market.id, market.province, market.tab, false);
        }
      });
    }
  });

  function release() {
    const session = live;
    live = null;
    if (session?.poll !== undefined) window.clearInterval(session.poll);
    session?.socket?.close();
    session?.panels?.close();
    byId("country-diplomacy").replaceChildren();
    session?.government?.close();
    session?.politics?.close();
    session?.seatPolitics?.close();
    session?.decisions?.close();
    session?.ledger?.close();
    session?.formations?.close();
    session?.market?.close();
    freightWorkbench.close();
    navigation.length = 0;
    marketSelection = undefined;
    detailReturnMarket = false;
    closeTransport();
    for (const id of ["country-window", "details-window", "market-window", "adjudication-window", "decisions-window"]) windows.hide(id);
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
      session.formations?.close();
      session.countryKey = "";
      session.panels ??= mountDashboard(session.client, "seat", () => {});
      session.panels.update(session.status);
      drawScene(null);
      connStatus.textContent = session.status.node_hash ? "席位 · 无地图查阅权限" : "席位 · 等待 GM 投递";
      if (!byId("decisions-window").hidden) openDecisions();
      return;
    }
    const picture = await session.client.call<AtlasView>("query_atlas", {
      branch: session.client.branch, ...(session.selected ? { node_hash: session.selected } : {}),
    });
    if (live !== session || session.reads !== serial) return;
    drawScene(picture);
    session.panels ??= mountDashboard(session.client, picture.map.audience, branch => { void connect(session.client.inBranch(branch)); },
      (country, matter, jurisdiction) => {
        if (live !== session || session.selected) return;
        const url = new URL(window.location.href);
        toggleParam(url, "matter", matter);
        toggleParam(url, "jurisdiction", jurisdiction);
        window.history.replaceState(null, "", url);
        windows.hide("adjudication-window");
        session.countryKey = "";
        openCountry(country, matter ? "legislature" : "government");
      });
    if (session.status) session.panels.update(session.status);
    timeline(session.timeline, picture.node.node_hash);
    renderCountry(session, picture);
    renderMarket(session, picture);
    if (!byId("decisions-window").hidden) session.decisions?.open(picture, undefined, Boolean(session.selected));
    adjudication.disabled = picture.map.audience === "host" && Boolean(session.selected);
    if (adjudication.disabled) windows.hide("adjudication-window");
    connStatus.textContent = `${audiences[picture.map.audience]} · ${picture.node.sim_date} · T${picture.node.tick}`;
  }

  const atlasRevision = (status: RoundStatus) => JSON.stringify([status.node_hash, status.map_available, status.transport_access,
    status.inbox_sequence, status.round?.round_id, status.round?.deadline, status.round?.frozen, status.round?.states]);
  async function readLatest(session: SceneSession, status: RoundStatus) {
    if (live !== session) return;
    const atlasChanged = !session.status || atlasRevision(session.status) !== atlasRevision(status);
    if (!atlasChanged && session.status?.question_revision === status.question_revision &&
      JSON.stringify(session.status?.communication_window) === JSON.stringify(status.communication_window)) return;
    const lineChanged = session.status?.node_hash !== status.node_hash || session.status?.round?.turn !== status.round?.turn;
    const accessChanged = session.status?.transport_access !== status.transport_access;
    session.status = status;
    session.panels?.update(status);
    if (!atlasChanged) return;
    if (lineChanged) {
      const ancestry = await session.client.call<AtlasTimeline>("query_atlas_timeline");
      if (live !== session || session.status !== status) return;
      session.timeline = ancestry;
      if (session.selected && !ancestry.nodes.some(node => node.node_hash === session.selected)) delete session.selected;
      timeline(ancestry, session.selected);
    }
    if (!session.selected || accessChanged) await refresh(session);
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
      rememberCountry();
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
    const restore = countryWindow.hidden ? undefined : countrySelection;
    if (branch && token) void connect(new RuntimeClient(branch, token)).then(() => {
      if (live?.client.branch !== branch) return;
      if (live.status?.audience === "seat") openDecisions();
      else if (restore) openCountry(restore.id, restore.tab, restore.force);
    });
  });

  drawScene(null);
  return {
    view,
    async startObserver(link: URLSearchParams) {
      const branch = link.get("branch") || "main";
      const node = link.get("node");
      const politics = link.get("politics");
      const legacyGovernment = link.get("government");
      const tab = link.get("tab");
      await connect(new RuntimeClient(branch, null));
      if (!live && branch !== "main") await connect(new RuntimeClient("main", null));
      if (live?.client.isObserver && node && live.timeline?.nodes.some(item => item.node_hash === node)) {
        if (node !== live.timeline.head_node_hash) live.selected = node;
        await refresh(live);
      }
      if (!live?.client.isObserver) return;
      const legacyJurisdiction = link.get("jurisdiction");
      const country = link.get("country") || legacyGovernment || legacyJurisdiction?.split("/")[0];
      const section = link.get("section");
      const market = link.get("market");
      const marketTab = link.get("market_tab");
      const returnMarket = link.get("return_market");
      const returnTab = link.get("return_market_tab");
      const entity = link.get("entity");
      const details = entity?.match(/^(province|state|railway|supply|force|link):(.+)$/u);
      if (returnMarket) navigation.push({ view: "market", context: { id: returnMarket, tab: isMarketTab(returnTab) ? returnTab : "prices", entity: null } });
      if (isCountryTab(tab)) {
        if (country) countrySelection = { id: country, tab };
        countrySection = isEconomySection(section) ? section : "overview";
        countryEntity = market ? link.get("country_entity") : details ? null : entity;
        openCountry(country, tab, link.get("force") ?? undefined);
      }
      else if (politics === "legislature" || politics === "elections") openCountry(country, politics);
      else if (legacyGovernment !== null) openCountry(country, "government");
      if (market) {
        marketSelection = { id: market, tab: isMarketTab(marketTab) ? marketTab : "prices", entity: details ? null : entity };
        openMarket(market, undefined, marketSelection.tab);
      }
      if (details) {
        const selection = { mode: details[1] as Mode, id: details[2]! };
        if (selection.mode === "force" || selection.mode === "link") view.selectEntity(selection.mode, selection.id);
        inspectLocation(selection, Boolean(market));
      }
    },
  };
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
  const link = new URLSearchParams(window.location.search);
  void startObserver(link);
}

start().catch(error => {
  byId("map-summary").textContent = error instanceof Error ? error.message : String(error);
});
