'use strict';
// 精简 / 标准卡片后台的独立配置目录（2026-12-14 方案 A，core/codeagent-card-home.js）。
// 真文件系统（临时目录里的联接、硬链接）；只在 Windows 跑（联接与「先写临时文件再改名」的语义按 Windows 测）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const home = require('../core/codeagent-card-home');
const WIN = { skip: process.platform !== 'win32' };
const AUTO = { AI_HUB_CODEAGENT_CARD_HISTORY: 'auto' }; // 自动模式（338 起要显式打开）

function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cardhome-'));
  const real = path.join(base, 'user', '.cac'), dataDir = path.join(base, 'data');
  fs.mkdirSync(path.join(real, 'projects', 'C--work'), { recursive: true });
  fs.mkdirSync(path.join(real, 'plugins', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(real, 'plugins', 'p1', 'x.txt'), 'plugin');
  fs.writeFileSync(path.join(real, 'settings.json'), JSON.stringify({ model: 'm1', hooks: {} }));
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    // 先只摘独立目录里的链接（联接），再删临时目录，绝不顺着联接删到真实目录。
    const d = home.cardDirFor(real, dataDir);
    try { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.lstatSync(p).isSymbolicLink()) { try { fs.rmdirSync(p); } catch { fs.unlinkSync(p); } } } } catch {}
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, real, dataDir };
}
const creds = (file, exp) => fs.writeFileSync(file, JSON.stringify({ idaasOAuth: { xAuthToken: 't', xAuthExpires: exp, mtoken: 'm' } }));
const replaceFile = (file, text) => { fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file); };
const sameFile = (a, b) => home.fileId(a) && home.fileId(a) === home.fileId(b);

test('开关：2026-12-17 起不设 = 自动；=1 强制启用；=auto 自动；用户设过的 0 / off 等照旧关闭', () => {
  assert.equal(home.mode({}), 'auto');
  assert.equal(home.mode({ AI_HUB_CODEAGENT_CARD_HISTORY: '' }), 'auto');
  assert.equal(home.mode({ AI_HUB_CODEAGENT_CARD_HISTORY: ' ' }), 'auto');
  assert.equal(home.mode({ AI_HUB_CODEAGENT_CARD_HISTORY: 'off' }), 'off');
  assert.equal(home.mode({ AI_HUB_CODEAGENT_CARD_HISTORY: 'false' }), 'off');
  assert.equal(home.mode({ AI_HUB_CODEAGENT_CARD_HISTORY: 'auto' }), 'auto');
  assert.equal(home.mode({ AI_HUB_CODEAGENT_CARD_HISTORY: '1' }), 'on');
  assert.equal(home.mode({ AI_HUB_CODEAGENT_CARD_HISTORY: '0' }), 'off');
});

test('自动模式：没观察到续期不启用；观察到「原地改写」续期才启用，「整个替换」不启用', WIN, t => {
  const { real, dataDir } = sandbox(t);
  const file = path.join(real, '.credentials.json');
  creds(file, 1000);
  const prep = () => home.prepareCardConfigDir({ configDir: real, dataDir, env: AUTO, platform: 'win32' });
  assert.equal(prep().dir, '', '第一次只记下当前状态');
  // 原地改写（同一个文件，到期时间往后推）
  fs.writeFileSync(file, JSON.stringify({ idaasOAuth: { xAuthToken: 't2', xAuthExpires: 2000, mtoken: 'm' } }));
  const on = prep();
  assert.equal(on.dir, home.cardDirFor(real, dataDir), '观察到原地改写续期后启用');
  // 整个替换（新文件改名覆盖）
  replaceFile(file, JSON.stringify({ idaasOAuth: { xAuthToken: 't3', xAuthExpires: 3000, mtoken: 'm' } }));
  assert.equal(prep().dir, '', '观察到整个替换后不再启用');
  assert.equal(home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '0' }, platform: 'win32' }).dir, '', '=0 关闭');
  assert.equal(home.prepareCardConfigDir({ configDir: real, dataDir, env: {}, platform: 'linux' }).dir, '', '非 Windows 不用');
});

test('强制启用：会话记录目录是自己的空目录；其余子目录是联接、文件是硬链接；真实的会话记录不动', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  fs.writeFileSync(path.join(real, 'projects', 'C--work', 'old.jsonl'), '{}\n');
  const r = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' });
  const d = r.dir;
  assert.equal(d, home.cardDirFor(real, dataDir));
  const st = fs.lstatSync(path.join(d, 'projects'));
  assert.ok(st.isDirectory() && !st.isSymbolicLink(), 'projects 是真实目录');
  assert.deepEqual(fs.readdirSync(path.join(d, 'projects')), [], '独立目录的会话记录从空开始');
  assert.ok(fs.lstatSync(path.join(d, 'plugins')).isSymbolicLink(), 'plugins 是联接');
  assert.equal(fs.readFileSync(path.join(d, 'plugins', 'p1', 'x.txt'), 'utf8'), 'plugin');
  assert.ok(sameFile(path.join(d, 'settings.json'), path.join(real, 'settings.json')), 'settings.json 是同一个文件');
  assert.ok(sameFile(path.join(d, '.credentials.json'), path.join(real, '.credentials.json')), '登录文件是同一个文件');
  assert.ok(fs.existsSync(path.join(real, 'projects', 'C--work', 'old.jsonl')), '真实会话记录原样');
});

test('再次准备：真实设置被「写临时文件再改名」替换后重新链回；真实目录新增/删除的项跟着补链/摘链；D 里 CodeAgent 自己建的文件留着', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const env = { AI_HUB_CODEAGENT_CARD_HISTORY: '1' };
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' }).dir;
  fs.writeFileSync(path.join(d, 'card-only.json'), '{}'); // CodeAgent 只在 D 里建的
  replaceFile(path.join(real, 'settings.json'), JSON.stringify({ model: 'm2' }));
  assert.ok(!sameFile(path.join(d, 'settings.json'), path.join(real, 'settings.json')), '替换后两边分叉');
  fs.mkdirSync(path.join(real, 'skills'));
  fs.rmSync(path.join(real, 'plugins'), { recursive: true });
  const again = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' });
  assert.equal(again.dir, d);
  fs.rmSync(path.join(real, '.credentials.json')); // 原生里退出登录
  const out = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' });
  assert.equal(out.dir, '', '真实目录没有登录文件：不用独立目录（复核 P1-2）');
  assert.ok(sameFile(path.join(d, 'settings.json'), path.join(real, 'settings.json')), '重新链回');
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'settings.json'), 'utf8')).model, 'm2');
  assert.ok(fs.lstatSync(path.join(d, 'skills')).isSymbolicLink(), '新增子目录补上联接');
  assert.ok(!fs.existsSync(path.join(d, 'plugins')), '真实目录删掉的子目录，联接也摘掉');
  assert.ok(!fs.existsSync(path.join(d, '.credentials.json')), '真实登录文件删了（退出登录），D 里的名字也删');
  assert.ok(fs.existsSync(path.join(d, 'card-only.json')), 'D 里 CodeAgent 自己建的文件留着');
});

test('登录文件分叉：卡片这边更新就不覆盖、本次不用独立目录并停用自动；真实的更新就重新链回', WIN, t => {
  const { real, dataDir } = sandbox(t);
  const realCreds = path.join(real, '.credentials.json');
  creds(realCreds, 1000);
  const env = { AI_HUB_CODEAGENT_CARD_HISTORY: '1' };
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' }).dir;
  const cardCreds = path.join(d, '.credentials.json');
  // 卡片后台「整个替换」写了更新的令牌
  replaceFile(cardCreds, JSON.stringify({ idaasOAuth: { xAuthToken: 'card', xAuthExpires: 5000, mtoken: 'm' } }));
  const r = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' });
  assert.equal(r.dir, '', '本次不用独立目录');
  assert.match(r.issue, /分叉/);
  assert.equal(JSON.parse(fs.readFileSync(cardCreds, 'utf8')).idaasOAuth.xAuthToken, 'card', '卡片这边的新令牌不丢');
  assert.equal(JSON.parse(fs.readFileSync(realCreds, 'utf8')).idaasOAuth.xAuthExpires, 1000, '真实登录文件不动');
  const watch = JSON.parse(fs.readFileSync(home.watchFileFor(real, dataDir), 'utf8'));
  assert.equal(watch.verdict, 'replaced', '记下整个替换，自动模式不再启用');
  // 真实那份更新了（原生续期）：重新链回
  replaceFile(realCreds, JSON.stringify({ idaasOAuth: { xAuthToken: 'native', xAuthExpires: 9000, mtoken: 'm' } }));
  const again = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' });
  assert.equal(again.dir, d);
  assert.ok(sameFile(cardCreds, realCreds));
});

test('恢复会话：独立目录里没有就从真实目录复制一份（原处不动）；归档了的挪回来', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' }).dir;
  const sid = '0a1b2c3d-1111-2222-3333-444455556666';
  const cwd = 'C:\\work';
  fs.writeFileSync(path.join(real, 'projects', 'C--work', sid + '.jsonl'), '{"a":1}\n');
  fs.mkdirSync(path.join(real, 'projects', 'C--work', sid, 'tool-results'), { recursive: true });
  fs.writeFileSync(path.join(real, 'projects', 'C--work', sid, 'tool-results', 'r.txt'), 'x');
  assert.equal(home.ensureResumable({ configDir: real, runDir: d, cwd, sessionId: sid, dataDir }), 'copied');
  assert.equal(fs.readFileSync(path.join(d, 'projects', 'C--work', sid + '.jsonl'), 'utf8'), '{"a":1}\n');
  assert.ok(fs.existsSync(path.join(d, 'projects', 'C--work', sid, 'tool-results', 'r.txt')), '同名子目录一起复制');
  assert.ok(fs.existsSync(path.join(real, 'projects', 'C--work', sid + '.jsonl')), '真实目录里的原样留着');
  assert.equal(home.ensureResumable({ configDir: real, runDir: d, cwd, sessionId: sid, dataDir }), 'present');
  // 归档后恢复
  const old = Date.now() - 20 * 86400_000;
  fs.utimesSync(path.join(d, 'projects', 'C--work', sid + '.jsonl'), old / 1000, old / 1000);
  fs.utimesSync(path.join(d, 'projects', 'C--work', sid), old / 1000, old / 1000);
  fs.rmSync(path.join(home.rootOf(dataDir), home.tagOf(real) + '.pruned'), { force: true }); // 准备时已做过一次（当时没有旧会话）
  assert.equal(home.pruneCardHistory({ configDir: real, dataDir }), 1, '14 天没动的挪去归档');
  assert.ok(!fs.existsSync(path.join(d, 'projects', 'C--work', sid + '.jsonl')));
  assert.equal(home.pruneCardHistory({ configDir: real, dataDir }), 0, '一天内不重复做');
  assert.equal(home.ensureResumable({ configDir: real, runDir: d, cwd, sessionId: sid, dataDir }), 'restored');
  assert.ok(fs.existsSync(path.join(d, 'projects', 'C--work', sid, 'tool-results', 'r.txt')));
});

test('找会话记录：账号目录找不到就去它的独立目录找，反过来也行（读记录的各处不用改）', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const old = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old; });
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' }).dir;
  const { locateCodeAgentTranscript } = require('../core/codeagent-serve-client');
  fs.mkdirSync(path.join(d, 'projects', 'C--work'), { recursive: true });
  fs.writeFileSync(path.join(d, 'projects', 'C--work', 'card0001-aaaa.jsonl'), '{}\n');
  fs.writeFileSync(path.join(real, 'projects', 'C--work', 'native01-bbbb.jsonl'), '{}\n');
  assert.equal(locateCodeAgentTranscript(real, 'C:\\work', 'card0001-aaaa'), path.join(d, 'projects', 'C--work', 'card0001-aaaa.jsonl'));
  assert.equal(locateCodeAgentTranscript(d, 'C:\\work', 'native01-bbbb'), path.join(real, 'projects', 'C--work', 'native01-bbbb.jsonl'));
  assert.equal(locateCodeAgentTranscript(real, 'C:\\work', 'nothere-0000'), null);
});

function fakeServe({ port, token }) {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }
    res.writeHead(req.url.startsWith('/api/v1/global/health') ? 200 : 404, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  server.listen(port, '127.0.0.1');
  const proc = new EventEmitter(); proc.pid = 0;
  proc.stop = () => { server.close(); proc.emit('exit', 0); };
  return proc;
}

test('卡片共享后台：启用时 --config-dir 与 CODEAGENT3_CONFIG_DIR 都换成独立目录；关闭时照旧用账号目录', WIN, async t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const hostMod = require('../core/codeagent-serve-host');
  const serves = [];
  const spawnImpl = opts => { const p = fakeServe(opts); serves.push({ p, opts }); return p; };
  const oldFlag = process.env.AI_HUB_CODEAGENT_CARD_HISTORY;
  t.after(() => { for (const s of serves) s.p.stop(); hostMod.shutdownHosts(); if (oldFlag === undefined) delete process.env.AI_HUB_CODEAGENT_CARD_HISTORY; else process.env.AI_HUB_CODEAGENT_CARD_HISTORY = oldFlag; });
  const base = { command: 'codeagent', configDir: real, configDirEnv: 'CODEAGENT3_CONFIG_DIR', cwd: real, env: { ...process.env }, spawnImpl, jobQos: null, readyTimeoutMs: 5000 };
  process.env.AI_HUB_CODEAGENT_CARD_HISTORY = '1';
  const on = new hostMod.ServeHost({ ...base, key: 'k-on', cardHome: true, dataDir });
  await on.ensure();
  const d = home.cardDirFor(real, dataDir);
  assert.equal(serves[0].opts.configDir, d);
  assert.equal(serves[0].opts.env.CODEAGENT3_CONFIG_DIR, d);
  assert.equal(on.runConfigDir, d);
  await on.stop('test');
  process.env.AI_HUB_CODEAGENT_CARD_HISTORY = '0';
  const off = new hostMod.ServeHost({ ...base, key: 'k-off', cardHome: true, dataDir });
  await off.ensure();
  assert.equal(serves[1].opts.configDir, real);
  assert.equal(serves[1].opts.env.CODEAGENT3_CONFIG_DIR, real);
  await off.stop('test');
  process.env.AI_HUB_CODEAGENT_CARD_HISTORY = '1';
  const plain = new hostMod.ServeHost({ ...base, key: 'k-plain' });
  await plain.ensure();
  assert.equal(serves[2].opts.configDir, real, '没标 cardHome 的后台（成员、分身、通道等）不受影响');
  await plain.stop('test');
});

test('重新登录（登录文件被整个替换，到期时间更早也算）：不再自动启用（复核 P1-3）', WIN, t => {
  const { real, dataDir } = sandbox(t);
  const file = path.join(real, '.credentials.json');
  creds(file, 1000);
  const prep = () => home.prepareCardConfigDir({ configDir: real, dataDir, env: AUTO, platform: 'win32' });
  prep();
  fs.writeFileSync(file, JSON.stringify({ idaasOAuth: { xAuthToken: 't2', xAuthExpires: 2000, mtoken: 'm' } })); // 原地续期
  assert.ok(prep().dir, '原地续期后启用');
  replaceFile(file, JSON.stringify({ idaasOAuth: { xAuthToken: 'other', xAuthExpires: 500, mtoken: 'm2' } })); // 换号重新登录，到期更早
  const r = prep();
  assert.equal(r.dir, '', '文件号变了就不启用');
  assert.match(r.issue, /整个替换/);
});

test('同一会话两处都有：较短的是较长的开头就把全的一份放到后台所在处；各自续写过就都留着（复核 P1-1）', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' }).dir;
  const sid = '11111111-2222-3333-4444-555555555555', cwd = 'C:\\work';
  const realFile = path.join(real, 'projects', 'C--work', sid + '.jsonl');
  const cardFile = path.join(d, 'projects', 'C--work', sid + '.jsonl');
  fs.writeFileSync(realFile, 'a\nb\n');
  assert.equal(home.ensureResumable({ configDir: real, runDir: d, cwd, sessionId: sid, dataDir }), 'copied');
  fs.appendFileSync(cardFile, 'c\nd\n'); // 卡片在独立目录里接着聊
  // 独立目录关掉、后台改回真实目录：把独立目录里更全的那份带回来，不恢复到旧进度
  assert.equal(home.ensureResumable({ configDir: real, runDir: real, cwd, sessionId: sid, dataDir }), 'copied');
  assert.equal(fs.readFileSync(realFile, 'utf8'), 'a\nb\nc\nd\n');
  const { locateCodeAgentTranscript } = require('../core/codeagent-serve-client');
  fs.appendFileSync(cardFile, 'e\n');
  const old = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old; });
  assert.equal(locateCodeAgentTranscript(real, cwd, sid), cardFile, '读记录取最全的一份');
  // 两边各自续写：都留着，用后台所在处的
  fs.appendFileSync(realFile, 'X\n');
  assert.equal(home.ensureResumable({ configDir: real, runDir: real, cwd, sessionId: sid, dataDir }), 'diverged');
  assert.equal(fs.readFileSync(realFile, 'utf8'), 'a\nb\nc\nd\nX\n', '后台所在处那份不被覆盖');
  assert.equal(fs.readFileSync(cardFile, 'utf8'), 'a\nb\nc\nd\ne\n', '另一份也留着');
});

test('归档的会话在独立目录关掉后也能恢复：先挪回独立目录再复制到后台所在处（复核 P1-5）', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' }).dir;
  const sid = '22222222-3333-4444-5555-666666666666', cwd = 'C:\\work';
  fs.mkdirSync(path.join(d, 'projects', 'C--work', sid), { recursive: true });
  fs.writeFileSync(path.join(d, 'projects', 'C--work', sid + '.jsonl'), 'x\n');
  const old = (Date.now() - 20 * 86400_000) / 1000;
  fs.utimesSync(path.join(d, 'projects', 'C--work', sid + '.jsonl'), old, old);
  fs.utimesSync(path.join(d, 'projects', 'C--work', sid), old, old);
  fs.rmSync(path.join(home.rootOf(dataDir), home.tagOf(real) + '.pruned'), { force: true });
  assert.equal(home.pruneCardHistory({ configDir: real, dataDir }), 1);
  assert.equal(home.ensureResumable({ configDir: real, runDir: real, cwd, sessionId: sid, dataDir }), 'restored');
  assert.equal(fs.readFileSync(path.join(real, 'projects', 'C--work', sid + '.jsonl'), 'utf8'), 'x\n', '复制到真实目录');
  assert.ok(fs.existsSync(path.join(d, 'projects', 'C--work', sid + '.jsonl')), '挪回独立目录');
});

test('归档只挪 Hub 会话记录里不再引用的；独立目录的会话记录目录被换成联接就不用、不归档（复核 P1-6、P1-7）', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const env = { AI_HUB_CODEAGENT_CARD_HISTORY: '1' };
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' }).dir;
  const kept = '33333333-4444-5555-6666-777777777777', gone = '44444444-5555-6666-7777-888888888888';
  const old = (Date.now() - 20 * 86400_000) / 1000;
  for (const sid of [kept, gone]) {
    const f = path.join(d, 'projects', 'C--work', sid + '.jsonl');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '{}\n');
    fs.utimesSync(f, old, old);
  }
  fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'sessions', 'hub1.json'), JSON.stringify({ ccSessionId: kept }));
  fs.rmSync(path.join(home.rootOf(dataDir), home.tagOf(real) + '.pruned'), { force: true });
  assert.equal(home.pruneCardHistory({ configDir: real, dataDir }), 1);
  assert.ok(fs.existsSync(path.join(d, 'projects', 'C--work', kept + '.jsonl')), '还被 Hub 会话引用的不挪');
  assert.ok(!fs.existsSync(path.join(d, 'projects', 'C--work', gone + '.jsonl')), '不再引用的挪去归档');
  // 会话记录目录被换成指向真实目录的联接：不用独立目录、不归档，真实记录不动
  fs.rmSync(path.join(d, 'projects'), { recursive: true, force: true });
  fs.symlinkSync(path.join(real, 'projects'), path.join(d, 'projects'), 'junction');
  const nativeSid = '55555555-6666-7777-8888-999999999999';
  const nf = path.join(real, 'projects', 'C--work', nativeSid + '.jsonl');
  fs.writeFileSync(nf, '{}\n');
  fs.utimesSync(nf, old, old);
  const r = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' });
  assert.equal(r.dir, '');
  fs.rmSync(path.join(home.rootOf(dataDir), home.tagOf(real) + '.pruned'), { force: true });
  assert.equal(home.pruneCardHistory({ configDir: real, dataDir }), 0);
  assert.ok(fs.existsSync(nf), '原生会话记录原样');
  fs.rmdirSync(path.join(d, 'projects')); // 只摘联接
});

test('后台停下时停掉每分钟的链接核对', () => {
  const hostMod = require('../core/codeagent-serve-host');
  const h = new hostMod.ServeHost({ command: 'codeagent', configDir: 'C:\\x\\.cac', cwd: 'C:\\x', env: {}, jobQos: null, key: 'k-sync', cardHome: true, dataDir: 'C:\\d' });
  h.runConfigDir = 'C:\\d\\runtime\\codeagent-card-config\\abc';
  const proc = {};
  h.proc = proc;
  h._startCardSync(proc);
  assert.ok(h.cardSyncTimer, '用着独立目录时开核对');
  h._stopCardSync();
  assert.equal(h.cardSyncTimer, null);
  h.runConfigDir = h.configDir;
  h._startCardSync(proc);
  assert.equal(h.cardSyncTimer, null, '没用独立目录不开');
});

test('Gemini 复核：历史分支只认账号目录（先把最全的一份放进账号目录）；续接、改回终端前也先放进账号目录', () => {
  const read = rel => fs.readFileSync(path.join(__dirname, '..', ...rel.split('/')), 'utf8');
  const fork = read('main/ipc/codeagent-prefix-fork-handlers.js');
  assert.match(fork, /const configDir = accountDir;/, '分支不把独立目录当账号目录（P0-2）');
  assert.match(fork, /ensureResumable\(\{ configDir: accountDir, runDir: accountDir,/);
  const sm = read('core/session-manager.js');
  assert.match(sm, /ensureResumable\(\{ configDir: codeagentConfig\.configDir, runDir: codeagentConfig\.configDir, cwd: spawnCwd, sessionId: nativeId,/, '续接核对前先放进账号目录（P1）');
  assert.ok(sm.indexOf('sessionId: nativeId') < sm.indexOf("configDir: codeagentConfig.configDir, cwdFellBack }) };"), '在续接核对之前');
  const sess = read('core/codeagent-serve-session.js');
  assert.match(sess, /const configDir = client\?\.host\?\.runConfigDir \|\| client\?\.host\?\.configDir;/);
  assert.match(read('main/ipc/session-handlers.js').split('function relaunchServeAsPty')[1].slice(0, 2500), /codeagentTools: old\.codeagentTools === 'none' \? 'none' : 'all'/, '改回终端兜底分支也带回外接工具选择');
});

test('Gemini 复核：真实登录文件坏了、卡片这份完好时不覆盖卡片这份，本次不用独立目录', WIN, t => {
  const { real, dataDir } = sandbox(t);
  const realCreds = path.join(real, '.credentials.json');
  creds(realCreds, 1000);
  const env = { AI_HUB_CODEAGENT_CARD_HISTORY: '1' };
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' }).dir;
  replaceFile(path.join(d, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'card', xAuthExpires: 5000, mtoken: 'm' } }));
  replaceFile(realCreds, '{ not json');
  const r = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' });
  assert.equal(r.dir, '');
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, '.credentials.json'), 'utf8')).idaasOAuth.xAuthToken, 'card', '卡片这份完好的登录不被坏文件覆盖');
});

test('Gemini 复核：存放独立目录的根被换成联接就不用独立目录', WIN, t => {
  const { base, real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const elsewhere = path.join(base, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
  fs.symlinkSync(elsewhere, home.rootOf(dataDir), 'junction');
  t.after(() => { try { fs.rmdirSync(home.rootOf(dataDir)); } catch {} });
  const r = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' });
  assert.equal(r.dir, '');
});

test('Gemini 复核：中文工作目录的记录也能按目录名直接找到；关闭开关的变量名不分大小写', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' }).dir;
  const cwd = 'C:\\工作\\项目';
  const slug = path.resolve(cwd).replace(/[^\p{L}\p{N}]/gu, '-');
  const sid = '66666666-7777-8888-9999-000000000000';
  fs.mkdirSync(path.join(real, 'projects', slug), { recursive: true });
  fs.writeFileSync(path.join(real, 'projects', slug, sid + '.jsonl'), 'z\n');
  assert.equal(home.ensureResumable({ configDir: real, runDir: d, cwd, sessionId: sid, dataDir }), 'copied');
  assert.ok(fs.existsSync(path.join(d, 'projects', slug, sid + '.jsonl')));
  const serve = require('../core/codeagent-serve');
  assert.equal('WINELOADERNOEXEC' in serve.applyFastShellEnv({ ai_hub_codeagent_fast_shell: '0' }, { platform: 'win32' }), false);
});

test('关掉自动归档（2026-12-15 产品负责人选①）：准备独立目录时不再挪走旧会话', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const env = { AI_HUB_CODEAGENT_CARD_HISTORY: '1' };
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' }).dir;
  const sid = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
  const main = path.join(d, 'projects', 'C--work', sid + '.jsonl');
  fs.mkdirSync(path.dirname(main), { recursive: true });
  fs.writeFileSync(main, 'old\n');
  const old = (Date.now() - 30 * 86400_000) / 1000;
  fs.utimesSync(main, old, old);
  fs.rmSync(path.join(home.rootOf(dataDir), home.tagOf(real) + '.pruned'), { force: true });
  assert.equal(home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' }).dir, d);
  assert.ok(fs.existsSync(main), '30 天没动、没人引用的会话也留在原处');
  assert.ok(!fs.existsSync(path.join(home.archiveDirFor(real, dataDir), 'projects', 'C--work', sid + '.jsonl')), '没有挪进归档');
});

test('Gemini 第二轮 P1-1：恢复归档时，独立目录里另一份各自续写过的记录不被覆盖', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' }).dir;
  const sid = '88888888-9999-aaaa-bbbb-cccccccccccc', cwd = 'C:\\work';
  const cardMain = path.join(d, 'projects', 'C--work', sid + '.jsonl');
  const archMain = path.join(home.archiveDirFor(real, dataDir), 'projects', 'C--work', sid + '.jsonl');
  fs.mkdirSync(path.dirname(cardMain), { recursive: true });
  fs.mkdirSync(path.dirname(archMain), { recursive: true });
  fs.writeFileSync(cardMain, 'base\nbranch-A\n');
  fs.writeFileSync(archMain, 'base\nbranch-B, a longer line\n');
  assert.equal(home.ensureResumable({ configDir: real, runDir: real, cwd, sessionId: sid, dataDir }), 'diverged');
  assert.equal(fs.readFileSync(cardMain, 'utf8'), 'base\nbranch-A\n', '独立目录那份原样留着');
  assert.equal(fs.readFileSync(archMain, 'utf8'), 'base\nbranch-B, a longer line\n', '归档那份也留着');
  assert.equal(fs.readFileSync(path.join(real, 'projects', 'C--work', sid + '.jsonl'), 'utf8'), 'base\nbranch-B, a longer line\n', '账号目录拿到最全的一份');
});

test('Gemini 第二轮 P1-1：归档时归档里已有另一份各自续写过的记录，不覆盖、不挪', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' }).dir;
  const sid = '99999999-aaaa-bbbb-cccc-dddddddddddd';
  const cardMain = path.join(d, 'projects', 'C--work', sid + '.jsonl');
  const archMain = path.join(home.archiveDirFor(real, dataDir), 'projects', 'C--work', sid + '.jsonl');
  fs.mkdirSync(path.dirname(cardMain), { recursive: true });
  fs.mkdirSync(path.dirname(archMain), { recursive: true });
  fs.writeFileSync(cardMain, 'base\nbranch-B, a longer line\n');
  fs.writeFileSync(archMain, 'base\nbranch-A\n');
  const old = (Date.now() - 20 * 86400_000) / 1000;
  fs.utimesSync(cardMain, old, old);
  fs.rmSync(path.join(home.rootOf(dataDir), home.tagOf(real) + '.pruned'), { force: true });
  assert.equal(home.pruneCardHistory({ configDir: real, dataDir }), 0);
  assert.equal(fs.readFileSync(archMain, 'utf8'), 'base\nbranch-A\n', '归档里那份没被覆盖');
  assert.equal(fs.readFileSync(cardMain, 'utf8'), 'base\nbranch-B, a longer line\n', '独立目录那份留在原处');
});

test('Gemini 第二轮 P1-3：运行中每分钟核对发现卡片这边整个替换过登录文件，就记下；之后真实目录再原地续期也不再用独立目录', WIN, t => {
  const { real, dataDir } = sandbox(t);
  const realCreds = path.join(real, '.credentials.json');
  creds(realCreds, 1000);
  assert.equal(home.prepareCardConfigDir({ configDir: real, dataDir, env: AUTO, platform: 'win32' }).dir, '', '自动模式：还没观察到续期');
  creds(realCreds, 2000); // 原地续期（同一个文件）
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env: AUTO, platform: 'win32' }).dir;
  assert.ok(d, '观察到原地续期后启用');
  replaceFile(path.join(d, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'card', xAuthExpires: 5000, mtoken: 'm' } }));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const hostMod = require('../core/codeagent-serve-host');
  const h = new hostMod.ServeHost({ command: 'codeagent', configDir: real, cwd: real, env: {}, jobQos: null, key: 'k-forked', cardHome: true, dataDir });
  h.runConfigDir = d;
  const proc = {};
  h.proc = proc;
  h._startCardSync(proc);
  t.mock.timers.tick(60_000);
  h._stopCardSync();
  assert.equal(JSON.parse(fs.readFileSync(home.watchFileFor(real, dataDir), 'utf8')).verdict, 'replaced', '当场记下');
  creds(realCreds, 9000); // 真实目录之后又原地续期
  assert.equal(home.prepareCardConfigDir({ configDir: real, dataDir, env: AUTO, platform: 'win32' }).dir, '', '不翻回来，自动模式不再用独立目录');
  assert.ok(home.prepareCardConfigDir({ configDir: real, dataDir, env: { AI_HUB_CODEAGENT_CARD_HISTORY: '1' }, platform: 'win32' }).dir, '强制启用不受影响');
});

test('Gemini 第二轮 P1-2：历史分支遇到卡片与账号目录两份各自续写过、或整理失败，直接说明原因、不从账号目录那份分支', () => {
  const fork = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'codeagent-prefix-fork-handlers.js'), 'utf8');
  assert.match(fork, /try \{ synced = cardHome\.ensureResumable\(/, '记下整理结果');
  assert.match(fork, /catch \{ syncFailed = true; \}/, '整理失败不吞掉');
  assert.ok(fork.indexOf('synced = cardHome.ensureResumable(') < fork.indexOf('peer = cardHome.peerDirOf('), '先整理、再找独立目录');
  assert.match(fork, /if \(mapped && \(syncFailed \|\| synced === 'diverged'\)\)/);
  assert.match(fork, /reason: 'source-history-diverged'/);
  assert.match(fork, /reason: 'source-history-sync-failed'/);
});

test('Codex 第二轮 P1-4：独立目录里登录、设置的同名位置是个文件夹，就算没链上、不用独立目录', WIN, t => {
  const { real, dataDir } = sandbox(t);
  creds(path.join(real, '.credentials.json'), 1000);
  const env = { AI_HUB_CODEAGENT_CARD_HISTORY: '1' };
  const d = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' }).dir;
  assert.ok(d);
  fs.unlinkSync(path.join(d, 'settings.json'));
  fs.mkdirSync(path.join(d, 'settings.json'));
  const r = home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' });
  assert.equal(r.dir, '');
  assert.match(r.issue, /关键文件链不上/);
});
