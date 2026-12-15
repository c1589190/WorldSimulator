import { action, countryName, text, type CountryEntity } from "./atlas-windows.js";

export const countryTabs = ["overview", "government", "diplomacy", "legislature", "elections", "military", "economy", "population"] as const;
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
  openSeat: (id: string) => void;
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
  const staging = ["overview", "government", "diplomacy", "politics", "military", "economy", "population"] as const;
  let countries: ReadonlyMap<string, CountryEntity> = new Map();
  let position: CountryPosition | undefined;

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
      ["实际控制", country.controls.length + " 省"],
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
    if(country.relations.length)panel.append(text("h3","当前关系"),...country.relations.map(item=>text("p",item)));
    if (country.seats.length) {
      const label = text("h3", "本国已登记的决策人");
      panel.append(label);
      const people = text("div", "", "country-actions");
      people.append(...country.seats.map(seat => action(seat.display_name ?? seat.seat_id, () => navigation.openSeat(seat.seat_id))));
      panel.append(people);
    }
  }

  function update(entries: ReadonlyMap<string, CountryEntity>, next: CountryPosition) {
    const previousTab = position?.tab;
    const changedPlace = position?.id !== next.id;
    const changedNode = position?.node !== next.node || countries !== entries;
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
  }

  return { update };
}
