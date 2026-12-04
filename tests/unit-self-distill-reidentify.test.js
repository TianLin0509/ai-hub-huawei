'use strict';
// Issue #135：长期档案里的「是不是本人」标记（r.m）是存档时判的；身份当时没认出、或工号换了写法，蒸馏就认不出本人消息。
// 读档案时按当前账号重新认（与快照 markSelf 同口径）：标记缺失但发送人就是本人（含 00200002 / x00200002 两种写法）→ 认出；别的账号 → 不认。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSelfDistillService } = require('../main/self-distill-service');

const NOW = Date.UTC(2026, 11, 4, 6, 0), H = 3600000;
const LINES = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家'];

// rows(account)：档案里一个会话的消息；owner 是当前登录账号，selfAccounts 可选（助理按工号别名给出的本人账号）。
function setup({ owner = 'x00200002', rows, selfAccounts, snapshot = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-reid-'));
  const a = {
    dir: dataDir,
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: owner } }) },
    snapshot: () => snapshot,
    ...(selfAccounts ? { selfAccounts: () => selfAccounts } : {}),
    archive: {
      owner: () => owner,
      status: () => ({ available: true, enabled: true, messages: rows.length, job: null }),
      loadIndex: () => ({ convs: { c1: { name: '项目群', group: true } }, names: {} }),
      read: () => rows.slice(),
      start: () => Promise.resolve({ ok: true }),
    },
  };
  const events = [], prompts = [];
  const svc = createSelfDistillService({
    dataDir, now: () => NOW, getAssistant: () => a,
    sendToRenderer: (ch, ev) => { if (ch === 'self-distill:progress') events.push(ev); },
    resolveBackend: () => ({ kind: 'codeagent', model: 'fake-model' }),
    runModel: async p => { prompts.push(p); return JSON.stringify({ tone: ['先给判断再说理由'], examples: [{ cat: 'chat', text: '周末去哪玩' }] }); },
    logger: { warn() {} },
  });
  return { svc, events, prompts };
}
const mk = (account, n, { mark = false, text = i => LINES[i % LINES.length] } = {}) =>
  Array.from({ length: n }, (_, i) => ({ id: account + i, at: NOW - (i + 1) * H, a: account, t: text(i), ...(mark ? { m: 1 } : {}) }));
const collected = events => events.filter(e => e.step === 'collect' && e.n != null).pop()?.n;

test('存档时没标本人、发送人就是当前账号 → 读时认出本人', async () => {
  const { svc, events } = setup({ rows: [...mk('x00200002', 30), ...mk('u9', 10, { text: i => '别人的话' + i })] });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 30);
  assert.ok(events.some(e => e.step === 'done'));
});

test('工号换了写法（存档里是 00200002，现在登录 x00200002）→ 仍认出本人', async () => {
  const { svc, events } = setup({ rows: mk('00200002', 25) });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 25);
});

test('助理给出的本人账号（手机里加过的号）也算本人', async () => {
  const { svc, events } = setup({ selfAccounts: ['x00200002', 'w3phone01'], rows: mk('w3phone01', 22) });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 22);
});

test('别的账号发的、存档也没标本人 → 不认，本人 0 条照常给原因', async () => {
  const { svc, events, prompts } = setup({ rows: [...mk('00300003', 30), ...mk('y00200009', 10)] });
  svc.run({}); await svc.lastJob;
  const e = events.find(x => x.step === 'empty');
  assert.ok(e, '没有认错成本人');
  assert.equal(e.code, 'quiet');
  assert.equal(prompts.length, 0);
});

test('存档时已标本人的照旧算（只补认、不改掉已认的）', async () => {
  const { svc, events } = setup({ rows: mk('legacy-id', 21, { mark: true }) });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 21);
});

test('别人的原话不送模型：重新认出本人后，送模型的仍只有本人消息', async () => {
  const { svc, prompts } = setup({ rows: [...mk('x00200002', 25), ...mk('u9', 10, { text: i => '别人的原话不能出现' + i })] });
  svc.run({}); await svc.lastJob;
  assert.equal(prompts.length, 1);
  assert.ok(!/别人的原话/.test(prompts[0]));
});

test('快照里旧缓存没标本人、发送人是本人（换了写法）→ 也认出', async () => {
  const msgs = Array.from({ length: 24 }, (_, i) => ({ key: 'k' + i, at: NOW - i * 60000, account: '00200002', mine: false, text: LINES[i % LINES.length] }));
  const { svc, events } = setup({ rows: [], snapshot: { login: { ok: true, uid: 'x00200002' }, conversations: [{ id: 'c1', name: '项目群', group: true }], messages: { c1: msgs } } });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events), 24);
});
