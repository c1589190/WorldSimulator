import { supportReview, type CanonicalWorldSnapshot, type PoliticalSupport } from "@worldsim/core";
import type { BriefingPacket } from "./contracts.js";

type Review = ReturnType<typeof supportReview>;
export interface Notice {
  positions: Pick<Review["positions"][number], "id" | "subject" | "issue" | "stance" | "beneficiary" | "until_month">[];
  commitments: Omit<Review["commitments"][number], "sources" | "scale" | "opening_command" | "position" | "agent">[];
  pending: Review["pending"];
  resources?: (Omit<NonNullable<PoliticalSupport["resources"]>[number], "subjects" | "source"> & { subject: string })[];
}

/** 历史材料只按当前仍可见的主体、委托和原实发编号收窄。 */
export function supportBriefing(world: CanonicalWorldSnapshot, views: BriefingPacket["views"], months: number, issued?: Notice): Notice | undefined {
  if (!world.support) return;
  const report = supportReview(world);
  const grants = new Set(views.mandates?.map(row => row.id));
  const accounts = new Set(views.accounts?.map(row => row.id));
  const positions = report.positions.filter(row =>
    (row.visibility === "public" || (row.visibility === "subject" && accounts.has(row.subject))) &&
    (!issued || issued.positions.some(original => original.id === row.id)))
    .map(({ id, subject, issue, stance, beneficiary, until_month }) => ({ id, subject, issue, stance, beneficiary, until_month }));
  const commitments = report.commitments.filter(row => accounts.has(row.payer) && grants.has(row.mandate) &&
    (!issued || issued.commitments.some(original => original.id === row.id)))
    .map(({ sources, scale, opening_command, agent, position, ...row }) => row);
  const pending = report.pending.filter(row => accounts.has(row.subject) &&
    (positions.some(p => p.id === row.position) || commitments.some(c => c.id === row.commitment)));
  const organizers = new Set((views.mandates ?? []).flatMap(({ value }) => {
    const grant = value as { action: string; target: string };
    return grant.action === "record_outreach" && accounts.has(grant.target) ? [grant.target] : [];
  }));
  const start = world.economy_month ?? world.tick * 3;
  const resources = (world.support.resources ?? []).flatMap(({ subjects, source, ...row }) =>
    row.month <= start || row.month > start + months ? [] : subjects.flatMap(subject =>
      organizers.has(subject) && (!issued || issued.resources?.some(r =>
        r.id === row.id && r.month === row.month && r.subject === subject)) ? [{ ...row, subject }] : []));
  if (positions.length || commitments.length || resources.length) {
    return { positions, commitments, pending, ...(resources.length && { resources }) };
  }
}
