import test from 'node:test';
import assert from 'node:assert/strict';
import { MossToolRegistry } from '../dist/moss/tools.js';
import { createVoiceConfirmationGate } from '../host/voice-confirmation.mjs';
import { createVoiceTools } from '../host/voice-tools.mjs';

function fixture(kind = 'question') {
  const gate = createVoiceConfirmationGate({ random: () => 1234 });
  let sequence = 0, version = 4, beforeList;
  let items = [{ interaction_id: 'i', session_id: 's', kind,
    questions: [{ id: 'q', question: '优先验收哪条线？', options: [{ label: '桌面可靠性' }], multi_select: false }],
    tool_name: 'test', action_summary: '运行本地测试', approval_scope: 'once' }];
  const writes = [], prepared = [];
  const base = new MossToolRegistry();
  for (const name of ['qi_list_interactions', 'qi_answer_question', 'qi_decide_approval', 'qi_cancel_task', 'qi_get_binding', 'qi_get_task']) {
    base.register({ name, description: name }, async (args, ctx) => {
      if (name === 'qi_list_interactions') {
        await beforeList?.();
        return { ok: true, data: { session_id: 's', binding_version: version, items: structuredClone(items) } };
      }
      if (name === 'qi_get_binding') return { ok: true, data: { bound: true, session_id: 's', binding_version: version } };
      if (name === 'qi_get_task') return { ok: true, data: { task_id: 't', session_id: 's', status: 'running' } };
      writes.push({ name, args, callId: ctx.callId });
      return { ok: true, data: { status: 'submitted' } };
    });
  }
  const wrapper = createVoiceTools({ registry: base, gate, isActive: () => true, onPrepared: result => prepared.push(result) });
  const call = (name, args = {}, callId = name, signal = new AbortController().signal) => wrapper.registry.snapshot().handlers.get(name).handler(args,
    { callId, signal, inputEvidence: gate.snapshot() });
  const say = text => {
    gate.observeInput({ action: 'input.speech.started' }, 1);
    gate.observeInput({ action: 'input.transcript.done', data: { text, turn: `turn-${++sequence}` } }, 1);
  };
  return { gate, writes, prepared, call, say, holdList: fn => { beforeList = fn; }, remove: () => { items = []; }, rebind: () => { version++; } };
}
const answer = { interaction_id: 'i', expected_binding_version: 4, answers: [{ id: 'q', selected: ['桌面可靠性'] }] };

test('ordinary questions wait for fresh voice after listing and recheck native pending', async () => {
  const f = fixture(); f.say('有什么要我决定');
  await f.call('qi_list_interactions');
  assert.equal((await f.call('qi_answer_question', answer)).code, 'NEW_INPUT_REQUIRED');
  assert.equal(f.writes.length, 0);
  f.say('桌面可靠性');
  assert.equal((await f.call('qi_answer_question', answer)).ok, true);
  assert.equal(f.writes.length, 1);
  f.remove();
  assert.equal((await f.call('qi_answer_question', answer)).code, 'INTERACTION_STALE');
  assert.equal(f.writes.length, 1);
});

test('approval is fixed at preparation and only executes after played prompt plus new confirmation', async () => {
  const f = fixture('approval'); f.say('查看待决'); await f.call('qi_list_interactions'); f.say('允许一次');
  const args = { interaction_id: 'i', expected_binding_version: 4, decision: 'allow_once' };
  const p = await f.call('qi_decide_approval', args, 'original');
  assert.equal(p.confirmation_required, true); assert.equal(f.writes.length, 0);
  args.decision = 'deny';
  assert.equal((await f.call('qi_confirm_action', { confirmation_id: p.confirmation_id, decision: 'confirm' })).ok, false);
  f.gate.markPromptPlayed(p.confirmation_id, 1); f.say('确认一二三四');
  assert.equal((await f.call('qi_confirm_action', { confirmation_id: p.confirmation_id, decision: 'confirm' })).ok, true);
  assert.equal(f.writes.length, 1); assert.equal(f.writes[0].args.decision, 'allow_once');
  assert.equal(f.writes[0].callId, 'original');
});

test('approval cannot execute after a binding change while awaiting confirmation', async () => {
  const f = fixture('approval'); f.say('查看待决'); await f.call('qi_list_interactions'); f.say('允许');
  const p = await f.call('qi_decide_approval', { interaction_id: 'i', expected_binding_version: 4, decision: 'allow_once' });
  f.gate.markPromptPlayed(p.confirmation_id, 1); f.rebind(); f.say('确认1234');
  const result = await f.call('qi_confirm_action', { confirmation_id: p.confirmation_id, decision: 'confirm' });
  assert.equal(result.result.code, 'INTERACTION_STALE'); assert.equal(f.writes.length, 0);
});

test('cancellation needs fresh spoken confirmation, rejection leaves task running', async () => {
  const f = fixture(); f.say('取消副任务');
  const p = await f.call('qi_cancel_task', { task_id: 't', expected_binding_version: 4 });
  assert.equal(p.confirmation_required, true); assert.equal(f.writes.length, 0);
  f.gate.markPromptPlayed(p.confirmation_id, 1); f.say('拒绝');
  assert.equal((await f.call('qi_confirm_action', { confirmation_id: p.confirmation_id, decision: 'reject' })).code, 'CONFIRMATION_REJECTED');
  assert.equal(f.writes.length, 0);
});

test('cancelling the confirmation call during its recheck prevents the prepared write', async () => {
  const f = fixture('approval'); f.say('查看待决'); await f.call('qi_list_interactions'); f.say('允许');
  const p = await f.call('qi_decide_approval', { interaction_id: 'i', expected_binding_version: 4, decision: 'allow_once' });
  f.gate.markPromptPlayed(p.confirmation_id, 1); f.say('确认1234');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.holdList(async () => { entered.resolve(); await release.promise; });
  const abort = new AbortController();
  const result = f.call('qi_confirm_action', { confirmation_id: p.confirmation_id, decision: 'confirm' }, 'confirm-call', abort.signal);
  await entered.promise; abort.abort(); release.resolve(); await result;
  assert.equal(f.writes.length, 0);
});
