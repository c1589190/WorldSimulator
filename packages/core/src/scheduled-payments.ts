import { activeAppointment } from "./government-rules.js";
import { isEffective } from "./authority.js";
import type { CurrencyPayment } from "./settlement.js";
import type { WorldState } from "./snapshot.js";
import type { Journal } from "./ledger.js";
import { settleFixedTransfer } from "./settlement.js";

export interface ScheduledReceipt {
  id: string;
  at: string;
  from?: string;
  to?: string;
  mandate?: string;
  appointment?: string;
  blocked?: string;
  paid?: CurrencyPayment;
}

function paymentOffice(
  world: WorldState,
  cc: string,
  officeId: string,
  account: string,
  date: string,
  tick: number,
) {
  const government = world.government?.countries[cc];
  const office = government?.nodes[officeId];
  if (
    !government ||
    !office?.operational ||
    !office.lawful ||
    office.retired ||
    !office.access?.actor_ids.includes(account)
  )
    return;
  const term = activeAppointment(government, officeId, date);
  if (!term?.person || term.kind === "vacant" || (term.kind === "acting" && !term.powers?.includes("execute")))
    return;
  const delegation = office.access.representation;
  if (
    delegation &&
    (delegation.kind === "political" ||
      delegation.subject !== account ||
      delegation.appointment !== term.id ||
      delegation.from > date ||
      (delegation.until && delegation.until <= date))
  )
    return;
  for (const key of office.access.mandate_ids) {
    const grant = world.mandates[key],
      source = government.mandate_sources[key];
    if (
      grant &&
      isEffective(grant, tick) &&
      grant.action === "transfer_money" &&
      grant.agent_id === account &&
      grant.principal_id === account &&
      grant.target_ref === account &&
      (!source?.office || source.office === officeId)
    )
      return { mandate: key, appointment: term.id };
  }
}

// 仅尝试一次。失败保留原债，下一经济月重新检查，不部分扣款。
export function settleScheduled(world: WorldState, through: string, journal: Journal) {
  const history = world.chronology;
  if (!history) return [];
  const treasury = (cc: string) => world.actors[world.state_economy![cc]!.tax_code.treasury_id]!;
  const receipts: ScheduledReceipt[] = [];
  history.pending = history.pending.filter((p) => {
    const due = new Date(p.due + (p.due.includes("T") ? "Z" : "T00:00Z")).toISOString().slice(0, -1);
    if ((p.retry ?? due) > through) return true;
    const account = treasury(p.from);
    const office =
      p.office && paymentOffice(world, p.from, p.office, account.id, through.slice(0, 10), world.tick + 1);
    // 旧时间线的付款未绑定机关，重放仍用当时的国库授权口径。
    const authorized =
      ![p.from, p.to].some((cc) => history.extinct.includes(cc)) &&
      (p.office
        ? !!office
        : Object.values(world.mandates).some(
            (m) => m.agent_id === account.id && m.action === "transfer_money" && isEffective(m, world.tick + 1),
          ));
    const receipt = { id: p.id, at: through, ...(p.office && { from: p.from, to: p.to, ...(office || {}) }) };
    const paid = authorized
      ? settleFixedTransfer(world, account, treasury(p.to), p.currency, p.amount, journal, p.id)
      : "no_authority";
    if (typeof paid === "string") {
      const next = new Date(through + "Z");
      next.setUTCMonth(next.getUTCMonth() + 1, 1);
      p.retry = next.toISOString().slice(0, 10) + "T00:00:00.000";
      receipts.push({ ...receipt, blocked: paid });
      return true;
    }
    if (paid.invoice_amount !== p.amount) throw new Error("到期款未足额结算");
    receipts.push({ ...receipt, paid });
    return false;
  });
  return receipts;
}
