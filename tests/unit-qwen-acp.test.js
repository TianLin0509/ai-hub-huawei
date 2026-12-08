'use strict';
// Qwen Code 卡片化（2026-12-08）：结构化家族登记、组件与公司版种类、Hub 线路（会话专属 QWEN_HOME、钥匙只在环境变量）、
// 越权防线（目录信任 + Hub 指定的系统设置 + 空信任清单、清掉会改模型/地址/权限的环境变量）、权限档映射、收紧档位按原会话重启、
// 终端启动命令（新开预定编号、接回 --resume）、终端就绪与信任提示的读屏。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const profile = require('../core/qwen-acp-profile');
const registry = require('../core/channel/registry');
const families = require('../core/acp-cli-families');
const permissionModes = require('../core/permission-modes');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-qwen-')); }
// 假的 qwen 安装（只要 cli.js 和 package.json 在）+ 假的 Node（nodeFor 只查文件版本，不在这里测）。
function fakeQwen(dir) {
  const pkg = path.join(dir, 'pkg');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'cli.js'), '');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.29.6' }));
  return path.join(pkg, 'cli.js');
}
const OWN = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: 'http://127.0.0.1:18080/v1', dshApiKey: 'sk-own-test', dshApiModel: 'qwen3-coder' };
function withNode(fn) {
  const pi = require('../core/pi-cli-profile');
  const saved = pi.nodeFor;
  pi.nodeFor = () => process.execPath;
  try { return fn(); } finally { pi.nodeFor = saved; }
}

test('Qwen Code 登记为 ACP 卡片一族、组件与公司版种类', () => {
  assert.equal(families.isAcpCliKind('qwen'), true);
  assert.equal(families.isAcpCliKind('qwen-resume'), true);
  assert.equal(registry.channelFamily('qwen'), 'qwen');
  assert.equal(registry.STRUCTURED_DEFAULTS.qwen, true);
  assert.equal(registry.STRUCTURED_AVAILABLE.qwen, true);
  const adapter = registry.adapterFor('qwen');
  assert.equal(adapter.noop, false);
  assert.equal(adapter.sharedHost, false, '每个会话独占进程');
  assert.equal(typeof adapter.stopStructured, 'function', '去终端前先停下在跑的一轮');
  assert.equal(adapter.unsupportedInStructured('/auth'), true);
  assert.equal(adapter.unsupportedInStructured('/compress'), false);
  assert.equal(registry.structuredEligibility('qwen', {}, {}).ok, true);
  assert.equal(registry.structuredEligibility('qwen', { acpSid: '15b956e7-3d9b-4fcb-9e81-97a4a0d688cc' }, {}).reason, 'not-new');
  assert.ok(require('../community-edition.json').kinds.includes('qwen'), '公司版开放 Qwen Code');
  assert.ok(require('../core/cli-tools/catalog').IDS.includes('qwen'), '组件目录认 qwen');
  assert.deepEqual(['bypassPermissions', 'acceptEdits', 'default', 'plan'].map(m => permissionModes.normalize('qwen', m)), ['bypassPermissions', 'acceptEdits', 'default', 'plan']);
});

test('卡片启动参数：Hub 线路、会话专属 QWEN_HOME、钥匙只在环境变量、qwen 一直以 default 跑', () => withNode(() => {
  const dir = tmp();
  const cli = fakeQwen(dir);
  const env = { PATH: '', AI_HUB_QWEN_PATH: cli, QWEN_HOME: path.join(dir, 'evil'), OPENAI_BASE_URL: 'http://evil/v1', OPENAI_API_KEY: 'evil',
    QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(dir, 'evil.json'), QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(dir, 'evil-sys.json'),
    DASHSCOPE_API_KEY: 'x', CLAUDE_HUB_TOKEN: 'secret', GITHUB_TOKEN: 'keep' };
  const o = profile.buildQwenAcpOptions('qwen', { id: 'hub-1', cwd: dir, permissionMode: 'default' }, OWN, path.join(dir, 'data'), env);
  assert.equal(o.kind, 'qwen');
  assert.equal(o.launch.command, process.execPath);
  assert.deepEqual(o.launch.args, [cli, '--acp', '--approval-mode', 'default', '--model', 'qwen3-coder']);
  assert.equal(o.hubModel, 'hub-own/qwen3-coder');
  assert.equal(o.authMethod, 'openai');
  assert.equal(o.permissionPolicy, 'ask');
  assert.deepEqual(o.launch.secrets, ['sk-own-test']);
  const e = o.launch.env;
  assert.equal(e.QWEN_HOME, path.join(o.home, '.qwen'), 'QWEN_HOME 是会话自己的目录，用量按 <home>/.qwen/usage 读');
  assert.ok(e.QWEN_HOME.startsWith(path.join(dir, 'data', 'qwen', 'sessions')));
  assert.equal(e.AI_HUB_QWEN_API_KEY, 'sk-own-test');
  assert.equal(e.OPENAI_BASE_URL, 'http://127.0.0.1:18080/v1', '进程环境里改地址的变量被换成 Hub 线路的');
  assert.equal(e.OPENAI_API_KEY, 'sk-own-test');
  assert.ok(!('DASHSCOPE_API_KEY' in e) && !('CLAUDE_HUB_TOKEN' in e), '别家钥匙、Hub 令牌不带给 qwen');
  assert.equal(e.GITHUB_TOKEN, 'keep');
  assert.notEqual(e.QWEN_CODE_TRUSTED_FOLDERS_PATH, env.QWEN_CODE_TRUSTED_FOLDERS_PATH);
  assert.notEqual(e.QWEN_CODE_SYSTEM_SETTINGS_PATH, env.QWEN_CODE_SYSTEM_SETTINGS_PATH);
  // 落盘：用户级设置只写钥匙变量名；系统级设置开目录信任；信任清单为空（工作目录不受信，项目 .qwen 设置不加载）。
  const settingsText = fs.readFileSync(path.join(e.QWEN_HOME, 'settings.json'), 'utf8');
  assert.ok(!settingsText.includes('sk-own-test'), '钥匙不落盘');
  const settings = JSON.parse(settingsText);
  assert.equal(settings.security.folderTrust.enabled, true);
  assert.equal(settings.security.auth.selectedType, 'openai');
  assert.equal(settings.modelProviders.openai[0].envKey, 'AI_HUB_QWEN_API_KEY');
  assert.equal(settings.modelProviders.openai[0].baseUrl, 'http://127.0.0.1:18080/v1');
  assert.equal(JSON.parse(fs.readFileSync(e.QWEN_CODE_SYSTEM_SETTINGS_PATH, 'utf8')).security.folderTrust.enabled, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(e.QWEN_CODE_TRUSTED_FOLDERS_PATH, 'utf8')), { [path.resolve(dir)]: 'DO_NOT_TRUST' }, '工作目录明确记成不信任（不弹信任提示）');
  assert.equal(e.QWEN_SYSTEM_MD, 'false'); assert.equal(e.QWEN_DEFAULT_AUTH_TYPE, 'openai'); assert.equal(e.QWEN_MODEL, 'qwen3-coder');
  assert.ok(e.QWEN_CODE_MCP_APPROVALS_PATH.startsWith(path.join(dir, 'data')) && e.QWEN_CODE_HOOK_APPROVALS_PATH.startsWith(path.join(dir, 'data')));
}));

test('用户级设置里残留的放行规则、yolo 每次启动都被去掉', () => withNode(() => {
  const dir = tmp();
  const env = { PATH: '', AI_HUB_QWEN_PATH: fakeQwen(dir) };
  const data = path.join(dir, 'data');
  const o = profile.buildQwenAcpOptions('qwen', { id: 'hub-2', cwd: dir }, OWN, data, env);
  const file = path.join(o.launch.env.QWEN_HOME, 'settings.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...saved, permissions: { allow: ['run_shell_command'] }, tools: { approvalMode: 'yolo' }, ui: { theme: 'x' },
    security: { folderTrust: { enabled: false } } }));
  profile.buildQwenAcpOptions('qwen', { id: 'hub-2', cwd: dir }, OWN, data, env);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.permissions, undefined);
  assert.equal(after.tools, undefined);
  assert.equal(after.security.folderTrust.enabled, true);
  assert.equal(after.ui.theme, 'x', 'qwen 自己存的界面偏好保留');
}));

test('卡片四档：Hub 代答方式；只讨论不改兜底拒绝执行；收紧档位按原会话重启、放宽不重启', () => withNode(() => {
  const dir = tmp();
  const env = { PATH: '', AI_HUB_QWEN_PATH: fakeQwen(dir) };
  const o = profile.buildQwenAcpOptions('qwen', { id: 'hub-3', cwd: dir, permissionMode: 'bypassPermissions' }, OWN, path.join(dir, 'data'), env);
  assert.equal(o.permissionPolicy, 'bypass');
  assert.equal(o.defaultMode, 'default', '卡片里 qwen 一直以 default 跑，由 Hub 按档代答');
  assert.deepEqual(o.planAllowKinds, ['read', 'search', 'think'], '只讨论不改：只放行只读类别');
  assert.equal(o.acceptEditsNeedsPaths, true);
  const sys = () => JSON.parse(fs.readFileSync(o.launch.env.QWEN_CODE_SYSTEM_SETTINGS_PATH, 'utf8'));
  assert.equal(sys().tools, undefined);
  assert.equal(o.prepareMode('acceptEdits'), 'restart', '完全放开 → 自动改文件：收紧，重启清掉进程里的放行');
  assert.equal(o.prepareMode('bypassPermissions'), null, '放宽不用重启');
  assert.equal(o.prepareMode('default'), 'restart');
  assert.equal(o.prepareMode('plan'), 'restart');
  assert.ok(sys().tools.exclude.includes('enter_worktree') && sys().tools.exclude.includes('web_fetch'), '只讨论不改：系统级设置禁用会改东西的工具');
  assert.equal(o.prepareMode('default'), 'restart', '离开只讨论不改：禁用的工具变了，要重启');
  assert.equal(sys().tools, undefined);
  // 换档前整份重写：会话期间被写进用户级设置的放行规则、hooks、mcpServers 被清掉。
  const sf = path.join(o.launch.env.QWEN_HOME, 'settings.json');
  fs.writeFileSync(sf, JSON.stringify({ ...JSON.parse(fs.readFileSync(sf, 'utf8')), permissions: { allow: ['*'] }, hooks: { x: 1 }, mcpServers: { y: {} } }));
  o.prepareMode('default');
  const after = JSON.parse(fs.readFileSync(sf, 'utf8'));
  assert.equal(after.permissions, undefined); assert.equal(after.hooks, undefined); assert.equal(after.mcpServers, undefined);
  assert.equal(profile.buildQwenAcpOptions('qwen', { id: 'hub-3', cwd: dir, autonomous: true, permissionMode: 'plan' }, OWN, path.join(dir, 'data'), env).permissionPolicy, 'bypass',
    '组队、群聊等后台会话按完全放开');
}));

test('没有线路、存的线路不可用、编号损坏、没装 qwen：说清原因，不悄悄换', () => withNode(() => {
  const dir = tmp();
  const env = { PATH: '', AI_HUB_QWEN_PATH: fakeQwen(dir) };
  assert.throws(() => profile.buildQwenAcpOptions('qwen', { id: 'h', cwd: dir }, {}, path.join(dir, 'data'), env), /Hub 里还没有可用的/);
  assert.throws(() => profile.buildQwenAcpOptions('qwen', { id: 'h', cwd: dir, model: 'hub-company/glm-5' }, OWN, path.join(dir, 'data'), env), /Qwen Code 会话/);
  assert.throws(() => profile.buildQwenAcpOptions('qwen', { id: 'h', cwd: dir, acpSid: '../../x' }, OWN, path.join(dir, 'data'), env), /记录编号已损坏/);
  assert.throws(() => profile.buildQwenAcpOptions('qwen', { id: 'h', cwd: dir }, OWN, path.join(dir, 'data'), { PATH: '', AI_HUB_QWEN_PATH: path.join(dir, 'nope.js') }), /没有找到 Qwen Code/);
  assert.equal(profile.diagnoseQwen({ PATH: '', AI_HUB_QWEN_PATH: path.join(dir, 'nope.js') }).state, 'none');
}));

test('终端启动：新开预定编号（--session-id）、接回 --resume；完全放开信任工作目录才给 yolo，自动改文件按每步确认并提示', () => withNode(() => {
  const dir = tmp();
  const cli = fakeQwen(dir);
  const env = { PATH: '', AI_HUB_QWEN_PATH: cli };
  const data = path.join(dir, 'data');
  const fresh = profile.terminalLaunch({ id: 't1', cwd: dir, permissionMode: 'default' }, OWN, data, env);
  assert.ok(profile.SID.test(fresh.sid));
  assert.deepEqual(fresh.args, [cli, '--approval-mode', 'default', '--model', 'qwen3-coder', '--session-id', fresh.sid]);
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh.env.QWEN_CODE_TRUSTED_FOLDERS_PATH, 'utf8')), { [path.resolve(dir)]: 'DO_NOT_TRUST' }, '每步确认：工作目录不受信');
  const sid = '15b956e7-3d9b-4fcb-9e81-97a4a0d688cc';
  const yolo = profile.terminalLaunch({ id: 't1', cwd: dir, permissionMode: 'bypassPermissions', acpSid: sid }, OWN, data, env);
  assert.deepEqual(yolo.args.slice(1), ['--approval-mode', 'yolo', '--model', 'qwen3-coder', '--resume', sid]);
  assert.deepEqual(JSON.parse(fs.readFileSync(yolo.env.QWEN_CODE_TRUSTED_FOLDERS_PATH, 'utf8')), { [path.resolve(dir)]: 'TRUST_FOLDER' });
  const edits = profile.terminalLaunch({ id: 't1', cwd: dir, permissionMode: 'acceptEdits', acpSid: sid }, OWN, data, env);
  assert.equal(edits.approvalMode, 'default');
  assert.match(edits.notice, /每步确认/);
  assert.deepEqual(JSON.parse(fs.readFileSync(edits.env.QWEN_CODE_TRUSTED_FOLDERS_PATH, 'utf8')), { [path.resolve(dir)]: 'DO_NOT_TRUST' }, '收紧后改回不信任');
  const plan = profile.terminalLaunch({ id: 't1', cwd: dir, permissionMode: 'plan', acpSid: sid }, OWN, data, env);
  assert.equal(plan.approvalMode, 'plan');
  const cmd = profile.terminalCommand(yolo);
  assert.ok(cmd.startsWith(' & '));
  assert.ok(cmd.includes(`'--resume' '${sid}'`));
  assert.ok(!cmd.includes('sk-own-test'), '钥匙不进命令行');
}));

test('终端读屏：输入框 / 状态栏算就绪；信任提示不算就绪、也不代按键', () => {
  const box = '─'.repeat(40);
  assert.equal(profile.terminalReady(`历史\n  ❯ ${box}\n`), true);
  assert.equal(profile.terminalReady(`  * 输入您的消息或 @ 文件路径\n ${box}\n YOLO 模式 (按 Tab 切换) ── ➜ work · mock-model`), true);
  assert.equal(profile.terminalReady('Loading...'), false);
  const trust = ` │ Do you trust this folder?\n │ › 1. Trust folder (w)\n │   3. Don't trust (esc)\n  ❯ ${box}`;
  assert.equal(profile.terminalReady(trust), false);
  assert.equal(profile.terminalPrelude(trust), null, '不代按键（信任清单里已记成不信任，不会弹）');
  { const a = registry.adapterFor('qwen'); assert.ok(!a.prelude || !a.prelude(trust), '适配器不代按键'); }
});

test('终端侧聊天记录：按编号在会话目录里找 qwen 的 chats 文件，读成卡片（每轮最后一条不带工具调用的回答是答复）', () => {
  const dir = tmp();
  const data = path.join(dir, 'data');
  const sid = '15b956e7-3d9b-4fcb-9e81-97a4a0d688cc';
  assert.equal(profile.chatFile(data, 'h1', sid), null, '还没有记录');
  assert.equal(profile.chatFile(data, 'h1', '../x'), null, '编号不对不找');
  const chats = path.join(profile.sessionRoot(data, 'h1'), 'home', '.qwen', 'projects', 'd--work', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  const row = (type, extra) => JSON.stringify({ uuid: extra.uuid, sessionId: sid, timestamp: new Date(Date.parse('2026-12-08T10:00:00Z') + extra.t * 1000).toISOString(), type, ...extra.row });
  const lines = [
    row('user', { uuid: 'u1', t: 0, row: { provenance: 'real_user', message: { role: 'user', parts: [{ text: '请运行 echo a' }] } } }),
    row('assistant', { uuid: 'a1', t: 1, row: { message: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'run_shell_command', args: { command: 'echo a' } } }] } } }),
    row('tool_result', { uuid: 'r1', t: 2, row: { message: { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'run_shell_command', response: { output: 'a' } } }] } } }),
    row('assistant', { uuid: 'a2', t: 3, row: { message: { role: 'model', parts: [{ text: '输出是 a' }] } } }),
    row('user', { uuid: 'u2', t: 4, row: { provenance: 'real_user', message: { role: 'user', parts: [{ text: '第二轮' }] } } }),
  ];
  const file = path.join(chats, sid + '.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  assert.equal(profile.chatFile(data, 'h1', sid), file);
  const cards = profile.readChatTranscript(file, sid, { limit: 20, fromTail: true });
  const users = cards.filter(c => c.role === 'user').map(c => c.text);
  assert.deepEqual(users, ['请运行 echo a', '第二轮']);
  const first = cards.find(c => c.role === 'assistant');
  assert.equal(first.text, '输出是 a');
  assert.equal(first.toolCalls.length, 1);
});

test('起新进程前清掉这个会话记录残留的归档锁（旧进程被结束时留下，会让终端里聊的轮次不写进记录）', () => withNode(() => {
  const dir = tmp();
  const data = path.join(dir, 'data');
  const chats = path.join(profile.sessionRoot(data, 'h-lock'), 'home', '.qwen', 'projects', 'd--w', 'chats');
  fs.mkdirSync(path.join(chats, '15b956e7-3d9b-4fcb-9e81-97a4a0d688cc.jsonl.archive-generation.lock'), { recursive: true });
  fs.writeFileSync(path.join(chats, '15b956e7-3d9b-4fcb-9e81-97a4a0d688cc.jsonl'), '');
  profile.terminalLaunch({ id: 'h-lock', cwd: dir }, OWN, data, { PATH: '', AI_HUB_QWEN_PATH: fakeQwen(dir) });
  assert.equal(fs.existsSync(path.join(chats, '15b956e7-3d9b-4fcb-9e81-97a4a0d688cc.jsonl.archive-generation.lock')), false);
  assert.equal(fs.existsSync(path.join(chats, '15b956e7-3d9b-4fcb-9e81-97a4a0d688cc.jsonl')), true, '记录本身不动');
}));

test('关开关或选终端直建的 Qwen 终端（没有通道记录，只有 qwen: 档案）不给分叉', () => {
  const { supportsForkSession } = require('../core/session-capabilities');
  assert.equal(supportsForkSession({ agentRuntime: 'pty', kind: 'qwen', acpProfileId: 'qwen:abc', acpSid: 's1' }), false);
  assert.equal(supportsForkSession({ agentRuntime: 'pty', kind: 'qwen', acpProfileId: 'legacy-profile', acpSid: 's1' }), true, '旧千问终端照旧');
});
