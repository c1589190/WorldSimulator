import { isEffective } from "./authority.js";
import type { Id } from "./domain.js";
import { actorCurrency, quantizeMoney, sameCurrency } from "./monetary.js";
import type { WorldState } from "./snapshot.js";
import { lookup } from "./state.js";

/** 自动和显式付款都留下 TransferMoney，一笔款只认授权下的实付。 */
export function allocationPaid(world: WorldState, mandate: Id): number {
  return world.op_log.reduce((total, entry) => entry.mandate_id === mandate && entry.op_type === "TransferMoney"
    ? total + Number(entry.payload.applied_qty ?? 0) : total, world.period_state?.allocations[mandate] ?? 0);
}

/** 老预算行只有承诺编号，跨案重名须另行明确所属议案。 */
export function localAllocation(world: WorldState, payer: Id,
  query: { mandate: Id } | { commitment: Id; matter?: Id | undefined }) {
  const matches = Object.values(world.politics?.matters ?? {}).flatMap(matter => {
    if (matter.kind !== "budget" || matter.phase !== "enacted") return [];
    return matter.offers.filter(offer => offer.status === "accepted" && offer.payer === payer &&
      ("mandate" in query ? offer.mandate === query.mandate :
        offer.id === query.commitment && (query.matter === undefined || matter.id === query.matter)))
      .map(offer => ({ matter, offer }));
  });
  const match = matches[0];
  if (!match || matches.length !== 1) return;
  const { matter, offer } = match;
  const id = offer.mandate;
  if (!id || id !== `allocation/${matter.id}/${offer.id}`) return;
  const grant = lookup(world.mandates, id);
  const from = lookup(world.actors, payer);
  const to = lookup(world.actors, offer.recipient);
  if (!grant || grant.id !== id || !isEffective(grant, world.tick) || grant.action !== "transfer_money" ||
      grant.target_ref !== payer || grant.agent_id !== payer || grant.principal_id !== payer ||
      !from || !to || from === to || !sameCurrency(world, from, to)) return;
  const limit = Math.min(offer.amount, grant.params.maximum ?? offer.amount);
  if (!Number.isFinite(limit) || limit < 0) return;
  const remaining = quantizeMoney(world, actorCurrency(world, from), Math.max(0, limit - allocationPaid(world, id)), "floor").qty;
  return { mandate: id, matter: matter.id, revision: matter.revision, offer, recipient: to, remaining };
}
