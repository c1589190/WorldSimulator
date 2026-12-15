import { type Id } from "@worldsim/core";
import type { TimelineNode, SeatQuestion, SeatQuestionResolution } from "../contracts.js";
import { CampaignStore, type Row } from "../store.js";
import { actorFromSeat, politicalSeats, representedGrants } from "../government-seats.js";
import { json } from "../runtime-json.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly now: () => string;
}

export class CommunicationChannels {
  constructor(private readonly deps: Dependencies) {}

  politicalWindow(branch: Id) {
    return this.deps.store.row(`SELECT w.* FROM political_mail w JOIN branches b
      ON b.branch=w.branch AND b.head_hash=w.base_hash AND b.epoch=w.epoch
      WHERE w.branch=? AND w.closed_at IS NULL AND w.deadline>?`, branch, this.deps.now());
  }

  question(row: Row): SeatQuestion {
    return {
      question_id: String(row.question_id), branch: String(row.branch), phase: row.phase as SeatQuestion["phase"],
      phase_id: String(row.phase_id), seat_id: String(row.seat), base_node_hash: String(row.base_hash),
      question: json(row, "content"), opened_at: String(row.opened_at),
      answers: this.deps.store.rows("SELECT * FROM gm_question_answers WHERE question_id=? ORDER BY sequence", String(row.question_id))
        .map(answer => {
          const inputs = this.deps.store.rows("SELECT phase_id,received_at FROM gm_answer_inputs WHERE sequence=? ORDER BY received_at", Number(answer.sequence))
            .map(x => ({ phase_id: String(x.phase_id), received_at: String(x.received_at) }));
          return { ...json<SeatQuestionResolution>(answer, "content"), sequence: Number(answer.sequence),
            answered_at: String(answer.answered_at), ...(inputs.length ? { model_inputs: inputs } : {}) };
        }),
    };
  }

  budgetProposer(head: TimelineNode, seat: Id) {
    const actor = actorFromSeat(head, seat);
    if (actor && representedGrants(head, actor.id)
      .some(grant => grant.permissions.includes("propose") && !grant.matter && grant.jurisdiction === actor.jurisdiction)) {
      const country = head.snapshot.politics?.jurisdictions[actor.jurisdiction]?.country;
      if (country) return { country, proposer: actor.id };
    }
    const office = politicalSeats(head).find(item => item.seat.seat_id === seat);
    const term = office && head.snapshot.government?.countries[office.country]?.appointments[office.appointment];
    if (term?.kind === "acting" && !term.powers?.includes("propose")) return;
    const powers = office && head.snapshot.government?.countries[office.country]?.powers;
    if (office && powers && Object.values(powers).some(power => power.node === office.office && power.role === "propose" &&
      power.subject === "fiscal-legislation" && (!power.from || power.from <= head.sim_date) && (!power.until || power.until > head.sim_date))) {
      return { country: office.country };
    }
  }
}
