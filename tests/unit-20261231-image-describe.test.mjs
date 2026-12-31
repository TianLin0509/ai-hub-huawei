import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createImageRetry } from '../core/company-proxy/image-retry.mjs';
import { createImageDescriber } from '../core/company-proxy/image-describe.mjs';
import { createAccountRouter } from '../core/company-proxy/account-router.mjs';

const data = readFileSync(new URL('fixtures/vision-probe.png', import.meta.url)).toString('base64');
const img = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } };
const VL = 'Qwen3.8-27B-CodeAgent-VL', OLD = 'Qwen3.6-27B-CodeAgent-VL';
const reject = () => Response.json({ error_msg: 'The request model is not multimodal' }, { status: 406 });
const say = (text, done = true) => new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: done ? 'stop' : null }] }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
const has = b => JSON.stringify(b).includes(data);

for (const model of ['Glm-5.3', 'deepseek-v4.1-flash-1214']) {
  test(model + '：拒图后把描述交给原模型，追问沿用描述、不再转一次', async () => {
    const send = createImageRetry(), seen = [], asked = [];
    const complete = async b => { seen.push(b); return has(b) ? reject() : say('8463'); };
    const describe = async a => { asked.push(a); return { text: '数字 8463，绿色圆', model: VL }; };
    const question = { role: 'user', content: [{ type: 'text', text: '图里是什么' }, img] };
    const answer = await (await send({ model, messages: [question] }, { route: 'a', complete, describe })).text();
    assert.match(answer, /已由 Qwen3\.8-27B-VL 转成文字.*8463/s);
    assert.equal(seen.length, 2);
    assert.match(seen[1].messages[0].content, /图里是什么[\s\S]*数字 8463，绿色圆/);
    assert.equal(asked[0].question, '图里是什么');
    const again = await (await send({ model, messages: [question, { role: 'assistant', content: '答' }, { role: 'user', content: '圆是什么颜色' }] }, { route: 'a', complete, describe })).text();
    assert.doesNotMatch(again, /HUB-H/);
    assert.equal(seen.length, 3);
    assert.match(seen[2].messages[0].content, /绿色圆/);
    assert.equal(asked.length, 1);
  });
}

test('能看图的模型仍收原图，不转述；转不成时退回只发文字', async () => {
  let asked = 0;
  const body = { model: 'm', messages: [{ role: 'user', content: [img] }] };
  await createImageRetry()(body, { complete: async b => { assert.ok(has(b)); return say('ok'); }, describe: async () => { asked++; } });
  assert.equal(asked, 0);
  for (const describe of [async () => null, async () => { throw new Error('x'); }]) {
    const text = await (await createImageRetry()(body, { complete: async b => has(b) ? reject() : say('ok'), describe })).text();
    assert.match(text, /上游拒收了图片，本轮已只发文字/);
  }
});

test('没权限的看图模型换下一个并冷却；断流的半截描述不用；日志不含描述', async () => {
  const calls = [], logs = [];
  const describe = createImageDescriber({ account: () => 'p', log: s => logs.push(s),
    call: async (b, { account }) => { calls.push([account, b.model]); return b.model === VL ? new Response('无权限', { status: 403 }) : say('描述原文'); } });
  assert.deepEqual(await describe({ url: img.image_url.url }), { text: '描述原文', model: OLD });
  await describe({ url: img.image_url.url });
  assert.deepEqual(calls, [['p', VL], ['p', OLD], ['p', OLD]]);
  assert.doesNotMatch(logs.join(), /描述原文|base64/);
  assert.equal(await createImageDescriber({ account: () => 'p', call: async () => say('半截', false) })({ url: 'x' }), null);
});

test('用户取消时停止转述', async () => {
  const ac = new AbortController();
  const describe = createImageDescriber({ account: () => 'p', call: async () => { ac.abort(); throw new Error('aborted'); } });
  await assert.rejects(describe({ url: 'x', signal: ac.signal }), /abort/i);
});

test('转述用会话当前的号，目录没列出看图模型也能调，不换号', async () => {
  const used = [];
  const router = createAccountRouter({ listAccounts: () => [{ id: 'a', kind: 'pool', models: ['Glm-5.3'] }, { id: 'personal', kind: 'personal' }], statSync: null,
    makeProvider: account => ({ complete: async b => { used.push([account.id, b.model]); return say('ok'); } }) });
  await router.complete({ model: 'Glm-5.3' }, { sessionTag: 's' });
  const id = router.accountFor('s');
  await router.complete({ model: VL }, { sessionTag: 's', pin: id, unlisted: true });
  assert.deepEqual(used, [['a', 'Glm-5.3'], ['a', VL]]);
  assert.equal(router.accountFor('s'), 'a');
});

test('40 张没转过的图同时被拒：最多 3 张同时转述，全部转完', async () => {
  let now = 0, peak = 0, calls = 0;
  const describe = createImageDescriber({ account: () => 'p', call: async () => {
    calls++; peak = Math.max(peak, ++now); await new Promise(r => setTimeout(r, 5)); now--; return say('描述');
  } });
  const pics = Array.from({ length: 40 }, (_, i) => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.from('p' + i).toString('base64') } }));
  const sent = [];
  const text = await (await createImageRetry()({ model: 'm', messages: [{ role: 'user', content: pics }] }, { describe,
    complete: async b => { sent.push(b); return JSON.stringify(b).includes('image_url') ? reject() : say('ok'); } })).text();
  assert.equal(peak, 3);
  assert.equal(calls, 40);
  assert.equal(sent[1].messages[0].content.match(/图片转述结束/g).length, 40);
  assert.doesNotMatch(text, /没转成/);
});

test('排队的图到时限退回只发文字，取消时立即停；之后名额仍可用', async () => {
  let hang = true;
  const describe = createImageDescriber({ account: () => 'p', timeoutMs: 40, call: (b, { signal }) => hang
    ? new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })) : Promise.resolve(say('描述')) });
  const keep = setTimeout(() => {}, 5000);
  assert.deepEqual(await Promise.all(Array.from({ length: 7 }, () => describe({ url: 'x' }))), Array(7).fill(null));
  const ac = new AbortController();
  const all = Promise.allSettled(Array.from({ length: 5 }, () => describe({ url: 'x', signal: ac.signal })));
  ac.abort();
  assert.ok((await all).every(r => r.status === 'rejected'));
  hang = false;
  assert.equal((await Promise.all(Array.from({ length: 5 }, () => describe({ url: 'x' })))).filter(Boolean).length, 5);
  clearTimeout(keep);
});

test('单张图格式错误不停用看图模型；不知道用哪个号时不转述', async () => {
  let calls = 0;
  const describe = createImageDescriber({ account: () => 'p', call: async () => { calls++; return new Response('invalid image format', { status: 400 }); } });
  await describe({ url: 'x' }); await describe({ url: 'x' });
  assert.equal(calls, 4);
  assert.equal(await createImageDescriber({ call: async () => { throw new Error('不该调用'); } })({ url: 'x' }), null);
});
