import { type Id } from "@worldsim/core";
import { RuntimeError } from "../visibility.js";
import { CampaignStore } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { GovernmentWorkspace } from "../government-workspace.js";
import type { IdentityAccess } from "../identity/access.js";
import type { CommunicationChannels } from "../communication/channels.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly government: GovernmentWorkspace;
  readonly now: () => string;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead" | "liveBinding">;
  readonly communicationChannels: Pick<CommunicationChannels, "question" | "budgetProposer">;
}

export class DecisionBudget {
  constructor(private readonly deps: Dependencies) {}

  stageBudgetProposal(host: string, id: Id, agenda: { matter_id: Id; jurisdiction: Id; deadline: string;
    steps: import("@worldsim/core").VoteRule[]; signers: Id[] }) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const row = this.deps.store.row("SELECT * FROM gm_questions WHERE question_id=?", id);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      const question = this.deps.communicationChannels.question(row);
      const head = this.deps.identityAccess.mustHead(question.branch);
      const proposer = this.deps.communicationChannels.budgetProposer(head, question.seat_id);
      const binding = this.deps.communication.binding(question.branch, question.seat_id);
      if (!question.question.budget || !proposer || !binding || !this.deps.identityAccess.liveBinding(binding) ||
        bindingAudience(binding).participant !== row.participant || !this.deps.store.hasAncestor(head.node_hash, question.base_node_hash) ||
        head.snapshot.politics?.jurisdictions[agenda.jurisdiction]?.country !== proposer.country) throw new RuntimeError("ERR_SCOPE");
      const { title, monthly_ceiling } = question.question.budget;
      return this.deps.government.save({ branch: question.branch }, {
        country: proposer.country, date: head.sim_date, mode: "procedure", reason: title,
        evidence: { status: "verified", source: id }, operations: [], political: [{ kind: "open_matter", matter: {
          id: agenda.matter_id, jurisdiction: agenda.jurisdiction, deadline: agenda.deadline, steps: agenda.steps,
          signers: agenda.signers, title, text: question.question.text, kind: "budget",
          budget_authority: "standing_budget", budget: monthly_ceiling,
          ...(proposer.proposer ? { proposer: proposer.proposer } : {}),
        } }],
      }, this.deps.now());
    });
  }
}
