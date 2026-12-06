import type { EconomyBank, EconomyGood, EconomyUnit } from "@worldsim/runtime";
import { showFields, text, type Field } from "./atlas-windows.js";
import { comparison } from "./charts.js";
import { dataTable, display, rate } from "./ui-primitives.js";

const bottlenecks: Record<string, string> = {
  none: "无", fund: "生产资料", labor: "用工", input: "原料", working_capital: "周转资金", conversion: "转产",
};
export const bottleneck = (value: string) => (bottlenecks[value] ?? value) || "—";

export function goodLabels(goods: readonly EconomyGood[]) {
  const catalog = new Map(goods.map(good => [good.id, good]));
  return {
    name: (id: string) => catalog.get(id)?.name ?? id,
    qty: (id: string, qty: number) => display(qty, catalog.get(id)?.unit),
    unit: (id: string) => catalog.get(id)?.unit,
  };
}
type Labels = ReturnType<typeof goodLabels>;

export function unitTable(units: readonly EconomyUnit[], goods: Labels, marketName: (id: string) => string,
  open: (row: EconomyUnit) => void, matches?: (row: EconomyUnit) => boolean) {
  return dataTable([
    { label: "生产单位", value: row => row.unit.name },
    { label: "市场区", value: row => marketName(row.unit.market_zone_id) },
    { label: "商品", value: row => Object.keys(row.recipe?.flow_outputs ?? row.unit.last_outputs).map(goods.name).join("、") },
    { label: "装机", value: row => row.installed_scale, numeric: true },
    { label: "实产规模", value: row => row.accounts ? row.unit.last_scale : null, numeric: true },
    { label: "开工率", value: row => row.utilization, numeric: true, format: rate },
    { label: "瓶颈", value: row => bottleneck(row.unit.last_bottleneck) },
  ], units, { search: "搜索生产单位、商品或市场区", select: open, ...(matches ? { filter: matches } : {}) });
}

export function unitDetail(row: EconomyUnit, goods: Labels) {
  const root = text("div");
  const { unit, recipe, accounts, currency } = row;
  const value = (record: Readonly<Record<string, number>> | undefined) =>
    Object.entries(record ?? {}).map(([id, qty]) => goods.name(id) + " " + goods.qty(id, qty)).join("、") || "—";
  const money = (item: unknown) => display(typeof item === "number" ? item : null, currency ?? "");
  showFields(root, "生产与工艺", [
    ["经营主体", row.operator.name], ["工艺", recipe?.name ?? "—"], ["状态", unit.line_state === "ACTIVE" ? "在产" : "转产"],
    ["开工率", rate(row.utilization)], ["瓶颈", bottleneck(unit.last_bottleneck)],
    ["单位规模投入", value(recipe?.flow_inputs)], ["单位规模产出", value(recipe?.flow_outputs)], ["当期实物产出", value(unit.last_outputs)],
    ["实付工资", money(accounts?.wages_paid)], ["工资应计", money(accounts?.wages_accrued)],
    ["折旧", money(accounts?.depreciation)], ["周转借款", money(unit.last_wc_borrowed)],
    [row.inventory_scope === "location" ? "所在节点库存" : "经营主体库存", value(row.inventory)],
  ]);
  root.append(comparison("装机与实际开工", [{ label: "装机", segments: [row.installed_scale] },
    ...(accounts ? [{ label: "实开", segments: [0, unit.last_scale] }] : [])]));
  if (row.labor.length) root.append(text("h4", "用工合同"), dataTable([
    { label: "居民组", value: item => item.name }, { label: "等级", value: item => item.skill_tier },
    { label: "核准人数", value: item => item.approved_workers, numeric: true },
    { label: "实作工时", value: item => item.actual_hours_worked, numeric: true },
    { label: "时薪", value: item => item.wage_per_hour, numeric: true },
    { label: "合同月数", value: item => item.contract_months, numeric: true },
    { label: "首阶段实付", value: item => item.wage_paid_stage1, numeric: true },
  ], row.labor).root);
  if (row.funds.length) root.append(text("h4", "生产资料"), dataTable([
    { label: "资料", value: item => item.id }, { label: "装机", value: item => item.capacity, numeric: true },
    { label: "折旧率", value: item => item.depreciation_rate, numeric: true, format: rate },
    { label: "维护费 / 产能", value: item => item.upkeep?.cost_per_capacity, numeric: true },
    { label: "实物维护 / 产能", value: item => value(item.upkeep?.material_per_capacity) },
    { label: "实付维护费", value: item => item.maintenance_paid, numeric: true },
    { label: "已耗维护品", value: item => value(item.maintenance_materials) },
  ], row.funds).root);
  if (row.orders.length) root.append(text("h4", "扩建订单"), dataTable([
    { label: "订单", value: item => item.id }, { label: "新增产能", value: item => item.delta_capacity, numeric: true },
    { label: "剩余结算期", value: item => item.remaining_ticks, numeric: true },
    { label: "已投入", value: item => item.invested_money, numeric: true },
    { label: "已完成 / 所需工时", value: item => item.construction ? display(item.construction.completed) + " / " +
      display(item.construction.required) : "—" },
    { label: "已投入材料", value: item => value(item.invested_materials) },
  ], row.orders).root);
  return root;
}

export function bankTable(banks: readonly EconomyBank[], open: (row: EconomyBank) => void) {
  return dataTable([
    { label: "信贷池", value: row => row.name }, { label: "币种", value: row => row.currency },
    { label: "现金", value: row => row.cash, numeric: true }, { label: "存款", value: row => row.deposits, numeric: true },
    { label: "贷款", value: row => row.loans, numeric: true }, { label: "存款利率", value: row => row.deposit_rate, numeric: true, format: rate },
    { label: "贷款利率", value: row => row.loan_rate, numeric: true, format: rate },
    { label: "流动性", value: row => row.suspended ? "暂停" : "正常" },
  ], banks, { select: open });
}

export function bankDetail(bank: EconomyBank) {
  const root = text("div");
  const money = (value: number) => display(value, bank.currency ?? "");
  const fields: Field[] = [
    ["现金准备", money(bank.cash)], ["权益", money(bank.equity)],
    ["规定准备金率", rate(bank.reserve_ratio)], ["现金 / 存款", rate(bank.cash_to_deposits)],
    ["资本充足率", rate(bank.capital_ratio)], ["最低资本率", rate(bank.min_capital_ratio)],
    ["存款利率", rate(bank.deposit_rate)], ["贷款利率", rate(bank.loan_rate)],
    ["逾期", money(bank.overdue)], ["达到不良阈值", money(bank.nonperforming)], ["流动性", bank.suspended ? "暂停" : "正常"],
  ];
  showFields(root, "资产负债与风险", fields);
  root.append(comparison("存贷规模", [{ label: "存款", segments: [bank.deposits] }, { label: "贷款", segments: [0, bank.loans] }], bank.currency ?? ""),
    text("h4", "存款人"), dataTable([
      { label: "主体", value: row => row.name }, { label: "存款", value: row => row.amount, numeric: true },
    ], bank.depositors).root, text("h4", "借款人"), dataTable([
      { label: "主体", value: row => row.name }, { label: "本金", value: row => row.loan.principal, numeric: true },
      { label: "合同利率", value: row => row.loan.interest_rate, numeric: true, format: rate },
      { label: "逾期期数", value: row => row.loan.overdue_ticks, numeric: true },
    ], bank.borrowers).root);
  return root;
}
