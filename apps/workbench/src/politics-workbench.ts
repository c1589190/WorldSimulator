import type { CanonicalWorldSnapshot, Election, GovernmentOperation, PoliticalAction, PoliticalInput } from "@worldsim/core";
import type { CampaignRuntime, DeliveryDraft, GovernmentDraft, GovernmentPreview, SeatMessage } from "@worldsim/runtime";
import { action, disclosure, element, entry, form, grid, importResults, matterForm, options, seatAction } from "./political-forms.js";
import { politicalResources } from "./political-resources.js";
import { partyColors, seatChart, type SeatDot, type SeatGroup } from "./seat-chart.js";
import type { RuntimeClient } from "./runtime-client.js";

type PoliticalState = NonNullable<CanonicalWorldSnapshot["politics"]>;
type PoliticalQuery = ReturnType<CampaignRuntime["queryPolitics"]>;
type PoliticalPending = ReturnType<CampaignRuntime["politicalRequests"]>;
type Mode = "legislature" | "elections";
type ElectionView = PoliticalState["elections"][string];
type MatterView = PoliticalState["matters"][string];
const phases = { negotiation: "协商", voting: "表决中", passed: "已通过，待生效", rejected: "未通过", enacted: "已生效",
  announced: "已公告", frozen: "已冻结", certified: "已认证，待就职", seated: "任期已生效" };
const originNames = { elected: "选举", appointed: "任命", indirect: "间接选举" };
const ballotNames = { yes: "赞成", no: "反对", abstain: "弃权", absent: "缺席", recused: "回避" };
const money = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

function liveTerms(state: PoliticalState, chamber: string, date: string) {
  return Object.values(state.terms).filter(term => {
    const seat = state.seats[term.seat];
    return seat?.chamber === chamber && (!seat.until || date < seat.until) && term.from <= date && (!term.until || date < term.until);
  });
}

export function mountPolitics(root: HTMLElement, client: RuntimeClient, onCommit: () => void, frameDistrict: (ids: number[]) => void) {
  const toolbar = element("div", "", "politics-toolbar");
  const status = element("p", "", "politics-status");
  status.setAttribute("role", "status");
  const review = element("div");
  const body = element("section");
  root.replaceChildren(toolbar, status, review, body);
  let view: PoliticalQuery | undefined;
  let mode: Mode = "legislature";
  let selectedCountry = "";
  let voteView = "";
  let rollSearch = "";
  let node: string | undefined;
  const location = new URLSearchParams(window.location.search);
  let jurisdiction = location.get("jurisdiction") ?? "";
  let chamberId = location.get("chamber") ?? "";
  let party = "";
  let electionId = location.get("election") ?? "";
  let matterId = location.get("matter") ?? "";
  let work = 0;
  let ended = false;

  const report = (value: unknown) => {
    if (!ended) status.textContent = value instanceof Error ? value.message : String(value);
  };
  const handle = (run: () => Promise<void>) => { void run().catch(report); };
  const state = () => view?.audience !== "seat" ? view?.politics : undefined;
  const date = () => view?.audience !== "seat" ? (view?.date ?? "") : "";
  const editable = () => view?.audience === "host" && view.head;
  const country = () => selectedCountry || state()?.jurisdictions[jurisdiction]?.country || jurisdiction;
  const displayPerson = (id: string) => view?.audience !== "seat" ? view?.member_names?.[country()]?.[id] : undefined;

  function rememberView() {
    const url = new URL(window.location.href);
    for (const [key, value] of Object.entries({ jurisdiction, chamber: chamberId, election: electionId, matter: matterId })) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (url.href !== window.location.href) window.history.replaceState(null, "", url);
  }

  function open(nextMode: Mode, at?: string, nextJurisdiction?: string) {
    const params = new URLSearchParams(window.location.search);
    if (mode !== nextMode || node !== at || (nextJurisdiction && nextJurisdiction !== selectedCountry)) {
      review.replaceChildren();
      status.textContent = "";
    }
    if (nextJurisdiction) {
      if (selectedCountry !== nextJurisdiction) {
        party = "";
        voteView = "";
        rollSearch = "";
      }
      selectedCountry = nextJurisdiction;
      jurisdiction = params.get("jurisdiction") || nextJurisdiction;
      chamberId = params.get("chamber") ?? "";
      electionId = params.get("election") ?? "";
      matterId = params.get("matter") ?? "";
    }
    mode = nextMode;
    node = at;
    view = undefined;
    toolbar.replaceChildren();
    body.replaceChildren(element("p", "正在读取政治记录…"));
    const pending = ++work;
    void client.call<PoliticalQuery>("query_politics", { branch: client.branch, ...(node ? { node_hash: node } : {}) })
      .then(result => {
        if (ended || pending !== work) return;
        view = result;
        render();
      })
      .catch(error => {
        if (ended || pending !== work) return;
        body.replaceChildren();
        report(error);
      });
  }

  function save(ops: PoliticalAction[], effective = date(), source = "政治工作台", previous?: GovernmentDraft,
    operations: readonly GovernmentOperation[] = []) {
    const started = work;
    handle(async () => {
      const draft = await client.call<GovernmentDraft>("gm_save_government_draft", {
        branch: client.branch, change: { country: country(), date: effective, reason: "政治工作台草稿",
          evidence: { source, status: "verified" }, mode: operations.length ? "correction" : "procedure", operations, political: ops },
        ...(previous ? { previous: { draft_id: previous.draft_id, version: previous.version } } : {}),
      });
      if (work === started) showDraft(draft);
    });
  }

  function showDraft(draft: GovernmentDraft) {
    if (ended) return;
    review.replaceChildren(element("h3", "草稿 · 第 " + draft.version + " 版"),
      element("p", [draft.change.date, draft.change.country, draft.change.evidence.source].join(" · ")));
    const ref = { draft_id: draft.draft_id, version: draft.version };
    review.append(disclosure("已保存的动作", element("pre", JSON.stringify(draft.change.political, null, 2))));
    if (!editable() || draft.state !== "draft") return;
    review.append(action("预览影响", () => handle(async () => {
      const preview = await client.call<GovernmentPreview>("gm_preview_government_change", ref);
      if (ended) return;
      const old = review.querySelector("[data-review]");
      old?.remove();
      const details = element("div", "", "politics-review");
      details.dataset.review = "";
      review.append(details);
      if (preview.blockers.length) {
        details.append(grid(["位置", "待处理"], preview.blockers.map(item => [item.path, item.message])));
        if (draft.change.political?.length) details.append(action("按当前节点另存新版本", () =>
          save([...(draft.change.political as PoliticalAction[])], draft.change.date, draft.change.evidence.source, draft, draft.change.operations)));
        return;
      }
      const counts = new Map<string, number>();
      for (const change of preview.delta) {
        const category = change.path.split("/").slice(0, change.path.startsWith("politics/") ? 2 : 1).join("/");
        counts.set(category, (counts.get(category) ?? 0) + 1);
      }
      details.append(grid(["变更范围", "条目"], Array.from(counts, ([key, count]) => [key, String(count)])),
        disclosure("逐条核对变更", ...preview.delta.map(change => disclosure(change.path,
          element("pre", JSON.stringify({ 原记录: change.before, 新记录: change.after }, null, 2))))),
        element("p", "受影响参与者 " + (preview.recipients.join("、") || "无")),
        element("p", "经济结算日期 " + preview.next_economic_date + " · 保留原单 " + preview.retained_submissions));
      if (preview.will_reopen_intake) details.append(element("p",
        "发布后旧基点、试算和审签失效。请重新核对任期和委托，审发交接后重新整备并收单。", "result-error"));
      if (preview.digest) details.append(action("确认并发布", () => handle(async () => {
        await client.call("gm_commit_government_change", { ...ref, digest: preview.digest });
        report("政治节点已发布。");
        review.replaceChildren();
        onCommit();
        open(mode);
      })));
    })));
  }

  function renderSeat(value: Extract<PoliticalQuery, { audience: "seat" }>) {
    toolbar.replaceChildren(element("h3", "议事收件箱"));
    review.replaceChildren();
    body.replaceChildren();
    handle(async () => {
      const active = node ? [] : await client.call<{ message: SeatMessage; submissions: PoliticalPending }[]>("seat_political_inbox", {});
      if (ended || view !== value) return;
      for (const { message, submissions } of active) {
        const docket = message.payload.political!;
        const article = element("article");
        article.append(element("h3", docket.title), element("p", phases[docket.phase] + " · 第 " + docket.revision + " 版 · 截止 " + docket.deadline),
          element("p", docket.text));
        if (message.payload.note) article.append(element("p", message.payload.note));
        article.append(...seatAction(docket, (grant, input: PoliticalInput) => handle(async () => {
          await client.call("seat_submit_political", { message_id: message.message_id, request_id: crypto.randomUUID(), grant, input });
          report("原单已提交，等待 GM 核对。");
          open(mode, node);
        })));
        if (submissions.length) article.append(grid(["身份", "动作", "状态"], submissions.map(item =>
          [item.record.grant, item.record.input.kind, item.state === "registered" ? "已登记" : "待审"])));
        body.append(article);
      }
      if (!active.length) body.append(element("p", "当前没有获准的议事待办。"));
      const archived = value.agendas.filter(item => !active.some(entry => entry.message.message_id === item.message_id));
      if (archived.length) body.append(disclosure("实收历史", ...archived.map(message => {
        const agenda = message.payload.political!;
        return disclosure(agenda.title + " · 第 " + agenda.revision + " 版", element("p", agenda.text),
          element("p", message.sent_at), element("p", message.payload.note ?? ""));
      })));
    });
  }

  function render() {
    if (!view) return;
    if (view.audience === "seat") { renderSeat(view); return; }
    const register = view.politics;
    body.replaceChildren();
    toolbar.replaceChildren();
    const resources = politicalResources(view, selectedCountry);
    if (resources) body.append(resources);
    if (!register || !Object.keys(register.jurisdictions).length) {
      body.append(element("p", "此节点还没有议会或选举登记。"));
      return;
    }
    const jurisdictions = Object.values(register.jurisdictions).filter(item => !selectedCountry || item.country === selectedCountry);
    if (!jurisdictions.length) {
      body.append(element("p", "该国在此节点暂无政治登记。"));
      return;
    }
    const entries = jurisdictions.sort((a, b) => Number(Boolean(a.parent)) - Number(Boolean(b.parent)) || a.name.localeCompare(b.name, "zh-CN"));
    const picker = options("辖区", entries.map(item => [item.id, item.name]), jurisdiction);
    jurisdiction = picker.select.value;
    picker.select.addEventListener("change", () => {
      jurisdiction = picker.select.value;
      party = "";
      render();
    });
    if (entries.length > 1) toolbar.append(picker.box);
    if (editable()) toolbar.append(action("恢复草稿", () => handle(async () => {
      const drafts = await client.call<GovernmentDraft[]>("gm_list_government_drafts");
      const relevant = drafts.filter(draft => draft.change.political?.length && draft.change.country === country());
      review.replaceChildren(element("h3", "已保存的政治草稿"), relevant.length ? grid(["日期", "版本", "状态", "打开"],
        relevant.map(draft => [draft.change.date, String(draft.version), draft.state,
          action("打开", () => showDraft(draft))])) : element("p", "本辖区暂无草稿。"));
    })));
    if (mode === "legislature") renderChamber(register);
    else renderElections(register);
    rememberView();
  }

  function renderChamber(register: PoliticalState) {
    const chambers = Object.values(register.chambers).filter(item => item.jurisdiction === jurisdiction);
    const selection = options("议事机关", chambers.map(item => [item.id, item.name]), chamberId);
    chamberId = selection.select.value;
    if (chambers.length > 1) toolbar.append(selection.box);
    selection.select.addEventListener("change", () => { chamberId = selection.select.value; voteView = ""; party = ""; render(); });
    const chamber = chambers.find(item => item.id === chamberId);
    const matters = Object.values(register.matters).filter(matter => matter.jurisdiction === jurisdiction ||
      matter.steps.some(step => step.chamber === chamberId));
    const selectedMatter = matters.find(matter => matter.id === matterId) ?? matters[0];
    if (selectedMatter) matterId = selectedMatter.id;
    if (chamber) {
      const heading = element("h3", chamber.name);
      const voteChoices = (selectedMatter?.votes ?? []).flatMap((vote, index) =>
        vote.rule.chamber === chamber.id ? [[String(index + 1), "第 " + (index + 1) + " 轮表决"] as const] : []);
      const scheme = options("议席视图", [["", "议席构成"], ...voteChoices], voteView);
      voteView = scheme.select.value;
      scheme.select.addEventListener("change", () => { voteView = scheme.select.value; party = ""; render(); });
      body.append(heading);
      if (voteChoices.length) toolbar.append(scheme.box);

      const chartRoot = element("div");
      const vote = voteView && selectedMatter?.votes[Number(voteView) - 1];
      const terms = liveTerms(register, chamber.id, date());
      const occupied = new Set(terms.map(term => term.seat));
      const districtNames = new Map(Object.values(register.elections).flatMap(election =>
        election.districts.map(district => [district.id, district.name] as const)));
      const district = (seat: string) => {
        const id = register.seats[seat]?.district;
        return id ? districtNames.get(id) ?? id : "";
      };
      const entries = vote ? vote.seats.map(term => ({ ...term, from: undefined, origin: undefined }))
        : terms.map(({ seat, person, caucus, from, origin }) => ({ seat, person, caucus, from, origin }));
      const originLabel = (origin: keyof typeof originNames | undefined) => origin ? originNames[origin] : "";
      const voteGroup = (seat: string) => vote ? vote.ballots[seat]?.choice ?? (vote.result ? "absent" : "pending") : "";
      const caucusOf = (id: string | undefined) => id ? register.caucuses[id]?.name ?? id : "无党团";
      const dots: SeatDot[] = entries.map(({ seat, person, caucus }) => {
        const group = vote ? voteGroup(seat) : caucus ?? "@independent";
        const name = displayPerson(person);
        return { id: seat, group, label: [vote ? ballotNames[group as keyof typeof ballotNames] ?? "未表态" : caucusOf(caucus),
          district(seat), name].filter(Boolean).join(" · "), detail: seat };
      });
      const tally = vote ? vote.result?.capacity ?? chamber.capacity : chamber.capacity;
      const eligibleVacancies = Object.values(register.seats).filter(seat => seat.chamber === chamber.id &&
        (!seat.until || date() < seat.until) && !occupied.has(seat.id));
      const knownVacancies = vote ? vote.result?.vacant ?? 0 : eligibleVacancies.length;
      const seatsNotOccupied = Math.max(0, tally - dots.length);
      const authoritativeRoll = vote ? Boolean(vote.result) : !Object.values(register.elections).some(election =>
        election.target.kind === "chamber" && election.target.id === chamber.id && date() < election.takes_office);
      for (let index = 0; index < seatsNotOccupied; index++) {
        const vacant = authoritativeRoll && index < knownVacancies;
        const seat = !vote && vacant ? eligibleVacancies[index] : undefined;
        dots.push({ id: seat?.id ?? "@empty/" + index, group: vacant ? "@vacant" : "@unregistered",
          label: vacant ? "空缺" : "此时点暂无在任登记", ...(seat ? { detail: district(seat.id) } : {}), state: vacant ? "vacant" : "unregistered" });
      }
      const voteColors = { yes: "#86c995", no: "#e48377", abstain: "#e3be78", absent: "#8ba0a9", recused: "#b29dc7", pending: "#778780" };
      const entriesByGroup = new Set(dots.map(dot => dot.group));
      const colors = partyColors(Object.values(register.caucuses).flatMap(caucus => {
        const caucusChamber = register.chambers[caucus.chamber];
        return caucusChamber && register.jurisdictions[caucusChamber.jurisdiction]?.country === country() ? [caucus.party ?? caucus.id] : [];
      }));
      const groups: SeatGroup[] = [...entriesByGroup].map(id => ({
        id, label: id === "@vacant" ? "空缺" : id === "@unregistered" ? "暂无在任登记" :
          vote ? ballotNames[id as keyof typeof ballotNames] ?? "未表态" : caucusOf(id === "@independent" ? undefined : id),
        color: (vote ? voteColors[id as keyof typeof voteColors] : colors.get(register.caucuses[id]?.party ?? id)) ??
          (id === "@unregistered" ? "#728278" : "#a2aaa7"),
      }));
      groups.sort((a, b) => {
        const order = (value: string) => ["yes", "no", "abstain", "absent", "recused", "pending", "@independent", "@vacant", "@unregistered"].indexOf(value);
        return vote ? order(a.id) - order(b.id) : order(a.id) - order(b.id) || a.label.localeCompare(b.label, "zh-CN");
      });
      if (!groups.some(group => group.id === party)) party = "";
      const filter = entry("搜索席位、党团或选区", "search", rollSearch, false);
      const table = element("div");
      const roll = disclosure("席位明细", filter.box, table);
      if (party || rollSearch) roll.open = true;
      const redraw = () => {
        const needle = filter.input.value.trim().toLocaleLowerCase();
        const rows = entries.filter(entry => !party || (vote ? voteGroup(entry.seat) : entry.caucus ?? "@independent") === party)
          .map(entry => ({ id: entry.seat, name: displayPerson(entry.person), fields: [district(entry.seat), caucusOf(entry.caucus),
            ...(vote ? [ballotNames[voteGroup(entry.seat) as keyof typeof ballotNames] ?? "未表态"] : [entry.from ?? "", originLabel(entry.origin)])] }))
          .filter(entry => !needle || [entry.id, entry.name ?? "", ...entry.fields].some(cell => cell.toLocaleLowerCase().includes(needle)));
        const hasNames = rows.some(row => row.name);
        const headers = ["议席", ...(hasNames ? ["议员"] : []), "选区", "党团", ...(vote ? ["票向"] : ["任期", "产生方式"])];
        const vacancies = dots.filter(dot => dot.group === party && ["@vacant", "@unregistered"].includes(party));
        table.replaceChildren(rows.length ? grid(headers, rows.map(row =>
          [row.id, ...(hasNames ? [row.name ?? ""] : []), ...row.fields])) : element("p", vacancies.length
          ? vacancies[0]!.label + " " + vacancies.length + " 席" : "暂无符合条件的席位。"));
      };
      filter.input.addEventListener("input", () => { rollSearch = filter.input.value; redraw(); });
      redraw();
      const summary: [string, string] = vote
        ? [vote.result ? vote.result.yes + " 赞成" : vote.seats.length + " 席已冻结", vote.result ?
          "通过门槛 " + vote.result.required : "等待计票"]
        : [terms.length + " / " + chamber.capacity + " 席", "法定席额过半 " + (Math.floor(chamber.capacity / 2) + 1)];
      if (entries.length || knownVacancies) {
        chartRoot.append(seatChart(dots, groups, summary, party, group => { party = group; if (group) roll.open = true; redraw(); }));
        body.append(chartRoot, roll);
      } else body.append(element("p", `法定席额 ${chamber.capacity} · 在任名册暂无登记`, "country-muted"));
    }
    if (matters.length) {
      const picker = options("议案", matters.map(item => [item.id, item.title + " · " + phases[item.phase]]), matterId);
      matterId = picker.select.value;
      picker.select.addEventListener("change", () => { matterId = picker.select.value; voteView = ""; party = ""; render(); });
      toolbar.append(picker.box);
      const matter = matters.find(item => item.id === matterId);
      if (matter) renderMatter(matter, register);
    }
    const actors = Object.values(register.actors).filter(actor => register.jurisdictions[actor.jurisdiction]?.country === country());
    const grants = Object.values(register.grants);
    body.append(disclosure("政治主体与委托", ...actors.map(actor => disclosure(actor.name, grid(
      ["法定身份", "所在辖区", "权限", "起止", "来源"], grants.filter(grant => grant.actor === actor.id).map(grant =>
        [grant.target.id, register.jurisdictions[grant.jurisdiction]?.name ?? grant.jurisdiction, grant.permissions.join("、"),
          grant.from + " → " + (grant.until ?? "有效期未设上限"), grant.source]))))));
    if (editable() && view?.audience === "host" && !view.adjudication_enabled) {
      const delegates = grants.filter(grant => grant.target.kind === "office" && register.jurisdictions[grant.jurisdiction]?.country === country() &&
        grant.from <= date() && (!grant.until || date() < grant.until));
      if (delegates.length) {
        const previous = options("原委托", delegates.map(grant => [grant.id, grant.target.id + " · " + (register.actors[grant.actor]?.name ?? grant.actor)]));
        const operator = options("接任政治主体", actors.map(item => [item.id, item.name]));
        const person = entry("接任者的人物编号");
        const effective = entry("换任生效日", "date", date());
        const reason = entry("换任依据", "textarea");
        body.append(disclosure("登记法定换任与委托交接", form([previous.box, operator.box, person.box, effective.box, reason.box],
          "保存交接草稿", () => {
            const old = delegates.find(item => item.id === previous.select.value);
            if (!old || old.target.kind !== "office") return;
            const appointment = old.target.id + "-" + crypto.randomUUID();
            const provenance = { source: reason.input.value, status: "verified" as const };
            save([{ kind: "revoke", grant: old.id }, { kind: "configure", grants: [{
              id: "grant-" + crypto.randomUUID(), actor: operator.select.value, jurisdiction: old.jurisdiction,
              target: { kind: "office", id: old.target.id, appointment }, permissions: [...old.permissions],
              from: effective.input.value, source: provenance.source,
              ...(old.matter ? { matter: old.matter } : {}),
              ...(old.required?.length ? { required: [...old.required], consents: [] } : {}),
            }] }], effective.input.value, provenance.source, undefined, [
              { kind: "end_appointment", appointment: old.target.appointment },
              { kind: "assign", appointment: { id: appointment, office: old.target.id, person: person.input.value,
                from: effective.input.value, kind: "incumbent", evidence: provenance } },
            ]);
          })));
      }
    }
    if (editable()) {
      const ancestry: string[] = [];
      for (let current: string | null = jurisdiction; current; current = register.jurisdictions[current]?.parent ?? null) ancestry.push(current);
      body.append(disclosure("创建议案", matterForm(jurisdiction, ancestry, date(), Object.values(register.chambers), actors, op => save([op]))));
    }
  }

  function renderMatter(matter: MatterView, register: PoliticalState) {
    const panel = element("article");
    panel.append(element("h3", matter.title), element("p", matter.id + " · " + phases[matter.phase] + " · 第 " + matter.revision + " 版 · 截止 " + matter.deadline),
      element("p", matter.text));
    for (const [index, vote] of matter.votes.entries()) {
      const result = vote.result;
      const votes = vote.seats.map(seat => ({
        id: seat.seat, name: displayPerson(seat.person), caucus: register.caucuses[seat.caucus ?? ""]?.name ?? "—",
        choice: vote.ballots[seat.seat] ? ballotNames[vote.ballots[seat.seat]!.choice] : result ? "缺席" : "未表态",
      }));
      const hasNames = votes.some(item => item.name);
      panel.append(disclosure(register.chambers[vote.rule.chamber]?.name ?? vote.rule.chamber,
        element("p", result ? `赞成 ${result.yes} · 反对 ${result.no} · 弃权 ${result.abstain} · 缺席 ${result.absent} · 回避 ${result.recused} · 空缺 ${result.vacant} · 门槛 ${result.required}` :
          `冻结 ${vote.seats.length} 席，等待计票`),
        action("在议席盘查看票向", () => {
          const destination = register.chambers[vote.rule.chamber];
          if (destination) jurisdiction = destination.jurisdiction;
          chamberId = vote.rule.chamber;
          voteView = String(index + 1);
          party = "";
          render();
          root.querySelector<HTMLElement>(".seat-chart")?.scrollIntoView({ block: "nearest" });
        }),
        disclosure("逐席票据", grid(["议席", "党团", ...(hasNames ? ["议员"] : []), "票向"], votes.map(item =>
          [item.id, item.caucus, ...(hasNames ? [item.name ?? ""] : []), item.choice])))));
    }
    if (matter.offers.length) panel.append(grid(["地方项目", "申请拨款", "配套", "维护与期限", "答复", "执行授权"], matter.offers.map(offer =>
      [offer.title, money.format(offer.amount), money.format(offer.own_funding), offer.obligation + " · " + offer.due,
        { offered: "待答复", accepted: "接受", rejected: "拒绝" }[offer.status], offer.mandate ?? "—"])));
    const receipts = view && view.audience !== "seat" ? view.payments.filter(payment =>
      matter.offers.some(offer => offer.mandate === payment.mandate)) : [];
    if (receipts.length) panel.append(grid(["拨款回执", "受方账户", "实付（本局记账币种）", "结算期"], receipts.map(payment =>
      [payment.id, payment.recipient, money.format(payment.amount), String(payment.tick)])));
    const maintenance = matter.offers.flatMap(offer => (offer.maintenance ?? []).map(item => [offer.title, item.date, item.status, item.source]));
    if (maintenance.length) panel.append(grid(["维护义务", "登记日", "状态", "依据"], maintenance));
    if (editable() && matter.phase === "enacted" && matter.offers.some(offer => offer.mandate)) {
      const selection = options("项目", matter.offers.filter(offer => offer.mandate).map(offer => [offer.id, offer.title]));
      const condition = options("履行情况", [["verified", "已核实"], ["missed", "逾期未履行"]]);
      const source = entry("核验依据", "textarea");
      panel.append(disclosure("登记维护回执", form([selection.box, condition.box, source.box], "保存核验草稿", () => save([{
        kind: "record_maintenance", matter: matter.id, offer: selection.select.value,
        status: condition.select.value === "verified" ? "verified" : "missed", source: source.input.value,
      }]))));
    }
    if (matter.history?.length) panel.append(disclosure("议案版本与旧承诺", ...matter.history.map(revision => disclosure(
      "第 " + revision.revision + " 版 · " + phases[revision.phase], element("p", revision.text),
      grid(["地方项目", "当时答复"], revision.offers.map(offer => [offer.title, offer.status]))))));
    if (matter.signers.length) panel.append(grid(["签署主体", "状态"], matter.signers.map(actor =>
      [register.actors[actor]?.name ?? actor, matter.approvals.includes(actor) ? "已签署" : "待签署"])));
    if (matter.amendments.length) panel.append(disclosure("历次修正建议", grid(["版本", "主体", "修正正文"], matter.amendments.map(amendment =>
      [String(amendment.revision), register.actors[amendment.by]?.name ?? amendment.by, amendment.text]))));
    if (matter.implementation) {
      const list = disclosure("执行条件与后续办理 · " + matter.implementation.procedure);
      for (const task of matter.implementation.tasks) {
        const cert = matter.certificates?.find(c => c.task === task.id);
        const detail = task.stage === "together" ? task.person + " · " + task.hours + " 工时" :
          task.requirement + (task.stage === "after" ? " · 第 " + task.due_month + " 月到期" :
            task.payroll ? " · 工资门槛 " + money.format(task.payroll.amount) : "");
        list.append(element("p", [{ before: "前置", together: "同步", after: "后续" }[task.stage],
          task.office, detail, cert ? "已核验 " + cert.date : ""].filter(Boolean).join(" · ")));
        if (editable() && matter.phase !== "rejected" && task.stage !== "together" &&
            Boolean(matter.implemented_by) === (task.stage === "after")) {
          const term = entry("经办任期编号");
          const source = entry("核验凭据引用");
          list.append(form([term.box, source.box], cert ? "更新核验草稿" : "登记核验草稿", () =>
            save([{ kind: "certify_task", matter: matter.id, revision: matter.revision, task: task.id,
              appointment: term.input.value.trim() }], date(), source.input.value.trim())));
        }
      }
      panel.append(list);
    }
    if (editable() && matter.phase !== "enacted") {
      if (matter.phase === "negotiation") panel.append(action("生成冻结表决草稿", () => save([{ kind: "freeze_vote", matter: matter.id }])));
      if (matter.phase === "voting") panel.append(action("生成计票草稿", () => save([{ kind: "count_vote", matter: matter.id }])));
      if (matter.phase === "passed") panel.append(action("生成生效草稿", () => save([{ kind: "enact_matter", matter: matter.id }])));
      const revised = entry("修订后正文", "textarea", matter.text);
      const deadline = entry("修订后截止", "date", matter.deadline);
      panel.append(disclosure("修订议案", form([revised.box, deadline.box], "保存修订草稿", () => save([
        { kind: "revise_matter", matter: matter.id, text: revised.input.value, deadline: deadline.input.value },
      ]))));
      const bound = view?.audience === "host" && "bound_actors" in view ? view.bound_actors ?? [] : [];
      if (bound.length) {
        const actors = options("收件人", bound.map(id => [id, register.actors[id]?.name ?? id]));
        actors.select.multiple = true;
        panel.append(disclosure("召集决策人", form([actors.box], "起草议事通知", () => handle(async () => {
          const drafts = await client.call<DeliveryDraft[]>("gm_stage_political_agenda", { branch: client.branch,
            matter: matter.id, actors: Array.from(actors.select.selectedOptions, item => item.value) });
          const send = element("div");
          for (const item of drafts) {
            let ref = { draft_id: item.draft_id, version: item.version, digest: item.digest };
            const note = entry("主持说明", "textarea", item.payload.note, false);
            const revise = action("保存说明新版", () => handle(async () => {
              const updated = await client.call<DeliveryDraft>("gm_revise_delivery_draft", { version: ref, note: note.input.value });
              ref = { draft_id: updated.draft_id, version: updated.version, digest: updated.digest };
              confirmation.disabled = false;
              delivery.disabled = true;
              report("已保存召集草稿第 " + updated.version + " 版。");
            }));
            const confirmation = action("确认内容", () => handle(async () => {
              await client.call("gm_approve_delivery", { versions: [ref] });
              confirmation.disabled = true;
              delivery.disabled = false;
            }));
            const delivery = action("正式投递", () => handle(async () => {
              await client.call("gm_deliver", { versions: [ref] });
              delivery.disabled = true;
              revise.disabled = true;
              report("议事通知已投递。");
            }));
            delivery.disabled = true;
            send.append(disclosure(item.seat_id, element("p", item.payload.political?.text ?? ""),
              element("p", item.payload.political?.grants.map(grant => grant.target.id).join("、") ?? ""), note.box, revise, confirmation, delivery));
          }
          panel.append(send);
        }))));
      }
      panel.append(action("查看已收原单", () => handle(async () => {
        const data = await client.call<PoliticalPending>("gm_list_political_requests", { branch: client.branch, matter: matter.id });
        const queue = element("div");
        const checkboxes = data.filter(item => item.state === "pending").map(item => {
          const check = entry(item.record.actor + " · " + item.record.input.kind, "checkbox", "", false);
          (check.input as HTMLInputElement).checked = true;
          return { item, check };
        });
        queue.append(grid(["提交主体", "采用职权", "动作", "状态"], data.map(item => [item.record.actor, item.record.grant,
          disclosure(item.record.input.kind, element("pre", JSON.stringify(item.record.input, null, 2))), item.state])));
        if (checkboxes.length) queue.append(form(checkboxes.map(item => item.check.box), "保存选中原单草稿", () => handle(async () => {
          const selected = checkboxes.filter(item => (item.check.input as HTMLInputElement).checked).map(item => item.item.record.id);
          showDraft(await client.call<GovernmentDraft>("gm_save_political_intake", { branch: client.branch, matter: matter.id, records: selected }));
        })));
        panel.append(queue);
      })));
    }
    body.append(panel);
  }

  function renderElections(register: PoliticalState) {
    const elections = Object.values(register.elections).filter(item => item.jurisdiction === jurisdiction);
    const selection = options("选举", elections.map(item => [item.id, item.title]), electionId);
    electionId = selection.select.value;
    toolbar.append(selection.box);
    selection.select.addEventListener("change", () => { electionId = selection.select.value; render(); });
    const election = elections.find(item => item.id === electionId);
    if (election) renderElection(election, register);
    else body.append(element("p", "本辖区暂无选举。"));
    if (editable()) {
      const chamberList = Object.values(register.chambers).filter(item => item.jurisdiction === jurisdiction);
      const id = entry("选举编号");
      const title = entry("选举名称");
      const nominations = entry("提名截止", "date", date());
      const day = entry("投票日", "date", date());
      const effective = entry("任期生效", "date", date());
      const chamber = options("目标议会", chamberList.map(item => [item.id, item.name]));
      const office = entry("直选职位编号（留空则采用议会）", "text", "", false);
      const district = entry("直选选区编号（直选职位时填写）", "text", "", false);
      const rule = options("规则", [["dhondt", "名单比例 · 最高平均数"], ["largest_remainder", "名单比例 · 最大余数"], ["plurality", "单席相对多数"]]);
      const coverage = options("资料覆盖", [["complete", "完整，可逐区重算"], ["partial", "部分选区可重算"], ["results_only", "仅可核对官方席额"]]);
      const threshold = entry("门槛（基点，500 = 5%）", "number", "0");
      const priority = entry("平票优先顺序（用空格分隔）", "text", "", false);
      body.append(disclosure("创建选举", form([id.box, title.box, chamber.box, office.box, district.box, nominations.box, day.box,
        effective.box, rule.box, threshold.box, priority.box, coverage.box], "保存公告草稿", () => {
        const selectedOffice = office.input.value.trim();
        const grouped = new Map<string, string[]>();
        for (const seat of Object.values(register.seats).filter(item => item.chamber === chamber.select.value && (!item.until || date() < item.until))) {
          const seats = grouped.get(seat.district) ?? [];
          seats.push(seat.id);
          grouped.set(seat.district, seats);
        }
        const target = { kind: selectedOffice ? "office" as const : "chamber" as const, id: selectedOffice || chamber.select.value };
        const districts = selectedOffice ? [{ id: district.input.value, name: district.input.value, seats: [selectedOffice] }] :
          Array.from(grouped, ([key, seats]) => ({ id: key, name: key, seats }));
        const method = rule.select.value as "dhondt" | "largest_remainder" | "plurality";
        const tieOrder = priority.input.value.trim().split(/\s+/u).filter(Boolean);
        save([{ kind: "announce", election: { id: id.input.value, title: title.input.value, jurisdiction,
          target, election_day: day.input.value, takes_office: effective.input.value, nominations_close: nominations.input.value,
          districts, rule: { id: method + "/v1", kind: method === "plurality" ? "plurality" : "list",
            ...(method !== "plurality" ? { method } : {}), threshold_bp: Number(threshold.input.value),
            tie: tieOrder.length ? "priority" : "manual", ...(tieOrder.length ? { priority: tieOrder } : {}) },
          coverage: coverage.select.value as Election["coverage"], candidates: [], groups: [], signals: [], ballots: [] } }]);
      })));
    }
  }

  function renderElection(election: ElectionView, register: PoliticalState) {
    const panel = element("article");
    panel.append(element("h3", election.title), element("p", `${phases[election.phase]} · 投票 ${election.election_day} · 就职 ${election.takes_office}`),
      disclosure("规则与资料", element("p", `${election.rule.id} · 提名截止 ${election.nominations_close} · ${{ complete: "资料完整", partial: "资料部分缺失", results_only: "按官方公布结果登记" }[election.coverage]}`)));
    if (election.official_lists) panel.append(disclosure("官方全国票数与席额", grid(["名单", "有效票", "席额"],
      Object.entries(election.official_lists).sort((a, b) => b[1].votes - a[1].votes)
        .map(([id, value]) => [register.caucuses[election.target.id + "/" + id]?.name ?? id, money.format(value.votes), String(value.seats)]))));
    const awards = election.results ?? election.archived_awards ?? [];
    const totals = new Map<string, number>();
    for (const award of awards) totals.set(award.caucus ?? award.list, (totals.get(award.caucus ?? award.list) ?? 0) + 1);
    if (totals.size) {
      const prior = election.target.kind === "chamber" ? Object.values(register.terms).filter(term =>
        register.seats[term.seat]?.chamber === election.target.id && term.from < election.takes_office &&
        (!term.until || term.until >= election.takes_office)) : [];
      panel.append(grid(["名单", "此前席额", "公布席额", "变化"], Array.from(new Set([...totals.keys(), ...prior.map(term => term.caucus ?? "")]), id => {
        const before = prior.filter(term => (term.caucus ?? "") === id).length;
        const count = totals.get(id) ?? 0;
        return [register.caucuses[id]?.name ?? (id || "无党团"), String(before), String(count), String(count - before)];
      })));
    }
    const browser = element("section", "", "election-district-browser");
    const search = entry("搜索选区", "search", "", false);
    const districtPick = options("选区", [["", "选择选区"], ...election.districts.map(item => [item.id, item.name] as const)]);
    const result = element("div");
    let selectedDistrict = "";
    function showDistrict() {
      result.replaceChildren();
      const district = election.districts.find(item => item.id === selectedDistrict);
      if (!district) return;
      const ballot = election.ballots.find(item => item.district === district!.id);
      const rows = Object.entries(ballot?.votes ?? {}).sort((a, b) => b[1] - a[1]);
      const names = (id: string) => register.caucuses[election.target.id + "/" + id]?.name ??
        election.candidates.find(item => item.id === id)?.name ?? id;
      result.append(element("h4", district.name + " · " + district.seats.length + " 席"));
      if (district.provinces?.length) result.append(action("在地图上定位", () => frameDistrict([...district.provinces!])));
      if (ballot) {
        const total = rows.reduce((sum, [, number]) => sum + number, 0);
        result.append(element("p", "有效票 " + money.format(total) + " · 无效票 " + money.format(ballot.invalid) +
          " · 选民数 " + (ballot.eligible ?? district.electorate ?? "未登记")));
        if (rows.length) result.append(grid(["名单", "票数", "比例"], rows.map(([id, votes]) => {
          const bar = element("meter");
          bar.max = total || 1;
          bar.value = votes;
          bar.setAttribute("aria-label", names(id) + " 得票比例");
          return [names(id), money.format(votes), bar];
        })));
        result.append(disclosure("票数来源", element("p", ballot.source)));
      } else result.append(element("p", "本选区未登记票数。"));
      const filled = awards.filter(award => award.district === district.id);
      const groups = new Map<string, number>();
      for (const award of filled) groups.set(award.list, (groups.get(award.list) ?? 0) + 1);
      if (groups.size) result.append(grid(["名单", "席额"], [...groups].map(([id, seats]) => [names(id), String(seats)])));
      const candidates = election.candidates.filter(item => item.district === district.id);
      if (candidates.length) result.append(disclosure("候选名单", grid(["候选人", "名单", "顺序"], candidates
        .map(item => [item.name, names(item.list), String(item.rank)]))));
    }
    const refine = () => {
      const needle = search.input.value.trim().toLocaleLowerCase();
      const matches = election.districts.filter(item => [item.id, item.name].some(value => value.toLocaleLowerCase().includes(needle)));
      if (!matches.some(item => item.id === selectedDistrict)) selectedDistrict = matches.length === 1 ? matches[0]!.id : "";
      districtPick.select.replaceChildren(new Option(matches.length ? "选择选区" : "没有匹配选区", ""),
        ...matches.map(item => new Option(item.name, item.id)));
      districtPick.select.value = selectedDistrict;
      showDistrict();
    };
    search.input.addEventListener("input", refine);
    districtPick.select.addEventListener("change", () => { selectedDistrict = districtPick.select.value; showDistrict(); });
    browser.append(element("h4", "选区结果"), search.box, districtPick.box, result);
    panel.append(browser);
    if (election.evidence.length) panel.append(disclosure("历次认证与来源", grid(["版本", "日期", "规则", "席额", "来源"], election.evidence.map(item =>
      [String(item.revision), item.date, item.rule.id, String(item.results.length), item.source]))));
    if (editable()) {
      const effective = entry("政治节点日期", "date", date());
      const source = entry("资料出处或裁定依据", "text", "政治工作台");
      const op = (command: PoliticalAction) => save([command], effective.input.value, source.input.value);
      panel.append(effective.box, source.box);
      if (election.phase === "announced" || election.phase === "certified" || election.phase === "seated") {
        const file = entry("导入票数、席额或候选名册", "file");
        (file.input as HTMLInputElement).accept = ".csv,.json";
        panel.append(form([file.box], "读取导入文件", () => handle(async () => {
          const selected = (file.input as HTMLInputElement).files?.[0];
          if (!selected) return;
          const imported = importResults(await selected.text());
          const rows = [...(imported.ballots ?? []).map(item => [item.district, "票数", String(Object.values(item.votes).reduce((a, b) => a + b, 0)), item.source]),
            ...(imported.archived_awards ?? []).map(item => [item.district, "名单席位", item.seat, item.list]),
            ...(imported.candidates ?? []).map(item => [item.district, "候选人", item.name, item.list])];
          const summary = element("div");
          summary.append(grid(["选区", "记录", "值", "来源或名单"], rows), action("保存导入草稿", () => {
            const { candidates, ...inputs } = imported;
            const ops: PoliticalAction[] = [];
            if (election.phase === "announced") {
              if (candidates) ops.push({ kind: "nominate", election: election.id, candidates });
              if (inputs.ballots || inputs.archived_awards) ops.push({ kind: "election_input", election: election.id, ...inputs });
            } else if (inputs.ballots) ops.push({ kind: "recount", election: election.id, ballots: inputs.ballots,
              ...(inputs.archived_awards ? { archived_awards: inputs.archived_awards } : {}) });
            if (ops.length) save(ops, effective.input.value, source.input.value);
            else report("当前阶段只能导入勘误票数。");
          }));
          panel.append(summary);
        })));
      }
      if (election.phase === "announced") {
        const name = entry("候选人姓名");
        const id = entry("候选人与人物编号");
        const list = entry("所属名单");
        const district = options("选区", election.districts.map(item => [item.id, item.name]));
        const caucus = options("所属党团", [["", "无"], ...Object.values(register.caucuses)
          .filter(item => item.chamber === election.target.id).map(item => [item.id, item.name] as const)]);
        panel.append(disclosure("补录候选人", form([name.box, id.box, list.box, district.box, caucus.box], "保存提名草稿", () => {
          op({ kind: "nominate", election: election.id, candidates: [...election.candidates, { name: name.input.value,
            id: id.input.value, person: id.input.value, list: list.input.value, district: district.select.value,
            ...(caucus.select.value ? { caucus: caucus.select.value } : {}), rank: election.candidates.length + 1 }] });
        })));
        const cohort = entry("选民组编号");
        const eligible = entry("合格选民数", "number", "1000");
        const turnout = entry("基准投票率（基点）", "number", "7000");
        const seed = entry("确定性种子", "text", election.seed ?? election.id);
        const representation = entry("初始名单偏好（每行两列，名单编号与权重）", "textarea");
        const currentList = options("公开政策的候选人或名单", [...new Set(election.candidates.map(candidate =>
          election.rule.kind === "plurality" ? candidate.id : candidate.list))].map(id => [id, id]));
        const spending = entry("公开竞选投入", "number", "0");
        const policy = entry("民生政策效果", "number", "0");
        const program = entry("已公布政策或承诺", "textarea");
        const cohortDistrict = options("选民组所属选区", election.districts.map(item => [item.id, item.name]));
        panel.append(disclosure("设定合成选民与公开竞选输入", form([cohortDistrict.box, cohort.box,
          eligible.box, turnout.box, seed.box, representation.box, currentList.box, spending.box, policy.box, program.box],
          "保存选民与竞选输入草稿", () => {
            const preferences = Object.fromEntries(representation.input.value.trim().split("\n").map(line => {
              const [id = "", value = ""] = line.split(",").map(item => item.trim());
              return [id, Number(value)];
            }));
            const inputDistrict = cohortDistrict.select.value;
            op({ kind: "election_input", election: election.id, seed: seed.input.value,
              groups: [...election.groups.filter(item => item.id !== cohort.input.value), { id: cohort.input.value,
                district: inputDistrict, eligible: Number(eligible.input.value), turnout_bp: Number(turnout.input.value), preferences }],
              signals: [...election.signals.filter(item => item.district !== inputDistrict || item.list !== currentList.select.value),
                { district: inputDistrict, list: currentList.select.value, program: program.input.value, spending: Number(spending.input.value),
                  policy: Number(policy.input.value), source: source.input.value }] });
          })));
        panel.append(action("生成冻结和试算草稿", () => op({ kind: "freeze_election", election: election.id })));
      } else if (election.phase === "frozen") panel.append(action("生成认证草稿", () => op({ kind: "certify_election", election: election.id })));
      else if (election.phase === "certified") panel.append(action("生成就职草稿", () => op({ kind: "seat_election", election: election.id })));
    }
    body.append(panel);
  }

  return { open, close() { ended = true; root.replaceChildren(); } };
}
