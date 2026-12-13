import type { CanonicalWorldSnapshot } from "./snapshot.js";

type ReadGovernment = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];
type ReadAppointment = ReadGovernment["appointments"][string];

export class GovernmentError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = "GovernmentError";
  }
}

export function requireRule(condition: unknown, field: string, message: string): asserts condition {
  if (!condition) throw new GovernmentError(field, message);
}

export function isPoliticalDate(date: string): boolean {
  const parsed = new Date(date);
  return /^\d{4}-\d{2}-\d{2}$/u.test(date) && !Number.isNaN(+parsed) && parsed.toISOString().slice(0, 10) === date;
}

export function activeAppointment(government: ReadGovernment, office: string, date: string): ReadAppointment | undefined {
  return Object.values(government.appointments).find(item => item.office === office &&
    item.from <= date && (item.until === undefined || date < item.until));
}
