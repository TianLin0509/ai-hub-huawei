'use strict';
// CodeAgent 常驻服务模式（serve）会话的进展卡（2026-12-22 绿区真机发现）：服务协议不报原生记录路径，会话没有 transcriptPath，
// 进展卡服务原先直接跳过它——负责人（只能是 CodeAgent）写了带「等你拍板」的卡也从不被认出，进展页、会话行、组队黑板都看不到。
// 修法：缺路径的 CodeAgent 会话按 ccSessionId 到账号目录（和卡片后台的独立目录）找原生记录；补找到的记录只认写过的卡。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProgressCardService, defaultResolveTranscript } = require('../main/progress-card-service');

const SID_A = '93ac0c0d-109c-495e-a4c0-1e0d43d63770', SID_B = '5b2e7f10-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
const slug = cwd => path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
function cardText(question) {
  return ['## 给用户看', '- 状态：顺利', '- 一句话：三章要点已交齐，正在汇总成稿', '- 进度：已完成 3 项，还剩 1 项', '- 新发现：无', `- 等你拍板：${question}，推荐：沿用部门模板蓝`, ''].join('\n');
}
const toolLine = (name, file) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input: { file_path: file, content: '…' } }] } });
function env(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-serve-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'work'), configDir = path.join(root, 'cac');
  fs.mkdirSync(cwd, { recursive: true });
  // 与绿区真实记录同形：CLI 按工作目录建项目目录，记录文件名就是会话编号
  const writeTranscript = (dir, sid, lines) => { const d = path.join(dir, 'projects', slug(cwd)); fs.mkdirSync(d, { recursive: true }); const f = path.join(d, sid + '.jsonl'); fs.writeFileSync(f, lines.join('\n') + '\n'); return f; };
  const card = (name, question) => { const f = path.join(cwd, name); fs.writeFileSync(f, cardText(question), 'utf8'); return f; };
  const session = (id, ccSessionId, extra = {}) => ({ id, title: id, kind: 'codeagent', status: 'idle', cwd, ccSessionId, codeagentConfigDir: configDir, codeagentRunMode: 'serve', transcriptPath: null, ...extra });
  const svc = sessions => createProgressCardService({ getSessions: () => sessions, isCompany: () => false, hasHistory: () => false });
  return { root, cwd, configDir, writeTranscript, card, session, svc };
}

test('serve 会话没有 transcriptPath：按会话编号找到原生记录，认出进展卡和等你拍板（旧代码认不出）', async t => {
  const e = env(t);
  const card = e.card('季度评审-进展卡.md', '第 3 页图表配色');
  e.writeTranscript(e.configDir, SID_A, [toolLine('Write', card)]);
  const s = e.session('lead-1', SID_A), svc = e.svc([s]);
  await svc.tick();
  const cards = svc.snapshot();
  assert.equal(cards.length, 1);
  assert.equal(path.resolve(cards[0].cardPath), path.resolve(card));
  assert.equal(cards[0].group, 'decide');
  assert.deepEqual(cards[0].plain.decision, { question: '第 3 页图表配色', recommendation: '沿用部门模板蓝' });
});

test('同一配置目录、同一工作目录下多个会话：各认各写的卡，不串卡', async t => {
  const e = env(t);
  const a = e.card('负责人-进展卡.md', '第 3 页图表配色'), b = e.card('成员-进展卡.md', '第 5 页标题');
  e.writeTranscript(e.configDir, SID_A, [toolLine('Write', a)]);
  e.writeTranscript(e.configDir, SID_B, [toolLine('Write', b)]);
  const svc = e.svc([e.session('lead', SID_A), e.session('member', SID_B)]);
  await svc.tick();
  const by = Object.fromEntries(svc.snapshot().map(c => [c.sessionId, path.basename(c.cardPath)]));
  assert.deepEqual(by, { lead: '负责人-进展卡.md', member: '成员-进展卡.md' });
});

test('负责人只读过同目录成员的卡：不挂到负责人头上（复核 P1-2）', async t => {
  const e = env(t);
  const memberCard = e.card('成员-进展卡.md', '第 5 页标题');
  e.writeTranscript(e.configDir, SID_A, [toolLine('Read', memberCard), JSON.stringify({ type: 'user', message: { role: 'user', content: `看一下 ${memberCard}` } })]);
  const svc = e.svc([e.session('lead', SID_A)]);
  await svc.tick();
  assert.equal(svc.snapshot().length, 0);
});

test('卡片后台启用独立目录：只有独立目录有记录也能找到；两处都有取较全的那份（复核 P1-1）', async t => {
  const e = env(t);
  const peer = path.join(e.root, 'card-home');
  fs.mkdirSync(e.configDir, { recursive: true });
  fs.writeFileSync(path.join(e.configDir, '.hub-card-source.json'), JSON.stringify({ configDir: peer }));
  const card = e.card('季度评审-进展卡.md', '第 3 页图表配色');
  const onlyPeer = e.writeTranscript(peer, SID_A, [toolLine('Write', card)]);
  assert.equal(defaultResolveTranscript(e.session('p1', SID_A), 1000), onlyPeer);
  e.writeTranscript(e.configDir, SID_A, ['{}']);  // 账号目录里较短的旧副本
  assert.equal(defaultResolveTranscript(e.session('p2', SID_A), 1000), onlyPeer, '取较全的独立目录副本');
  const svc = e.svc([e.session('lead', SID_A)]);
  await svc.tick();
  assert.equal(svc.snapshot().length, 1);
});

test('同一会话重开：Hub 重启后的新服务实例照样认得；续接换了会话编号、新记录还没落盘时卡不丢，落盘后接着认', async t => {
  const e = env(t);
  const card = e.card('季度评审-进展卡.md', '第 3 页图表配色');
  e.writeTranscript(e.configDir, SID_A, [toolLine('Write', card)]);
  const s = e.session('lead', SID_A);
  const first = e.svc([s]); await first.tick();
  assert.equal(first.snapshot().length, 1);
  const restarted = e.svc([s]); await restarted.tick();
  assert.equal(restarted.snapshot().length, 1, '重开后仍认得');
  // 续接：会话编号换成新的，新记录还没写出来（用可控时钟走补找缓存）
  let clock = 1_000_000;
  const resumed = createProgressCardService({ getSessions: () => [s], isCompany: () => false, hasHistory: () => false,
    resolveTranscript: x => defaultResolveTranscript(x, clock) });
  await resumed.tick();
  assert.equal(path.basename(resumed.snapshot()[0].cardPath), '季度评审-进展卡.md');
  s.ccSessionId = SID_B;
  await resumed.tick();
  assert.equal(path.basename(resumed.snapshot()[0]?.cardPath || ''), '季度评审-进展卡.md', '空窗期已认出的卡保留');
  // 新记录落盘，写的是另一张卡；60 秒补找缓存到期后切到新记录、认出新卡
  const card2 = e.card('季度评审-定稿-进展卡.md', '封面用哪张图');
  e.writeTranscript(e.configDir, SID_B, [toolLine('Write', card2)]);
  clock += 59_000; await resumed.tick();
  assert.equal(path.basename(resumed.snapshot()[0].cardPath), '季度评审-进展卡.md', '缓存期内仍是旧卡');
  clock += 2_000; await resumed.tick();
  assert.equal(path.basename(resumed.snapshot()[0].cardPath), '季度评审-定稿-进展卡.md', '到期后切到新记录里的新卡');
  assert.equal(resumed.snapshot()[0].plain.decision.question, '封面用哪张图');
});

test('只补 CodeAgent：别的类型缺路径照旧跳过；远程会话、没有会话编号的不找；找不到的 60 秒内不重扫', t => {
  const e = env(t);
  e.writeTranscript(e.configDir, SID_A, ['{}']);
  const s = e.session('k1', SID_A);
  assert.ok(defaultResolveTranscript(s));
  assert.equal(defaultResolveTranscript({ ...s, id: 'k2', kind: 'claude' }), null);
  assert.equal(defaultResolveTranscript({ ...s, id: 'k3', codeagentRemote: { host: 'h' } }), null);
  assert.equal(defaultResolveTranscript({ ...s, id: 'k4', ccSessionId: null }), null);
  const late = { ...s, id: 'k5', ccSessionId: '11111111-2222-4333-8444-555555555555' };
  assert.equal(defaultResolveTranscript(late, 1000), null);
  e.writeTranscript(e.configDir, late.ccSessionId, ['{}']);
  assert.equal(defaultResolveTranscript(late, 30000), null, '60 秒内用缓存');
  assert.ok(defaultResolveTranscript(late, 62000), '过了 60 秒重找');
});

test('已有 transcriptPath 的会话照旧：不走补找，同目录只读的卡仍按原规则认', async t => {
  const e = env(t);
  const card = e.card('20261222-进展卡-x.md', '第 3 页图表配色');
  const tp = path.join(e.root, 'claude.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', message: { role: 'user', content: `看 ${card}` } }) + '\n');
  const sub = path.join(e.cwd);
  const svc = createProgressCardService({ getSessions: () => [{ id: 'c1', kind: 'claude', status: 'idle', cwd: sub, transcriptPath: tp }], isCompany: () => false, hasHistory: () => false,
    resolveTranscript: () => { throw Error('不该调用'); } });
  await svc.tick();
  assert.equal(svc.snapshot().length, 1);
});
