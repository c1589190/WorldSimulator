import type { CanonicalWorldSnapshot } from '../snapshot.js';
type Budget = NonNullable<NonNullable<CanonicalWorldSnapshot['state_economy']>[string]['budget']>;

// Match the expanded fiscal command contract without creating or modifying a line.
export function inspectBudgetLine(budget: Budget, p: {
  kind?: unknown; good_id?: unknown; wage_share?: unknown; qty?: unknown; max_price?: unknown;
}) {
  const same = budget.lines.filter(line => line.kind === p.kind);
  const matches = p.good_id ? same.filter(line => 'good_id' in line && line.good_id === p.good_id) : same;
  const line = matches.length === 1 ? matches[0] :
    (!matches.length && p.kind === 'public_works' && same.length === 1 && !('good_id' in same[0]!) ? same[0] : undefined);
  if (matches.length > 1) return {line, issue:{field:'payload.good_id',issue:'预算科目匹配多行，须明确唯一行'}};
  if (p.kind === 'public_works' && p.wage_share !== undefined &&
      (line?.kind !== 'public_works' || !line.wage_transfer_pop_id)) {
    return {line, issue:{field:'payload.wage_share',issue:'公共工程须先配置工资受款住户，不能自动指定受款人或删去工资条款'}};
  }
  if (p.kind === 'procurement' && !line && (!p.good_id || p.qty === undefined || p.max_price === undefined)) {
    return {line, issue:{field:'payload.good_id',issue:'新增采购科目须由本人补足商品、数量与限价'}};
  }
  return {line};
}
