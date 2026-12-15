import assert from 'node:assert/strict';
import test from 'node:test';
import { CampaignStore } from '../dist/store.js';
import { auditOperation, initializeAudit, queryAudit } from '../dist/operation-audit.js';
import { initializeExecutionAudit, logExecution, queryExecutions } from '../dist/execution-audit.js';

function database(t) {
  const store = new CampaignStore(':memory:');
  t.after(() => store.close());
  return store;
}

test('旧库增加跟踪列可重入，历史记录保持原值和不可变约束', t => {
  const store = database(t);
  store.run(`CREATE TABLE operation_audit (
    sequence INTEGER PRIMARY KEY, at TEXT NOT NULL, operation TEXT NOT NULL, role TEXT NOT NULL, seat TEXT,
    branch TEXT, request_digest TEXT, approval TEXT, node_hash TEXT, status TEXT NOT NULL, duration_ms INTEGER NOT NULL)`);
  store.run("INSERT INTO operation_audit(at,operation,role,status,duration_ms) VALUES('old','verify_replay','host','ok',4)");
  initializeAudit(store);
  initializeAudit(store);
  const [old] = queryAudit(store, 0, 50);
  assert.equal(old.duration_ms, 4);
  assert.equal(old.span_id, null);
  assert.throws(() => store.run('DELETE FROM operation_audit'), /immutable/);
});

test('TRACE 只保留摘要和轮次，成功读取日志不递归追加', t => {
  const store = database(t);
  initializeAudit(store);
  const previous = process.env.WORLDSIM_LOG_LEVEL;
  t.after(() => {
    if (previous === undefined) delete process.env.WORLDSIM_LOG_LEVEL;
    else process.env.WORLDSIM_LOG_LEVEL = previous;
  });
  const round = `sha256:${'1'.repeat(64)}`;
  const query = (name) => auditOperation(store, { role: 'host' }, name, { round_id: round }, () => ({ private: '私有输出' }), 'failures');
  process.env.WORLDSIM_LOG_LEVEL = 'DEBUG';
  query('query_view');
  process.env.WORLDSIM_LOG_LEVEL = 'TRACE';
  query('query_view');
  query('gm_operation_log');
  query('gm_execution_log');
  const logs = queryAudit(store, 0, 50);
  assert.deepEqual(logs.map(row => row.level), ['DEBUG', 'TRACE']);
  assert.equal(logs[0].output_digest, null);
  assert.match(logs[1].output_digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(logs[1].round_id, round);
  assert.doesNotMatch(JSON.stringify(logs), /私有输出/);
});

test('并发试算分别关联执行状态，嵌套操作继承跟踪号，回滚不留执行凭据', async t => {
  const store = database(t);
  initializeAudit(store);
  initializeExecutionAudit(store);
  const run = (op, fn) => auditOperation(store, { role: 'host' }, op, { private: '私有文本' }, fn);
  const record = id => logExecution(store, 'test', {
    branch: 'main', turn: 1, commands: [], rulings: [{ ruling_id: id, outcome: 'deferred', command_ids: [] }],
  }, id, { receipts: [] });
  const gate = Promise.withResolvers();
  const first = run('first', async () => {
    await gate.promise;
    run('nested', () => record('nested'));
    record('first');
  });
  await run('second', async () => {
    await Promise.resolve();
    record('second');
  });
  gate.resolve();
  await first;
  assert.throws(() => run('failed', () => store.transaction(() => {
    record('failed');
    throw new Error('私有文本');
  })), /私有文本/);
  const operations = queryAudit(store, 0, 50);
  const byName = Object.fromEntries(operations.map(row => [row.operation, row]));
  assert.equal(operations.length, 4);
  assert.equal(byName.failed.level, 'ERROR');
  assert.equal(byName.first.level, 'INFO');
  assert.equal(byName.nested.parent_span_id, byName.first.span_id);
  assert.equal(byName.nested.trace_id, byName.first.trace_id);
  assert.notEqual(byName.first.trace_id, byName.second.trace_id);
  assert.doesNotMatch(JSON.stringify(operations), /私有文本/);
  const executions = queryExecutions(store, 0, 50);
  assert.equal(executions.length, 3);
  for (const row of executions) assert.equal(row.span_id, byName[row.bundle_digest].span_id);
});
