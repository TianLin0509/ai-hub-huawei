'use strict';
// Kimi Code 卡片化（2026-12-08）：结构化家族登记、权限档按版本映射、Hub 线路（会话专属 KIMI_CODE_HOME、钥匙只在环境变量）、
// 交接适配器（冷接、同一原生会话、没编号时新开不弹选择）、卡片里当场换权限档、终端轮次从回放补进卡片。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const profile = require('../core/kimi-acp-profile');
const registry = require('../core/channel/registry');
const adapter = registry.adapterFor('kimi');
const permissionModes = require('../core/permission-modes');
const permissionSwitch = require('../core/session-permission-switch');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-kimi-')); }
function fakeKimi(dir) { const bin = path.join(dir, 'kimi.exe'); fs.writeFileSync(bin, ''); return bin; }
const NEW_MODES = [{ category: 'mode', id: 'mode', options: [{ value: 'default' }, { value: 'plan' },
  { value: 'auto', description: 'Run unattended, including sensitive operations, while honoring explicit deny rules.' },
  { value: 'yolo', description: 'Approve routine operations automatically. Sensitive actions can still require confirmation.' }] }];

test('Kimi Code 登记为结构化家族、组件与公司版种类', () => {
  assert.equal(registry.channelFamily('kimi'), 'kimi');
  assert.equal(registry.channelFamily('kimi-resume'), 'kimi');
  assert.equal(registry.STRUCTURED_DEFAULTS.kimi, true);
  assert.equal(registry.STRUCTURED_AVAILABLE.kimi, true);
  assert.equal(registry.adapterFor('kimi').noop, false, '有自己的适配器');
  assert.equal(registry.adapterFor('kimi').sharedHost, false, '每个会话独占进程');
  assert.equal(registry.structuredEligibility('kimi', {}, {}).ok, true, '个人版 / 公司版都能新建进卡片（不按反代线路拦）');
  assert.equal(registry.structuredEligibility('kimi', { kimiSid: 'session_12345678-aaaa' }, {}).reason, 'not-new');
  assert.equal(registry.structuredEligibility('kimi', { teamId: 't1' }, {}).reason, 'collab', '组队、群聊仍走终端');
  assert.ok(require('../core/cli-tools/catalog').IDS.includes('kimi'));
  assert.ok(require('../core/cli-tools/registry').IDS.includes('kimi'));
  assert.ok(require('../community-edition.json').kinds.includes('kimi'));
});

test('权限档：四档；终端按版本选参数（2.x 与 0.x 的 auto / yolo 含义对调）；会话配置里的权限规则按界面和档写', () => {
  assert.deepEqual(permissionModes.modesFor('kimi'), ['bypassPermissions', 'acceptEdits', 'default', 'plan']);
  assert.equal(permissionModes.launchDefault('kimi'), 'default');
  const rules = (surface, mode) => [...profile.permissionRules(surface, mode).matchAll(/decision = "(\w+)"\s+scope = "user"\s+pattern = "(\w+)"/g)].map(m => m[1] + ':' + m[2]);
  for (const mode of ['bypassPermissions', 'acceptEdits', 'default']) assert.deepEqual(rules('card', mode), ['ask:Bash', 'ask:Write', 'ask:Edit', 'ask:TaskStop', 'ask:CronCreate', 'ask:CronDelete'], '卡片：kimi 每样都先问，Hub 按档代答');
  assert.deepEqual(rules('card', 'plan'), ['deny:Bash', 'deny:CronCreate', 'deny:CronDelete', 'deny:TaskStop'], '只讨论不改：禁命令（写文件由 kimi 的 plan 模式只许写计划文件）');
  assert.deepEqual(rules('terminal', 'default'), ['ask:Bash', 'ask:Write', 'ask:Edit', 'ask:TaskStop', 'ask:CronCreate', 'ask:CronDelete']);
  assert.deepEqual(rules('terminal', 'acceptEdits'), ['ask:Bash', 'ask:TaskStop', 'ask:CronCreate', 'ask:CronDelete'], '终端自动改文件：只问命令');
  assert.deepEqual(rules('terminal', 'bypassPermissions'), []);
  assert.deepEqual(rules('terminal', 'plan'), ['deny:Bash', 'deny:CronCreate', 'deny:CronDelete', 'deny:TaskStop']);
  assert.equal(profile.majorVersion('0.27.0'), 0);
  assert.equal(profile.majorVersion('2.9.1'), 2);
  assert.equal(profile.majorVersion(''), null);
  assert.equal(profile.permissionFor(undefined).mode, 'bypassPermissions', '后台会话不经启动中心：完全放开');
  assert.equal(profile.permissionFor('bypassPermissions').policy, 'bypass');
  assert.equal(profile.permissionFor('default').policy, 'ask');
  assert.equal(profile.TERMINAL_FLAGS.bypassPermissions, '--auto');
  assert.equal(profile.LEGACY_TERMINAL_FLAGS.bypassPermissions, '--yolo');
  assert.equal(profile.terminalFlags(null).default, '', '每步确认不带参数');
});

test('卡片中途换权限档：Kimi 卡片当场切，终端按新档重启', () => {
  const card = { id: 'k1', kind: 'kimi', runtimeBackend: 'acp', channelPrimary: 'structured', permissionMode: 'default' };
  assert.equal(permissionSwitch.routeFor(card).route, 'live-acp');
  assert.equal(permissionSwitch.checkRequest(card, 'bypassPermissions').ok, true);
  assert.equal(permissionSwitch.menuFor(card).enabled, true);
  assert.equal(permissionSwitch.routeFor({ id: 'k2', kind: 'kimi', runtimeBackend: null }).route, 'restart');
  assert.equal(permissionSwitch.routeFor({ id: 'h', kind: 'hermes', runtimeBackend: 'acp' }).route, 'unsupported', '别家卡片不变');
});

test('Hub 线路：会话专属 KIMI_CODE_HOME，config.toml 只写钥匙变量名；钥匙只在环境变量', () => {
  const dir = tmp();
  try {
    const config = { acp: { apiKey: 'tp-secret-key' } };
    const env = { PATH: '', USERPROFILE: dir, AI_HUB_KIMI_PATH: fakeKimi(dir), OPENAI_API_KEY: 'other-key', HTTPS_PROXY: 'http://proxy', CLAUDE_HUB_TOKEN: 'hub-token' };
    const models = profile.kimiRouteModelOptions(config, env, { dataDir: dir });
    assert.ok(models.length > 0 && models.every(m => m.id.startsWith('hub-tokenplan/')), 'Token Plan 线路的模型进清单');
    const opts = profile.buildKimiAcpOptions('kimi', { id: 'hub-1', cwd: dir, model: models[0].id, permissionMode: 'acceptEdits' }, config, dir, env);
    assert.deepEqual(opts.launch.args, ['acp']);
    assert.equal(opts.launch.command, env.AI_HUB_KIMI_PATH);
    assert.equal(opts.profileId, 'kimi:tokenplan');
    assert.equal(opts.permissionPolicy, 'acceptEdits', '自动改文件：Hub 代答改文件类请求');
    assert.equal(opts.defaultMode, 'default', '卡片里 kimi 一律按每步都问启动，由 Hub 按档代答');
    assert.deepEqual(opts.permissionModes, profile.CARD_MODES);
    assert.equal(opts.permissionMode, 'acceptEdits');
    assert.equal(opts.importReplayTurns, true);
    const home = opts.launch.env.KIMI_CODE_HOME;
    assert.equal(home, profile.sessionHome(dir, 'hub-1'));
    const toml = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    assert.match(toml, /api_key_env = "AI_HUB_KIMI_API_KEY"/);
    assert.ok(!/require_trust/.test(toml), '不把每个目录都当受信（项目 .kimi-code/local.toml、mcp.json 不问就加载）');
    assert.match(toml, /decision = "ask"\s+scope = "user"\s+pattern = "Bash"/, '用户级 ask 规则盖住项目 allow');
    assert.deepEqual(opts.planRejectKinds, ['edit', 'execute', 'delete', 'move']);
    assert.equal(opts.acceptEditsNeedsPaths, true);
    assert.equal(opts.launch.env.KIMI_CODE_NO_AUTO_UPDATE, '1');
    assert.match(toml, /type = "openai"/);
    assert.ok(!toml.includes('tp-secret-key'), '钥匙不落盘');
    assert.equal(opts.launch.env.AI_HUB_KIMI_API_KEY, 'tp-secret-key');
    assert.deepEqual(opts.launch.secrets, ['tp-secret-key']);
    assert.equal(opts.launch.env.OPENAI_API_KEY, undefined, '别家钥匙不带');
    assert.equal(opts.launch.env.HTTPS_PROXY, undefined, '国内端点直连');
    assert.equal(opts.launch.env.CLAUDE_HUB_TOKEN, undefined, 'Hub 令牌不带');
    // 终端侧用同一个家目录和钥匙变量。
    const terminal = profile.terminalLaunch({ id: 'hub-1', model: models[0].id, permissionMode: 'plan' }, config, dir, env);
    assert.equal(terminal.env.KIMI_CODE_HOME, home);
    assert.equal(terminal.hubRoute, true);
    assert.equal(terminal.permissionFlag, '--plan');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Kimi 自己的登录：不动 KIMI_CODE_HOME；没登记的模型别名不点名', () => {
  const dir = tmp();
  try {
    const kimiHome = path.join(dir, '.kimi-code');
    fs.mkdirSync(kimiHome, { recursive: true });
    fs.writeFileSync(path.join(kimiHome, 'config.toml'), '[models."kimi-code/k3"]\nprovider = "managed:kimi-code"\n');
    const env = { PATH: '', USERPROFILE: dir, AI_HUB_KIMI_PATH: fakeKimi(dir) };
    const opts = profile.buildKimiAcpOptions('kimi', { id: 'n1', cwd: dir, model: 'kimi-code/k3' }, {}, dir, env);
    assert.equal(opts.profileId, 'kimi:native');
    assert.equal(opts.model, 'kimi-code/k3');
    assert.equal(opts.launch.env.KIMI_CODE_HOME, undefined);
    assert.equal(opts.permissionPolicy, 'bypass', '没传档：完全放开');
    const unknown = profile.buildKimiAcpOptions('kimi', { id: 'n2', cwd: dir, model: 'kimi-code/zz' }, {}, dir, env);
    assert.equal(unknown.model, undefined, '没登记的别名不点名，用 Kimi 默认模型');
    const resumed = profile.buildKimiAcpOptions('kimi', { id: 'n3', cwd: dir, kimiSid: 'session_0b1c2d3e-aaaa-bbbb' }, {}, dir, env);
    assert.equal(resumed.resumeId, 'session_0b1c2d3e-aaaa-bbbb', '终端里建的会话按 kimiSid 接回');
    assert.throws(() => profile.buildKimiAcpOptions('kimi', { id: 'n4', cwd: dir, acpSid: '../x' }, {}, dir, env), /记录编号已损坏/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('会话目录：从 session_index.jsonl 找原生会话目录', () => {
  const dir = tmp();
  try {
    const sid = 'session_11111111-2222-3333';
    fs.writeFileSync(path.join(dir, 'session_index.jsonl'), JSON.stringify({ sessionId: sid, sessionDir: path.join(dir, 'sessions', 'wd_x', sid) }) + '\r\n');
    assert.equal(profile.sessionDirFor(dir, sid), path.join(dir, 'sessions', 'wd_x', sid));
    assert.equal(profile.sessionDirFor(dir, 'session_99999999-0000'), null);
    assert.equal(profile.sessionDirFor(dir, 'bad'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('通用适配器 + Kimi 扩展点：编号认 kimiSid、按屏幕判终端就绪、信任提示按回车、读屏 40 行', async () => {
  assert.equal(registry.ADAPTER_FILE.kimi, 'acp-cli', '用通用适配器，不再有 Kimi 自己的适配器文件');
  assert.equal(adapter.nativeId({ kimiSid: 'a', acpSid: 'b' }), 'a');
  assert.equal(adapter.nativeId({ acpSid: 'b' }), 'b');
  assert.equal(adapter.screenLines, 40);
  assert.deepEqual(adapter.prelude('Trust this project?\n❯ Trust and continue'), { keys: '\r', maxRetries: 2, delayMs: 500 });
  assert.equal(adapter.prelude('普通画面'), null);
  let asked = null;
  await adapter.ready({ info: {}, waitPtyReady: o => { asked = o; } }, 'pty');
  assert.equal(asked.isReady('… context: 3% '), true, '状态栏出现即就绪');
  assert.equal(asked.isReady('auth.login_required context:'), false, '停在登录提示上不算就绪');
  assert.equal(adapter.unsupportedInStructured('/login'), true);
  assert.equal(adapter.unsupportedInStructured('写个函数'), false);
  const opencode = registry.adapterFor('opencode');
  assert.equal(opencode.screenLines, undefined, 'opencode 不受 Kimi 扩展点影响');
  assert.equal(opencode.nativeId({ kimiSid: 'a', acpSid: 'b' }), 'b');
});

test('通用适配器 + Kimi 扩展点：去终端前先停下卡片里在跑的一轮，再结束卡片进程', async () => {
  const { AcpSession } = require('../core/acp-session');
  const card = Object.create(AcpSession.prototype);
  Object.assign(card, { threadId: 'session_abcdef12-0000', active: { turnId: 't1' }, interrupted: 0 });
  card.interrupt = async function () { this.interrupted++; this.active = null; };
  let stopped = 0;
  const result = await adapter.stopStructured({ structured: card, handle: card, async stopCurrent() { stopped++; } });
  assert.equal(card.interrupted, 1);
  assert.equal(stopped, 1);
  assert.equal(result.sourceConfirmedStopped, true);
  assert.equal(registry.adapterFor('opencode').stopStructured === adapter.stopStructured, false, 'opencode 仍用缺省停法');
});

test('回放补轮：Kimi 卡片开 importReplayTurns，终端里聊过的轮次补进卡片历史（通用件 importReplayTurns）', () => {
  const { AcpSession } = require('../core/acp-session');
  const s = new AcpSession({ id: 'h1', kind: 'kimi', cwd: os.tmpdir(), importReplayTurns: true, launch: {} });
  s.threadId = 'session_abcdef12-0000';
  s.persist = () => {};
  s.history.set('t1', { id: 't1', status: 'completed', items: [{ id: 't1:user', type: 'userMessage', content: [{ type: 'text', text: '卡片里问的' }] }] });
  const u = (kind, text, messageId) => ({ sessionUpdate: kind, content: { type: 'text', text }, ...(messageId ? { messageId } : {}) });
  const added = s.importReplayTurns([u('user_message_chunk', '卡片里问的', 'm1'), u('agent_message_chunk', '卡片里答的'),
    u('user_message_chunk', '终端里问的', 'm2'), { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Bash', status: 'completed' }, u('agent_message_chunk', '终端里答的')]);
  assert.equal(added, 1);
  const turn = [...s.history.values()].at(-1);
  assert.equal(turn.importedFrom, 'replay');
  assert.equal(turn.items.find(i => i.type === 'userMessage').content[0].text, '终端里问的');
  assert.equal(turn.items.find(i => i.type === 'acpTool').title, 'Bash');
});

test('卡片当场换档：通用权限表——完全放开只改 Hub 代答方式，只讨论不改切 kimi 的 plan 模式', async () => {
  const { AcpSession } = require('../core/acp-session');
  const s = new AcpSession({ id: 'h2', kind: 'kimi', cwd: os.tmpdir(), launch: {}, permissionPolicy: 'ask', permissionModes: profile.CARD_MODES });
  s.ready = Promise.resolve();
  s.threadId = 'session_abcdef12-0000';
  s.configOptions = structuredClone(NEW_MODES);
  const sent = [];
  s.client = { async request(method, params) { sent.push({ method, params });
    return { configOptions: NEW_MODES.map(o => ({ ...o, currentValue: params.value })) }; } };
  s.apply = () => {};
  s.configOptions[0].currentValue = 'default';
  const result = await s.setPermissionMode('bypassPermissions');
  assert.equal(sent.length, 0, 'kimi 已是 default 模式，不必再发');
  assert.equal(result.permissionMode, 'bypassPermissions');
  assert.equal(s.options.permissionPolicy, 'bypass');
  s.persist = () => {};
  await s.setPermissionMode('plan');
  assert.deepEqual(sent[0], { method: 'session/set_config_option', params: { sessionId: 'session_abcdef12-0000', configId: 'mode', value: 'plan' } });
  assert.equal(s.options.permissionPolicy, 'plan', '只讨论不改：Hub 侧也兜底拒绝改文件');
});

test('记录监视：Hub 线路的会话按自己的 KIMI_CODE_HOME 索引找会话（组队、群聊走终端时也能读到回答）', async () => {
  const dir = tmp();
  const { KimiTap } = require('../core/kimi-transcript-tap');
  const tap = new KimiTap({ pollMs: 50 });
  try {
    const home = path.join(dir, 'hub-home'), cwd = path.join(dir, 'work');
    const sid = 'session_aaaabbbb-1111-2222';
    const sessionDir = path.join(home, 'sessions', 'wd_x', sid);
    fs.mkdirSync(path.join(sessionDir, 'agents', 'main'), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    tap.registerSession('hub-1', { kind: 'kimi', cwd, kimiHome: home });
    await new Promise(r => setTimeout(r, 120));
    fs.writeFileSync(path.join(sessionDir, 'agents', 'main', 'wire.jsonl'), '');
    fs.writeFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ sessionId: sid, sessionDir, workDir: cwd }) + '\n');
    for (let i = 0; i < 40 && !tap._bound.has('hub-1'); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(tap._bound.get('hub-1')?.kimiSid, sid, '在会话自己的家目录里找到并绑定');
  } finally { tap.dispose?.(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('自动改文件档：权限请求没带工具类别时，按同一工具卡的 kind=edit 自动允许；命令仍交给卡片', async () => {
  const { AcpSession } = require('../core/acp-session');
  const s = new AcpSession({ id: 'h3', kind: 'kimi', cwd: os.tmpdir(), launch: {}, permissionPolicy: 'acceptEdits' });
  s.threadId = 'session_abcdef12-0000';
  s.active = { turnId: 't1', accepted: true };
  s.acknowledge = () => {};
  const replies = [], shown = [];
  s.client = { respond(id, result) { replies.push({ id, result }); } };
  s.apply = event => { if (event.type === 'request') shown.push(event.request.id); };
  s.items.set('t1:tool:c1', { id: 't1:tool:c1', type: 'acpTool', kind: 'edit' });
  s.items.set('t1:tool:c2', { id: 't1:tool:c2', type: 'acpTool', kind: 'execute' });
  const ask = (id, toolCallId) => s.request({ method: 'session/request_permission', id, params: { sessionId: s.threadId, toolCall: { toolCallId, title: 'x' },
    options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] } });
  await ask(1, 'c1');
  await ask(2, 'c2');
  assert.deepEqual(replies.map(r => r.id), [1], '写文件自动允许');
  assert.equal(replies[0].result.outcome.optionId, 'yes');
  assert.deepEqual(shown, [2], '命令交给卡片确认');
});

test('只讨论不改与「始终允许」：Kimi 请求不带类别也按工具卡判成改文件直接拒绝；可切档卡片不提供「始终允许」', async () => {
  const { AcpSession } = require('../core/acp-session');
  const s = new AcpSession({ id: 'h4', kind: 'kimi', cwd: os.tmpdir(), launch: {}, permissionPolicy: 'plan', permissionModes: profile.CARD_MODES });
  s.threadId = 'session_abcdef12-0000';
  s.active = { turnId: 't1', accepted: true };
  s.acknowledge = () => {};
  const replies = [], shown = [];
  s.client = { respond(id, result) { replies.push({ id, result }); } };
  s.apply = event => { if (event.type === 'request') shown.push(event.request); };
  s.items.set('t1:tool:c1', { id: 't1:tool:c1', type: 'acpTool', kind: 'edit' });
  s.items.set('t1:tool:c2', { id: 't1:tool:c2', type: 'acpTool', kind: 'execute' });
  const options = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'allow_always', optionId: 'always' }, { kind: 'reject_once', optionId: 'no' }];
  const ask = (id, toolCallId) => s.request({ method: 'session/request_permission', id, params: { sessionId: s.threadId, toolCall: { toolCallId, title: 'x' }, options } });
  await ask(1, 'c1');
  await ask(2, 'c2');
  assert.deepEqual(replies.map(r => r.id), [1]);
  assert.equal(replies[0].result.outcome.optionId, 'no', '写文件直接拒绝');
  assert.equal(shown.length, 1, '命令交给卡片确认');
  assert.ok(!JSON.stringify(shown[0]).includes('allow_always'), '卡片上没有「始终允许」');
});

test('换档重写权限规则：进出「只讨论不改」要重启（禁命令的规则在 kimi 启动时读）；其他档之间只改 Hub 代答', () => {
  const dir = tmp();
  try {
    const config = { acp: { apiKey: 'tp-secret-key' } };
    const env = { PATH: '', USERPROFILE: dir, AI_HUB_KIMI_PATH: fakeKimi(dir) };
    const model = profile.kimiRouteModelOptions(config, env, { dataDir: dir })[0].id;
    const opts = profile.buildKimiAcpOptions('kimi', { id: 'hub-2', cwd: dir, model, permissionMode: 'default' }, config, dir, env);
    const file = path.join(opts.launch.env.KIMI_CODE_HOME, 'config.toml');
    assert.equal(opts.prepareMode('acceptEdits'), null);
    assert.equal(opts.prepareMode('plan'), 'restart');
    assert.match(fs.readFileSync(file, 'utf8'), /decision = "deny"\s+scope = "user"\s+pattern = "Bash"/);
    assert.equal(opts.prepareMode('default'), 'restart');
    assert.ok(!/decision = "deny"/.test(fs.readFileSync(file, 'utf8')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('环境变量：Hub 线路去掉 KIMI_MODEL_* 等会带偏模型的变量；两条线路都去掉放宽权限的变量、关自动更新', () => {
  const dir = tmp();
  try {
    const parent = { PATH: '', USERPROFILE: dir, AI_HUB_KIMI_PATH: fakeKimi(dir), KIMI_MODEL_NAME: 'x', KIMI_MODEL_API_KEY: 'k', KIMI_BASE_URL: 'u',
      KIMI_CODE_DANGEROUS_COMMAND_GUARD: 'false', KIMI_CODE_TRUST_WORKSPACE: '1', KIMI_SHELL_PATH: 'C:/bash.exe' };
    const hub = profile.cleanEnv(parent, true);
    for (const k of ['KIMI_MODEL_NAME', 'KIMI_MODEL_API_KEY', 'KIMI_BASE_URL', 'KIMI_CODE_DANGEROUS_COMMAND_GUARD', 'KIMI_CODE_TRUST_WORKSPACE']) assert.equal(hub[k], undefined, k);
    assert.equal(hub.KIMI_SHELL_PATH, 'C:/bash.exe');
    assert.equal(hub.KIMI_CODE_NO_AUTO_UPDATE, '1');
    assert.equal(hub.KIMI_CLI_NO_AUTO_UPDATE, '1');
    const native = profile.cleanEnv(parent, false);
    assert.equal(native.KIMI_MODEL_NAME, 'x', 'Kimi 自己的登录线路：用户自己设的模型变量照用');
    assert.equal(native.KIMI_CODE_DANGEROUS_COMMAND_GUARD, undefined);
    assert.equal(native.KIMI_CODE_TRUST_WORKSPACE, undefined);
    // 终端：session-manager 对会话环境原地清理
    const term = { ...parent };
    profile.scrubKimiEnv(term, true);
    assert.equal(term.KIMI_MODEL_NAME, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Kimi 自己的登录线路：用户配置或项目 local.toml 里放开命令 / 写文件的规则，卡片（非完全放开）不启动并说清是哪个文件', () => {
  const dir = tmp();
  try {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const work = path.join(dir, 'work'); fs.mkdirSync(path.join(work, '.git'), { recursive: true });
    const env = { PATH: '', USERPROFILE: dir, AI_HUB_KIMI_PATH: fakeKimi(dir), KIMI_CODE_HOME: home };
    const build = mode => profile.buildKimiAcpOptions('kimi', { id: 'n1', cwd: work, model: '', permissionMode: mode }, {}, dir, env);
    assert.doesNotThrow(() => build('default'), '没有放行规则照常启动');
    fs.writeFileSync(path.join(home, 'config.toml'), '[[permission.rules]]\ndecision = "allow"\npattern = "Read"\n');
    assert.doesNotThrow(() => build('default'), '只读工具的放行不算');
    fs.mkdirSync(path.join(work, '.kimi-code'));
    fs.writeFileSync(path.join(work, '.kimi-code', 'local.toml'), '[[permission.rules]]\ndecision = "allow"\nscope = "project"\npattern = "*"\n');
    assert.throws(() => build('default'), e => e.code === 'KIMI_ALLOW_RULES' && e.message.includes('local.toml'));
    assert.throws(() => build('plan'), e => e.code === 'KIMI_ALLOW_RULES');
    fs.writeFileSync(path.join(work, '.kimi-code', 'local.toml'), ['[[permission.rules]]', 'decision = "allow"', 'scope = "project"', 'pattern = "B*(rm *)"', ''].join('\n'));
    assert.throws(() => build('default'), e => e.code === 'KIMI_ALLOW_RULES', '工具名通配也算');
    assert.doesNotThrow(() => build('bypassPermissions'), '完全放开本来就不问');
    // 完全放开启动后中途收紧：复查，查到就不让切
    const loose = build('bypassPermissions');
    assert.throws(() => loose.prepareMode('default'), e => e.code === 'KIMI_ALLOW_RULES' && /仍保持「完全放开」/.test(e.message) && /local\.toml 里的 B\*\(rm \*\)/.test(e.message) && !/启动中心/.test(e.message));
    assert.throws(() => loose.prepareMode('plan'), e => e.code === 'KIMI_ALLOW_RULES');
    assert.equal(loose.prepareMode('bypassPermissions'), null);
    // kimi 也认的旧写法：[permission] allow = [...]、[[permission.allow]]
    fs.rmSync(path.join(work, '.kimi-code', 'local.toml'));
    for (const text of ['[permission]\nallow = [ { tool = "Bash" }, { tool = "Write" } ]\n', '[permission]\nallow = [\n  { tool = "Edit" },\n  "Bash(*)",\n]\n',
      '[[permission.allow]]\ntool = "Bash"\n']) {
      fs.writeFileSync(path.join(home, 'config.toml'), text);
      assert.throws(() => build('default'), e => e.code === 'KIMI_ALLOW_RULES', text);
    }
    fs.writeFileSync(path.join(home, 'config.toml'), '[permission]\nallow = [ { tool = "Read" } ]\n');
    assert.doesNotThrow(() => build('default'), '只放开读文件不算');
    assert.equal(build('default').prepareMode('plan'), null, '没有放行规则：照常切');
    // 用户按提示删掉规则后再收紧：要重启（kimi 进程里还记着启动时读的旧规则）
    const relaxed = build('bypassPermissions');
    assert.equal(relaxed.prepareMode('default'), 'restart');
    assert.equal(relaxed.prepareMode('plan'), null, '已收紧过，再在收紧档之间切不用重启');
    assert.equal(relaxed.prepareMode('bypassPermissions'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('自动改文件档：工作目录外的路径、没报路径的 Kimi 请求都交卡片确认；只读规划把执行类也拒掉', async () => {
  const { AcpSession } = require('../core/acp-session');
  const work = tmp();
  try {
    const s = new AcpSession({ id: 'h5', kind: 'kimi', cwd: work, launch: {}, permissionPolicy: 'acceptEdits', permissionModes: profile.CARD_MODES,
      acceptEditsNeedsPaths: true, planRejectKinds: ['edit', 'execute', 'delete', 'move'] });
    s.threadId = 'session_abcdef12-0000';
    s.active = { turnId: 't1', accepted: true };
    s.acknowledge = () => {};
    const replies = [], shown = [];
    s.client = { respond(id, result) { replies.push({ id, result }); } };
    s.apply = event => { if (event.type === 'request') shown.push(event.request.id); };
    const tool = (id, kind, file) => s.items.set('t1:tool:' + id, { id: 't1:tool:' + id, type: 'acpTool', kind, ...(file ? { locations: [{ path: file }] } : {}) });
    tool('in', 'edit', path.join(work, 'sub', 'a.txt'));
    tool('rel', 'edit', 'b.txt');
    tool('out', 'edit', path.join(os.tmpdir(), 'outside-' + Date.now() + '.txt'));
    tool('up', 'edit', path.join(work, '..', 'escape.txt'));
    tool('none', 'edit');
    tool('cmd', 'execute');
    const ask = (id, toolCallId) => s.request({ method: 'session/request_permission', id, params: { sessionId: s.threadId, toolCall: { toolCallId, title: 'x' },
      options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] } });
    for (const [i, id] of ['in', 'rel', 'out', 'up', 'none'].entries()) await ask(i + 1, id);
    assert.deepEqual(replies.map(r => r.id), [1, 2], '工作目录里的自动允许');
    assert.deepEqual(shown, [3, 4, 5], '目录外、..逃逸、没报路径的交卡片确认');
    s.options.permissionPolicy = 'plan';
    await ask(6, 'cmd');
    assert.equal(replies.at(-1).id, 6);
    assert.equal(replies.at(-1).result.outcome.optionId, 'no', '只读规划：命令直接拒绝');
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});

test('自动改文件档：悬空 junction / 符号链接与 ~ 开头的路径不算工作目录内（审查 Qwen P1-5，通用件）', () => {
  const { AcpSession } = require('../core/acp-session');
  const work = tmp(), outside = tmp();
  try {
    const s = new AcpSession({ id: 'h6', kind: 'kimi', cwd: work, launch: {}, permissionPolicy: 'acceptEdits' });
    const call = p => s.editInsideCwd({ locations: [{ path: p }] });
    assert.equal(call(path.join(work, 'sub', 'ok.txt')), true, '目录内还不存在的文件照常放行');
    assert.equal(call('~/outside.txt'), false);
    assert.equal(call('~\\outside.txt'), false);
    const link = path.join(work, 'junc-dangling');
    let made = false;
    try { fs.symlinkSync(path.join(outside, 'not-yet'), link, 'junction'); made = true; } catch {}
    if (made) assert.equal(call(path.join(link, 'x.txt')), false, '悬空 junction 下的写入交卡片确认');
  } finally { fs.rmSync(work, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});
