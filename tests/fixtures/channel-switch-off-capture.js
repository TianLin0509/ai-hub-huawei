'use strict';
// 开关全关回归：在给定源码树（参数 1）上按固定用例建会话，记录启动快照，写到参数 2 的 JSON 文件。
//   每个用例记：启动方式（PTY / 原生驱动）、命令与参数、工作目录、Hub 设置的环境变量（规整后）、
//   PTY onData 监听数、建会话期间与喂入终端查询后主进程主动写 PTY 的次数，以及抛出的错误文本。
// 只在子进程里跑（每次一个干净的模块缓存与临时数据目录）；不起真实 CLI，不碰真实数据目录。
const fs = require('fs');
const os = require('os');
const path = require('path');

const repo = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const outFile = process.argv[3];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-switch-off-'));
const dataDir = path.join(tmp, 'data'), home = path.join(tmp, 'home'), cwd = path.join(tmp, 'work');
for (const dir of [dataDir, home, cwd]) fs.mkdirSync(dir, { recursive: true });
// 开关全关：Claude / DSH / Codex 的结构化默认开（R3），本回归套显式关掉四家，校验「全关 = 接线前」。
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ runtime: { structuredPrimaryByKind: { claude: false, codeagent: false, dsh: false, codex: false, kimi: false, qwen: false } } }));
// 隔离：去掉从外层 Hub / CLI 继承的会话变量（账号目录、令牌等），快照只反映 Hub 自己设置的值。
// 专门用例要带的开关（JSON，CAPTURE_EXTRA_ENV）：下面会清掉 AI_HUB_* 等，先存下，清完再放回
const captureExtraEnv = process.env.CAPTURE_EXTRA_ENV ? JSON.parse(process.env.CAPTURE_EXTRA_ENV) : null;
// 专门用例要换的会话清单（JSON，CAPTURE_CASES）：不给就用下面的基线清单
const captureCases = process.env.CAPTURE_CASES ? JSON.parse(process.env.CAPTURE_CASES) : null;
for (const key of Object.keys(process.env)) {
  if (/^(CLAUDE|CODEX|CODEAGENT|AI_HUB|HUB_|ANTHROPIC|OPENAI|DEEPSEEK|GEMINI|KIMI|QWEN)/i.test(key)) delete process.env[key];
}
// 终端与搜索路径类变量统一成固定值：不同终端（Git Bash、PowerShell、CI）跑出来的快照一致，不因环境误报。
for (const key of Object.keys(process.env)) {
  if (/^(TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|COLORTERM|FORCE_COLOR|NO_COLOR|WT_SESSION|WT_PROFILE_ID|MSYSTEM|SHLVL|PWD|OLDPWD|_)$/i.test(key) || /^path$/i.test(key)) delete process.env[key];
}
{
  const sysRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
  process.env.PATH = [path.join(sysRoot, 'System32'), sysRoot, path.dirname(process.execPath)].join(path.delimiter);
}
const baseEnv = { ...process.env };
Object.assign(process.env, { CLAUDE_HUB_DATA_DIR: dataDir, CLAUDE_HUB_HOME_DIR: home, USERPROFILE: home, HOME: home });
for (const key of Object.keys(process.env)) if (/^(CLAUDE_HUB_AGENT_RUNTIME|AI_HUB_STRUCTURED|HUB_STRUCTURED)/.test(key)) delete process.env[key];
if (captureExtraEnv) Object.assign(process.env, captureExtraEnv);

const req = rel => require(path.join(repo, rel));
const UUID = '11111111-2222-4333-8444-555555555555';
const RESUME_UUID = '11111111-2222-4333-8444-555555555556';
// 有历史的 Claude 会话：恢复时命令行应是 --resume <id>（关开关恢复口径，v2.1 R3）。
{
  const projects = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, RESUME_UUID + '.jsonl'), JSON.stringify({ type: 'user', sessionId: RESUME_UUID, cwd, message: { role: 'user', content: 'hi' } }) + String.fromCharCode(10));
}

function normalize(value) {
  if (value == null) return value;
  let s = String(value);
  const variants = p => [p, p.replace(/\\/g, '/'), p.toLowerCase(), p.replace(/\\/g, '/').toLowerCase(), p.replace(/\\/g, '\\\\')];
  for (const [p, label] of [[tmp, '<TMP>'], [repo, '<REPO>'], [os.homedir(), '<HOME>'], [baseEnv.USERPROFILE || '', '<USERHOME>'], [os.tmpdir(), '<OSTMP>']]) {
    if (!p) continue;
    for (const v of variants(p)) if (v) s = s.split(v).join(label);
  }
  return s
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/\b\d{12,14}\b/g, '<TS>')
    .replace(/\bpid[=:]\d+/gi, 'pid=<PID>')
    .replace(/(session-)[A-Za-z0-9]{6}(?=[\\/"]|$)/g, '$1<RND>')
    .replace(/[0-9a-f]{32,64}/gi, '<HEX>');
}

const records = [];
let current = null;
function newRecord(mode, file, args, opts = {}) {
  const env = {};
  for (const [k, v] of Object.entries(opts.env || {})) {
    if (baseEnv[k] === v) continue;
    // PATH 一类：Hub 只在原值前后加目录，原值整体换成占位符（不把本机目录写进快照）。
    const base = baseEnv[k] || (k.toUpperCase() === 'PATH' ? baseEnv.PATH || baseEnv.Path : '');
    env[k] = normalize(base && String(v).includes(base) ? String(v).split(base).join('<BASE>') : v);
  }
  // 终端直启（2026-12-16 提速 ②，core/session-manager.js claudePtyShellArgs）：-EncodedCommand 后面是 UTF-16LE Base64 的启动命令，
  // 里面的会话 id、临时目录每次都变；解码后按 PTY 写入的同一规则规整（JSON 串 + 占位符），记成 <ENCODED>+命令原文，可直接和旧的「敲入命令」对照。
  const argList = (args || []).map((a, i, all) => (i > 0 && all[i - 1] === '-EncodedCommand' ? '<ENCODED>' + normalize(JSON.stringify(Buffer.from(String(a), 'base64').toString('utf16le'))) : normalize(a)));
  const rec = { mode, file: normalize(file), args: argList, cwd: normalize(opts.cwd),
    envKeys: Object.keys(env).sort(), env, onData: 0, writes: [], dataListeners: [] };
  // 只在专门的用例里记（CAPTURE_PTY_INHERIT=1）：PTY 是否继承 ConPTY 光标（tests/unit-claude-pty-no-inherit-cursor.test.js）；基线比对不带这一项
  if (process.env.CAPTURE_PTY_INHERIT === '1' && mode === 'pty') rec.inheritCursor = opts.conptyInheritCursor;
  (current ? current.spawns : records).push(rec);
  return rec;
}
function fakePty(rec) {
  let exitFn = null;
  return {
    pid: 4242, cols: 120, rows: 30,
    // 只在专门的用例里（CAPTURE_BUNDLED_CONPTY=1）扮成自带 ConPTY（pty-host 会打这个标），见 tests/unit-pty-startup-da1.test.js
    ...(process.env.CAPTURE_BUNDLED_CONPTY === '1' ? { hubBundledConpty: true } : {}),
    onData(fn) { rec.onData += 1; rec.dataListeners.push(fn); return { dispose() {} }; },
    onExit(fn) { exitFn = fn; return { dispose() {} }; },
    write(data) { rec.writes.push(normalize(JSON.stringify(String(data)))); },
    resize() {}, pause() {}, resume() {},
    kill() { const f = exitFn; exitFn = null; if (f) queueMicrotask(() => f({ exitCode: 0 })); },
  };
}

// 外部依赖一律替身：能力探测、供应商、公司 API 配置、PTY、原生 Claude 驱动。
req('core/cli-capabilities').providerForKind = () => null;
// 程序查找固定为「找不到」：命令行里用裸命令名，快照不随本机安装位置变化。
req('core/community-setup').findCommand = () => null;
req('core/community-provider').assertProviderAvailable = () => {};
req('core/company-api-config').assertLaunchConfigured = () => {};
req('core/company-ai-policy').assertKind = () => {};
// CodeAgent-Lite 的共享服务进程：记录参数后拒绝启动（不起真实 serve）。
req('core/codeagent-serve-host').acquireHost = options => { newRecord('serve-host', options.command, [], { env: options.env, cwd: options.cwd }); throw new Error('serve host stubbed'); };
// CAPTURE_BUNDLED_CONPTY=1（tests/unit-pty-startup-da1.test.js）：替身也像真的自带 ConPTY 一样包上启动 DA1 代答
const realArmStartupDa1 = req('core/pty-host').armStartupDa1;
req('core/pty-host').spawnPty = (_pty, file, args, opts) => {
  const p = fakePty(newRecord('pty', file, args, opts));
  return process.env.CAPTURE_BUNDLED_CONPTY === '1' && realArmStartupDa1 ? realArmStartupDa1(p) : p;
};
{
  const { EventEmitter } = require('events');
  const native = req('core/claude-native-session');
  class FakeClaudeNative extends EventEmitter {
    constructor(options = {}) {
      super();
      const rec = newRecord('claude-native', options.executable, options.commandArgs || options.args, { env: options.env, cwd: options.cwd });
      rec.nativeFlags = Object.keys(options).filter(k => typeof options[k] !== 'function' && typeof options[k] !== 'object').sort()
        .map(k => k + '=' + normalize(options[k]));
      this.options = options; this.pid = 4343; this.runtime = { connection: 'connected' }; this.records = new Map();
      return new Proxy(this, { get: (t, p) => (p in t ? t[p] : (typeof p === 'string' ? () => undefined : undefined)) });
    }
  }
  native.ClaudeNativeSession = FakeClaudeNative;
}

const CASES = captureCases || [
  ['powershell', {}],
  ['claude', {}],
  ['claude', { resumeCCSessionId: UUID }],
  ['claude-resume', { resumeCCSessionId: RESUME_UUID }],
  ['claude', { permissionMode: 'acceptEdits', model: 'claude-opus-4-8', effort: 'high' }],
  ['claude', { cardRunMode: 'card', resumeCCSessionId: UUID }],
  ['codex', {}],
  ['codeagent', {}],
  ['codeagent', { codeagentRunMode: 'serve' }],
  ['deepseek', {}],
];

(async () => {
  const { SessionManager } = req('core/session-manager');
  req('core/hub-config').clearConfigCache?.();
  const manager = new SessionManager();
  const out = [];
  let n = 0;
  for (const [kind, opts] of CASES) {
    n += 1;
    current = { kind, opts: Object.keys(opts).sort().map(k => k + '=' + normalize(opts[k])), spawns: [], error: null };
    try {
      await manager.createSession(kind, { id: 'case-' + n, cwd, title: 'case', openInBackground: true, ...opts });
      await new Promise(r => setTimeout(r, 30));
      // 喂终端查询（DA1、光标位置）：开关全关时主进程不得代答。
      for (const rec of current.spawns) for (const fn of rec.dataListeners) { try { fn('\x1b[c'); fn('\x1b[6n'); } catch { /* 监听自身失败不影响计数 */ } }
      // PowerShell 首屏安静 200ms 后才敲入 CLI 命令；Windows 非直启 CLI（#2653）还会把正文与独立 \r 拆成两笔
      // （延时 150–600ms），等足 950ms 保证正文和延迟回车都确定落入快照，避免按临时目录长度在 400ms 边界竞态。
      const splitCliPty = process.platform === 'win32'
        && kind !== 'powershell'
        && current.spawns.some(rec => rec.mode === 'pty' && !(rec.args || []).includes('-EncodedCommand'));
      await new Promise(r => setTimeout(r, splitCliPty ? 950 : 400));
      const s = manager.getSession('case-' + n);
      current.channelFields = s ? ['channelPrimary', 'channel', 'channelFence', 'channelState'].filter(k => s[k] != null) : null;
    } catch (error) { current.error = normalize(error && error.message || String(error)); }
    for (const rec of current.spawns) delete rec.dataListeners;
    current.controllerCreated = !!manager.hasChannelController?.() || !!manager._channelController;
    out.push(current);
    try { manager.closeSession?.('case-' + n); } catch { /* 有的用例没建成 */ }
  }
  current = null;
  // 本机相关的绝对路径（PowerShell、Git Bash、Node）统一换成占位符，快照可跨机器比较。
  let json = JSON.stringify(out, null, 1);
  const machine = new Map();
  for (const c of out) for (const r of c.spawns) {
    if (r.mode === 'pty' && r.file) machine.set(r.file, '<POWERSHELL>');
    if (r.env.CLAUDE_CODE_GIT_BASH_PATH) machine.set(r.env.CLAUDE_CODE_GIT_BASH_PATH, '<GITBASH>');
  }
  machine.set(process.execPath, '<NODE>');
  for (const [value, label] of machine) {
    for (const form of [JSON.stringify(value).slice(1, -1), JSON.stringify(JSON.stringify(value).slice(1, -1)).slice(1, -1)]) json = json.split(form).join(label);
  }
  fs.writeFileSync(outFile, json);
  for (const id of manager.openLeases?.keys() || []) { try { manager._releaseOpenSession(id); } catch {} }
  try { manager.openOwners?.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(0);
})().catch(error => { console.error(error && error.stack || error); process.exit(1); });
