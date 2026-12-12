'use strict';
// Hub 小工具勾选的落盘与恢复（包2 第二版返工 #1）：走真实 session-store 落盘 → 读盘 → 恢复判定，
// 老记录（没有这一项）→ legacy；新会话 [] → 恢复后仍 []；只勾 ['w3'] → 恢复后仍 ['w3']。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tools-persist-'));
process.env.CLAUDE_HUB_DATA_DIR = root;
process.env.AI_HUB_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const store = require('../core/session-store');
const selection = require('../core/hub-tools-mcp/selection');
const { buildSessionResumeMeta } = require('../core/session-capabilities');
const { _private: { recordedHubTools } } = require('../core/session-manager');

const ID = n => `cccccccc-3333-4333-8333-00000000000${n}`;
const resumeResolve = id => selection.resolve({ recorded: recordedHubTools('codeagent', {}, id, null, store), remembered: ['mail'] });

test('真实落盘：老记录 → legacy 全挂；[] → 仍 []；[w3] → 仍 [w3]', () => {
  store.saveSessionFile(ID(1), { id: ID(1), kind: 'codeagent', cwd: root });
  store.saveSessionFile(ID(2), { id: ID(2), kind: 'codeagent', cwd: root, hubTools: [], hubToolsOnDemand: ['w3', 'onebox'] });
  store.saveSessionFile(ID(3), { id: ID(3), kind: 'claude', cwd: root, hubTools: ['w3'], hubToolsOnDemand: ['onebox'] });

  const legacy = store.loadSessionFile(ID(1));
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'hubTools'), false, '老记录不写这一项');
  assert.equal(recordedHubTools('codeagent', {}, ID(1), null, store), 'legacy');
  assert.deepEqual(resumeResolve(ID(1)), selection.KEYS.slice());

  const empty = store.loadSessionFile(ID(2));
  assert.deepEqual(empty.hubTools, []);
  assert.deepEqual(empty.hubToolsOnDemand, ['w3', 'onebox']);
  assert.deepEqual(resumeResolve(ID(2)), [], '默认 0 勾选的会话休眠恢复后仍 0 进程，不落到界面记住的勾选');

  assert.deepEqual(store.loadSessionFile(ID(3)).hubTools, ['w3']);
  assert.deepEqual(resumeResolve(ID(3)), ['w3']);
});

test('之后不带这一项的写盘沿用盘上已记的勾选；显式写新值才覆盖', () => {
  store.saveSessionFile(ID(4), { id: ID(4), kind: 'codeagent', cwd: root, hubTools: ['w3', 'mail'] });
  store.saveSessionFile(ID(4), { id: ID(4), kind: 'codeagent', cwd: root, title: '改了标题' });
  assert.deepEqual(store.loadSessionFile(ID(4)).hubTools, ['w3', 'mail']);
  store.saveSessionFile(ID(4), { id: ID(4), kind: 'codeagent', cwd: root, hubTools: [] });
  assert.deepEqual(store.loadSessionFile(ID(4)).hubTools, []);
});

test('恢复参数带回勾选：buildSessionResumeMeta 含 [] 与 [w3]，老记录不带', () => {
  assert.deepEqual(buildSessionResumeMeta(store.loadSessionFile(ID(2))).hubTools, []);
  assert.deepEqual(buildSessionResumeMeta(store.loadSessionFile(ID(3))).hubTools, ['w3']);
  assert.equal('hubTools' in buildSessionResumeMeta(store.loadSessionFile(ID(1))), false);
});

test('恢复、原地重建、回落终端、重启这四处都把 hubTools 透传给新建会话', () => {
  const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  assert.match(read('main/ipc/resume-session-handlers.js'), /Array\.isArray\(meta\.hubTools\) \? \{ hubTools: meta\.hubTools\.slice\(\) \}/);
  const handlers = read('main/ipc/session-handlers.js');
  const relaunch = handlers.slice(handlers.indexOf('function relaunchInPlace('), handlers.indexOf('function relaunchServeAsPty('));
  assert.match(relaunch, /opts\.hubTools = old\.hubTools\.slice\(\)/);
  const pty = handlers.slice(handlers.indexOf('function relaunchServeAsPty('));
  assert.match(pty.slice(0, 3000), /opts\.hubTools = old\.hubTools\.slice\(\)/);
  const restart = handlers.slice(handlers.indexOf('const createFresh = () =>'));
  assert.match(restart.slice(0, 3000), /Array\.isArray\(old\.hubTools\) \? \{ hubTools: old\.hubTools\.slice\(\) \}/);
});

// 复审#4：历史弹窗恢复 CodeAgent 旧会话只带 resumeCCSessionId、不带旧 id，也要按记录沿用勾选。
test('CodeAgent 按 ccSessionId 恢复：沿用落盘记下的勾选；老记录 → legacy；Codex 等其他种类不按 cc 找', () => {
  store.saveSessionFile(ID(5), { id: ID(5), kind: 'codeagent', cwd: root, ccSessionId: 'ca-thread-5', hubTools: ['w3'] });
  store.saveSessionFile(ID(6), { id: ID(6), kind: 'codeagent', cwd: root, ccSessionId: 'ca-thread-6' });
  assert.deepEqual(recordedHubTools('codeagent', { resumeCCSessionId: 'ca-thread-5' }, '', null, store), ['w3']);
  assert.deepEqual(recordedHubTools('codeagent-resume', { resumeCCSessionId: 'ca-thread-5' }, '', null, store), ['w3']);
  assert.equal(recordedHubTools('codeagent', { resumeCCSessionId: 'ca-thread-6' }, '', null, store), 'legacy');
  assert.equal(recordedHubTools('codeagent', { resumeCCSessionId: 'no-such' }, '', null, store), null);
  assert.equal(recordedHubTools('codex', { resumeCCSessionId: 'ca-thread-5' }, '', null, store), null);
});

// 复审#4：命令面板、快捷键以字符串 kind 调 create-session，也要注入记住的勾选。
test('create-session 传字符串 kind / 缺 opts 的对象：规整后注入记住的勾选；显式勾选照旧记住', async t => {
  selection.savePick(root, ['w3']);
  const calls = [];
  t.mock.method(require('../core/company-ai-policy'), 'assertKind', () => {});
  t.mock.method(require('../core/community-provider'), 'assertProviderAvailable', () => {});
  t.mock.method(require('../core/company-api-config'), 'assertLaunchConfigured', () => {});
  t.mock.method(require('../main/session-model-creation'), 'createSessionWithModelPolicy', ({ kind, opts }) => { calls.push({ kind, opts }); return { id: 'x' }; });
  const handlers = new Map();
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} }, {
    sendToRenderer() {}, sessionManager: { createSession() { return { id: 'x' }; } },
  });
  const create = handlers.get('create-session');
  await create(null, 'codeagent');
  await create(null, { kind: 'claude' });
  await create(null, { kind: 'codeagent', opts: { hubTools: ['mail'] } });
  await create(null, 'codeagent');
  assert.equal(calls[0].kind, 'codeagent');
  assert.deepEqual(calls[0].opts.hubToolsRemembered, ['w3']);
  assert.deepEqual(calls[1].opts.hubToolsRemembered, ['w3']);
  assert.deepEqual(calls[2].opts.hubTools, ['mail']);
  assert.deepEqual(calls[3].opts.hubToolsRemembered, ['mail'], '新建面板显式勾的记住，之后快捷键新建沿用');
});

// 复审#5：CodeAgent 卡片视图（共享 serve）不读 mcpConfigFile——勾了也不写配置文件，提示行保留全部可用的几样。
test('CodeAgent 卡片视图：勾选不写 extra-mcp、不扣命令行提示；终端视图照旧挂勾选的那几样', () => {
  const { SessionManager } = require('../core/session-manager');
  const holder = { extraMcpProvider: () => ({ mcp: [{ name: 'w3_reader', command: 'node', args: ['w3.js'] }, { name: 'onebox_doc', command: 'node', args: ['ob.js'] }] }) };
  const extra = path.join(root, 'extra-mcp');
  const card = SessionManager.prototype._withExtraMcp.call(holder, 'codeagent', { id: 'card-1', codeagentRunMode: 'serve', hubTools: ['w3'] });
  assert.equal(card.mcpConfigFile, undefined);
  assert.deepEqual(card.hubToolsOnDemand, ['w3', 'onebox']);
  assert.equal(fs.existsSync(path.join(extra, 'codeagent-card-1.json')), false);
  const none = SessionManager.prototype._withExtraMcp.call(holder, 'codeagent', { id: 'card-2', codeagentRunMode: 'serve', hubTools: [] });
  assert.deepEqual(none.hubToolsOnDemand, ['w3', 'onebox']);
  // 终端视图：勾的 w3 挂进 1 个合并进程，没勾的 OneBox 留在提示行。
  const term = SessionManager.prototype._withExtraMcp.call(holder, 'codeagent', { id: 'term-1', codeagentRunMode: 'pty', hubTools: ['w3'] });
  assert.deepEqual(term.hubToolsOnDemand, ['onebox']);
  assert.ok(fs.existsSync(term.mcpConfigFile));
  assert.ok(JSON.parse(fs.readFileSync(term.mcpConfigFile, 'utf8')).mcpServers.hub_tools, '终端视图勾了 w3 挂 1 个合并进程');
});

test('启动中心：CodeAgent 选卡片视图时 MCP 弹层给一行说明（勾选只在终端视图挂载）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8');
  const paint = src.slice(src.indexOf('function paintMcp()'), src.indexOf('function paintMcp()') + 2500);
  assert.match(paint, /snap\?\.kind === 'codeagent' && \(snap\.runMode === 'serve' \|\| snap\.runMode === 'remote'\)/);
  assert.match(paint, /mcpCardNote\.hidden = !cardView/);
  assert.match(src, /mcpCardNote\.textContent = '卡片视图用 hub 命令行按需调用，勾选只在终端视图挂载。'/);
});
