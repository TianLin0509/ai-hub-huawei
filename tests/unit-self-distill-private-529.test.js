'use strict';
// Issue #529（v5.6.251 用户反馈）：诊断行「发送人账号形状 L1+D8×6613…；本人账号形状 L1+D8；私聊 40 个」——
// 本人账号与绝大多数发送人同形状，两档写法互认都认不出：本人发消息挂在另一个账号写法上。
// r3（审查）：只增诊断、不新增任何认本人路径。私聊非对方发言只做脱敏统计（形状 + 是否与本人同号），不参与认本人。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const IDS = require('../core/self-distill/self-ids');
const { createSelfDistillService } = require('../main/self-distill-service');

const NOW = Date.UTC(2026, 11, 8, 6, 0), H = 3600000;
const made = [];
const tmp = p => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
test.after(() => { for (const d of made) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 留给系统 */ } });

function setup({ owner = 'z00946013', convs, home = tmp('sd529-h-') }) {
  const index = {}, byConv = {};
  for (const [id, { group, rows }] of Object.entries(convs)) { index[id] = { group: !!group }; byConv[id] = rows; }
  const total = Object.values(byConv).reduce((n, l) => n + l.length, 0);
  const a = {
    dir: tmp('sd529-a-'),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: owner } }) },
    snapshot: () => null,
    archive: {
      owner: () => owner,
      status: () => ({ available: true, enabled: true, messages: total, job: null }),
      loadIndex: () => ({ convs: index, names: {} }),
      read: (_o, c) => byConv[c].slice(),
      start: () => Promise.resolve({ ok: true }),
    },
  };
  const events = [], prompts = [];
  const svc = createSelfDistillService({
    dataDir: tmp('sd529-d-'), home, now: () => NOW, getAssistant: () => a,
    sendToRenderer: (ch, ev) => { if (ch === 'self-distill:progress') events.push(ev); },
    resolveBackend: () => ({ kind: 'codeagent', model: 'fake-model' }),
    runModel: async p => { prompts.push(p); return JSON.stringify({ tone: ['先给判断'], examples: [{ cat: 'chat', text: '好的' }] }); },
    logger: { warn() {} },
  });
  return { svc, events, prompts };
}
let seq = 0;
const mk = (account, n, text = i => `${account} 的第 ${i} 句`) => Array.from({ length: n }, (_, i) => ({ id: `m${seq++}`, at: NOW - (seq + 1) * H, a: account, t: text(i) }));
const collected = events => events.filter(e => e.step === 'collect' && e.n != null).pop();
const peers = ['a10000001', 'b10000002', 'c10000003', 'd10000004', 'e10000005'];
// 5 个私聊：对方发言 + 本人（用 self 账号）回复；1 个群里也有本人 4 句、别人 20 句。
function world(self, { privates = peers.length } = {}) {
  const convs = {};
  for (const p of peers.slice(0, privates)) convs[p] = { rows: [...mk(p, 6), ...mk(self, 3, i => `我的回复${i}`)] };
  convs.g1 = { group: true, rows: [...mk('y20000009', 20, i => '别人的原话' + i), ...mk(self, 4, i => `群里我说${i}`)] };
  return convs;
}
const mkCt = (account, n, t, ct) => mk(account, n, () => t).map(r => ({ ...r, ct }));
const emptyOf = events => events.find(x => x.step === 'empty');
const owner = { owner: 'z00946013', extra: [] };

test('#529 r3 同号不同前缀（z00946013 登录、w00946013 在私聊发言）：不认本人；诊断行写明「数字部分与本人账号相同」、不含原值', async () => {
  const { svc, events, prompts } = setup({ convs: world('w00946013') });
  svc.run({}); await svc.lastJob;
  const e = emptyOf(events);
  assert.ok(e && e.diag, JSON.stringify(events.slice(-2)));
  assert.equal(prompts.length, 0);
  assert.match(e.diag, /私聊非对方发言账号 1 个，最多见于 5 个私聊（形状 L1\+D8，数字部分与本人账号相同）/);
  assert.ok(!/w009|z009|a100|y200/.test(e.diag), '诊断不带账号原值');
  // E3（负责人 12-10 定 B）：仍不自动认；候选只在本机界面问「这个账号是你吗」，本人确认后才算。
  assert.equal(e.code, 'identity-confirm');
  assert.equal(e.candidates[0].account, 'w00946013');
});

test('#529 r3 同形状不同号、见于全部私聊（如转发原文的作者）：不认；诊断只给形状', async () => {
  const { svc, events, prompts } = setup({ convs: world('k30012345') });
  svc.run({}); await svc.lastJob;
  const e = emptyOf(events);
  assert.ok(e && e.diag);
  assert.equal(prompts.length, 0);
  assert.match(e.diag, /最多见于 5 个私聊（形状 L1\+D8）$/);
  assert.ok(!/k300/.test(e.diag));
  assert.equal(e.code, 'identity-confirm', 'E3：不自动认，改为就地请本人确认');
});

test('#529 r3 共享电脑 / 换号：档案里是同事 B 的私聊发言、桌面端 WeLink 登的是 B → 仍不认（不读桌面端账号认本人）', async () => {
  const home = tmp('sd529-share-');
  const desk = path.join(home, 'AppData', 'Roaming', 'WeLink_Desktop', 'appdata');
  fs.mkdirSync(desk, { recursive: true });
  fs.writeFileSync(path.join(desk, 'logininfo.txt'), 'loginAccount=b20000028\n');
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming', 'WeLink_Desktop', 'UserData', 'b20000028'), { recursive: true });
  const { svc, events, prompts } = setup({ home, convs: world('b20000028') });
  svc.run({}); await svc.lastJob;
  assert.ok(emptyOf(events));
  assert.equal(prompts.length, 0, '同事 B 的原话一条都不进提示词');
  assert.equal(typeof IDS.privateSenders().learn, 'undefined', '私聊统计没有认本人的入口');
});

test('#529 r3 与私聊对方是同一账号（换了写法：大写、带邮箱后缀）不计入非对方发言', () => {
  const p = IDS.privateSenders();
  p.add({ c: 'a10000001', g: 0, a: 'A10000001@corp.example', t: '在吗' });
  p.add({ c: 'b10000002', g: 0, a: 'a10000001', t: '转给你' });
  p.add({ c: 'c10000003', g: 0, a: 'B10000002', t: '好' });
  assert.equal(p.line(owner), '私聊里没有非对方的文字发言');
});

test('#529 r3 卡片、文件、图片等非文字消息不计入', async () => {
  const p = IDS.privateSenders();
  for (const c of peers) {
    p.add({ c, g: 0, a: 'r10000099', t: '[卡片] 审批提醒｜请处理', ct: 'CARD_MSG' });
    p.add({ c, g: 0, a: 'r10000098', t: '[文件] 周报.pptx' });
    p.add({ c, g: 0, a: 'r10000097', t: '[图片]' });
    p.add({ c, g: 0, a: 'r10000096', t: '有正文的富文本', ct: 'FILE_MSG' });
  }
  assert.equal(p.line(owner), '私聊里没有非对方的文字发言');
  const convs = {};
  for (const c of peers) convs[c] = { rows: [...mk(c, 4), ...mkCt('r10000099', 3, '[卡片] 审批提醒', 'CARD_MSG')] };
  const { svc, events } = setup({ convs });
  svc.run({}); await svc.lastJob;
  assert.match(emptyOf(events).diag, /私聊里没有非对方的文字发言$/);
});

test('#529 r3 已认得出本人的用户：结果与改动前一致，不出诊断行', async () => {
  const convs = world('z00946013');
  convs[peers[0]].rows.push(...mk('w00946013', 5, i => `另一写法${i}`));
  const { svc, events } = setup({ convs });
  svc.run({}); await svc.lastJob;
  assert.equal(collected(events)?.n, 19);
  assert.ok(!emptyOf(events));
});

test('#529 r3 英文界面：带私聊统计的诊断行整句译成英文', () => {
  const i18n = require('../core/i18n');
  i18n.loadDictionaries(); i18n.setLanguage('en');
  try {
    const p = IDS.privateSenders(); p.add({ c: 'a10000001', g: 0, a: 'w00946013', t: '好' });
    const pre = '诊断（只含账号形状、不含账号本身；仍认不出请把这一行发给维护者）：' + IDS.shapeLine([{ c: 'a10000001', g: 0, a: 'w00946013' }], owner);
    for (const line of [pre + '；' + p.line(owner), pre + '；' + IDS.privateSenders().line(owner), pre + '；' + p.line({ owner: 'k1', extra: [] })]) {
      const en = i18n.translate(line);
      assert.equal(i18n.hasCjk(en), false, en);
    }
  } finally { i18n.setLanguage('zh'); }
});

test('#529 r3 审查 P2：「取到你自己发的消息」进度句英文界面整句译出', () => {
  const i18n = require('../core/i18n');
  i18n.loadDictionaries(); i18n.setLanguage('en');
  try {
    for (const s of ['取到你自己发的消息 21 条（长期档案）', '取到你自己发的消息 3 条（最近 36 小时）', '取到你自己发的消息 3 条（最近 36 小时没有，已放宽到近 14 天）']) {
      assert.equal(i18n.hasCjk(i18n.translate(s)), false, s);
    }
  } finally { i18n.setLanguage('zh'); }
});
