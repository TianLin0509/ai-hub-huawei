'use strict';
// r3 审查返工（#133、#143）：全量扫描超限即停、单技能预览限时计数；软链 pyvenv.cfg 不算虚拟环境；
// 跳过依赖目录在导入结果和完成提示里说明、预览给超限原因；引用里 Hermes 显示名不露内部名；读库出错（锁库、损坏）上抛。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const source = require('../core/skill-plaza/weclaw-source');
const { SkillPlazaService } = require('../core/skill-plaza/service');

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-plaza-r3-'));
  const home = path.join(base, 'home'), data = path.join(base, 'data');
  for (const d of ['.claude', '.agents', '.cac']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const root = path.join(source.weclawRoots(home)[0], 'big');
  const write = (rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  write('SKILL.md', '---\nname: big\ndescription: x\n---\n正文\n');
  const service = () => new SkillPlazaService({ dataDir: data, homeDir: home, findInstall: () => 'C:/fake/WeClaw Desktop.exe', locateInstall: async () => ({ file: '' }), log: () => {} });
  return { base, home, root, write, service, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('超限即停：全量扫描一超限就不再走；单技能计数到总数，限时到点也停', () => {
  const s = sandbox();
  try {
    for (let i = 0; i < source.LIMIT_FILES + 300; i++) s.write(`d/f${String(i).padStart(5, '0')}.bin`, '');
    const scan = source.listFiles(s.root);
    assert.equal(scan.tooLarge, true);
    assert.equal(scan.fileCount, source.LIMIT_FILES + 1, '全量扫描在超限那一个文件停下');
    const full = source.listFiles(s.root, { countAll: true });
    assert.equal(full.fileCount, source.LIMIT_FILES + 301, '预览/导入时数到实际总数');
    assert.equal(full.countCapped, false);
    let t = 0;
    const timed = source.listFiles(s.root, { countAll: true, budgetMs: 10, now: () => (t += 1) });
    assert.equal(timed.countCapped, true, '限时到点就停');
    assert.ok(timed.fileCount < source.LIMIT_FILES + 301);
  } finally { s.cleanup(); }
});

test('软链的 pyvenv.cfg 不算虚拟环境：venv 目录照常复制', () => {
  const s = sandbox();
  try {
    s.write('elsewhere.cfg', 'home = X:/python');
    s.write('venv/data.csv', 'a');
    const cfg = path.join(s.root, 'venv', 'pyvenv.cfg');
    let made = true;
    try { fs.symlinkSync(path.join(s.root, 'elsewhere.cfg'), cfg, 'file'); } catch { made = false; }
    if (made) assert.equal(source.shouldSkipDir(path.join(s.root, 'venv'), 'venv'), false);
    else {
      // 普通账户建不了文件软链：放一个真文件，再让 lstat 把它报成链接（stat 仍会说是文件），验证用的是 lstat。
      fs.writeFileSync(cfg, 'home = X:/python');
      const orig = fs.lstatSync;
      fs.lstatSync = (f, ...a) => (path.resolve(String(f)) === path.resolve(cfg) ? { isFile: () => false, isSymbolicLink: () => true } : orig(f, ...a));
      try { assert.equal(source.shouldSkipDir(path.join(s.root, 'venv'), 'venv'), false); } finally { fs.lstatSync = orig; }
    }
    s.write('real/.venv/pyvenv.cfg', 'home = X:/python');
    assert.equal(source.shouldSkipDir(path.join(s.root, 'real', '.venv'), '.venv'), true);
  } finally { s.cleanup(); }
});

test('跳过依赖目录：导入结果带 skippedDirs，完成提示写人话；超限预览给原因与上限', async () => {
  const s = sandbox();
  try {
    s.write('node_modules/a/index.js', '');
    s.write('scripts/run.js', '');
    const svc = s.service();
    const r = await svc.import({ id: 'weclaw:big', targets: ['claude'] });
    assert.deepEqual(r.skippedDirs, ['node_modules']);
    const { importDepsNote } = require('../renderer/skill-plaza-page');
    assert.match(importDepsNote(r.skippedDirs), /没有带上 node_modules 这类依赖目录，用之前在技能目录里按说明安装一次依赖/);
    assert.equal(importDepsNote([]), '');
    for (let i = 0; i < source.LIMIT_FILES + 5; i++) s.write(`d/f${i}.bin`, '');
    const p = await svc.preview({ id: 'weclaw:big' });
    assert.equal(p.tooLarge, true);
    assert.equal(p.limitFiles, 5000);
    assert.equal(p.limitBytes, 200 * 1024 * 1024);
    assert.match(p.overLimitMessage, /超过上限 5000 个文件或 200 MB/);
    assert.match(p.overLimitMessage, /Claude、Codex 或 CodeAgent/);
  } finally { s.cleanup(); }
});

test('Hermes 显示名不露内部名：引用文字与选择清单都写 Hermes', () => {
  const { buildReferenceText } = require('../core/session-reference');
  for (const kind of ['hermes', 'hermes-resume']) {
    const text = buildReferenceText({ title: 'x', kind, path: 'X:/t/a.md' });
    assert.match(text, /Hermes 会话「x」/);
    assert.doesNotMatch(text, /hermes/);
  }
  const { _shortKind } = require('../renderer/groupchat-fork-ui');
  assert.equal(_shortKind('hermes-resume'), 'Hermes');
  assert.equal(_shortKind('claude'), 'Claude', '已有的不变');
});

test('读库出错上抛：记录库损坏时引用读法抛错，卡片视图照旧返回 null', () => {
  const { readStoredAcpTranscript } = require('../core/acp-session');
  const crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-r3-'));
  try {
    const storeDir = path.join(dir, 'acp-history');
    fs.mkdirSync(storeDir);
    const file = path.join(storeDir, crypto.createHash('sha256').update('h1').digest('hex') + '.json.sqlite');
    fs.writeFileSync(file, 'this is not a sqlite database at all, just garbage bytes'.repeat(100));
    const args = { id: 'h1', kind: 'hermes', cwd: dir, profileId: 'hermes:default', storeDir };
    assert.equal(readStoredAcpTranscript(args), null, '默认照旧');
    assert.throws(() => readStoredAcpTranscript({ ...args, throwOnError: true }));
    assert.equal(readStoredAcpTranscript({ ...args, id: 'none', throwOnError: true }), null, '不存在仍返回 null');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('引用时读库报锁库：提示人话原因', async () => {
  const { registerSessionReferenceIpc } = require('../main/ipc/session-reference-handlers');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-r3-'));
  try {
    const handlers = {};
    registerSessionReferenceIpc({ handle: (n, fn) => { handlers[n] = fn; } }, {
      getSearchSnapshot: () => ({ sessions: [{ hubId: 'h2', kind: 'hermes-resume', cwd: dir }], meetings: [] }),
      getTranscriptDir: () => dir, getHubDataDir: () => dir, logger: { warn() {} },
      readAcpTranscript: () => { throw new Error('database is locked'); },
    });
    const r = await handlers['session-reference:resolve'](null, { sessionId: 'h2' });
    assert.equal(r.ok, false);
    assert.equal(r.message, '读取 Hermes 会话记录失败：记录库正被占用，稍等几秒再引用');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
