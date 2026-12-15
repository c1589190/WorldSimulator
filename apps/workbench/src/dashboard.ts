import { mountDecisionWorkflow } from "./decision-workflow.js";
import { mountAdjudication } from "./political-adjudication.js";
import type { CanonicalWorldSnapshot, WorldCommand } from "@worldsim/core";
import { text } from "./atlas-windows.js";
import type {
  AdjudicationInput, RoundStatus, TimelineNode, TimelineSummary, TurnBundle, TurnPreviewResult, TurnRules, WorkbenchMap,
} from "@worldsim/runtime";
import type { RuntimeClient } from "./runtime-client.js";

const fmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const statuses = { pending: "待交", submitted: "已交", abstained: "弃权", offline_default: "离线兜底" };
const byId = <T extends HTMLElement>(id: string) => document.querySelector<T>("#" + id)!;
const turn = byId<HTMLElement>("turn-panel");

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
    ...input.anchor, bundle_id: `workbench/${input.anchor.turn}`, rules_version: input.economy_rules_version ?? "workbench@0.1.0",
    gm_mode: "human", loaded_skills: [],
    frozen_submission_hashes: input.submissions.map(record => record.content_hash), rulings: [], commands: [],
  };
}

export function mountDashboard(client: RuntimeClient, audience: WorkbenchMap["audience"], onFork: (branch: string) => void,
  openCountry: (country: string, matter?: string, jurisdiction?: string) => void = () => {}) {
  const subscription = new AbortController();
  const listen = (node: HTMLElement, type: string, handler: () => unknown) =>
    node.addEventListener(type, handler, { signal: subscription.signal });
  const isHost = audience === "host";
  const workflow = audience === "spectator" ? undefined :
    mountDecisionWorkflow(client, isHost, byId(isHost ? "host-workflow" : "seat-workflow"));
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

  let status: RoundStatus | undefined;
  let revision = "";
  let busy = false;
  let digest: string | undefined;
  let dirty = false;
  let loadedReview: string | undefined;
  const desk = isHost ? mountAdjudication(byId("political-adjudication"), client, {
    openCountry,
    outbox() { void workflow?.refresh(true); byId("host-workflow").scrollIntoView({ block: "start" }); },
    attach(uses, mode) {
      if (!input.value) return;
      const draft = parseBundle();
      const preserveEdits = dirty;
      input.value = JSON.stringify({ ...draft, bundle: { ...draft.bundle, gm_mode: mode,
        skill_uses: uses, loaded_skills: uses.map(use => use.name + "@" + use.version) } }, null, 2);
      input.dispatchEvent(new Event("input"));
      dirty = preserveEdits;
    },
    edited: () => dirty,
    load(current, explicit) {
      if (explicit) dirty = false;
      digest = undefined;
      if (!dirty && current && status?.round?.frozen && current.base_node_hash === status.node_hash) {
        if (explicit || current.review_digest !== loadedReview) {
          loadedReview = current.review_digest;
          input.value = JSON.stringify({ bundle: current.bundle, rules: current.rules }, null, 2);
          renderConflicts(current.bundle.commands);
        }
        if (!current.stale && current.decision?.decision === "approve") digest = current.bundle_digest;
        if (explicit) input.focus();
      }
      toggle();
    },
  }) : undefined;
  const isActive = () => !subscription.signal.aborted;
  turn.hidden = !isHost;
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
    dirty = true;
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
    if (result.kind === "valid") {
      if (result.review_digest) {
        dirty = false;
        await desk?.refresh();
      } else digest = result.bundle_digest;
    }
  }));
  if(isHost)listen(byId("query-history"),"click",()=>run(async()=>{
    const at=byId<HTMLInputElement>("history-at").value;
    const country=byId<HTMLInputElement>("history-country").value.trim();
    const events=await client.call<{at:string;title:string;description:string;changes:unknown[]}[]>("gm_read_history",
      {branch:client.branch,at:at||"9999-12-31",...(country&&{country})});
    if(isActive())byId("history-result").replaceChildren(text("p",events.length+" 条记录"),
      ...events.flatMap(e=>[text("strong",e.at+" · "+e.title),text("p",e.description),text("pre",JSON.stringify(e.changes,null,2))]));
  }));
  listen(publish, "click", () => run(async () => {
    if (!digest) return;
    const result = await client.call<TimelineNode>("commit_turn", { branch: client.branch, bundle_digest: digest });
    await withStatus(client.call("round_status"));
    if (isActive()) turnStatus.textContent = `T${result.snapshot.tick} 已发布`;
  }));
  function update(next: RoundStatus) {
    if (!isActive()) return;
    status = next;
    workflow?.update(next);
    const key = `${next.node_hash}/${next.round?.turn ?? ""}/${next.round?.frozen ?? ""}`;
    if (!isHost) return;
    seatStates.replaceChildren(...(next.round?.states ?? []).map(item => text("li", `${item.seat_id} · ${statuses[item.status]}`)));
    if (revision !== key) {
      revision = key;
      digest = undefined;
      loadedReview = undefined;
      dirty = false;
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
    desk?.update(next);
    toggle();
  }

  reset();
  if (isHost) toggle();
  function reset() {
    turnStatus.textContent = "";
    input.value = "";
    forkName.value = "";
    byId("history-result").replaceChildren();
    forkNode.replaceChildren();
    for (const region of [seatStates, frozen, groups, preview]) region.replaceChildren();
  }
  return {
    update,
    refreshHost() { void desk?.refresh(); void workflow?.refresh(); },
    setSeatPage(page: "tasks" | "messages") { workflow?.setSeatPage(page); },
    close() {
      subscription.abort();
      desk?.close();
      workflow?.close();
      turn.hidden = true;
      reset();
    },
  };
}
