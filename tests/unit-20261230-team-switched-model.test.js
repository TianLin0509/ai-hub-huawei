'use strict';
// 2026-12-30：成员点名的型号下架，用户自己换了型号以后，交卷一直被判「模型不一致」。
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { evidence, compare } = require('../main/team/reply-identity');
const coding = require('../core/coding-driver').enabled() ? require('node:test') : require('node:test').skip;
const RETIRED = 'MiniMax-M2.7', NEXT = 'GLM-5.2-WX', AUTO = 'GLM-5.2-WX-Auto', FLASH = 'deepseek-v4.1-flash';
const member = { memberId: 'm1', sid: 's1', planId: 'p', kind: 'codeagent', joinedAt: 1000, requestedModel: RETIRED, lastAsk: { id: 'a', sentAt: 2000 } };
const info = (model, extra = {}) => ({ sid: 's1', planId: 'p', requested: RETIRED, askId: 'a', model, ...extra });
const live = (fixedModel, modelPinSource, modelSwitchConfirmedAt = 1500) => ({ id: 's1', kind: 'codeagent', fixedModel, currentModel: { id: fixedModel }, modelPinSource, modelSwitchConfirmedAt });

coding('终端里或界面里换过型号：按换后的型号核对', () => {
  for (const source of ['cli', 'user']) {
    const ok = compare(member, info('maas-glm-5-2-wx'), live(NEXT, source));
    assert.ok(!ok.mismatch && !ok.unverified, source);
    assert.match(ok.note, /手动切换/);
    assert.ok(compare(member, info(FLASH), live(NEXT, source)).mismatch, '换后的型号也对不上仍拦');
    const auto = compare(member, info(FLASH), live(AUTO, source));
    assert.ok(!auto.mismatch && !auto.unverified);
    assert.match(auto.note, /自动分流/); assert.ok(auto.note.includes(FLASH));
    assert.ok(compare(member, info(''), live(AUTO, source)).unverified, '没有本轮记录仍不算交卷');
  }
});

coding('没有主动换：系统自动替换、入队前换的、创建时就定的，仍按原规则拦', () => {
  for (const session of [live(NEXT, 'auto-switch'), live(AUTO, 'auto-switch'), live(NEXT, 'created'), live(NEXT, 'user', 900), live(NEXT, 'cli', 900), live(NEXT, 'cli', null), null]) {
    assert.ok(compare(member, info(session?.fixedModel === AUTO ? FLASH : NEXT), session).mismatch, JSON.stringify(session));
  }
});

coding('刚在终端里 /model 换完就在这一轮里交卷：直接认原生记录里的那一行', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switched-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.jsonl'), at = ms => new Date(ms).toISOString();
  const pick = (label, ms) => ({ type: 'user', timestamp: at(ms), message: { role: 'user', content: `<local-command-stdout>Set model to ${label}</local-command-stdout>` } });
  const answer = (model, ms) => ({ type: 'assistant', timestamp: at(ms), message: { role: 'assistant', model, content: 'x' } });
  const check = async (rows, session, writer = {}) => {
    fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const s = { ...session, transcriptPath: file };
    return compare(member, await evidence(s, member, () => writer), s);
  };
  const before = live(RETIRED, 'created', null);
  assert.ok(!(await check([pick(NEXT, 1800), answer(NEXT, 2500)], before)).mismatch);
  assert.ok(!(await check([pick(AUTO, 1800), answer(FLASH, 2500)], before)).mismatch);
  assert.ok((await check([answer(NEXT, 2500)], before)).mismatch, '没换过');
  assert.ok((await check([pick(NEXT, 1800), answer(FLASH, 2500)], before)).mismatch, '换成的和作答的对不上');
  assert.ok((await check([pick(NEXT, 900), answer(NEXT, 2500)], before)).mismatch, '入队前换的');
  assert.ok((await check([pick(NEXT, 1800), answer(NEXT, 2500)], before, { startedAt: 1900 })).mismatch, '上一次进程里的');
  assert.ok((await check([pick(NEXT, 1800), answer(NEXT, 2500)], live(NEXT, 'auto-switch', 1700))).mismatch, '启动时系统替它选的');
});
