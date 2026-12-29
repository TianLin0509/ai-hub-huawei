'use strict';
// company-proxy only. Exercise the actual protocol adapters, without starting a
// client, reading user data or opening a connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeAdapter, createCodexAdapter, createDshAdapter, KIND, MODEL_DS, MODEL_GLM } from '../core/company-proxy/adapters.mjs';

const reminder = '<system-reminder>x</system-reminder>';
const png = 'iVBORw0KGgo=';
const url = 'data:image/png;base64,' + png;
const ids = ['t1', 't2'];
const call = id => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } });
const calls = (...keys) => ({ role: 'assistant', content: null, tool_calls: keys.map(call) });
const tool = id => ({ role: 'tool', content: 'result-' + id, tool_call_id: id });
const user = content => ({ role: 'user', content });
const role = m => m.role === 'tool' ? m.tool_call_id : m.role;
const adapterOptions = { defaultModel: MODEL_DS };
const dsh = messages => createDshAdapter(adapterOptions).convertRequest({ model: MODEL_DS, messages }).messages;

// two results expected by a parallel read. No specific customer transcript.
for (const kind of ['claude', 'codex', 'dsh']) {
  for (const images of [false, true]) {
    test(kind + ' keeps parallel results together across ' + (images ? 'a tool image and text' : 'a reminder'), () => {
      const model = images ? MODEL_GLM : MODEL_DS;
      let value;
      if (kind === 'claude') {
        const block = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });
        const first = images ? [{ type: 'text', text: 'result-t2' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] : 'result-t2';
        value = createClaudeAdapter({ ...adapterOptions, companyImages: () => images }).convertRequest({ model, messages: [
          user('read both'), { role: 'assistant', content: ids.map(id => ({ type: 'tool_use', id, name: 'read', input: {} })) },
          user([block('t2', first), { type: 'text', text: reminder }]),
          user([{ ...block('t1', 'result-t1'), is_error: true }]), user('next')
        ] });
      } else if (kind === 'codex') {
        const first = images ? [{ type: 'input_text', text: 'result-t2' }, { type: 'input_image', image_url: url }] : 'result-t2';
        value = createCodexAdapter({ ...adapterOptions, keepImages: images, companyImages: images }).convertRequest({ model, input: [
          user('read both'), ...ids.map(call_id => ({ type: 'function_call', name: 'read', arguments: '{}', call_id })),
          { type: 'function_call_output', call_id: 't2', output: first }, user(reminder),
          { type: 'function_call_output', call_id: 't1', output: 'result-t1' }, user('next')
        ] });
      } else {
        const first = tool('t2');
        if (images) first.content = [{ type: 'text', text: first.content }, { type: 'image_url', image_url: { url } }];
        value = createDshAdapter({ ...adapterOptions, companyImages: () => images }).convertRequest({ model, messages: [
          user('read both'), calls(...ids), first, user(reminder), tool('t1'), user('next')
        ] });
      }
      const rows = value.messages;
      assert.equal(value[KIND], kind);
      assert.equal(value.model, model);
      assert.deepEqual(rows.slice(0, 4).map(role), ['user', 'assistant', 't2', 't1']);
      assert.deepEqual(rows[1].tool_calls.map(c => c.id), ids);
      assert.match(rows[2].content, /^result-t2/);
      assert.equal(rows[3].content, (kind === 'claude' ? '[Tool execution error]\n' : '') + 'result-t1');
      assert.ok(rows.slice(4).every(m => m.role === 'user'));
      assert.equal(rows.at(-1).content, 'next');
      const tail = JSON.stringify(rows.slice(4));
      assert.equal(tail.split(reminder).length - 1, 1);
      assert.equal(tail.split(url).length - 1, images ? 1 : 0);
    });
  }
}

test('an interrupted batch never borrows from a second batch, even with reused IDs', () => {
  const rows = [calls(...ids), tool('t1'), user('old'), calls(...ids), user('new'), tool('t2'), tool('t1')];
  const prior = structuredClone(rows);
  assert.deepEqual(dsh(rows), [rows[0], rows[1], rows[2], rows[3], rows[5], rows[6], rows[4]]);
  assert.deepEqual(rows, prior);
});

test('valid histories, missing, duplicate, unknown or interrupted results keep their order', () => {
  for (const rows of [
    [user('hello'), calls(...ids), tool('t2'), tool('t1'), user('next')],
    [calls('a'), tool('a'), user('tail')],
    [calls(...ids), tool('t2'), user('next')],
    [calls(...ids), tool('t1'), user('next'), tool('t1'), tool('t2')],
    [calls(...ids), tool('t1'), user('next'), tool('other'), tool('t2')],
    [calls('a', 'a'), user('text'), tool('a'), tool('a')],
    [calls(''), user('text'), tool('')],
    [calls(...ids), tool('t1'), user('note'), { role: 'system', content: 'stop' }, tool('t2')]
  ]) assert.deepEqual(dsh(rows), rows);
});

test('interleaved notices remain distinct and the next question stays last', () => {
  const rows = [calls('a', 'b', 'c'), user('one'), tool('c'), user('two'), tool('b'), user('three'), tool('a'), user('new question')];
  rows[0].reasoning_content = 'reasoning';
  assert.deepEqual(dsh(rows), [0, 2, 4, 6, 1, 3, 5, 7].map(i => rows[i]));
});
