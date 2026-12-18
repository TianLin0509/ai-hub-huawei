'use strict';
// ROI ⑤ 卡片会话独立目录默认自动（2026-12-17）重档第 1 轮审查的回归：
// 卡片会话的记录只在 Hub 数据目录里的独立目录 D 时，恢复列表、全文搜索的根目录、Token 统计、休眠卡片的历史都要找得到；
// 续接前复制记录时，子目录复制失败不能连累主记录。记录用 CodeAgent 真实格式（Claude 风格 jsonl，assistant 行带 message.usage）。
// 在 v5.6.356（a9d2cd319）上：cardHistoryRoots / bestSessionCopy 不存在，Token 统计、恢复列表漏掉 D，子目录失败时主记录没复制。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WIN = { skip: process.platform !== 'win32' && '独立目录只在 Windows 启用' };
const SID = '0f6c1b9e-5a7d-4c3e-9b2a-1d2e3f4a5b6c';

function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cardauto-1217-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'), real = path.join(home, '.cac'), dataDir = path.join(base, 'data'), cwd = path.join(base, 'work');
  for (const d of [path.join(real, 'projects'), dataDir, cwd]) fs.mkdirSync(d, { recursive: true });
  return { base, home, real, dataDir, cwd };
}
const slugOf = cwd => path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
function line(role, text, extra = {}) {
  return JSON.stringify({ type: role, sessionId: SID, timestamp: new Date().toISOString(), uuid: Math.random().toString(16).slice(2),
    message: role === 'assistant'
      ? { id: 'msg_' + text.length + '_' + text.slice(0, 4), role, model: 'GLM-5.2-WX-Auto', content: [{ type: 'text', text }], usage: { input_tokens: 1200, cache_read_input_tokens: 300, cache_creation_input_tokens: 0, output_tokens: 80 } }
      : { role, content: text }, ...extra }) + '\n';
}
function writeRecord(base, cwd, lines) {
  const dir = path.join(base, slugOf(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SID + '.jsonl');
  fs.writeFileSync(file, lines.join(''));
  return file;
}

test('cardHistoryRoots：列出独立目录与归档的 projects（没建过的不列，all 时都列）；bestSessionCopy 取最全的一份', t => {
  const home = require('../core/codeagent-card-home');
  const { real, dataDir, cwd } = sandbox(t);
  assert.deepEqual(home.cardHistoryRoots(real, { dataDir }), [], '都没建过');
  assert.equal(home.cardHistoryRoots(real, { dataDir, all: true }).length, 2);
  const cardProjects = path.join(home.cardDirFor(real, dataDir), 'projects');
  fs.mkdirSync(cardProjects, { recursive: true });
  assert.deepEqual(home.cardHistoryRoots(real, { dataDir }), [cardProjects]);
  const a = [line('user', '第一问'), line('assistant', '第一答')];
  writeRecord(path.join(real, 'projects'), cwd, a);
  const longer = writeRecord(cardProjects, cwd, [...a, line('user', '卡片里接着问'), line('assistant', '卡片里接着答')]);
  const best = home.bestSessionCopy({ configDir: real, dataDir, cwd, sessionId: SID });
  assert.equal(best.file, longer);
  assert.equal(best.where, 'card');
});

test('续接前复制记录：同名子目录复制失败，主记录照样复制到账号目录（审查 P0-1）', WIN, t => {
  const home = require('../core/codeagent-card-home');
  const { real, dataDir, cwd } = sandbox(t);
  const cardProjects = path.join(home.cardDirFor(real, dataDir), 'projects');
  const file = writeRecord(cardProjects, cwd, [line('user', '只在卡片里问过'), line('assistant', '只在卡片里答过')]);
  fs.mkdirSync(path.join(path.dirname(file), SID, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(file), SID, 'subagents', 'agent-1.jsonl'), line('assistant', '子任务'));
  const fsModule = { ...fs, cpSync: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } };
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const r = home.ensureResumable({ configDir: real, runDir: real, cwd, sessionId: SID, dataDir, fsModule });
  const copied = path.join(real, 'projects', path.basename(path.dirname(file)), SID + '.jsonl');
  assert.equal(r, 'copied');
  assert.ok(fs.existsSync(copied), '主记录已复制到账号目录，终端 --resume 认得');
  assert.equal(fs.readFileSync(copied, 'utf8'), fs.readFileSync(file, 'utf8'));
});

test('Token 统计：卡片会话只记在独立目录里的用量也算进 CodeAgent 账号；两处都有的同一条回复只算一次（审查 P1-3）', WIN, async t => {
  const home = require('../core/codeagent-card-home');
  const scanner = require('../core/token-usage/scanner');
  const { home: homeDir, real, dataDir, cwd } = sandbox(t);
  const cardProjects = path.join(home.cardDirFor(real, dataDir), 'projects');
  const shared = [line('user', '账号目录里就有的一问'), line('assistant', '账号目录里就有的一答')];
  writeRecord(path.join(real, 'projects'), cwd, shared);
  writeRecord(cardProjects, cwd, [...shared, line('user', '卡片续问'), line('assistant', '卡片里新的一答，较长')]);
  const r = await scanner.scanAll({ homeDir, dataDir, codeAgentDir: real, sinceMs: Date.now() - 3600_000 });
  const text = JSON.stringify(r.days);
  // 两条不同的回复：输出 80 × 2 = 160；第一条在两处都有，只算一次。
  // r.days：{ 日期: [[提供方, 模型, 账号, 新输入, 缓存读, 缓存写, 输出], ...] }
  const outputs = Object.values(r.days).flat().filter(row => row[0] === 'codeagent' && row[2] === 'personal').reduce((s, row) => s + Number(row[6]), 0);
  assert.equal(outputs, 160, '输出 token 合计：' + text.slice(0, 400));
});

test('恢复列表与全文搜索的根目录：CodeAgent 独立目录里的记录列出来、标为 CodeAgent（审查 P1-2）', WIN, async t => {
  const { home: homeDir, real, dataDir, cwd } = sandbox(t);
  const saved = { CLAUDE_HUB_DATA_DIR: process.env.CLAUDE_HUB_DATA_DIR, AI_HUB_CODEAGENT_CONFIG_DIR: process.env.AI_HUB_CODEAGENT_CONFIG_DIR, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  process.env.CLAUDE_HUB_DATA_DIR = dataDir; process.env.AI_HUB_CODEAGENT_CONFIG_DIR = real; process.env.USERPROFILE = homeDir; process.env.HOME = homeDir;
  const cardHome = require('../core/codeagent-card-home');
  const locator = require('../core/claude-transcript-locator');
  const cardProjects = path.join(cardHome.cardDirFor(real, dataDir), 'projects');
  assert.deepEqual(locator.codeAgentProjectRoots(homeDir, { all: true }).map(p => p.toLowerCase()),
    [path.join(real, 'projects'), cardProjects, path.join(cardHome.archiveDirFor(real, dataDir), 'projects')].map(p => p.toLowerCase()), '搜索用的根目录（启动时定下）含独立目录');
  const file = writeRecord(cardProjects, cwd, [line('user', '只在卡片里聊过的独有问题'), line('assistant', '独有回答')]);
  assert.ok(locator.claudeProjectRoots(homeDir).some(p => p.toLowerCase() === cardProjects.toLowerCase()));
  const archive = require('../core/session-archive');
  const items = await archive.listRecent(20, { provider: 'codeagent', force: true });
  const hit = items.find(x => x.sessionId === SID);
  assert.ok(hit, '恢复列表里有这条卡片会话：' + JSON.stringify(items.map(x => x.path)));
  assert.equal(path.resolve(hit.path).toLowerCase(), file.toLowerCase());
});

test('独立目录里 CodeAgent 早先建的同名空目录：账号目录后来有了同名目录就改链过去；不空的原样留着（审查已知限制 1）', WIN, t => {
  const home = require('../core/codeagent-card-home');
  const { real, dataDir } = sandbox(t);
  fs.writeFileSync(path.join(real, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 't', xAuthExpires: 1000, mtoken: 'm' } }));
  const dir = home.cardDirFor(real, dataDir);
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });           // 空的
  fs.mkdirSync(path.join(dir, 'todos'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'todos', 'keep.json'), '{}');           // 不空的
  t.after(() => { for (const n of ['skills', 'todos']) { const p = path.join(dir, n); try { if (fs.lstatSync(p).isSymbolicLink()) fs.rmdirSync(p); } catch {} } });
  fs.mkdirSync(path.join(real, 'skills', 'ppt'), { recursive: true });
  fs.writeFileSync(path.join(real, 'skills', 'ppt', 'SKILL.md'), '# ppt');
  fs.mkdirSync(path.join(real, 'todos'), { recursive: true });
  home.syncCardDir({ configDir: real, dir });
  assert.ok(fs.lstatSync(path.join(dir, 'skills')).isSymbolicLink(), '空目录改成链接');
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'ppt', 'SKILL.md')), '卡片看得到账号目录里后来装的技能');
  assert.ok(!fs.lstatSync(path.join(dir, 'todos')).isSymbolicLink(), '不空的不动');
  assert.ok(fs.existsSync(path.join(dir, 'todos', 'keep.json')));
});

test('续接前主记录复制失败：判定「账号目录落后」，session-manager 据此拦住启动、不清会话号（审查第 2 轮 P0-1）', WIN, t => {
  const home = require('../core/codeagent-card-home');
  const { real, dataDir, cwd } = sandbox(t);
  const cardProjects = path.join(home.cardDirFor(real, dataDir), 'projects');
  const a = [line('user', '账号目录里的旧一问'), line('assistant', '旧一答')];
  writeRecord(path.join(real, 'projects'), cwd, a);
  writeRecord(cardProjects, cwd, [...a, line('user', '卡片续问'), line('assistant', '卡片续答')]);
  const fsModule = { ...fs, copyFileSync: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } };
  assert.throws(() => home.ensureResumable({ configDir: real, runDir: real, cwd, sessionId: SID, dataDir, fsModule }), /disk full/);
  assert.equal(home.accountCopyBehind({ configDir: real, dataDir, cwd, sessionId: SID }), true, '账号目录只有较短的旧副本');
  home.ensureResumable({ configDir: real, runDir: real, cwd, sessionId: SID, dataDir });
  assert.equal(home.accountCopyBehind({ configDir: real, dataDir, cwd, sessionId: SID }), false, '同步成功后不再拦');
  // session-manager 的续接路径用它拦住（源码核对：失败时抛 CODEAGENT_HISTORY_SYNC_FAILED，不往下清会话号）。
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /accountCopyBehind\([\s\S]{0,400}CODEAGENT_HISTORY_SYNC_FAILED/);
});

test('全文搜索：同一 CodeAgent 会话在账号目录（已绑定的旧副本）和独立目录（多续了一轮）各一份，索引用更全的那份（审查第 2 轮 P1-2）', WIN, t => {
  const home = require('../core/codeagent-card-home');
  const sources = require('../core/session-search-sources');
  const { real, dataDir, cwd } = sandbox(t);
  const cardProjects = path.join(home.cardDirFor(real, dataDir), 'projects');
  const a = [line('user', '旧一问'), line('assistant', '旧一答')];
  const oldFile = writeRecord(path.join(real, 'projects'), cwd, a);
  const newFile = writeRecord(cardProjects, cwd, [...a, line('user', '卡片续问'), line('assistant', '卡片独有的新回答')]);
  const roots = [path.join(real, 'projects'), cardProjects];
  const { descriptors } = sources.collectSourceDescriptors({ claudeRoots: roots, codeagentRoots: roots },
    { sessions: [{ hubId: 'hub-1', id: 'hub-1', kind: 'codeagent', ccSessionId: SID, cwd, transcriptPath: oldFile, title: '卡片会话' }] });
  const mine = descriptors.filter(d => d.nativeSessionId === SID);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].provider, 'codeagent');
  assert.equal(path.resolve(mine[0].filePath).toLowerCase(), newFile.toLowerCase());
});
