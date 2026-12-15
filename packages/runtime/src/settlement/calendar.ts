import { nodePeriod } from "../node-archive.js";
import { CommandRejection, type WorldCommand } from "@worldsim/core";
import type { TimelineNode } from "../contracts.js";
import { decisionSubstep } from "../decision-intent.js";
import { CampaignStore } from "../store.js";

interface Dependencies {
  readonly store: CampaignStore;
}

export class SettlementCalendar {
  constructor(private readonly deps: Dependencies) {}

  economicWindow(base: TimelineNode, settings = this.deps.store.settings()) {
    const months = settings.months_per_turn ?? 3;
    const version = settings.economy_rules_version ??
      (base.snapshot.economy_month !== undefined || months < 3 ||
        Object.values(base.snapshot.state_economy ?? {}).some(regime => regime.pending_fiscal?.length)
        ? "dynamic-market-v2" : undefined);
    const { start, end, calendarDay } = nodePeriod(this.deps.store, base.node_hash, base.snapshot.tick, months);
    const first = decisionSubstep(base.sim_date.slice(0, 7),
      { sim_date: base.sim_date, economy_start_date: start, settlement_date: end }, "dynamic-market-v2");
    return { months, version, start, end, first, calendarDay };
  }

  checkCommandTime(command: WorldCommand, window: { first: number | undefined; months: number }, dynamic: boolean) {
    const step = command.economic_substep ?? 1;
    if ((!dynamic && command.economic_substep !== undefined) ||
      (dynamic && (!window.first || !Number.isInteger(step) || step < window.first || step > window.months))) {
      throw new CommandRejection(command.cmd_id, "invalid_input", "命令不得追溯至决策月前或越过结算日");
    }
  }
}
