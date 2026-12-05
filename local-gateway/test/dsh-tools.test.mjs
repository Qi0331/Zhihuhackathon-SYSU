import test from 'node:test';
import assert from 'node:assert/strict';
import { createDshClient } from '../dist/dsh/client.js';
import { createDshTools } from '../dist/dsh/tools.js';

test('replayed submit keeps its original operation across runtime snapshots', async () => {
  const requests = [];
  const client = createDshClient({ QI_DSH_ORIGIN: 'http://127.0.0.1', QI_DSH_API_TOKEN: 'test-only' },
    async (_url, init) => {
      requests.push(init);
      if (requests.length === 1) throw new Error('lost acknowledgement');
      return Response.json({ request_id: init.headers['X-Request-ID'], data: {
        task_id: 't', session_id: 's', binding_version: 2, status: 'accepted', private_log: 'internal'
      } });
    });
  const adapter = createDshTools(client, () => true);
  const submit = (version) => adapter.registry.snapshot().handlers.get('qi_submit_task').handler(
    { instruction: 'continue', expected_binding_version: version }, { callId: 'call1', signal: new AbortController().signal });
  assert.equal((await submit(2)).code, 'OUTCOME_UNKNOWN');
  assert.equal((await submit(2)).code, 'OUTCOME_UNKNOWN');
  assert.equal((await submit(3)).code, 'CALL_CONFLICT');
  assert.equal(requests.length, 1);
  await adapter.retryUncertain('call1');
  assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
  assert.equal(requests[0].body, requests[1].body);
  const result = await submit(2);
  assert.equal(result.data.status, 'accepted');
  assert.equal(result.data.private_log, undefined);
  assert.equal(requests.length, 2);
});
