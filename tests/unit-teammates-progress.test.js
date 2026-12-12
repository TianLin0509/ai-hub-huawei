'use strict';
// 团队作答过程（2026-12-08）：接待方按分身可见档位裁剪后推给提问方；提问方清洗、显示、答完存档。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const prog = require('../core/teammates/progress');
const { askMarker } = require('../core/teammates/answer-after');
const MID = 'a'.repeat(24);
const NEEDLE = askMarker(MID);
const { createTeammatesService } = require('../core/teammates/service');

const TURNS = [
  { role: 'user', text: '旧问题' },
  { role: 'assistant', text: '旧回答', thinking: [], toolCalls: [] },
  { role: 'user', text: `【队友的提问】…\n${NEEDLE}\n---\n这一问` },
  { role: 'assistant', text: '先看配置。', thinking: ['用户想知道 alpha 默认值，先找配置文件'],
    toolCalls: [{ name: 'Read', input: { file_path: 'D:\\secret\\proj\\sched_cfg.json' }, result: [{ type: 'text', text: '{"pf":{"alpha":1.0}}' }] },
      { name: 'Bash', input: { command: 'git log --oneline -3   && echo done' } }] },
];

test('extract 只取最后一条提问之后的作答；四档裁剪各自只给该给的', () => {
  const raw = prog.extract(TURNS, NEEDLE);
  assert.equal(raw.text, '先看配置。');
  assert.deepEqual(raw.steps.map(s => s.k), ['think', 'tool', 'tool']);
  assert.equal(raw.steps[1].done, true);
  assert.equal(raw.steps[2].done, false);

  assert.equal(prog.shape(raw, 'result'), null);

  const p1 = prog.shape(raw, 'progress');
  assert.equal(p1.text, '');
  assert.equal(p1.textLen, 5);
  assert.deepEqual(p1.steps, [{ k: 'think' }, { k: 'tool', act: '读文件', done: true, err: false }, { k: 'tool', act: '执行命令', done: false, err: false }]);
  assert.ok(!JSON.stringify(p1).includes('secret'), '进度档不带路径');

  const p2 = prog.shape(raw, 'process');
  assert.equal(p2.text, '先看配置。');
  assert.equal(p2.steps[1].target, 'sched_cfg.json', '过程档文件只给文件名');
  assert.equal(p2.steps[2].target, 'git log --oneline -3 && echo done');
  assert.ok(!JSON.stringify(p2).includes('secret') && !JSON.stringify(p2).includes('alpha":1'), '过程档不带完整路径和工具结果');

  const p3 = prog.shape(raw, 'full');
  assert.equal(p3.steps[1].target, 'D:\\secret\\proj\\sched_cfg.json');
  assert.match(p3.steps[1].result, /"alpha":1/);
  assert.match(p3.steps[1].input, /sched_cfg/);
  assert.equal(p3.steps[0].text, '用户想知道 alpha 默认值，先找配置文件');

  // 默认档是「过程」；未知档按默认
  assert.equal(prog.normLevel(undefined), 'process');
  assert.equal(prog.normLevel('xx'), 'process');
});

test('真实卡片解析的工具结构（output + status）也认；没找到本问不给；本机用户插话之后的内容不带', () => {
  const native = [
    { role: 'user', text: '旧问题' }, { role: 'assistant', text: '旧回答（不该出现）', thinking: '', toolCalls: [] },
    { role: 'user', text: `前缀\n${NEEDLE}\n内容` },
    { role: 'assistant', text: '', thinking: '先读配置', toolCalls: [
      { name: 'Read', input: { file_path: 'D:\\p\\cfg.json' }, output: '{"a":1}', status: 'completed' },
      { name: 'Bash', input: { command: 'npm test' }, output: '', status: 'running' },
      { name: 'Edit', input: { file_path: 'x.js' }, output: 'boom', status: 'failed', isError: true }] },
    { role: 'user', text: '本机用户自己在来访会话里打的字' },
    { role: 'assistant', text: '本机用户的私事回答', thinking: '', toolCalls: [{ name: 'Read', input: { file_path: 'C:\\me\\diary.md' }, output: '日记', status: 'completed' }] },
  ];
  const raw = prog.extract(native, NEEDLE);
  assert.deepEqual(raw.steps.map(s => [s.k, s.name || '', s.done, s.err]), [['think', '', undefined, undefined], ['tool', 'Read', true, false], ['tool', 'Bash', false, false], ['tool', 'Edit', true, true]]);
  const full = prog.shape(raw, 'full');
  assert.equal(full.steps[1].result, '{"a":1}');
  assert.ok(!JSON.stringify(full).includes('diary') && !JSON.stringify(full).includes('私事') && !JSON.stringify(full).includes('旧回答'));
  // 本问还没落盘（读到的最后一条是上一问）：什么都不给
  assert.deepEqual(prog.extract(native.slice(0, 2), NEEDLE), { steps: [], text: '' });
  assert.deepEqual(prog.extract(native, ''), { steps: [], text: '' });
});

test('过程档：搜索给关键词、其他字段里的完整路径只留末段；Codex 工具名也有人话', () => {
  const raw = { steps: [
    { k: 'tool', name: 'Grep', input: { pattern: 'alpha', path: 'D:\\secret\\src' }, done: true },
    { k: 'tool', name: 'Glob', input: { pattern: 'D:/secret/proj/**/*.json' }, done: true },
    { k: 'tool', name: 'Bash', input: { command: 'type E:\\keys\\.ssh\\id_rsa' }, done: true },
    { k: 'tool', name: 'Write', input: { filePath: 'D:\\secret\\out.txt' }, done: true },
    { k: 'tool', name: 'fileChange', input: { changes: [{ path: 'D:\\secret\\a.py' }] }, done: true },
    { k: 'think', text: '看看 D:\\secret\\plan.md 里写了啥' }], text: '' };
  const p = prog.shape(raw, 'process');
  assert.deepEqual(p.steps.map(s => s.target || s.text), ['alpha', '*.json', 'type id_rsa', 'out.txt', 'a.py', '看看 plan.md 里写了啥']);
  assert.equal(p.steps[4].act, '改文件');
  assert.ok(!JSON.stringify(p).includes('secret'));
});

test('上限：完整后台大块内容守住 60 KB，存档守住 20 KB', () => {
  const big = { steps: Array.from({ length: 5 }, () => ({ k: 'tool', name: 'Read', input: { file_path: 'a', note: '中'.repeat(2000) }, result: '文'.repeat(3000), done: true }))
    .concat(Array.from({ length: 3 }, () => ({ k: 'think', text: '想'.repeat(4000) }))), text: '答'.repeat(20000) };
  const s1 = prog.shape(big, 'full');
  assert.ok(Buffer.byteLength(JSON.stringify(s1)) <= prog.MAX_BYTES, '发送上限');
  const c = prog.compact(s1);
  assert.ok(Buffer.byteLength(JSON.stringify(c)) <= prog.ARCHIVE_BYTES, '存档上限');
});

test('sanitize 只认已知字段并按档位丢掉越档内容；compact 存档不带正文', () => {
  assert.equal(prog.sanitize({ level: 'result', steps: [{ k: 'think', text: 'x' }] }), null, '仅结果档不收');
  const proc = prog.sanitize({ level: 'process', seq: 1, steps: [{ k: 'think', text: 'x'.repeat(4000) }, { k: 'tool', act: '执行命令', target: 'a\nb'.repeat(150), input: '不该有', result: '不该有' }] });
  assert.ok(proc.steps[0].text.length <= 301 && proc.steps[1].target.length <= 81 && !proc.steps[1].target.includes('\n') && proc.steps[1].input === undefined);
  const evil = { level: 'progress', seq: 3, text: '不该有', steps: [{ k: 'tool', act: '读文件', name: 'Read', target: 'D:\\x', input: 'i', result: 'r', extra: 1 }, { k: 'weird' }, null, 'x'] };
  const s = prog.sanitize(evil);
  assert.deepEqual(s, { level: 'progress', seq: 3, steps: [{ k: 'tool', act: '读文件', done: false, err: false }], textLen: 0, text: '' });
  const big = prog.sanitize({ level: 'full', seq: 1, text: 'x'.repeat(50000), steps: Array.from({ length: 200 }, () => ({ k: 'tool', act: 'a', result: 'r'.repeat(9000) })) });
  assert.ok(big.steps.length <= 60 && Buffer.byteLength(JSON.stringify(big)) <= prog.MAX_BYTES, '收到的也守住步数与 60 KB 上限');
  assert.ok(big.text.length <= 20001 && big.steps.every(x => !x.result || x.result.length <= 3001));
  const c = prog.compact(prog.shape(prog.extract(TURNS, NEEDLE), 'full'));
  assert.equal(c.text, undefined);
  assert.equal(c.steps.length, 3);
  assert.equal(prog.compact({ steps: [] }), null);
});

function mkDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'hub-data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } };
}

test('两台 Hub：作答途中提问方看到过程（按对方分身的档位）；答完过程存档；仅结果档不推', async () => {
  const aEnv = mkDir('tm-prog-a-'), bEnv = mkDir('tm-prog-b-');
  const servers = [];
  let release = null, seenDuring = null, hookBeforeFinal = null;
  async function startSide(env, nick, extra = {}) {
    let svc = null;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        try {
          const r = await svc.handle({ pathname: new URL(req.url, 'http://127.0.0.1').pathname, headers: req.headers, body: Buffer.concat(chunks), remoteIp: '127.0.0.1' });
          res.statusCode = r.status || 200;
          if (Buffer.isBuffer(r.body)) res.end(r.body);
          else if (r.body !== undefined) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(r.body)); }
          else res.end();
        } catch (e) { res.statusCode = 500; res.end(String(e && e.message)); }
      });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    servers.push(srv);
    const bridge = { ready: async () => ({ listening: true, port }), listening: () => true, myIp: () => '127.0.0.1', myPort: () => port, crews: () => [] };
    svc = createTeammatesService({ dataDir: env.dataDir, appVersion: '5.6.274', profile: () => ({ nick }), bridge: () => bridge, ...extra });
    svc.start();
    return svc;
  }
  const A = await startSide(aEnv, '队友甲');
  const B = await startSide(bEnv, '队友乙', {
    runVisitor: async req => {
      req.onSession?.('vis-p1'); req.onSent?.('b0');
      if (req.onProgress) {
        const q = { role: 'user', text: req.prompt };
        await req.onProgress([TURNS[0], TURNS[1], q, { role: 'assistant', text: '', thinking: ['想一想'], toolCalls: [{ name: 'Read', input: { file_path: 'D:\\p\\a.json' } }] }]);
        await new Promise(r => { release = r; });
        if (hookBeforeFinal) await hookBeforeFinal();
        await req.onProgress([TURNS[0], TURNS[1], q, TURNS[3]], { final: true });
      }
      return { sessionId: 'vis-p1', text: 'alpha 默认 1.0' };
    },
  });
  try {
    const inv = await A.handlers['invite-create']();
    await B.handlers.join({ text: inv.line });
    await Promise.all([A.helloAll(), B.helloAll()]);
    const bId = A.snapshot().mates[0].id;
    const avatarId = A.snapshot().mates[0].avatars[0].id;
    assert.equal(A.snapshot().mates[0].avatars[0].visibility, 'full', '对方分身默认「完整后台」档（2026-12-11 起），提问方看得到档位');
    // 下面按「过程」档验证裁剪：接待方把档位改成「过程」后重新握手
    const av0 = B.snapshot().me.avatars[0];
    await B.handlers['avatar-save']({ id: av0.id, name: av0.name, desc: av0.desc, cwd: av0.cwd, access: av0.access, visibility: 'process' });
    await Promise.all([A.helloAll(), B.helloAll()]);
    assert.equal(A.snapshot().mates[0].avatars[0].visibility, 'process', '提问方看得到改后的档位');

    const asked = await A.handlers['direct-ask']({ mateId: bId, avatarId, text: 'alpha 默认多少？' });
    const conv = 'c-' + asked.conv;
    for (let i = 0; i < 80 && !release; i++) { await B.tick(); await new Promise(r => setTimeout(r, 25)); }
    for (let i = 0; i < 80; i++) {
      const t = (await A.handlers['conv-turns']({ mateId: bId, conv })).turns[0];
      if (t && t.progress) { seenDuring = t.progress; break; }
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(seenDuring, '作答途中提问方拿到过程');
    assert.equal(seenDuring.level, 'process');
    assert.deepEqual(seenDuring.steps.map(s => [s.k, s.act || '', s.target || '']), [['think', '', ''], ['tool', '读文件', 'a.json']]);
    release();
    for (let i = 0; i < 80; i++) {
      await B.tick();
      if (A._state().records.find(r => r.mid === asked.mid)?.state === 'replied') break;
      await new Promise(r => setTimeout(r, 25));
    }
    const done = (await A.handlers['conv-turns']({ mateId: bId, conv })).turns[0];
    assert.equal(done.a, 'alpha 默认 1.0');
    assert.equal(done.progress, undefined, '答完不再带实时过程');
    assert.deepEqual(done.process.steps.map(s => s.act || s.k), ['think', '读文件', '执行命令'], '答完存档的是最后一份完整过程');
    // 过程消息不进去重表（不为每 1.5 秒一条写盘）：提问方去重表里只有对方的状态与回复
    assert.ok(Object.keys(A._state().seen).length <= 3, '去重表条数：' + Object.keys(A._state().seen).length);

    // 作答途中接待方把分身降成「仅结果」：这一问剩下的过程立即停推（final 也不发）
    release = null;
    const myAv = B.snapshot().me.avatars[0];
    hookBeforeFinal = async () => { await B.handlers['avatar-save']({ id: myAv.id, name: myAv.name, desc: myAv.desc, cwd: myAv.cwd, access: myAv.access, visibility: 'result' }); };
    const askedMid = await A.handlers['direct-ask']({ mateId: bId, avatarId, text: '途中降档' });
    for (let i = 0; i < 80 && !release; i++) { await B.tick(); await new Promise(r => setTimeout(r, 25)); }
    await new Promise(r => setTimeout(r, 1700)); // 过限流窗口
    const before = (await A.handlers['conv-turns']({ mateId: bId, conv: 'c-' + askedMid.conv })).turns[0].progress;
    release();
    for (let i = 0; i < 80; i++) { await B.tick(); if (A._state().records.find(r => r.mid === askedMid.mid)?.state === 'replied') break; await new Promise(r => setTimeout(r, 25)); }
    const after = A._state().records.find(r => r.mid === askedMid.mid);
    assert.ok(before && before.steps.length === 2, '降档前看得到两步');
    assert.equal(after.process.steps.length, 2, '降档后 final 没推：存档仍是降档前那一份（2 步），没有第 3 步');
    hookBeforeFinal = null;
    await B.handlers['avatar-save']({ id: myAv.id, name: myAv.name, desc: myAv.desc, cwd: myAv.cwd, access: myAv.access, visibility: 'process' });

    // 接待方把分身改成「仅结果」：不再推过程
    await B.handlers['avatar-save']({ id: myAv.id, name: myAv.name, desc: myAv.desc, cwd: myAv.cwd, access: myAv.access, visibility: 'result' });
    await assert.rejects(async () => B.handlers['avatar-save']({ id: myAv.id, name: myAv.name, visibility: 'everything' }), /作答过程可见度/);
    await Promise.all([A.helloAll(), B.helloAll()]);
    assert.equal(A.snapshot().mates[0].avatars[0].visibility, 'result');
    release = null;
    const asked2 = await A.handlers['direct-ask']({ mateId: bId, avatarId, text: '再问一次' });
    for (let i = 0; i < 80 && !release; i++) { await B.tick(); await new Promise(r => setTimeout(r, 25)); }
    await new Promise(r => setTimeout(r, 200));
    const t2 = (await A.handlers['conv-turns']({ mateId: bId, conv: 'c-' + asked2.conv })).turns[0];
    assert.equal(t2.progress, undefined, '仅结果档：途中没有过程');
    release && release();
  } finally {
    try { A.stop(); } catch {}
    try { B.stop(); } catch {}
    await Promise.all(servers.map(s => new Promise(r => { s.closeAllConnections?.(); s.close(r); })));
    aEnv.cleanup(); bEnv.cleanup();
  }
});
