import { mountDecisionWorkflow } from "./decision-workflow.js";
import type { CapacityReport, CanonicalWorldSnapshot, WorldCommand } from "@worldsim/core";
import { countryName, text } from "./atlas-windows.js";
import type {
  AdjudicationInput, RoundStatus, SeatArchive, TimelineNode, TimelineSummary, TurnBundle, TurnPreviewResult, TurnRules, WorkbenchLedger, WorkbenchMap,
} from "@worldsim/runtime";
import type { RuntimeClient } from "./runtime-client.js";

const fmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const statuses = { pending: "待交", submitted: "已交", abstained: "弃权", offline_default: "离线兜底" };
const byId = <T extends HTMLElement>(id: string) => document.querySelector<T>("#" + id)!;
const turn = byId<HTMLElement>("turn-panel");
const ledger = byId<HTMLElement>("ledger-panel");

function measure(fields: readonly (readonly [string, string])[]): HTMLDListElement {
  const list = document.createElement("dl");
  for (const [label, value] of fields) list.append(text("dt", label), text("dd", value));
  return list;
}

function summarize(state: CanonicalWorldSnapshot) {
  return {
    "名义增加值": state.sna_unit_logs.reduce((sum, row) =>
      sum + (row.tick === state.tick ? Number(row.gross_value_added ?? 0) : 0), 0),
    "政府现金": Object.values(state.actors).reduce((sum, actor) =>
      sum + (actor.actor_type === "organization" && actor.org_kind === "state" ? actor.cash : 0), 0),
    "在途批次": Object.values(state.transport_links).reduce((sum, link) => sum + link.in_transit.length, 0),
  };
}

function conflictKey(command: WorldCommand): string {
  const target = command.authority_claim?.target_id;
  switch (command.op_type) {
    case "TransferMoney": return `资金 / ${target}`;
    case "TransferInventory":
    case "ReleaseReserve":
    case "StoreReserve": return `库存 / ${target} / ${command.payload?.good}`;
    case "Recruit": return `人力 / ${target} / ${command.payload?.tier}`;
    default: return `${command.op_type} / ${target}`;
  }
}

function selectOptions(element: HTMLSelectElement, options: ReadonlyArray<{ id: string; label: string }>) {
  const previous = element.value;
  element.replaceChildren(...options.map(option => new Option(option.label, option.id)));
  if (options.some(option => option.id === previous)) element.value = previous;
}

function draftFrom(input: AdjudicationInput): TurnBundle {
  return {
    ...input.anchor, bundle_id: `workbench/${input.anchor.turn}`, rules_version: "workbench@0.1.0", gm_mode: "llm",
    loaded_skills: ["gm-turn-adjudication@0.2.0"],
    frozen_submission_hashes: input.submissions.map(record => record.content_hash), rulings: [], commands: [],
  };
}

function download(name: string, data: string): void {
  const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  const file = document.createElement("a");
  file.href = url;
  file.download = name;
  file.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function mountDashboard(client: RuntimeClient, audience: WorkbenchMap["audience"], onFork: (branch: string) => void) {
  const subscription = new AbortController();
  const listen = (node: HTMLElement, type: string, handler: () => unknown) =>
    node.addEventListener(type, handler, { signal: subscription.signal });
  const isHost = audience === "host";
  const workflow = audience === "spectator" ? undefined : mountDecisionWorkflow(client, isHost);
  const turnStatus = byId("turn-status");
  const seatStates = byId("seat-states");
  const deadlineField = byId("round-deadline-field");
  const deadline = byId<HTMLInputElement>("round-deadline");
  const start = byId<HTMLButtonElement>("open-round");
  const freeze = byId<HTMLButtonElement>("freeze-round");
  const undo = byId<HTMLButtonElement>("undo-turn");
  const fork = byId<HTMLButtonElement>("fork-turn");
  const forkNode = byId<HTMLSelectElement>("fork-node");
  const forkName = byId<HTMLInputElement>("fork-name");
  const review = byId("review-turn");
  const frozen = byId("frozen-items");
  const input = byId<HTMLTextAreaElement>("turn-bundle");
  const groups = byId("conflict-groups");
  const simulate = byId<HTMLButtonElement>("try-turn");
  const publish = byId<HTMLButtonElement>("commit-turn");
  const preview = byId("turn-preview");

  const ledgerStatus = byId("ledger-status");
  const country = byId<HTMLSelectElement>("capacity-country");
  const good = byId<HTMLSelectElement>("capacity-good");
  const lookupCapacity = byId<HTMLButtonElement>("show-capacity");
  const seat = byId<HTMLSelectElement>("archive-seat");
  const exportArchive = byId<HTMLButtonElement>("export-archive");
  const capacityResult = byId("capacity-result");
  const sna = byId("sna-ledger");

  let status: RoundStatus | undefined;
  let revision = "";
  let ledgerRevision = "";
  let ledgerNode: string | undefined;
  let busy = false;
  let digest: string | undefined;
  const isActive = () => !subscription.signal.aborted;
  turn.hidden = !isHost;
  ledger.hidden = false;
  const defaultDeadline = new Date(Date.now() + 3600_000 - new Date().getTimezoneOffset() * 60_000);
  deadline.value = defaultDeadline.toISOString().slice(0, 16);

  function toggle() {
    const activeRound = status?.round;
    deadlineField.hidden = Boolean(activeRound);
    start.hidden = Boolean(activeRound);
    freeze.hidden = !activeRound || activeRound.frozen;
    review.hidden = !activeRound?.frozen;
    start.disabled = freeze.disabled = busy || !status;
    undo.disabled = busy || !status || !status.node_hash;
    fork.disabled = busy || !forkNode.value || !forkName.value.trim();
    simulate.disabled = busy || !activeRound?.frozen;
    publish.disabled = busy || !digest;
  }

  function renderConflicts(commands: readonly WorldCommand[]) {
    const conflicts = new Map<string, string[]>();
    for (const command of commands) {
      if (!command || typeof command !== "object") continue;
      const key = conflictKey(command);
      const items = conflicts.get(key) ?? [];
      items.push(command.cmd_id);
      conflicts.set(key, items);
    }
    const rows = [...conflicts].filter(([, values]) => values.length > 1);
    groups.replaceChildren(...rows.map(([resource, values]) => text("p", `争用 ${resource} · ${values.join("、")}`)));
  }

  function parseBundle(): { bundle: TurnBundle; rules?: TurnRules } {
    const parsed: unknown = JSON.parse(input.value);
    if (!parsed || typeof parsed !== "object") throw new Error("请输入提交包 JSON。");
    if ("bundle" in parsed) return parsed as { bundle: TurnBundle; rules?: TurnRules };
    return { bundle: parsed as TurnBundle };
  }

  function showFrozen(data: AdjudicationInput) {
    frozen.replaceChildren(...data.submissions.map(record => {
      const { decision } = record;
      const section = document.createElement("details");
      section.open = decision.items.length > 0;
      section.append(text("summary", `${decision.seat_id} · ${statuses[decision.submission_status]}`));
      const list = document.createElement("ul");
      for (const item of decision.items) {
        const condition = item.conditional;
        const label = `${item.item_id} · ${item.raw_order}`;
        list.append(text("li", condition
          ? `${label}（${condition.trigger_basis} · ${condition.condition_target} · ${condition.eval_point} · ${condition.default_if_unresolved}）` : label));
      }
      if (list.children.length > 0) section.append(list);
      return section;
    }));
    if (!input.value) input.value = JSON.stringify(draftFrom(data), null, 2);
  }

  function renderPreview(result: TurnPreviewResult, opening: CanonicalWorldSnapshot) {
    if (result.kind !== "valid") {
      const el = text("p", result.kind === "fault"
        ? `守恒或系统故障 #${result.failure_id} · ${result.message}` : `校验拦截 · ${result.message}`);
      el.className = "result-error";
      preview.replaceChildren(el);
      return;
    }
    const pre = summarize(opening);
    const after = summarize(result.preview.snapshot);
    const fields: Array<readonly [string, string]> = Object.entries(pre).map(([field, original]) =>
      [field, `${fmt.format(original)} → ${fmt.format(after[field as keyof typeof after])}`]);
    const residuals = Object.entries(result.preview.conservation).filter(([field]) => field !== "tick").map(([, value]) => value);
    fields.push(["守恒最大误差", Math.max(...residuals).toExponential(2)]);
    const accepted = text("p", `已通过试跑 · T${result.preview.snapshot.tick}`);
    accepted.className = "result-pass";
    const facts = result.preview.receipts.map(receipt => text("li", `${receipt.cmd_id} · 实发 ${fmt.format(receipt.applied_qty)} / ${fmt.format(receipt.requested_qty)}`));
    const list = document.createElement("ul");
    list.append(...facts);
    preview.replaceChildren(accepted, measure(fields), list);
  }

  function run(action: () => Promise<void>) {
    if (busy || !isHost) return;
    busy = true;
    toggle();
    void action().catch(error => {
      if (isActive()) turnStatus.textContent = error instanceof Error ? error.message : "回合请求失败";
    }).finally(() => {
      busy = false;
      if (isActive()) toggle();
    });
  }

  function showLedger(packet: WorkbenchLedger) {
    ledgerStatus.textContent = `T${packet.turn} 期末 · ${packet.currency ? `金额以${packet.currency}计` : "记账币种未登记"}`;
    selectOptions(country, packet.countries.map(id => ({ id, label: countryName(id) })));
    selectOptions(good, packet.goods.map(item => ({ id: item.id, label: item.name })));
    selectOptions(seat, packet.seat_ids.map(id => ({ id, label: id })));
    lookupCapacity.disabled = !packet.countries.length || !packet.goods.length;
    byId("archive-seat-field").hidden = exportArchive.hidden = packet.seat_ids.length === 0;
    capacityResult.replaceChildren();
    if (packet.rows.length === 0) {
      sna.replaceChildren(text("p", "本期暂无可见 SNA 账表。"));
      return;
    }
    const columns = [
      ["actor_id", "主体"], ["cash", "现金"], ["inventory_value", "库存价值"], ["loans_payable", "借款余额"],
      ["wage_income", "工资收入"], ["operating_income", "经营收入"], ["claim_income", "索取收入"],
      ["net_worth", "净值"],
    ] as const;
    const table = document.createElement("table");
    const headings = table.createTHead().insertRow();
    headings.append(...columns.map(([, name]) => text("th", name)));
    const body = table.createTBody();
    for (const row of packet.rows) {
      const id = String(row.actor_id ?? "—");
      const actor = packet.actors?.[id];
      const subject = text("td", actor?.name ?? id);
      subject.title = id;
      if (actor) subject.append(text("small", countryName(actor.country_id), "ledger-country"));
      body.insertRow().append(subject, ...columns.slice(1).map(([field]) =>
        text("td", typeof row[field] === "number" ? fmt.format(row[field]) : String(row[field] ?? "—"))));
    }
    sna.replaceChildren(table);
  }

  const withStatus = (request: Promise<RoundStatus>) => request.then(update).catch(error => {
    if (isActive()) turnStatus.textContent = error instanceof Error ? error.message : "无法读取收单状态";
  });
  listen(start, "click", () => run(async () => {
    await workflow?.intake(new Date(deadline.value).toISOString());
    await withStatus(client.call("round_status"));
  }));
  listen(freeze, "click", () => run(async () => {
    await client.call("freeze_round");
    await withStatus(client.call("round_status"));
  }));
  listen(undo, "click", () => run(async () => {
    await client.call("undo_turn");
    await withStatus(client.call("round_status"));
    if (isActive()) turnStatus.textContent = "已撤回。请在整备与投递区审阅纠正草稿。";
  }));
  listen(forkName, "input", toggle);
  listen(fork, "click", () => run(async () => {
    const branch = forkName.value.trim();
    await client.call("fork_branch", { branch, from_node: forkNode.value });
    if (isActive()) onFork(branch);
  }));
  listen(input, "input", () => {
    digest = undefined;
    preview.replaceChildren();
    try { renderConflicts(parseBundle().bundle.commands ?? []); }
    catch { groups.replaceChildren(); }
    toggle();
  });
  listen(simulate, "click", () => run(async () => {
    digest = undefined;
    preview.replaceChildren();
    const textAtPreview = input.value;
    const draft = parseBundle();
    const base = await client.call<TimelineNode>("query_world_slice");
    if (base.node_hash !== draft.bundle.base_node_hash || draft.bundle.branch !== client.branch) throw new Error("提交包基点已变更。");
    const result = await client.call<TurnPreviewResult>("simulate_turn", draft);
    if (!isActive() || input.value !== textAtPreview || status?.node_hash !== base.node_hash) return;
    renderPreview(result, base.snapshot);
    if (result.kind === "valid") digest = result.bundle_digest;
  }));
  listen(publish, "click", () => run(async () => {
    if (!digest) return;
    const result = await client.call<TimelineNode>("commit_turn", { branch: client.branch, bundle_digest: digest });
    await withStatus(client.call("round_status"));
    if (isActive()) turnStatus.textContent = `T${result.snapshot.tick} 已发布`;
  }));
  listen(lookupCapacity, "click", async () => {
    try {
      const key = ledgerRevision;
      const result = await client.call<CapacityReport>("query_capacity",
        { branch: client.branch, country_id: country.value, good_id: good.value, ...(ledgerNode ? { node_hash: ledgerNode } : {}) });
      if (!isActive() || ledgerRevision !== key) return;
      const formatted = measure([
        ["装机", fmt.format(result.installed)], ["现行合同", fmt.format(result.mobilization.contracted_local)],
        ["授权即时调拨", fmt.format(result.mobilization.authorized_immediate)],
        ["转产后", fmt.format(result.mobilization.after_conversion)], ["当季实产", fmt.format(result.actual)],
      ]);
      capacityResult.replaceChildren(formatted);
    } catch (error) {
      if (isActive()) ledgerStatus.textContent = error instanceof Error ? error.message : "产能查询失败";
    }
  });
  listen(exportArchive, "click", async () => {
    try {
      const result = await client.call<SeatArchive>("export_seat_archive", { branch: client.branch, seat_id: seat.value });
      if (isActive()) download(`worldsim-${result.branch}-${result.seat_id}.json`, JSON.stringify(result, null, 2));
    } catch (error) {
      if (isActive()) ledgerStatus.textContent = error instanceof Error ? error.message : "档案读取失败";
    }
  });

  function refreshLedger() {
    if (!status || !isActive()) return;
    const books = ledgerNode ?? `${status.node_hash}/${status.round?.turn ?? ""}`;
    if (ledgerRevision !== books) {
      ledgerRevision = books;
      lookupCapacity.disabled = true;
      capacityResult.replaceChildren();
      sna.replaceChildren();
      ledgerStatus.textContent = "正在读取…";
      void client.call<WorkbenchLedger>("query_ledger", { branch: client.branch, ...(ledgerNode ? { node_hash: ledgerNode } : {}) }).then(packet => {
        if (isActive() && ledgerRevision === books) showLedger(packet);
      }).catch(error => {
        if (isActive() && ledgerRevision === books) ledgerStatus.textContent = error instanceof Error ? error.message : "账表读取失败";
      });
    }
  }

  function update(next: RoundStatus) {
    if (!isActive()) return;
    status = next;
    workflow?.update(next);
    const key = `${next.node_hash}/${next.round?.turn ?? ""}/${next.round?.frozen ?? ""}`;
    refreshLedger();
    if (!isHost) return;
    seatStates.replaceChildren(...(next.round?.states ?? []).map(item => text("li", `${item.seat_id} · ${statuses[item.status]}`)));
    if (revision !== key) {
      revision = key;
      digest = undefined;
      input.value = "";
      preview.replaceChildren();
      groups.replaceChildren();
      frozen.replaceChildren();
      turnStatus.textContent = next.round
        ? `T${next.round.turn} · ${next.round.frozen ? "已冻结" : "收单中"} · ${new Date(next.round.deadline).toLocaleString()}`
        : `T${next.tick} 期末`;
      if (next.round?.frozen) void client.call<AdjudicationInput>("get_frozen_submissions").then(data => {
        if (isActive() && revision === key) showFrozen(data);
      }).catch(error => {
        if (isActive() && revision === key) turnStatus.textContent = error instanceof Error ? error.message : "冻结收件读取失败";
      });
      void client.call<TimelineSummary[]>("list_timeline", {}).then(nodes => {
        if (!isActive() || revision !== key) return;
        selectOptions(forkNode, nodes.map(node => ({ id: node.node_hash,
          label: `${node.branch} · T${node.tick} · ${node.sim_date} · ${node.node_hash.slice(7, 15)}` })));
        toggle();
      }).catch(error => {
        if (isActive() && revision === key) turnStatus.textContent = error instanceof Error ? error.message : "时间线读取失败";
      });
    }
    toggle();
  }

  reset();
  if (isHost) toggle();
  function reset() {
    turnStatus.textContent = "";
    ledgerStatus.textContent = "";
    input.value = "";
    forkName.value = "";
    forkNode.replaceChildren();
    for (const region of [seatStates, frozen, groups, preview, capacityResult, sna]) region.replaceChildren();
  }
  return {
    update,
    inspect(nodeHash?: string) {
      ledgerNode = nodeHash;
      refreshLedger();
    },
    close() {
      subscription.abort();
      workflow?.close();
      turn.hidden = ledger.hidden = true;
      reset();
      for (const element of [country, good, seat]) element.replaceChildren();
    },
  };
}
