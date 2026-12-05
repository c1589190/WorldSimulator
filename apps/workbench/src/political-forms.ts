import type { Candidate, Choice, DistrictBallots, ElectedSeat, PoliticalAction, PoliticalInput, PoliticalMatter } from "@worldsim/core";
import type { PoliticalAgenda } from "@worldsim/runtime";

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, value = "", css = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = css;
  return node;
}

export function action(label: string, run: () => void, css = ""): HTMLButtonElement {
  const button = element("button", label, css);
  button.type = "button";
  button.addEventListener("click", run);
  return button;
}

export function options(label: string, entries: readonly (readonly [string, string])[], value?: string) {
  const box = element("label", label);
  const select = element("select");
  select.setAttribute("aria-label", label);
  for (const [id, name] of entries) {
    const option = element("option", name);
    option.value = id;
    select.append(option);
  }
  if (value !== undefined && entries.some(([id]) => id === value)) select.value = value;
  box.append(select);
  return { box, select };
}

export function entry(label: string, type = "text", value = "", required = true) {
  const box = element("label", label);
  const input = type === "textarea" ? element("textarea") : element("input");
  if (input instanceof HTMLInputElement) input.type = type;
  input.value = value;
  input.required = required;
  box.append(input);
  return { box, input };
}

export function disclosure(label: string, ...content: Node[]) {
  const details = element("details");
  details.append(element("summary", label), ...content);
  return details;
}

export function grid(headers: string[], rows: (string | Node)[][]) {
  const table = element("table");
  const head = table.createTHead().insertRow();
  for (const label of headers) {
    const cell = element("th", label);
    cell.scope = "col";
    head.append(cell);
  }
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().append(value);
  }
  const scroll = element("div", "", "politics-table");
  scroll.append(table);
  return scroll;
}

export function form(fields: Node[], label: string, submit: () => void) {
  const node = element("form", "", "politics-form");
  node.append(...fields, element("button", label));
  node.addEventListener("submit", event => {
    event.preventDefault();
    submit();
  });
  return node;
}

const choices: readonly (readonly [Choice, string])[] = [["yes", "赞成"], ["no", "反对"], ["abstain", "弃权"], ["absent", "缺席"], ["recused", "回避"]];
const permissions = { propose: "提议", amend: "修正案", offer: "地方报价", respond: "答复报价", sign: "签署", vote: "表决",
  nominate: "提名", campaign: "竞选" } as const;

export function seatAction(agenda: PoliticalAgenda, submit: (grant: string, input: PoliticalInput) => void) {
  const kindChoice = options("身份与动作", agenda.grants.flatMap(grant => grant.permissions
    .map(permission => [grant.id + "|" + permission, grant.target.id + " · " + permissions[permission]] as const)));
  const fields = element("div");
  const redraw = () => {
    fields.replaceChildren();
    const [grantId, permission] = kindChoice.select.value.split("|");
    const grant = agenda.grants.find(item => item.id === grantId);
    if (!grant) return;
    let makeInput: (() => PoliticalInput) | undefined;
    const elements: Node[] = [];
    switch (permission) {
      case "amend":
      case "propose": {
        const body = entry("正文", "textarea");
        elements.push(body.box);
        makeInput = () => ({ kind: permission, text: body.input.value });
        break;
      }
      case "offer": {
        const keys = [["id", "报价编号", "text"], ["title", "项目名称", "text"], ["payer", "上级财政账户", "text"],
          ["recipient", "本地财政账户", "text"], ["amount", "申请拨款", "number"], ["own_funding", "配套资金", "number"],
          ["obligation", "建设和维护义务", "textarea"], ["due", "义务到期", "date"]] as const;
        const values = keys.map(([key, label, type]) => [key, entry(label, type), type] as const);
        elements.push(...values.map(([, field]) => field.box));
        makeInput = () => ({ kind: "offer", offer: { jurisdiction: grant.jurisdiction, ...Object.fromEntries(
          values.map(([key, field, type]) => [key, type === "number" ? Number(field.input.value) : field.input.value])) } as
          Extract<PoliticalInput, { kind: "offer" }>["offer"] });
        break;
      }
      case "respond": {
        const related = agenda.offers.filter(offer => offer.jurisdiction === grant.jurisdiction);
        if (!related.length) { fields.append(element("p", "当前身份暂无可答复的报价。")); return; }
        const offer = options("报价", related.map(item => [item.id, item.title]));
        const answer = options("答复", [["yes", "接受"], ["no", "拒绝"]]);
        elements.push(offer.box, answer.box);
        makeInput = () => ({ kind: "respond", offer: offer.select.value, accept: answer.select.value === "yes" });
        break;
      }
      case "sign":
        makeInput = () => ({ kind: "sign" });
        break;
      case "vote": {
        const members = agenda.seats.filter(seat => grant.target.kind === "caucus" ? seat.caucus === grant.target.id : seat.seat === grant.target.id);
        const ballots = members.map(member => ({ member, choice: options([member.seat, agenda.seat_names?.[member.person]].filter(Boolean).join(" · "), choices, "absent") }));
        const batch = options("全选票向", [["", "逐席选票"], ...choices]);
        batch.select.addEventListener("change", () => {
          if (batch.select.value) for (const ballot of ballots) ballot.choice.select.value = batch.select.value;
        });
        elements.push(batch.box, disclosure("逐席选票", ...ballots.map(item => item.choice.box)));
        makeInput = () => ({ kind: "vote", ballots: ballots.map(item => ({
          seat: item.member.seat, choice: item.choice.select.value as Choice,
        })) });
        break;
      }
    }
    const build = makeInput;
    if (build) fields.append(form(elements, "提交正式动作", () => submit(grant.id, build())));
  };
  kindChoice.select.addEventListener("change", redraw);
  redraw();
  return [kindChoice.box, fields];
}

export function matterForm(jurisdiction: string, ancestry: readonly string[], date: string, chambers: readonly { id: string; name: string; jurisdiction: string }[],
  signers: readonly { id: string; name: string }[], save: (op: PoliticalAction) => void) {
  const id = entry("议案编号");
  const title = entry("名称");
  const text = entry("正文", "textarea");
  const deadline = entry("受理截止", "date", date);
  const kind = options("类型", [["bill", "普通议案"], ["budget", "地方项目拨款"], ["formation", "组阁"]]);
  const budget = entry("预算上限（本局记账币种）", "number", "0");
  const actors = signers.map(actor => {
    const input = entry(actor.name, "checkbox", "", false);
    return { id: actor.id, ...input };
  });
  const stepEntries = chambers.filter(chamber => ancestry.includes(chamber.jurisdiction)).map(chamber => [chamber.id, chamber.name] as const);
  const steps = element("div");
  const voteRules: (() => PoliticalMatter["steps"][number])[] = [];
  const addStep = () => {
    if (!stepEntries.length) return;
    const chamber = options("议事机关", stepEntries);
    const basis = options("表决分母", [["capacity", "法定席额"], ["filled", "实任席额"], ["present", "出席"], ["cast", "有效表决票"]]);
    const quorum = entry("法定出席", "number", "1");
    const numerator = entry("门槛分子", "number", "1");
    const denominator = entry("门槛分母", "number", "2");
    const comparison = options("门槛", [["strict", "超过"], ["inclusive", "至少"]]);
    voteRules.push(() => ({ chamber: chamber.select.value, quorum: Number(quorum.input.value),
      basis: basis.select.value as PoliticalMatter["steps"][number]["basis"], numerator: Number(numerator.input.value),
      denominator: Number(denominator.input.value), strict: comparison.select.value === "strict" }));
    steps.append(disclosure("表决步骤 " + voteRules.length, chamber.box, basis.box, quorum.box, numerator.box, denominator.box, comparison.box));
  };
  if (stepEntries.length) addStep();
  const formation = entry("任命清单（每行填职位编号、任职编号、人物编号，共三列）", "textarea", "", false);
  return form([id.box, title.box, text.box, deadline.box, kind.box, budget.box,
    disclosure("所需独立签署人", ...actors.map(item => item.box)), steps, action("增加一轮表决", addStep), formation.box],
  "保存新议案草稿", () => {
    const type = kind.select.value as PoliticalMatter["kind"];
    save({ kind: "open_matter", matter: { id: id.input.value, jurisdiction, title: title.input.value, text: text.input.value,
      kind: type, deadline: deadline.input.value, steps: voteRules.map(read => read()),
      signers: actors.filter(item => (item.input as HTMLInputElement).checked).map(item => item.id),
      ...(type === "budget" ? { budget: Number(budget.input.value) } : {}),
      ...(type === "formation" ? { formation: { country: ancestry.at(-1) ?? jurisdiction, grants: [], revoke: [],
        appointments: formation.input.value.trim().split("\n").filter(Boolean).map(row => {
          const [office = "", appointment = "", person = ""] = row.split(",").map(part => part.trim());
          return { office, appointment, person };
        }) } } : {}) } });
  });
}

export function importResults(content: string): { ballots?: DistrictBallots[]; archived_awards?: ElectedSeat[]; candidates?: Candidate[] } {
  const cleaned = content.replace(/^\uFEFF/u, "").trim();
  if (cleaned.startsWith("{")) {
    const data = JSON.parse(cleaned) as ReturnType<typeof importResults>;
    if (!data.ballots && !data.archived_awards && !data.candidates) throw new Error("文件缺少票数表、席额表或候选名册");
    return data;
  }
  const [heading, ...rows] = cleaned.split(/\r?\n/u).filter(Boolean).map(row => row.split(",").map(cell => cell.trim()));
  if (heading?.join(",") === "district,seat,person,list,caucus") return { archived_awards: rows.map(
    ([district = "", seat = "", person = "", list = "", caucus]) => ({ district, seat, person, list, ...(caucus ? { caucus } : {}) })) };
  if (heading?.join(",") !== "district,list,votes,invalid,eligible,source") throw new Error("无法识别 CSV 的列名");
  const ballots = new Map<string, DistrictBallots>();
  for (const [district = "", list = "", votes = "", invalid = "", eligible = "", source = ""] of rows) {
    if (!district || !list || !votes || !invalid || !source) throw new Error("票数表有必要字段为空");
    const ballot = ballots.get(district) ?? { district, votes: Object.create(null) as Record<string, number>, invalid: Number(invalid),
      ...(eligible ? { eligible: Number(eligible) } : {}), source };
    if (Object.hasOwn(ballot.votes, list) || ballot.invalid !== Number(invalid) ||
      ballot.eligible !== (eligible ? Number(eligible) : undefined) || ballot.source !== source) throw new Error("选区票数表有重复名单或不一致的选民基数");
    ballot.votes[list] = Number(votes);
    ballots.set(district, ballot);
  }
  return { ballots: [...ballots.values()] };
}
