'use strict';
// 2026-12-04 审查 P2（#135 后续）：
//   1) 手机设置里「额外属于我的账号」绑定保存时的登录账号：共享电脑换号后，前一个人加的号不再算成现在这个人的「本人」；
//      旧版存的没绑定的，第一次用到时绑上当前账号。
//   2) 工号别名收紧：前缀只允许差最前面一个字母（无前缀 ↔ 单字母、wx ↔ lwx），不再让无前缀配上 wx/lwx、x 配上 wx。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WA = require('../core/company-assistant/welink-account');
const D = require('../core/company-assistant/data');
const { CompanyAssistant } = require('../core/company-assistant/service');

test('工号别名：现有真实写法仍然认得出', () => {
  for (const [a, b] of [['00200002', 'x00200002'], ['x00200002', '00200002'], ['wx1234567', 'lwx1234567'], ['lwx1234567', 'wx1234567'], ['X00200002', 'x00200002'], ['user.name', 'USER.NAME']]) {
    assert.equal(WA.same(a, b), true, `${a} ~ ${b}`);
  }
});

test('工号别名：不同人的同数字账号不再被认成一个人', () => {
  for (const [a, b] of [['1234567', 'wx1234567'], ['00200002', 'lwx00200002'], ['x1234567', 'wx1234567'], ['x00200002', 'y00200002'], ['x00200002', 'ax00200002'], ['00200002', '00200003'], ['wx1234567', 'awx1234567x']]) {
    assert.equal(WA.same(a, b), false, `${a} ≁ ${b}`);
  }
});

test('额外账号绑定了保存时的账号：本人（含别名）算，换成别人不算；旧版没绑定的照旧算', () => {
  const s = owner => ({ phone: { extraIds: ['00300003'], ...(owner ? { extraIdsOwner: owner } : {}) } });
  assert.deepEqual(D.ownExtraIds(s('x00200002'), 'x00200002'), ['00300003']);
  assert.deepEqual(D.ownExtraIds(s('x00200002'), '00200002'), ['00300003']);
  assert.deepEqual(D.ownExtraIds(s('x00200002'), 'x00900009'), []);
  assert.deepEqual(D.ownExtraIds(s('x00200002'), ''), []);
  assert.deepEqual(D.ownExtraIds(s(''), 'x00900009'), ['00300003']);
  assert.deepEqual(D.snapshotSelfIds({ login: { uid: 'x00900009' } }, s('x00200002')), ['x00900009']);
  assert.deepEqual(D.snapshotSelfIds({ login: { uid: 'x00200002' } }, s('x00200002')), ['x00200002', '00300003']);
});

function assistant(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'self-ids-bind-'));
  const a = new CompanyAssistant({ dataDir: root, noTools: true, noTimer: true, resolveCli: () => null });
  t.after(() => { a.digest.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let uid = 'x00200002';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid } });
  a.welinkAccounts = () => null; // 不读本机 WeLink 桌面端
  return { a, setUid: v => { uid = v; } };
}

test('保存额外账号时绑上当前登录账号；共享电脑换号后，selfAccounts 不再带前一个人的号', async t => {
  const { a, setUid } = assistant(t);
  a.setSettings({ phone: { extraIds: ['00300003'] } });
  assert.equal(a.settings().phone.extraIdsOwner, 'x00200002');
  assert.deepEqual(a.selfAccounts('x00200002'), ['x00200002', '00300003']);
  setUid('x00900009');
  assert.deepEqual(a.selfAccounts('x00900009'), ['x00900009'], '换号后前一个人的号不算本人');
  a.setSettings({ phone: { extraIds: '' } });
  assert.deepEqual(a.settings().phone.extraIds, ['00300003'], '新登录的人清空只清自己名下的，前一个人的号不动');
  setUid('x00200002');
  a.setSettings({ phone: { extraIds: '' } });
  assert.equal(a.settings().phone.extraIdsOwner, undefined, '本人清空额外账号同时清掉绑定');
  assert.deepEqual(a.settings().phone.extraIds, []);
});

test('旧版存的额外账号（没绑定）：第一次用到时绑上当前账号，之后换号不再算', async t => {
  const { a } = assistant(t);
  const s = a.settings();
  a.write('settings.json', { ...s, phone: { ...(s.phone || {}), extraIds: ['00300003'] } }); // 模拟旧版：没有 extraIdsOwner
  assert.deepEqual(a.selfAccounts('x00200002'), ['x00200002', '00300003']);
  assert.equal(a.settings().phone.extraIdsOwner, 'x00200002');
  assert.deepEqual(a.selfAccounts('x00900009'), ['x00900009']);
});

// ---- 审查 r3 ----
const { PhoneChannel } = require('../core/company-assistant/phone');
function phoneFixture({ uid, extraIds, extraIdsOwner }) {
  const now = Date.now(), files = {}, asked = [];
  let messages = [];
  const a = { now: () => now, snapshot: () => ({ login: { ok: true, uid } }), currentUid: () => uid,
    settings: () => ({ phone: { enabled: true, groupId: '123', since: now - 10000, extraIds, ...(extraIdsOwner ? { extraIdsOwner } : {}) } }),
    read: (name, fallback) => files[name] ?? fallback, write: (name, value) => { files[name] = value; }, changed() {},
    ask: text => { asked.push(text); return { id: String(asked.length) }; },
    welink: async args => ({ code: 0, stdout: JSON.stringify(args[1] === 'query-group-member' ? [{ account: uid, name: '我' }, { account: '00300003', name: '前任' }] : { chatInfo: messages }), stderr: '' }) };
  const phone = new PhoneChannel(a, { noTimer: true });
  return { phone, asked, send: senders => { messages = senders.map((sender, i) => ({ msgId: String(i + 1), sender, content: 'question-' + i, contentType: 'TEXT', serverSendTime: now })); } };
}

test('r3 P1-1：手机收消息时，前一个人（绑定别的账号）加的号换号后不能再下指令；本人名下的照常', async () => {
  const other = phoneFixture({ uid: 'x00200002', extraIds: ['00300003'], extraIdsOwner: 'x00900009' });
  other.send(['00300003', 'x00200002']); await other.phone.poll();
  assert.deepEqual(other.asked, ['question-1'], '只执行本人发的，前一个人的号不执行');
  const mine = phoneFixture({ uid: 'x00200002', extraIds: ['00300003'], extraIdsOwner: 'x00200002' });
  mine.send(['00300003']); await mine.phone.poll();
  assert.deepEqual(mine.asked, ['question-0']);
});

test('r3 P1-1：设置页不回填前一个人的号；群成员检查不把前一个人的号当本人', async () => {
  const f = phoneFixture({ uid: 'x00200002', extraIds: ['00300003'], extraIdsOwner: 'x00900009' });
  assert.deepEqual(f.phone.status().settings.extraIds, []);
  assert.equal(f.phone.status().settings.extraIdsOwner, undefined);
  const check = await f.phone.checkGroup('123');
  assert.match(check.note, /前任/, '前一个人的号算「别人」');
});

test('r3 P1-1：换号后改别的手机开关再保存，前一个人的号不会被「过户」给现在的人', async t => {
  const { a, setUid } = assistant(t);
  a.setSettings({ phone: { extraIds: ['00300003'] } });
  setUid('x00900009');
  const shown = a.phone.status().settings.extraIds;
  assert.deepEqual(shown, []);
  await a.setPhone({ pushStuck: false, extraIds: shown.join('\n') }); // 页面原样提交表单（额外账号框是空的）
  assert.equal(a.settings().phone.extraIdsOwner, 'x00200002', '仍属于前一个人');
  assert.deepEqual(a.selfAccounts('x00900009'), ['x00900009']);
  assert.equal(a.settings().phone.pushStuck, false, '别的开关照常保存');
});

test('r3 P1-2：没确认在线（续期中 / 登录失败）时保存额外账号，不绑定任何账号；确认登录后第一次用到再绑', async t => {
  const { a } = assistant(t);
  a.auth.status = () => ({ state: 'unknown', login: { ok: false, uid: 'x00200002' } });
  assert.equal(a.currentUid(), '');
  a.setSettings({ phone: { extraIds: ['00300003'] } });
  assert.deepEqual(a.settings().phone.extraIds, ['00300003']);
  assert.equal(a.settings().phone.extraIdsOwner, undefined, '确认不了登录就不绑定');
  a.setSettings({ phone: { extraIdsOwner: 'x00200002' } });
  assert.equal(a.settings().phone.extraIdsOwner, undefined, '确认不了登录时也不接受外部指定绑定');
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'x00200002' } });
  assert.deepEqual(a.selfAccounts('x00200002'), ['x00200002', '00300003']);
  assert.equal(a.settings().phone.extraIdsOwner, 'x00200002');
});

test('r3 P2：桌面端 WeLink 的账号写法不再并入本人清单，y00200002 / zwx 之类不会被连带认成本人', async t => {
  const { a } = assistant(t);
  a.welinkAccounts = () => ({ client: { account: 'y00200002' }, cli: null, mismatch: null });
  assert.deepEqual(a.selfAccounts('00200002'), ['00200002']);
  a.welinkAccounts = () => ({ client: { account: 'wx1234567' }, cli: null, mismatch: null });
  assert.deepEqual(a.selfAccounts('lwx1234567'), ['lwx1234567']);
  assert.equal(D.isSelfAccount('zwx1234567', a.selfAccounts('lwx1234567')), false);
  assert.equal(D.isSelfAccount('wx1234567', a.selfAccounts('lwx1234567')), true, '同号不同写法仍由 same() 直接认出');
});

test('r3 P2：换号后新号扫码绑定私聊助理，前一个人的额外账号不会被过户', async t => {
  const { a, setUid } = assistant(t);
  a.setSettings({ phone: { extraIds: ['00300003'] } });
  setUid('x00900009');
  a.bot.onConfirmed();
  const p = a.settings().phone;
  assert.equal(p.enabled, true); assert.equal(p.transport, 'bot');
  assert.deepEqual(p.extraIds, ['00300003']);
  assert.equal(p.extraIdsOwner, 'x00200002', '仍属于前一个人');
  assert.deepEqual(a.selfAccounts('x00900009'), ['x00900009']);
});
