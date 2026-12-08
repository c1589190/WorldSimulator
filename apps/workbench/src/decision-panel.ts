import type { AtlasView, CampaignRuntime, DeliveryDraft, SeatArchive, SeatMessage } from "@worldsim/runtime";
import { renderAgentContext } from "./agent-context-viewer.js";
import { action, appendDecisions, appendNextRound, countryName, decisionDetails, seatName, seatStatus, showFields, text } from "./atlas-windows.js";
import { disclosure, grid, options } from "./political-forms.js";
import type { RuntimeClient } from "./runtime-client.js";

type Page = "tasks" | "messages" | "archive" | "context";
type Politics = Exclude<ReturnType<CampaignRuntime["queryPolitics"]>, { audience: "seat" }>;
const pages = { tasks: "待办", messages: "往来", archive: "档案", context: "上下文" } as const;
const categories = { party: "政党", municipality: "地方政府", coalition: "联合主体" } as const;

function download(archive: SeatArchive) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(archive, null, 2)], { type: "application/json" }));
  const file = document.createElement("a");
  file.href = url;
  file.download = `worldsim-${archive.branch}-${archive.seat_id.replace(/[^\p{L}\p{N}_.-]+/gu, "-")}.json`;
  file.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function mountDecisionPanel(
  root: HTMLElement, client: RuntimeClient, role: "host" | "spectator" | "seat",
  openCountry: (country: string) => void, openOutbox: () => void,
  seatSection: (page: Page) => void, goodUnit: (id: string) => string | undefined,
) {
  const directory = root.querySelector<HTMLElement>("#decision-directory")!;
  const details = root.querySelector<HTMLElement>("#decision-detail")!;
  let scene: AtlasView | undefined;
  let selected = "";
  let filter = "";
  let page: Page = "tasks";
  let historical = false;
  let lifecycle = 0;

  function archiveButton(seatId: string) {
    const feedback = text("p");
    feedback.setAttribute("role", "status");
    const button = action("下载决策档案", () => {
      button.disabled = true;
      const current = lifecycle;
      void client.call<SeatArchive>("export_seat_archive", { branch: client.branch, seat_id: seatId }).then(archive => {
        if (lifecycle === current) download(archive);
      }).catch(error => {
        if (lifecycle === current) feedback.textContent = error instanceof Error ? error.message : "档案暂不可用。";
      }).finally(() => { button.disabled = false; });
    });
    return [button, feedback];
  }

  function render() {
    const current = ++lifecycle;
    const bar = text("div", "", "decision-tabs country-actions");
    for (const [id, title] of Object.entries(pages) as [Page, string][]) {
      const button = action(title, () => { page = id; render(); });
      button.disabled = id === "messages" && (role === "spectator" || (role === "host" && historical));
      button.setAttribute("aria-pressed", String(page === id));
      bar.append(button);
    }
    directory.replaceChildren();
    details.replaceChildren();
    if (role === "seat") {
      directory.append(bar);
      seatSection(page);
      if (page === "archive") void client.call<{ seat_id: string }>("seat_context", {}).then(identity => {
        if (current === lifecycle) details.append(...archiveButton(identity.seat_id));
      }).catch(error => {
        if (current === lifecycle) details.textContent = error instanceof Error ? error.message : "席位资料暂不可用。";
      });
      if (page === "context") void client.call<{ seat_id: string }>("seat_context", {}).then(identity => {
        if (current === lifecycle) renderAgentContext(details, client, identity.seat_id, () => current === lifecycle);
      }).catch(error => {
        if (current === lifecycle) details.textContent = error instanceof Error ? error.message : "席位上下文暂不可用。";
      });
      return;
    }
    const seats = scene?.seats ?? [];
    const countryIds = new Set(seats.flatMap(seat => seat.countries));
    const countries = options("所属国家", [["", "全部国家"], ...[...countryIds].map(id => [
      id, scene?.country_names?.[id] ?? countryName(id),
    ] as const)], filter);
    filter = countries.select.value;
    const matching = seats.filter(seat => !filter || seat.countries.includes(filter));
    const picker = options("决策人", matching.map(seat => [seat.seat_id, seatName(seat) +
      (seat.political_kind ? " · " + categories[seat.political_kind] : "")]), selected);
    selected = picker.select.value;
    countries.select.addEventListener("change", () => { filter = countries.select.value; render(); });
    picker.select.addEventListener("change", () => { selected = picker.select.value; render(); });
    directory.append(countries.box, picker.box, bar);
    const seat = matching.find(item => item.seat_id === selected);
    if (!scene || !seat) {
      details.append(text("p", "此节点暂无可见的决策人。", "empty"));
      return;
    }
    const snapshot = scene;
    const jump = seat.countries.map(id => ({ label: snapshot.country_names?.[id] ?? countryName(id), run: () => openCountry(id) }));
    const fields = decisionDetails(seat, scene.decision_turn).filter(([label]) => label !== "席位编号");
    if (page === "archive") {
      showFields(details, seatName(seat), fields, jump);
      appendDecisions(details, seat, goodUnit);
      if (role === "host") details.append(...archiveButton(seat.seat_id));
      return;
    }
    if (page === "context") {
      showFields(details, seatName(seat), [], jump);
      const box = text("div");
      details.append(box);
      renderAgentContext(box, client, seat.seat_id, () => current === lifecycle);
      return;
    }
    if (page === "messages") {
      showFields(details, seatName(seat), [], jump);
      details.append(action("打开主持发件箱", openOutbox));
      const messages = text("div");
      details.append(messages);
      void Promise.all([
        client.call<SeatMessage[]>("gm_list_deliveries"),
        client.call<DeliveryDraft[]>("gm_list_delivery_drafts"),
      ]).then(([deliveries, drafts]) => {
        if (current !== lifecycle) return;
        const received = deliveries.filter(item => item.seat_id === seat.seat_id).reverse();
        const pending = drafts.filter(item => item.seat_id === seat.seat_id && (item.state === "draft" || item.state === "approved"));
        messages.append(text("p", `待审或待发 ${pending.length} 件`));
        for (const message of received) {
          const name = message.payload.political?.title ?? message.payload.narrative?.text_markdown?.split("\n")[0] ??
            { authority: "职权交接", government: "政府编制变更", invitation: "分支邀请", handover: "席位交接",
              correction: "纠正通知", briefing: "行动简报", receipt: "结算回执", narrative: "战报", political: "议事召集", activity: "常规活动" }[message.kind];
          messages.append(disclosure(name, text("p", new Date(message.sent_at).toLocaleString()),
            text("p", message.payload.political?.text ?? message.payload.note ?? "")));
        }
        if (!received.length) messages.append(text("p", "本分支暂无正式往来。"));
      }).catch(error => {
        if (current === lifecycle) messages.textContent = error instanceof Error ? error.message : "往来读取失败。";
      });
      return;
    }
    showFields(details, seatName(seat), fields, jump);
    if (snapshot.next_round) appendNextRound(details, snapshot.next_round, seat);
    if (!seat.political_kind) return;
    const registered = text("section");
    details.append(registered);
    void client.call<Politics>("query_politics", { branch: client.branch, node_hash: snapshot.node.node_hash }).then(result => {
      if (current !== lifecycle || !result.politics) return;
      const state = result.politics;
      const subject = seat.seat_id.slice("actor:".length);
      const effective = Object.values(state.grants).filter(grant => grant.actor === subject &&
        grant.from <= result.date && (!grant.until || result.date < grant.until));
      registered.append(text("h3", "登记的身份"), grid(["身份", "辖区", "起止日期"], effective.map(grant => [
        state.caucuses[grant.target.id]?.name ?? state.jurisdictions[grant.target.id]?.name ?? grant.target.id,
        state.jurisdictions[grant.jurisdiction]?.name ?? grant.jurisdiction,
        grant.until ? grant.from + " 至 " + grant.until : grant.from,
      ])));
      if (role !== "host" || !result.head) return;
      return client.call<DeliveryDraft[]>("gm_list_delivery_drafts").then(history => {
        if (current !== lifecycle) return;
        const pending = history.filter(item => item.seat_id === seat.seat_id && ["draft", "approved"].includes(item.state));
        const rows = pending.map(item => [item.payload.political?.title ?? "发件", item.state === "approved" ? "待投递" : "待确认"]);
        if (rows.length) registered.append(grid(["待办", "状态"], rows), action("前往主持发件箱", openOutbox));
        else registered.append(text("p", "本席暂无待发通知。"));
      });
    }).catch(error => {
      if (current === lifecycle) registered.textContent = error instanceof Error ? error.message : "职权记录暂不可用。";
    });
  }

  return {
    open(picture?: AtlasView | null, seat?: string, browsingHistory = false) {
      scene = picture ?? undefined;
      historical = browsingHistory;
      if (role === "host" && historical && page === "messages") page = "archive";
      if (seat) { selected = seat; filter = ""; }
      render();
    },
    close() { lifecycle++; directory.replaceChildren(); details.replaceChildren(); },
  };
}
