// Deterministic scenario drivers act as their own test GM and explicitly review their fixture material.
export function publishFixtureDrafts(runtime, host, branch, accepts = draft => draft.kind !== "briefing") {
  const versions = runtime.deliveryDrafts(host, branch).filter(draft => accepts(draft) && draft.state === "draft")
    .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  if (versions.length) {
    runtime.approveDeliveries(host, versions);
    runtime.deliver(host, versions);
  }
}

export function openReviewedFixture(runtime, host, branch, deadline, seats) {
  const plan = runtime.prepareRound(host, branch, seats);
  runtime.lockRoundBase(host, plan.round_id);
  publishFixtureDrafts(runtime, host, branch);
  publishFixtureDrafts(runtime, host, branch, draft => draft.kind === "briefing" && draft.round_id === plan.round_id);
  return runtime.openIntake(host, plan.round_id, deadline);
}
