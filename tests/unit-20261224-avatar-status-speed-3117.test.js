'use strict';
// #3117：群里一天上千条消息时，打开或刷新分身页会卡住整个 Hub。每条待办都把全群消息筛一遍，
// 每条消息又回头翻全群找附近的图片，最后只用最新 8 条。群里图片越少，每次越要翻到底。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');
const F = require('../core/avatar/fleet-rules'), R = require('../core/avatar/rules');
const ME = 'me0001', G = 'g-1', T0 = Date.parse('2026-12-24T01:00:00Z');
function setup(t, messages, todo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-3117-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const snap = { login: { ok: true, uid: ME }, conversations: [{ id: G, name: '测试群', group: true }], messages: { [G]: messages } };
  const s = new FleetService({ dataDir: dir, now: () => T0 + 9e7, getAssistant: () => ({ snapshot: () => snap, settings: () => ({ myName: '' }) }) });
  Object.assign(s, { owner: () => ME, login: () => ({ ok: true, uid: ME }), armTimer() {}, ensureNames() {} });
  s.saveFleet(ME, { avatars: [F.newAvatar({ id: 'av1', tpl: 'qa', now: 1 }, { targets: [{ id: G, name: '测试群', type: 'group', action: 'draft' }] })], paused: false });
  const st = s.state(ME, 'av1');
  for (let i = 1; i <= todo; i++) st.items['i' + i] = { id: 'i' + i, conv: G, convName: '测试群', group: true, account: 'u101', who: '同事', firstKey: String(i), lastKey: String(i), messageKeys: [String(i)], at: i, text: '问题 ' + i, state: 'remind', level: 3, flags: [] };
  s.saveState(ME, 'av1', st); return s;
}
const row = (i, text, extra = {}) => ({ key: String(i), at: T0 + i * 20000, account: 'u' + (100 + i % 60), sender: '同事' + i % 60, text, ...extra });

test('刷新分身页：翻消息的次数不随「待办数 × 消息数」增长', t => {
  const s = setup(t, Array.from({ length: 1000 }, (_, i) => row(i + 1, '这个接口时延偏高，麻烦确认 ' + i)), 30);
  let calls = 0; const real = R.readableText; t.mock.method(R, 'readableText', (...a) => { calls++; return real(...a); });
  const r = s.status();
  assert.equal(r.items.length, 30);
  assert.deepEqual(r.items[0].targetCandidates.map(c => c.key), ['1000', '999', '998', '997', '996', '995', '994', '993']);
  assert.ok(calls < 500, `实际判断 ${calls} 次（旧代码约 3 万次）`);
});
test('候选仍跳过本人、当前这条和敏感内容，按时间从新到旧', t => {
  const msgs = Array.from({ length: 20 }, (_, i) => row(i + 1, '普通消息 ' + (i + 1)));
  msgs[19].account = ME; msgs[18].text = '这次绩效考评结果出来了'; msgs[17].at = T0;
  const r = setup(t, msgs, 17).status(), last = r.items.find(x => x.lastKey === '17');
  assert.deepEqual(last.targetCandidates.map(c => c.key), ['16', '15', '14', '13', '12', '11', '10', '9']);
});
