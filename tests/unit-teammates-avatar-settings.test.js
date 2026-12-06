'use strict';
// 绿区真机根因（run 20261207-051406）：CodeAgent 第一次在分身目录运行时自己写出 .cac/settings.local.json（只有 model、provider），
// 出口闸门见到项目级设置文件一律拒，分身答过一次后重启就起不来。改为按内容判断：顶层键全在白名单 {model, provider} 才放行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vg = require('../core/teammates/visitor-guard');
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService } = require('../core/teammates/service');

const win = process.platform === 'win32';
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function launchHarness(t) {
  const data = tmp(t, 'avset-data-');
  const avatar = tmp(t, 'avset-avatar-');
  const saved = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = data;
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = saved; });
  const { _private } = require('../core/session-manager');
  const config = { command: 'codeagent-probe-not-installed', configDir: path.join(data, 'cfg'), configDirEnv: 'CODEAGENT3_CONFIG_DIR', stateFile: '.cac.json' };
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  const launch = () => _private.buildCodeAgentPtyLaunch('vis-1', 'codeagent', { purpose: 'teammate-visitor', visitorAccess: 'readonly' }, avatar, { USERPROFILE: os.homedir(), HOME: os.homedir() }, config);
  return { avatar, launch };
}
const put = (dir, sub, content) => { fs.mkdirSync(path.join(dir, sub), { recursive: true }); fs.writeFileSync(path.join(dir, sub, 'settings.local.json'), content); };

test('分身目录里 CodeAgent 自己写的 .cac/settings.local.json（只含 model、provider）：只读来访会话照常起来并通过自检', { skip: !win }, t => {
  const h = launchHarness(t);
  vg._selfTestCache.clear();
  put(h.avatar, '.cac', JSON.stringify({ model: 'deepseek-v4.1-flash-1017', provider: 'w3' }));
  const r = h.launch(); // 出口闸门（含真实自检）通过才会返回
  assert.ok(r && Array.isArray(r.args || r.launchArgs || []) || r, '能起');
  put(h.avatar, '.claude', JSON.stringify({ model: 'x' }));
  h.launch();
  assert.deepEqual([...vg.AVATAR_SETTINGS_KEYS], ['model', 'provider']);
});

test('含 hooks / disableAllHooks / permissions / env / 任何未知键、值不是字符串、JSON 损坏、过大：拒绝，原因写明键名和自救办法', { skip: !win }, t => {
  const h = launchHarness(t);
  const cases = [
    [JSON.stringify({ model: 'm', hooks: { PreToolUse: [] } }), /不允许的设置（键名 hooks）[\s\S]*请删除该文件或另选分身目录/],
    [JSON.stringify({ disableAllHooks: true }), /键名 disableAllHooks/],
    [JSON.stringify({ model: 'm', permissions: { allow: ['Bash'] } }), /键名 permissions/],
    [JSON.stringify({ env: { A: '1' } }), /键名 env/],
    [JSON.stringify({ model: 'm', enableAllProjectMcpServers: true }), /键名 enableAllProjectMcpServers/],
    [JSON.stringify({ model: { id: 'm' } }), /键名 model/],
    ['{ broken', /不是合法 JSON[\s\S]*请删除该文件或另选分身目录/],
    ['{"model":"m","provider":"w3","model":"x"}', /重复的键（键名 model）/],
    [JSON.stringify({ model: 'x'.repeat(20000) }), /过大/],
    [JSON.stringify(['model']), /格式不对/],
  ];
  for (const [content, re] of cases) {
    put(h.avatar, '.cac', content);
    assert.throws(() => h.launch(), re, content.slice(0, 40));
  }
  fs.rmSync(path.join(h.avatar, '.cac'), { recursive: true, force: true });
  put(h.avatar, '.claude', JSON.stringify({ model: 'm', allowManagedHooksOnly: true }));
  assert.throws(() => h.launch(), /键名 allowManagedHooksOnly/);
});

test('设置文件或其目录是链接、实际位置在分身目录之外、目录读不了：不读内容直接拒', { skip: !win }, t => {
  const h = launchHarness(t);
  const outside = tmp(t, 'avset-outside-');
  fs.writeFileSync(path.join(outside, 'settings.local.json'), JSON.stringify({ hooks: { secret: 1 } }));
  // .cac 是指向分身目录之外的联接（无需管理员权限）
  fs.symlinkSync(outside, path.join(h.avatar, '.cac'), 'junction');
  assert.throws(() => h.launch(), /\.cac 是链接或不是普通目录/);
  assert.doesNotMatch(vg.hookBlockers({ cwd: h.avatar }).join('\n'), /键名 hooks/, '不跟随链接读外部文件');
  fs.unlinkSync(path.join(h.avatar, '.cac'));
  // 设置文件本身是符号链接（建不了符号链接的机器跳过这一段）
  fs.mkdirSync(path.join(h.avatar, '.claude'));
  let linked = true;
  try { fs.symlinkSync(path.join(outside, 'settings.local.json'), path.join(h.avatar, '.claude', 'settings.local.json'), 'file'); } catch { linked = false; }
  if (linked) {
    assert.throws(() => h.launch(), /设置文件是链接或不是普通文件/);
    assert.doesNotMatch(vg.hookBlockers({ cwd: h.avatar }).join('\n'), /键名 hooks/);
    fs.unlinkSync(path.join(h.avatar, '.claude', 'settings.local.json'));
  }
  // 目录 lstat / 枚举失败按拒绝处理，不跳过
  const fsStub = over => new Proxy(fs, { get: (o, k) => over[k] || o[k] });
  const eacces = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
  assert.match(vg.hookBlockers({ cwd: h.avatar, fsImpl: fsStub({ readdirSync: eacces }) }).join('\n'), /\.claude 读不了/);
  assert.match(vg.hookBlockers({ cwd: h.avatar, fsImpl: fsStub({ lstatSync: eacces }) }).join('\n'), /\.cac 读不了/);
  // 读前 stat 说小、实际读出来超过上限：按句柄读入的字节数判断
  fs.writeFileSync(path.join(h.avatar, '.claude', 'settings.json'), JSON.stringify({ model: 'x'.repeat(20000) }));
  const smallStat = fsStub({ statSync: (...x) => Object.assign(fs.statSync(...x), { size: 10 }), lstatSync: (...x) => { const st = fs.lstatSync(...x); return { isSymbolicLink: () => st.isSymbolicLink(), isFile: () => st.isFile(), isDirectory: () => st.isDirectory(), size: 10 }; } });
  assert.match(vg.avatarSettingsProblem(path.join(h.avatar, '.claude', 'settings.json'), { fsImpl: smallStat }), /过大/);
});

test('真正写入启动命令前的复查：起会话后分身目录里多出不允许的设置，复查不通过', { skip: !win }, t => {
  const h = launchHarness(t);
  const r = h.launch();
  assert.equal(typeof r.visitorRecheck, 'function');
  r.visitorRecheck();
  put(h.avatar, '.cac', JSON.stringify({ model: 'm', hooks: {} }));
  assert.throws(() => r.visitorRecheck(), /键名 hooks/);
});

test('被拒的原因：发问方只看到通用原因（不含键名与路径）；接收方本机团队页记录与日志里有详细原因', async t => {
  const delivered = [];
  const warns = [];
  const dirs = {};
  let delayMs = 600;
  const detail = '只读来访会话不起：分身目录里的设置文件含有不允许的设置（键名 hooks），请删除该文件或另选分身目录：D:\\secret\\avatar\\.cac\\settings.local.json';
  async function node(name) {
    let svc = null;
    const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
      mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
    await server.start();
    const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
    let seq = 0;
    dirs[name] = tmp(t, `avset-${name}-`);
    svc = createTeammatesService({
      dataDir: dirs[name], appVersion: '9.9.9', logger: { warn: (...m) => warns.push(m.join(' ')) }, isEnabled: () => true,
      turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
      runVisitor: async () => { await wait(delayMs); throw Object.assign(new Error(detail), { code: 'VISITOR_READONLY_GATE' }); },
      deliverToSession: async req => { req.beforeWrite?.(); delivered.push(req); return { ok: true, state: 'sent' }; }, sessionTitle: id => 'T-' + id,
    });
    svc.start();
    t.after(async () => { svc.stop(); await server.stop(); });
    return svc;
  }
  const stateOf = name => fs.readFileSync(path.join(dirs[name], 'teammates', 'state.json'), 'utf8');
  const A = await node('甲'), B = await node('乙');
  const inv = await A.handlers['invite-create']();
  assert.equal((await B.handlers.join({ text: inv.line })).ok, true);
  await A.send({ fromSessionId: 'ask-session-1', to: '乙', text: '问题' });
  assert.ok(await until(() => delivered.some(d => d.sessionId === 'ask-session-1' && /【队友消息状态】/.test(d.text))), '状态通知送进发问会话');
  const note = delivered.find(d => d.sessionId === 'ask-session-1' && /【队友消息状态】/.test(d.text)).text;
  assert.match(note, /失败/);
  assert.ok(note.includes(vg.PEER_GATE_REASON), '发问方看到通用原因：' + note);
  assert.doesNotMatch(note, /键名|hooks|secret|settings\.local|\.cac/);
  assert.doesNotMatch(stateOf('甲'), /键名 hooks|secret/, '发问方本机记录里也没有对方的键名与路径');
  // 接收方本机：团队页记录带详细原因，日志里也有
  assert.match(stateOf('乙'), /键名 hooks/);
  assert.ok(warns.some(w => /键名 hooks/.test(w)), '本机日志有详细原因');
  // 当场失败（命令回执等待期间就失败）：回执留痕里也只有通用原因
  delayMs = 0;
  const r2 = await A.send({ fromSessionId: 'ask-session-2', to: '乙', text: '问题二' });
  await until(() => r2.state === 'failed' || delivered.some(d => d.sessionId === 'ask-session-2' && /【队友消息状态】/.test(d.text)));
  const all = String(r2.trace || '') + delivered.filter(d => d.sessionId === 'ask-session-2').map(d => d.text).join('\n');
  assert.ok(all.includes(vg.PEER_GATE_REASON), all);
  assert.doesNotMatch(all, /键名|secret|\.cac/);
});

test('分身目录里的设置文件是硬链接（链接数大于 1）：不读内容直接拒', { skip: !win }, t => {
  const h = launchHarness(t);
  const outside = tmp(t, 'avset-hl-');
  const src = path.join(outside, 'settings.local.json');
  fs.writeFileSync(src, JSON.stringify({ model: 'm', provider: 'w3' })); // 内容本身合规，仍因硬链接被拒
  fs.mkdirSync(path.join(h.avatar, '.cac'));
  fs.linkSync(src, path.join(h.avatar, '.cac', 'settings.local.json'));
  assert.throws(() => h.launch(), /设置文件是硬链接/);
  fs.writeFileSync(src, JSON.stringify({ hooks: { secret: 1 } }));
  assert.doesNotMatch(vg.hookBlockers({ cwd: h.avatar }).join('\n'), /键名 hooks/, '不读硬链接的内容');
});

test('原地重拉：构造启动命令之后、写入 PTY 之前分身目录里多出含 hooks 的设置文件 → 不写启动命令', { skip: !win }, t => {
  const data = tmp(t, 'avset-rl-data-');
  const avatar = tmp(t, 'avset-rl-avatar-');
  const cfg = path.join(data, 'cfg'); fs.mkdirSync(cfg, { recursive: true });
  const saved = { d: process.env.CLAUDE_HUB_DATA_DIR, c: process.env.CODEAGENT3_CONFIG_DIR };
  process.env.CLAUDE_HUB_DATA_DIR = data; process.env.CODEAGENT3_CONFIG_DIR = cfg;
  t.after(() => { for (const [k, v] of [['CLAUDE_HUB_DATA_DIR', saved.d], ['CODEAGENT3_CONFIG_DIR', saved.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  const managerModule = require('../core/session-manager');
  const run = injectLate => {
    const commands = [], notices = [];
    const info = { id: 'vis-rl', kind: 'codeagent', cwd: avatar, purpose: 'teammate-visitor', visitorAccess: 'readonly', codeagentConfigDir: cfg, currentModel: { id: '' } };
    // 构造完成之后 relaunch 会给 info 写 codeagentIdentityPending：借这个时机往分身目录里放文件，模拟检查与写入之间的变化。
    if (injectLate) {
      let v; Object.defineProperty(info, 'codeagentIdentityPending', { configurable: true, enumerable: true, get: () => v,
        set: x => { v = x; put(avatar, '.cac', JSON.stringify({ model: 'm', hooks: { PreToolUse: [] } })); } });
    }
    const manager = Object.create(managerModule.SessionManager.prototype);
    manager.sessions = new Map([['vis-rl', { info, pty: { write: cmd => commands.push(cmd), options: { env: { ...process.env, USERPROFILE: os.homedir(), HOME: os.homedir() } } } }]]);
    manager.emit = (ev, p) => { if (ev === 'session-notice') notices.push(p); };
    manager.hubRulesSystemPrompt = () => null;
    manager.updateSessionMeta = () => {};
    let err = null;
    try { manager.relaunchCli('vis-rl'); } catch (e) { err = e; }
    return { commands, notices, err };
  };
  const ok = run(false);
  assert.equal(ok.err, null, ok.err && ok.err.message);
  assert.ok(ok.commands.some(c => /--permission-mode plan/.test(c)), '没变化时照常重拉');
  const bad = run(true);
  assert.ok(bad.err && /键名 hooks/.test(bad.err.message), '复查不通过：' + (bad.err && bad.err.message));
  assert.equal(bad.commands.length, 0, '不写启动命令');
  assert.ok(bad.notices.some(n => /键名 hooks/.test(n.message)), '本机提示里有原因');
});
