import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../../', import.meta.url));

// Test the implementation modules, including re-exports. Purely type-level references
// disappear in the emitted JS. The public facade must never be an implementation dependency.
for (const [directory, groups, facades, extension] of [
  ['packages/runtime/dist', ['adjudication', 'administration', 'audit', 'briefing', 'communication', 'decision', 'history', 'identity', 'query', 'session', 'settlement'], ['service'], '.js'],
  ['packages/core/dist', ['capital', 'commands', 'economy', 'geography', 'logistics', 'market'], ['commands', 'dynamic-capital', 'logistics', 'map-edit', 'rounds', 'state-economy'], '.js'],
  ['packages/decision-agent/dist', ['decision', 'model', 'tools', 'workspace'], ['decision-agents', 'llm-client', 'tools', 'workspace'], '.js'],
  ['scenarios/default', ['pilot'], ['pilot-runner'], '.mjs'],
]) {
  test(`${directory} 拆分模块之间的静态依赖无环`, () => {
    const base = resolve(root, directory);
    const files = new Set(facades.map(name => resolve(base, name + extension)));
    for (const group of groups) {
      for (const file of readdirSync(resolve(base, group), { recursive: true })) {
        if (file.endsWith(extension)) files.add(resolve(base, group, file));
      }
    }
    const done = new Set();
    const stack = new Set();
    function check(file) {
      if (done.has(file)) return;
      assert.ok(!stack.has(file), [...stack, file].map(f => relative(base, f)).join(' → '));
      stack.add(file);
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
        const specifier = statement.moduleSpecifier?.text;
        if (!specifier?.startsWith('.')) continue;
        const target = resolve(dirname(file), specifier);
        if (files.has(target)) check(target);
      }
      stack.delete(file);
      done.add(file);
    }
    for (const file of files) check(file);
  });
}
