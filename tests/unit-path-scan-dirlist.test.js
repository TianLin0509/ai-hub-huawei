'use strict';
// 相对路径识别改为「先列目录、查名单」：普通词不再逐个查盘（2026-12-02 同事反馈群聊卡 6–14 秒）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function freshModule() {
  delete require.cache[require.resolve('../renderer/path-candidates.js')];
  return require('../renderer/path-candidates.js');
}

function countDiskCalls(fn) {
  const names = ['existsSync', 'statSync', 'readdirSync'];
  const real = Object.fromEntries(names.map(n => [n, fs[n]]));
  let calls = 0;
  for (const n of names) fs[n] = (...a) => { calls++; return real[n].apply(fs, a); };
  try { return { result: fn(), calls }; } finally { Object.assign(fs, real); }
}

function makeProject() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dirlist-'));
  fs.mkdirSync(path.join(cwd, 'artifacts'));
  fs.mkdirSync(path.join(cwd, 'out_2026-12'));
  fs.mkdirSync(path.join(cwd, 'python'));
  fs.mkdirSync(path.join(cwd, 'docs'));
  fs.writeFileSync(path.join(cwd, 'docs', 'plan.md'), 'x');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'x');
  return cwd;
}

test('普通中英文正文：整段只列一次目录，不再逐词查盘', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  try {
    const words = Array.from({ length: 400 }, (_, i) => (i % 2 ? `word${i}` : `我们把第${i}项方案先跑通再说`)).join(' ');
    const { result, calls } = countDiskCalls(() => collectPathCandidates(words, cwd, {}));
    assert.equal(result.length, 0);
    assert.ok(calls <= 2, `磁盘调用 ${calls} 次`);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('真实存在的文件、目录、相对路径照常变成链接，不存在的不变', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  try {
    const text = '产物在 out_2026-12 和 artifacts/ 里，说明见 README.md 和 docs/plan.md ，ghost.md 与 nothere/x.md 不存在';
    const got = collectPathCandidates(text, cwd, {}).map(c => path.relative(cwd, c.openPath).replace(/\\/g, '/'));
    assert.deepEqual(got.sort(), ['README.md', 'artifacts', 'docs/plan.md', 'out_2026-12']);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('目录清单缓存期间新生成的带扩展名文件仍能识别', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  try {
    collectPathCandidates('先看 README.md', cwd, {});
    fs.writeFileSync(path.join(cwd, 'report-new.html'), 'x');
    const got = collectPathCandidates('结果在 report-new.html', cwd, {});
    assert.equal(got.length, 1);
    assert.equal(path.basename(got[0].openPath), 'report-new.html');
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('Windows 下文件名大小写不敏感', { skip: process.platform !== 'win32' }, () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  try {
    assert.equal(collectPathCandidates('看 readme.md 和 OUT_2026-12', cwd, {}).length, 2);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('群聊 Agent 事件只重新识别改到的卡片；待重试表不留脱离页面的旧卡片', () => {
  const root = path.join(__dirname, '..', 'renderer');
  const m = fs.readFileSync(path.join(root, 'meeting-room.js'), 'utf8');
  const handler = m.slice(m.indexOf('const refreshGroupHistory = '), m.indexOf("ipcRenderer.on('groupchat:answer-file'"));
  assert.match(handler, /ipcRenderer\.on\('groupchat-history-updated'[^]*refreshGroupHistory\(payload\.meetingId, payload\.sid\)/);
  assert.match(handler, /for\(const card of patched\)_enhanceGroupCardContent\(card\)/);
  assert.doesNotMatch(handler, /_enhanceGroupCardContent\(panel\)/);
  const r = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
  assert.match(r, /onNetworkPending: \(\) => _rememberNetworkPendingWrap\(rootEl, opts\)/);
  assert.match(r, /if \(!el\.isConnected\) _networkPendingWraps\.delete\(el\)/);
});

test('普通单词碰巧和文件夹同名时不变成链接', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  try {
    assert.equal(collectPathCandidates('用 python 跑一下 artifacts 和 docs 都在', cwd, {}).length, 0);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('同一段长文字第二次识别直接复用结果，不再查盘', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  try {
    const text = '说明见 README.md 和 docs/plan.md 。' + '这是一段很长的普通说明文字。'.repeat(30);
    const first = collectPathCandidates(text, cwd, {});
    const { result, calls } = countDiskCalls(() => collectPathCandidates(text, cwd, {}));
    assert.deepEqual(result, first);
    assert.equal(calls, 0);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('中间带 .. 的相对路径按真实位置判断，不错链到上级', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  try {
    fs.mkdirSync(path.join(cwd, 'out-1', 'child-1'), { recursive: true });
    const got = collectPathCandidates('见 ghost/../out-1/child-1/ 目录', cwd, {});
    for (const c of got) assert.ok(!/ghost/.test(path.relative(cwd, c.openPath)), c.openPath);
    assert.ok(got.every(c => fs.existsSync(c.openPath)));
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('列不出目录时退回逐个实查，不当成空目录', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  const realReaddir = fs.readdirSync;
  fs.readdirSync = () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; };
  try {
    const got = collectPathCandidates('说明见 docs/plan.md 文件', cwd, {});
    assert.equal(got.length, 1);
  } finally { fs.readdirSync = realReaddir; fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('悬空符号链接不当成存在的文件', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  try {
    try { fs.symlinkSync(path.join(cwd, 'no-such-target.md'), path.join(cwd, 'link.md')); }
    catch { return; } // Windows 无符号链接权限时跳过
    assert.equal(collectPathCandidates('看 ./link.md', cwd, {}).length, 0);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('几层缓存叠加，新文件创建后最晚 10 秒出现链接', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const text = '结果在 later-1.html 。' + '这是一段很长的普通说明文字。'.repeat(30);
    collectPathCandidates('先看 README.md', cwd, {}); // 目录清单写入于 t0
    t += 9000;
    assert.equal(collectPathCandidates(text, cwd, {}).length, 0); // 第 9 秒：文件还不存在，结果入缓存
    fs.writeFileSync(path.join(cwd, 'later-1.html'), 'x');
    t += 10500; // 创建后 10.5 秒：「不存在」的判断最多保留 10 秒，结果缓存不能再叠加延长
    assert.equal(collectPathCandidates(text, cwd, {}).length, 1);
  } finally { Date.now = realNow; fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('群聊事件里内容没变的卡片不重建、不重扫', () => {
  const m = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  assert.match(m, /if\(old\.__gcSourceHtml===html\)continue;/);
  assert.match(m, /old\.__gcSourceHtml=html;/);
});

test('由目录清单推出的结论不超过清单自己的 10 秒有效期', () => {
  const { collectPathCandidates } = freshModule();
  const cwd = makeProject();
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'x');
    fs.writeFileSync(path.join(cwd, 'out-1'), 'x'); // 先是文件
    collectPathCandidates('看 README.md', cwd, {}); // 清单写入于 t0
    t += 1000;
    assert.equal(collectPathCandidates('看 report.md', cwd, {}).length, 1);
    fs.rmSync(path.join(cwd, 'report.md'));
    fs.rmSync(path.join(cwd, 'out-1')); fs.mkdirSync(path.join(cwd, 'out-1'));
    t += 9500; // 清单写入后 10.5 秒
    assert.equal(collectPathCandidates('看 report.md', cwd, {}).length, 0);
    assert.equal(collectPathCandidates('看 out-1 目录', cwd, {}).length, 1);
  } finally { Date.now = realNow; fs.rmSync(cwd, { recursive: true, force: true }); }
});
