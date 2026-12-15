import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionLoop } from '../dist/decision/tool-loop.js';

const call = { id: 'read', type: 'function', function: { name: 'world_list_letters', arguments: '{}' } };
const order = JSON.stringify({ submission_status: 'abstained', items: [] });

test('最后一个工具步骤后的格式修正不能再次调用工具', async () => {
  const allowed = [];
  const messages = [];
  const executed = [];
  const result = await decisionLoop({
    messages, maxSteps: 1, allowedCase: () => false,
    request: async (step, tools) => {
      allowed.push(tools);
      return step === 2 ? { content: order } : { content: null, tool_calls: [call] };
    },
    toolkit: { async execute(name) { executed.push(name); return { ok: true, output: '[]' }; } },
  });
  assert.deepEqual(allowed, [true, false, false]);
  assert.deepEqual(executed, ['world_list_letters']);
  assert.equal(result.count, 1);
  assert.equal(result.intent.submission_status, 'abstained');
  assert.equal(messages.filter(m => m.role === 'tool').length, 1);
});

test('未获准的议题只能修正一次，连续两次失败不生成原单', async () => {
  let attempts = 0;
  await assert.rejects(decisionLoop({
    messages: [], maxSteps: 4, allowedCase: () => false,
    request: async () => {
      attempts++;
      return { content: JSON.stringify({ ...JSON.parse(order), case_id: 'hidden' }) };
    },
  }), { category: 'schema_invalid' });
  assert.equal(attempts, 2);
});
