import type { MapForce } from "@worldsim/runtime";
import { action, amount, countryName, forceNames, showFields, text, type CountryEntity } from "./atlas-windows.js";

export const countryTabs = ["overview", "government", "legislature", "elections", "military", "economy", "population"] as const;
export type CountryTab = typeof countryTabs[number];

export function isCountryTab(value: string | null): value is CountryTab {
  return value !== null && countryTabs.some(tab => tab === value);
}

interface CountryPosition {
  id: string;
  tab: CountryTab;
  date: string;
  node: string;
  historical: boolean;
  force?: string | undefined;
}

interface CountryNavigation {
  open: (id: string, tab: CountryTab, force?: string) => void;
  frame: (country: CountryEntity) => void;
  locateForce: (force: MapForce) => void;
  openSeat: (id: string) => void;
  openMarket: (id: string) => void;
  placeName: (id: number) => string;
  goodName: (id: string) => string;
  goodUnit: (id: string) => string | undefined;
}

export function mountCountryWorkbench(root: HTMLElement, navigation: CountryNavigation) {
  const find = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>("#" + id)!;
  const search = find<HTMLInputElement>("country-search");
  const select = find<HTMLSelectElement>("country-select");
  const directory = find("country-list");
  const viewport = root.querySelector<HTMLElement>(".country-scroll")!;
  const tabs = [...root.querySelectorAll<HTMLButtonElement>("[data-country-tab]")];
  const title = find("country-title");
  const date = find("country-date");
  const politics = find("country-politics");
  const staging = ["overview", "government", "politics", "military", "economy", "population"] as const;
  let countries: ReadonlyMap<string, CountryEntity> = new Map();
  let position: CountryPosition | undefined;
  let armyFilter = "";
  let serviceFilter = "";

  function renderDirectory() {
    const needle = search.value.trim().toLocaleLowerCase();
    const ordered = [...countries.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    const matches = ordered.filter(country => [country.name, country.id].some(value => value.toLocaleLowerCase().includes(needle)));
    directory.replaceChildren(...matches.map(country => {
      const button = action(country.name, () => navigation.open(country.id, position?.tab ?? "overview"), "country-option");
      if (position?.id === country.id) button.setAttribute("aria-current", "true");
      return button;
    }));
    if (!matches.length) directory.append(text("p", needle ? "找不到这个国家。" : "本节点暂无可见国家。", "empty"));
    const entries = ordered.map(country => new Option(country.name, country.id));
    if (position && !countries.has(position.id)) entries.unshift(new Option(countryName(position.id), position.id));
    select.replaceChildren(...entries);
    if (position) select.value = position.id;
  }

  search.addEventListener("input", renderDirectory);
  select.addEventListener("change", () => {
    if (select.value) navigation.open(select.value, position?.tab ?? "overview");
  });
  tabs.forEach((button, index) => {
    button.addEventListener("click", () => {
      if (position) navigation.open(position.id, countryTabs[index]!);
    });
    button.addEventListener("keydown", event => {
      const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0, End: tabs.length - 1 }[event.key];
      if (next !== undefined) {
        event.preventDefault();
        tabs[next]!.focus();
        tabs[next]!.click();
      }
    });
  });

  function showOverview(country: CountryEntity | undefined) {
    const panel = find("country-overview");
    if (!country) {
      const summary = text("div");
      summary.id = "country-political-summary";
      panel.replaceChildren(text("p", "此节点暂无该国可见的地图或实体记录。", "empty"), summary);
      return;
    }
    const overview = text("div", "", "country-stats");
    for (const [label, value] of [
      ["法定归属", country.territory.length + " 省"], ["战时实控", country.controls.length + " 省"],
      ["可见部队", String(country.forces.length)], ["市场区", String(country.markets.length)],
    ] as const) {
      const block = text("div", "", "country-stat");
      block.append(text("span", label), text("strong", value));
      overview.append(block);
    }
    const links = text("div", "", "country-actions");
    if (country.territory.length || country.controls.length) links.append(action("在地图定位", () => navigation.frame(country)));
    links.append(action("查看议会", () => navigation.open(country.id, "legislature")),
      action("查看部队", () => navigation.open(country.id, "military")));
    const summary = text("div");
    summary.id = "country-political-summary";
    panel.replaceChildren(overview, links, summary);
    if (country.seats.length) {
      const label = text("h3", "本国已登记的决策人");
      panel.append(label);
      const people = text("div", "", "country-actions");
      people.append(...country.seats.map(seat => action(seat.display_name ?? seat.seat_id, () => navigation.openSeat(seat.seat_id))));
      panel.append(people);
    }
  }

  function showMilitary(country: CountryEntity | undefined, selected?: string) {
    const panel = find("country-military");
    const forces = country?.forces ?? [];
    if (!forces.length) {
      panel.replaceChildren(text("p", "此节点暂无可见部队。", "empty"));
      return;
    }
    const filters = text("div", "", "country-actions");
    const query = text("input");
    query.type = "search";
    query.placeholder = "部队名称或驻地";
    query.setAttribute("aria-label", "搜索部队");
    query.value = armyFilter;
    const branch = text("select");
    branch.setAttribute("aria-label", "兵种");
    branch.append(new Option("全部兵种", ""), ...[...new Set(forces.map(force => force.branch))].map(value =>
      new Option(forceNames[value] ?? value, value)));
    if ([...branch.options].some(item => item.value === serviceFilter)) branch.value = serviceFilter;
    else serviceFilter = "";
    const list = text("div", "", "country-force-list");
    const details = text("div", "", "country-force-details");
    function fill() {
      const needle = query.value.trim().toLocaleLowerCase();
      const filtered = forces.filter(force => (!branch.value || force.branch === branch.value) &&
        `${force.name} ${navigation.placeName(force.province_id)} ${force.id}`.toLocaleLowerCase().includes(needle));
      const visible = filtered.find(force => force.id === selected) ?? filtered[0];
      list.replaceChildren(...filtered.map(force => {
        const button = action("", () => navigation.open(country!.id, "military", force.id), "entity-row");
        button.append(text("strong", force.name), text("small",
          `${forceNames[force.branch] ?? force.branch} · ${navigation.placeName(force.province_id)} · ${amount.format(force.headcount)} 人`));
        button.setAttribute("aria-pressed", String(force.id === visible?.id));
        return button;
      }));
      if (visible) showFields(details, visible.name,
        [["驻地", navigation.placeName(visible.province_id)], ["兵力", amount.format(visible.headcount) + " 人"],
          ...Object.entries(visible.equipment_stock).map(([id, value]) =>
            [navigation.goodName(id), `${amount.format(value)}${navigation.goodUnit(id) ? " " + navigation.goodUnit(id) : ""}`] as const)],
        [{ label: "在地图定位驻地", run: () => navigation.locateForce(visible) }]);
      else details.replaceChildren(text("p", "暂无符合条件的部队。", "empty"));
    }
    query.addEventListener("input", () => { armyFilter = query.value; fill(); });
    branch.addEventListener("change", () => { serviceFilter = branch.value; fill(); });
    filters.append(query, branch);
    const columns = text("div", "", "country-force-columns");
    columns.append(list, details);
    panel.replaceChildren(filters, columns);
    fill();
  }

  function showMarkets(country: CountryEntity | undefined) {
    const panel = find("country-markets");
    const markets = country?.markets ?? [];
    const links = text("div", "", "country-actions");
    links.append(...markets.map(market => action(market.name, () => navigation.openMarket(market.id))));
    panel.replaceChildren();
    if (markets.length) panel.append(text("h3", "市场区"), links);
  }

  function update(entries: ReadonlyMap<string, CountryEntity>, next: CountryPosition) {
    const previousTab = position?.tab;
    const changedPlace = position?.id !== next.id;
    const changedNode = position?.node !== next.node;
    if (changedPlace) { armyFilter = ""; serviceFilter = ""; }
    if (changedPlace || position?.tab !== next.tab) viewport.scrollTop = 0;
    position = next;
    countries = entries;
    const country = entries.get(next.id);
    title.textContent = country?.name ?? countryName(next.id);
    date.textContent = next.date + (next.historical ? " · 历史节点" : "");
    renderDirectory();
    const destination = next.tab === "legislature" || next.tab === "elections" ? "politics" : next.tab;
    for (const section of staging) find("country-" + section).hidden = section !== destination;
    if (destination === "politics") politics.setAttribute("aria-labelledby", "tab-" + next.tab);
    for (const button of tabs) {
      const active = button.dataset.countryTab === next.tab;
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
    }
    if (destination === "overview" && (changedPlace || changedNode || previousTab !== next.tab || !find("country-overview").childElementCount)) showOverview(country);
    if (destination === "military") showMilitary(country, next.force);
    if (destination === "economy") showMarkets(country);
  }

  return { update };
}
