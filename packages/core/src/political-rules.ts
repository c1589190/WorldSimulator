export class PoliticalError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = "PoliticalError";
  }
}

export function politicalRule(condition: unknown, field: string, message: string): asserts condition {
  if (!condition) throw new PoliticalError(field, message);
}

export function lookupPolitical<T>(table: Readonly<Record<string, T>>, id: string): T | undefined {
  return Object.hasOwn(table, id) ? table[id] : undefined;
}

export function isEffectiveTerm(term: { readonly from: string; readonly until?: string }, date: string): boolean {
  return term.from <= date && (!term.until || date < term.until);
}
