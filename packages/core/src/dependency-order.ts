export class DependencyError extends Error {
  constructor(readonly itemId: string, message: string) {
    super(message);
  }
}

export function dependencyOrder<T>(rows: readonly T[], identify: (row: T) => string,
  requires: (row: T) => readonly string[] | undefined): T[] {
  const ids = new Set(rows.map(identify));
  const pending = [...rows];
  const result: T[] = [];
  const ready = new Set<string>();
  for (const row of pending) {
    const deps = requires(row) ?? [];
    if (new Set(deps).size !== deps.length || deps.some(id => !ids.has(id))) {
      throw new DependencyError(identify(row), "前置编号不存在或重复");
    }
  }
  while (pending.length) {
    const next = pending.findIndex(row => (requires(row) ?? []).every(id => ready.has(id)));
    if (next < 0) throw new DependencyError(identify(pending[0]!), "前置条款存在循环依赖");
    const [row] = pending.splice(next, 1) as [T];
    ready.add(identify(row));
    result.push(row);
  }
  return result;
}
