import {
  copyWorld,
  nextMonth,
  simulateTurn,
  validateOpening,
  settleScheduled,
  type Journal,
  type CanonicalWorldSnapshot,
  type MapTopology,
} from "@worldsim/core";
import { digest } from "../store.js";
import { activeSettlementVersions } from "../node-archive.js";
import { check, time, type RecordInput } from "./schema.js";
import { apply } from "./apply.js";
export async function advance(base: CanonicalWorldSnapshot, record: RecordInput, map?: MapTopology) {
  const { plan, date, day } = record;
  let start = record.start;
  let world = copyWorld(base);
  const until = time(plan.until);
  let cursor = world.chronology?.at ?? time(date);
  check(cursor >= time(date) && cursor <= until, "不可回写历史");
  world.chronology ??= { at: cursor, ids: [], pending: [], relations: [], claims: [], extinct: [] };
  const months: { date: string; hash: string; journal: string }[] = [],
    results = [],
    payments: ReturnType<typeof settleScheduled> = [],
    monthly: object[] = [];
  const journal: Journal = [];
  async function to(target: string) {
    check(target >= cursor && target <= until, "事件越界或乱序");
    for (;;) {
      const boundary = nextMonth(start, 1, day);
      const pending = world.chronology!.pending.sort((a, b) =>
        (a.retry ?? time(a.due)).localeCompare(b.retry ?? time(b.due)),
      );
      const p = pending[0];
      if (time(boundary) <= target && (!p || time(boundary) <= (p.retry ?? time(p.due)))) {
        world.chronology!.at = time(boundary);
        const out = await simulateTurn(world, {
          economy_version: "dynamic-market-v2",
          months: 1,
          start_date: start,
          calendar_day: day,
          demographics: boundary.slice(5, 7) === "01",
          ...(map && { substrate: map }),
          ...activeSettlementVersions,
        });
        months.push({ date: boundary, hash: out.state_hash, journal: digest(out.journal) });
        monthly.push({ date: boundary, journal: out.journal, accounts: out.accounts });
        world = copyWorld(out.snapshot);
        start = boundary;
      } else if (p && (p.retry ?? time(p.due)) <= target) {
        payments.push(...settleScheduled(world, p.retry ?? time(p.due), journal));
      } else break;
    }
    cursor = target;
    world.chronology!.at = target;
  }
  let signed = 0;
  for (const e of plan.events) {
    await to(time(e.at));
    results.push({
      id: e.id,
      changes: apply(
        world,
        e,
        journal,
        record.version === 2 && e.agreement ? record.signatures![signed++] : undefined,
      ),
    });
  }
  await to(until);
  validateOpening(world);
  const state = digest(world);
  const archive = { results, payments, months, monthly, journal };
  return {
    world,
    start,
    archive,
    summary: { state, results, payments, months, digest: digest([record, state, archive]) },
  };
}
