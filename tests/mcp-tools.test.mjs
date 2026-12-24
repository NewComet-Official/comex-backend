import test from 'node:test';
import assert from 'node:assert/strict';
import { listMcpTools, createMcpToolRunner } from '../lib/mcp-tools.js';

test('tool descriptions have independent schemas', () => {
  const tools = listMcpTools();
  assert.equal(tools.length, 5);
  tools[1].inputSchema.required.length = 0;
  assert.deepEqual(listMcpTools()[1].inputSchema.required, ['agentId', 'message']);
});

test('runner calls supplied application services and formats results', async () => {
  const run = createMcpToolRunner({ run_agent: async args => ({ answer: args.message }) });
  assert.deepEqual(await run('run_agent', { agentId: 'a', message: 'Hello' }),
    { content: [{ type: 'text', text: '{"answer":"Hello"}' }] });
  await assert.rejects(run('run_agent', { agentId: 'a' }), /Missing argument/);
  await assert.rejects(run('unknown'), /Unknown tool/);
  await assert.rejects(run('list_agents'), /unavailable/);
});
