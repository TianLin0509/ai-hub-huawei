'use strict';
// 组件一键卸载（2026-12-21，用户要求：有部门通报员工装了外部 Agent 有信息安全顾虑）。
//
// 只卸 HUB-H 自己装的：凭安装登记判断——CLI 看 <tools 根>/installed.json（core/cli-tools/registry.js），
// WeLink CLI 看助理数据目录 tools/welink-cli（welink-install.js 装到这里），PPT Doctor 看 <数据目录>/tools/ppt-doctor/install-<uuid>。
// 别处装的（npm 全局、官方安装器、系统安装的 CodeAgent）只列路径和官方卸载方法，一个文件都不动。
//
// 删什么：程序目录、安装登记、HUB-H 写过的用户 PATH 和设置里的路径；登录凭据目录由用户在界面上勾选（默认勾上），
// 只认这里算出来的路径，界面传任意路径进来一律不删。删之前先查占用：Hub 会话在用的让用户先关会话（走正常关闭），
// 不是 Hub 起的进程只列名字和 PID，这里从不结束任何进程。
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

// 外部 Agent：「卸载全部外部 Agent」一次处理的范围。CodeAgent 是公司内源 Agent，不在此列。
// creds(h, d)：h 是用户目录，d 是 Hub 数据目录。cli 为 null 表示 HUB-H 从不安装它（只检测）。
const AGENTS = [
  { id: 'claude', name: 'Claude Code', cli: 'claude', spec: 'claude', exe: ['claude'], pkg: '@anthropic-ai/claude-code',
    creds: (h, d, env) => [[env.CLAUDE_CONFIG_DIR || path.join(h, '.claude'), '登录凭据与配置（含历史会话、技能）', '.claude'], [path.join(h, '.claude.json'), '账号与项目设置'], [path.join(h, '.claude-profiles'), 'Hub 多账号档案']] },
  { id: 'codex', name: 'Codex CLI', cli: 'codex', spec: 'codex', exe: ['codex'], pkg: '@openai/codex',
    creds: (h, d, env) => [[env.CODEX_HOME || path.join(h, '.codex'), '登录凭据与配置（含历史会话）', '.codex']] },
  { id: 'dsh', name: 'DSH', cli: 'dsh', spec: 'dsh', exe: ['dsh'], pkg: '@deepseek-ai/dsh', creds: h => [[path.join(h, '.dsh'), '登录凭据与配置']] },
  { id: 'kimi', name: 'Kimi Code', cli: 'kimi', spec: 'kimi', exe: ['kimi'], creds: h => [[path.join(h, '.kimi-code'), '登录凭据与配置']] },
  { id: 'qwen', name: 'Qwen Code', cli: 'qwen', exe: ['qwen'], pkg: '@qwen-code/qwen-code', creds: (h, d) => [[path.join(h, '.qwen'), '登录凭据与配置'], [path.join(d, 'qwen'), 'Hub 里 Qwen 会话的记录']] },
  { id: 'opencode', name: 'OpenCode', cli: 'opencode', exe: ['opencode'], pkg: 'opencode-ai',
    creds: h => [[path.join(h, '.local', 'share', 'opencode'), '登录凭据与会话记录'], [path.join(h, '.config', 'opencode'), '配置']] },
  { id: 'hermes', name: 'Hermes', cli: 'hermes', exe: ['hermes'], creds: (h, d) => [[path.join(h, '.hermes'), '登录凭据与配置'], [path.join(d, 'hermes'), 'Hub 里 Hermes 会话的记录']] },
  { id: 'pi', name: 'pi', cli: 'pi', spec: 'pi', exe: ['pi'], pkg: '@mariozechner/pi-coding-agent', creds: h => [[path.join(h, '.pi'), '登录凭据与配置']] },
  { id: 'zcode', name: 'ZCode', cli: 'zcode', exe: ['zcode'], creds: (h, d) => [[path.join(h, '.zcode'), '登录凭据与配置'], [path.join(d, 'zcode'), 'Hub 里 ZCode 会话的记录']] },
  { id: 'gemini', name: 'Gemini CLI', cli: null, spec: 'gemini', exe: ['gemini'], pkg: '@google/gemini-cli', creds: h => [[path.join(h, '.gemini'), '登录凭据与配置']] },
  { id: 'antigravity', name: 'Antigravity', cli: null, spec: 'antigravity', exe: ['agy'], creds: () => [] },
];
// 其他组件：可以单独卸，不算外部 Agent（PPT、WeLink、Claude Code 等也要用 Git / Node）。
const TOOLS = [
  { id: 'git', name: 'Git for Windows', cli: 'git', exe: ['git', 'bash', 'sh'], usedBy: 'Claude Code 用它执行命令' },
  { id: 'node', name: 'Node.js', cli: 'node', exe: ['node'], usedBy: 'DSH、pi 等要用它' },
  { id: 'welink', name: 'WeLink CLI', exe: ['welink-cli'] },
  { id: 'ppt-doctor', name: 'PPT Doctor', exe: ['ppt-doctor'] },
  { id: 'codeagent', name: 'CodeAgent' },
];
// 哪些 Hub 会话类型在用这个 Agent（kind 去掉 -resume 后比）：会话开着就算在用，不靠进程命令行猜（Node 承载的 DSH、pi 命令行里不一定有完整路径）。
const SESSION_KINDS = { claude: ['claude', 'deepseek-claude', 'deepseek-legacy'], codex: ['codex', 'deepseek'], dsh: ['deepseek-acp'], kimi: ['kimi'], qwen: ['qwen'],
  zcode: ['glm'], pi: ['pi'], opencode: ['opencode'], hermes: ['hermes'], gemini: ['gemini'] };
const ALL = [...AGENTS.map(a => ({ ...a, agent: true })), ...TOOLS];
const byId = new Map(ALL.map(c => [c.id, c]));
const AGENT_IDS = AGENTS.map(a => a.id);

const lower = p => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
const norm = p => lower(path.resolve(String(p))).replace(/[\\/]+$/, '');
const isInside = (child, parent) => { const c = norm(child), p = norm(parent); return c === p || c.startsWith(p + path.sep.toLowerCase()) || c.startsWith(p + '/'); };
// 只有「确实不存在」才算没有；读不了（权限等）当作存在，删除时如实报错，不悄悄跳过。
const exists = p => { try { fs.lstatSync(p); return true; } catch (error) { return !(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')); } };

// 目录大小：凭据目录可能有几十万个文件（~/.claude 的历史会话），最多数 2 秒 / 20 万项，数不完标「至少」。
async function sizeOf(target, { budgetMs = 2000, maxEntries = 200000 } = {}) {
  const t0 = Date.now();
  let bytes = 0, entries = 0, partial = false;
  const stack = [target];
  while (stack.length) {
    if (Date.now() - t0 > budgetMs || entries > maxEntries) { partial = true; break; }
    const p = stack.pop();
    let st;
    try { st = await fs.promises.lstat(p); } catch { continue; }
    entries++;
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      let names = [];
      try { names = await fs.promises.readdir(p); } catch { continue; }
      for (const n of names) stack.push(path.join(p, n));
    } else bytes += st.size;
  }
  return { bytes, partial };
}

// 本机进程（PID、父 PID、名字、程序路径、命令行）。查不到返回 null，调用方按「判不准」处理。
function listProcesses() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: 20000, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const raw = JSON.parse(String(stdout || '[]'));
        const list = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map(p => ({ pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId), name: String(p.Name || ''), exe: String(p.ExecutablePath || ''), cmd: String(p.CommandLine || '') }));
        resolve(list.length ? list : null);   // 一个进程都没列出来不可能是真的（至少有 Hub 自己）：按「查不到」处理
      } catch { resolve(null); }
    });
  });
}

// 用户 PATH（HKCU\Environment\Path）里去掉指向 dir 之内的项，reg.exe 读写原值（%VAR% 不展开）。
const runReg = (args) => new Promise((resolve, reject) => execFile('reg.exe', args, { windowsHide: true, encoding: 'utf8', timeout: 15000 }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(String(stdout || ''))));
async function removeUserPathUnder(dir, { run = runReg } = {}) {
  if (process.platform !== 'win32' && run === runReg) return { removed: [] };
  let value = '', type = 'REG_EXPAND_SZ';
  try {
    const hit = (await run(['query', 'HKCU\\Environment', '/v', 'Path'])).split(/\r?\n/).map(line => line.match(/^\s*Path\s+(REG_(?:EXPAND_)?SZ)\s+(.*?)\s*$/i)).find(Boolean);
    if (!hit) return { removed: [] };
    type = hit[1].toUpperCase(); value = hit[2];
  } catch (error) {
    if (/unable to find|找不到/i.test(`${error.stderr || ''}${error.message || ''}`)) return { removed: [] };
    throw new Error('读不到用户 PATH，没能去掉 HUB-H 加的那一项');
  }
  const items = value.split(';');
  const keep = [], removed = [];
  for (const item of items) {
    const t = item.trim().replace(/^"(.*)"$/, '$1');   // 带空格的路径可能被加了引号
    if (t && !t.includes('%') && path.isAbsolute(t) && isInside(t, dir)) removed.push(t); else keep.push(item);
  }
  if (!removed.length) return { removed };
  await run(['add', 'HKCU\\Environment', '/v', 'Path', '/t', type, '/d', keep.filter(i => i.trim()).join(';'), '/f']);
  return { removed };
}
// 安装时 addUserPath 也把目录加进了 Hub 进程自己的 PATH（之后起的会话会继承），一并去掉。
function removeProcessPathUnder(dir, env = process.env) {
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path');
  if (!key) return 0;
  const items = String(env[key] || '').split(';');
  const bare = t => t.trim().replace(/^"(.*)"$/, '$1');
  const keep = items.filter(t => !(bare(t) && path.isAbsolute(bare(t)) && isInside(bare(t), dir)));
  if (keep.length !== items.length) env[key] = keep.join(';');
  return items.length - keep.length;
}

function createComponentUninstaller(deps = {}) {
  const env = deps.env || process.env;
  const home = () => deps.homeDir || env.CLAUDE_HUB_HOME_DIR || env.USERPROFILE || env.HOME || os.homedir();
  const dataDir = () => deps.dataDir ? (typeof deps.dataDir === 'function' ? deps.dataDir() : deps.dataDir) : require('./data-dir').getHubDataDir();
  const registry = deps.registry || require('./cli-tools/registry');
  const processes = deps.processes || listProcesses;
  const sessions = deps.sessions || (() => []);            // [{ id, title, pid }]：Hub 自己起的会话和它的根进程 PID
  const assistant = deps.assistant || (() => null);
  const userCandidates = deps.userCandidates || defaultUserCandidates;
  const regRun = deps.regRun;
  const rm = deps.rm || (p => fs.promises.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const stat = deps.statSync || (p => fs.statSync(p));
  let busy = false;

  // 别处装的同一工具。查不了时返回 null（调用方按「判不准」锁住凭据，不默认删）。
  function defaultUserCandidates(spec) {
    try {
      return require('./harness-locator').quickAll(spec, { env }).filter(c => c && c.source !== 'hub-managed' && c.path)
        .map(c => ({ path: c.path, source: c.source, sourceLabel: c.sourceLabel || c.source }));
    } catch { return null; }
  }
  // 定位中心没有规格的 Agent（Qwen、OpenCode、Hermes、ZCode）：在 PATH、npm 全局、~/.local/bin 里按命令名找。
  function scanCandidates(c) {
    const h = home();
    const key = Object.keys(env).find(k => k.toLowerCase() === 'path');
    const dirs = [...String((key && env[key]) || '').split(path.delimiter), env.APPDATA ? path.join(env.APPDATA, 'npm') : path.join(h, 'AppData', 'Roaming', 'npm'), path.join(h, '.local', 'bin')]
      .map(d => d.trim().replace(/^"|"$/g, '')).filter(d => d && path.isAbsolute(d));
    const out = [], seen = new Set();
    for (const d of dirs) for (const name of c.exe || []) for (const ext of ['.exe', '.cmd', '.bat']) {
      const f = path.join(d, name + ext), k = norm(f);
      if (seen.has(k)) continue; seen.add(k);
      try { if (stat(f).isFile()) out.push({ path: f, source: /[\\/]npm$/i.test(d) ? 'npm-prefix' : 'path', sourceLabel: /[\\/]npm$/i.test(d) ? 'npm 全局目录' : 'PATH' }); }
      catch (error) { if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) return null; }   // 读不了（权限等）：判不准，按 null 锁住凭据
    }
    return out;
  }
  // 不能整目录删的位置：用户目录及其常用子目录、Hub 数据目录、各 tools 根、盘根，以及它们的上级。
  function protectedDirs() {
    const h = home();
    let roots = [];
    try { roots = registry.toolsRoots(env); } catch { roots = []; }
    return [h, ...['Documents', 'Desktop', 'Downloads', 'Pictures', 'Videos', 'Music', 'OneDrive', 'AppData', path.join('AppData', 'Roaming'), path.join('AppData', 'Local'), '.local', path.join('.local', 'bin'), '.config', path.join('.local', 'share')].map(n => path.join(h, n)),
      dataDir(), ...roots];
  }
  function isProtected(p) {
    const r = norm(p);
    if (r.length < 6 || norm(path.parse(r).root) === r) return true;
    // 配置目录和安装根可以由环境变量指定。即使末级恰好叫 .claude，也不能整删用户项目里的文件。
    const work = path.join(dataDir(), 'workspaces', 'user');
    if (isInside(p, work) || isInside(work, p)) return true;
    if (exists(work) && exists(p)) {
      try {
        const target = fs.realpathSync.native(p), root = fs.realpathSync.native(work);
        if (isInside(target, root) || isInside(root, target)) return true;
      } catch { return true; }
    }
    return protectedDirs().some(d => isInside(d, p));   // p 等于或是受保护目录的上级
  }

  // 某个 CLI 组件在各 tools 根下的 Hub 安装：整个 <根>/<id>/ 都是安装器建的（版本目录、旁装目录、DSH 拼接目录、pi 的 npm 兜底）。
  function cliInstalls(id) {
    const out = [];
    for (const root of registry.toolsRoots(env)) {
      const rec = registry.readInstalled(root).tools[id];
      const dir = path.join(root, id);
      if (rec && exists(dir)) out.push({ root, dir, version: rec.version });
      else if (rec) out.push({ root, dir: null, version: rec.version });  // 只剩登记：也要清掉
    }
    return out;
  }
  function welinkInstall() {
    const a = assistant();
    if (!a || !a.dir) return null;
    const dir = path.join(a.dir, 'tools', 'welink-cli');
    if (!exists(dir)) return null;
    const settings = (typeof a.settings === 'function' ? a.settings() : null) || {};
    const versions = (() => { try { return fs.readdirSync(dir).filter(n => /^\d/.test(n)); } catch { return []; } })();
    return { dir, version: versions.sort().pop() || '', settingPath: settings.cliPath && isInside(settings.cliPath, dir) && !settings.cliPathManual ? settings.cliPath : '' };
  }
  function doctorInstall() {
    const dir = path.join(dataDir(), 'tools', 'ppt-doctor');
    if (!exists(dir)) return null;
    const installs = (() => { try { return fs.readdirSync(dir).filter(n => /^install-[0-9a-f-]{36}$/i.test(n)); } catch { return []; } })();
    if (!installs.length) return null;
    return { dir };
  }
  function howTo(c, cand) {
    const src = cand.source || '';
    if (/npm|pnpm/.test(src) && c.pkg) return `在命令行执行：npm uninstall -g ${c.pkg}`;
    if (src === 'uninstall-key' || c.id === 'codeagent') return '在 Windows 设置 › 应用 里找到它卸载';
    if (src === 'official') return `用它的官方卸载方式卸载（程序文件 ${cand.path}）`;
    return `用当初安装它的方式卸载（程序在 ${path.dirname(cand.path)}）`;
  }

  // 一个组件的现状：HUB-H 装的哪些、别处装的哪些、凭据目录（不算大小，打开确认框时再算）。
  function describe(id) {
    const c = byId.get(id);
    if (!c) return null;
    const programs = [], records = [], extra = [];
    let version = '';
    if (c.cli) {
      for (const hit of cliInstalls(c.cli)) {
        if (hit.dir) programs.push(hit.dir);
        records.push({ kind: 'cli-ledger', root: hit.root, id: c.cli });
        version = version || hit.version;
      }
    } else if (id === 'welink') {
      const w = welinkInstall();
      if (w) { programs.push(w.dir); version = w.version; extra.push({ kind: 'user-path', dir: w.dir }); if (w.settingPath) extra.push({ kind: 'welink-setting' }); }
    } else if (id === 'ppt-doctor') {
      const d = doctorInstall();
      if (d) { programs.push(d.dir); extra.push({ kind: 'doctor-setting', dir: d.dir }); }
    }
    const hub = programs.length > 0 || records.length > 0;
    const spec = c.spec || (id === 'codeagent' ? 'codeagent' : id === 'node' ? 'node' : null);
    const found = spec ? userCandidates(spec) : c.agent ? scanCandidates(c) : [];
    const detectFailed = found == null;
    const others = (found || []).filter(o => !programs.some(p => isInside(o.path, p))).map(o => ({ ...o, howTo: howTo(c, o) }));
    const h = home(), d = dataDir();
    const credentials = (c.creds ? c.creds(h, d, env) : []).filter(([p]) => exists(p)).map(([p, label, std]) => {
      // 凭据不让删的几种情况（界面锁住，主进程也拒绝）：
      // 别处装的同一工具还在（共用这份登录信息）；查不清有没有别处装的；目录里装着别处装的程序（Kimi 官方装在 ~/.kimi-code/bin）；
      // 环境变量把它指到了非标准位置（可能是 Documents 之类的普通目录）；落在用户目录、数据目录等不能整删的位置上。
      const lockReason = others.some(o => isInside(o.path, p)) ? '这里有不是 HUB-H 装的程序，不能删'
        : others.length ? `这台电脑还有不是 HUB-H 装的 ${c.name}（${others[0].path}）在用这些登录信息，不能删`
        : detectFailed ? '查不清这台电脑有没有别处装的同一工具，为免删坏，先不删'
        : std && path.basename(p).toLowerCase() !== std ? '这是环境变量指定的非标准位置，HUB-H 不整目录删，需要时请手动处理'
        : isProtected(p) ? '这个位置不能整目录删除' : '';
      return { path: p, label, defaultOn: hub && !lockReason, locked: !!lockReason, lockReason };
    });
    return { id, name: c.name, agent: !!c.agent, hub, installable: !!c.cli || id === 'welink' || id === 'ppt-doctor', version, programs, records, extra, others, credentials, usedBy: c.usedBy || '' };
  }

  function inventory() { return { components: ALL.map(c => describe(c.id)) }; }

  // 确认框要的：每项大小 + 占用情况。
  async function plan(ids, { credentials = null } = {}) {
    const list = ids.map(describe).filter(Boolean);
    for (const item of list) {
      item.programSizes = await Promise.all(item.programs.map(p => sizeOf(p)));
      for (const cr of item.credentials) Object.assign(cr, await sizeOf(cr.path));
    }
    const usage = await inUseSettled(list, credentials ? { credentialPaths: credentials } : { withCredentials: true });
    return { items: list, usage };
  }

  // 谁在用：进程的程序路径或命令行落在要删的目录里；勾了凭据时，同名程序（claude.exe 等）也算在用。
  // Hub 会话：进程是某个会话根进程或其子孙。其余算「不是 Hub 起的」，只报告、不结束。
  async function inUse(list, { withCredentials = true, credentialPaths = null } = {}) {
    const procs = await processes();
    if (!procs) return { unknown: true, sessions: [], foreign: [] };
    const parent = new Map(procs.map(p => [p.pid, p.ppid]));
    const roots = new Map();   // pid → 用它的全部会话（共享 serve 时多个会话同一个 PID）
    for (const s of sessions() || []) if (s && s.pid) { const k = Number(s.pid); roots.set(k, [...(roots.get(k) || []), s]); }
    const sessionsOf = pid => { const seen = new Set(); for (let p = pid; p && !seen.has(p); p = parent.get(p)) { seen.add(p); if (roots.has(p)) return roots.get(p); } return null; };
    // 路径出现在程序路径或命令行里：后面跟分隔符、引号、空格或行尾才算（不把 claude2 当成 claude）。
    const mentions = (text, target) => {
      const t = lower(path.resolve(target)).split('\\').join('/');
      let i = text.indexOf(t);
      while (i >= 0) { const ch = text[i + t.length]; if (ch === undefined || /[\/"'\s;]/.test(ch)) return true; i = text.indexOf(t, i + 1); }
      return false;
    };
    const self = new Set([process.pid]);
    // Hub 主进程自己起的后台子进程（装完立刻跑的 claude --version 版本探测等，不属于任何会话）：单独归一类，调用方先等它们结束。
    const hubPid = deps.hubPid || process.pid;
    const inHubTree = pid => { const seen = new Set(); for (let p = parent.get(pid); p && !seen.has(p); p = parent.get(p)) { seen.add(p); if (p === hubPid) return true; } return false; };
    const hubBackground = [];
    const hits = new Map();
    for (const item of list) {
      const dirs = [...item.programs];
      const creds = item.credentials.filter(c => !c.locked && (credentialPaths ? credentialPaths.some(x => norm(x) === norm(c.path)) : withCredentials && c.defaultOn)).map(c => c.path);
      const meta = byId.get(item.id) || {};
      const names = (meta.exe || []).map(n => lower(n));
      const pkg = creds.length && meta.pkg ? lower(meta.pkg) : '';
      for (const p of procs) {
        if (self.has(p.pid)) continue;
        const text = lower(`${p.exe}\n${p.cmd}`).split('\\').join('/');
        const base = lower(p.name).replace(/\.(exe|cmd)$/, '');
        const ref = [...dirs, ...creds].some(d => mentions(text, d))
          || (creds.length && names.includes(base))                       // 勾了凭据：同名程序（别处装的 claude.exe）也在用这些登录信息
          || (pkg && text.includes(pkg))                                    // node 承载的 npm 版（命令行里有包名）
          || (!p.exe && !p.cmd && names.includes(base));                    // 管理员权限的进程读不到路径和命令行：按名字保守算在用
        if (ref) hits.set(p.pid, { pid: p.pid, name: p.name, component: item.id });
      }
    }
    const sessionsHit = new Map(), foreign = [];
    // 开着的这类 Hub 会话：不管进程命令行认不认得出来，都算在用（只算有活进程的）。
    for (const s of sessions() || []) {
      if (!s || !s.pid || !s.kind) continue;
      const base = String(s.kind).replace(/-resume$/, '');
      for (const item of list) if ((SESSION_KINDS[item.id] || []).includes(base) && (item.programs.length || item.credentials.length)) {
        const e = sessionsHit.get(s.id) || { id: s.id, title: s.title || '未命名会话', components: new Set() }; e.components.add(item.id); sessionsHit.set(s.id, e);
      }
    }
    for (const h of hits.values()) {
      const list2 = sessionsOf(h.pid);
      if (list2) for (const s of list2) { const e = sessionsHit.get(s.id) || { id: s.id, title: s.title || '未命名会话', components: new Set() }; e.components.add(h.component); sessionsHit.set(s.id, e); }
      else if (inHubTree(h.pid)) hubBackground.push(h);
      else foreign.push(h);
    }
    return { unknown: false, sessions: [...sessionsHit.values()].map(s => ({ ...s, components: [...s.components] })), foreign, hubBackground };
  }

  // 只有 Hub 后台子进程在用时等一会儿（版本探测几秒就退）；最多等 waitMs，还在就如实返回。
  async function inUseSettled(list, opts) {
    const waitMs = deps.hubBackgroundWaitMs != null ? deps.hubBackgroundWaitMs : 10000;
    let usage = await inUse(list, opts);
    for (const end = Date.now() + waitMs; !usage.unknown && usage.hubBackground.length && !usage.sessions.length && !usage.foreign.length && Date.now() < end;) {
      await new Promise(r => setTimeout(r, 1000));
      usage = await inUse(list, opts);
    }
    return usage;
  }

  // 安全闸：只删这几类位置，别的一律拒绝（防界面或后续改动传错路径）。
  function allowedTarget(p, item) {
    if (!p || !path.isAbsolute(p)) return false;
    const r = norm(p), h = norm(home());
    if (r === h || isProtected(p)) return false;
    if (item.programs.some(x => norm(x) === r)) return true;
    if (item.hub && item.credentials.some(c => !c.locked && norm(c.path) === r)) return true;   // 不是 HUB-H 装的：凭据也不动
    return false;
  }
  async function removePath(p) {
    let st;
    try { st = await fs.promises.lstat(p); }
    catch (error) { return error.code === 'ENOENT' ? { path: p, ok: true, gone: true } : { path: p, ok: false, error: '读不到这个位置：' + (error.code || error.message) }; }
    let target = '';
    try {
      // 目录链接只摘链接，不穿透到目标目录；报告里写明目标数据还在。
      if (st.isSymbolicLink()) { target = await fs.promises.readlink(p).catch(() => '?'); await fs.promises.unlink(p).catch(async () => fs.promises.rmdir(p)); }
      else await rm(p);
    } catch (error) { return { path: p, ok: false, error: error.code === 'EBUSY' || error.code === 'EPERM' ? '有文件被占用' : error.message }; }
    if (exists(p)) return { path: p, ok: false, error: '有文件被占用，没删干净' };
    return target ? { path: p, ok: true, linkOnly: true, target } : { path: p, ok: true };
  }

  // 执行卸载。credentials：用户勾选的凭据路径（只认 describe 算出来的）。返回逐项结果和报告。
  async function uninstall({ ids = [], credentials = [], onProgress = () => {} } = {}) {
    if (busy) return { ok: false, error: '上一次卸载还没结束' };
    busy = true;
    const startedAt = Date.now();
    try {
      // 这台电脑上根本没有的（既不是 HUB-H 装的、也没有别处装的）不进结果和报告，免得「卸载全部」完成页列一串「没有要删的」。
      const list = ids.map(describe).filter(i => i && (i.hub || i.others.length));
      const usage = await inUseSettled(list, { credentialPaths: credentials });
      if (usage.unknown) return { ok: false, error: '查不到哪些程序在运行，为免删坏，这次没有卸载。请稍后重试', usage };
      if (usage.sessions.length || usage.foreign.length || usage.hubBackground.length) return { ok: false, blocked: true, usage, error: '有程序正在使用要卸载的组件' };
      const results = [];
      for (const [index, item] of list.entries()) {
        onProgress({ index, total: list.length, id: item.id, name: item.name });
        const r = { id: item.id, name: item.name, hub: item.hub, removed: [], failed: [], notes: [] };
        if (item.hub) {
          for (const p of item.programs) {
            if (!allowedTarget(p, item)) { r.failed.push({ path: p, error: '不在允许删除的位置' }); continue; }
            const x = await removePath(p);
            (x.ok ? r.removed : r.failed).push(x);
          }
          // 程序没删干净就停：凭据、登记都不动，关掉占用后整项再卸一次。
          if (!r.failed.length) {
            for (const c of item.credentials) {
              if (c.locked || !credentials.some(x => norm(x) === norm(c.path))) continue;   // 锁住的界面不让勾，硬传也跳过
              if (!allowedTarget(c.path, item)) { r.failed.push({ path: c.path, error: c.lockReason || '不在允许删除的位置' }); continue; }
              const x = await removePath(c.path);
              (x.ok ? r.removed : r.failed).push({ ...x, credential: true });
              if (x.ok && !x.linkOnly) {
                try { (deps.marks || require('./component-uninstall-marks')).markRemoved([c.path], item.id, dataDir()); }
                catch (error) { r.notes.push('没记下「别再重建」，Hub 可能会重新建出一个只含 Hub 设置的空配置目录：' + error.message); }
              }
            }
          }
          // 登记：程序和勾选的凭据都删干净了才去掉；删不掉的留着登记，下次还能再点卸载。
          if (!r.failed.length) {
            for (const rec of item.records) {
              try {
                const cur = registry.readInstalled(rec.root);
                if (cur.tools[rec.id]) { delete cur.tools[rec.id]; registry.writeInstalled(rec.root, cur); r.notes.push('已去掉 HUB-H 安装登记'); }
              } catch (error) { r.failed.push({ path: path.join(rec.root, 'installed.json'), error: '安装登记没改成：' + (error.code || error.message) }); }
            }
            for (const ex of item.extra) {
              if (ex.kind === 'user-path') {
                removeProcessPathUnder(ex.dir, deps.processEnv || process.env);
                try { const p = await removeUserPathUnder(ex.dir, regRun ? { run: regRun } : {}); if (p.removed.length) r.notes.push(`已从用户 PATH 去掉 ${p.removed.length} 项`); }
                catch (error) { r.failed.push({ path: '用户 PATH', error: error.message }); }
              }
              if (ex.kind === 'welink-setting') { try { assistant()?.setSettings?.({ cliPath: '' }); } catch (error) { r.notes.push('助理设置里的路径没清掉：' + error.message); } }
              if (ex.kind === 'doctor-setting') {
                try {
                  const a = assistant(), cur = a?.settings?.()?.ppt?.doctorExe || '';
                  if (cur && isInside(cur, ex.dir)) { a.setSettings({ ppt: { doctorExe: '' } }); if (a.ppt?.doctor) a.ppt.doctor.cached = null; }
                } catch (error) { r.notes.push('PPT 设置里的路径没清掉：' + error.message); }
              }
            }
          }
        } else if (item.others.length) r.notes.push('不是 HUB-H 装的，没有动');
        results.push(r);
      }
      try { deps.afterUninstall?.(results); } catch (error) { console.warn('[component-uninstall] 收尾刷新失败：' + error.message); }
      const out = { ok: results.every(r => !r.failed.length), results, ms: Date.now() - startedAt };
      out.report = report(out);
      return out;
    } finally { busy = false; }
  }

  // 卸载报告：纯文本，用户目录打码成 %USERPROFILE%，可以直接交给 IT。
  function report(out) {
    // 用户目录一律打码（路径、错误信息、备注里都可能带），大小写和斜杠方向都认。
    const hr = path.resolve(home()), pat = new RegExp(hr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\\/g, '[\\\\/]'), 'gi');
    const mask = v => String(v == null ? '' : v).replace(pat, '%USERPROFILE%');
    const lines = [`HUB-H 组件卸载报告 · ${new Date(deps.now ? deps.now() : Date.now()).toLocaleString('zh-CN', { hour12: false })}`];
    for (const r of out.results) {
      lines.push(`\n${r.name}：${r.failed.length ? '没卸干净' : r.hub || r.removed.length ? '已卸载' : '不是 HUB-H 安装，未动'}`);
      for (const x of r.removed) lines.push(x.linkOnly ? `  已移除链接 ${mask(x.path)}，目标数据仍保留在 ${mask(x.target)}` : `  已删除 ${mask(x.path)}`);
      for (const x of r.failed) lines.push(`  没删掉 ${mask(x.path)}：${mask(x.error)}`);
      for (const n of r.notes) lines.push(`  ${mask(n)}`);
    }
    return lines.join('\n');
  }

  return { inventory, describe, plan, inUse, uninstall, report, get busy() { return busy; } };
}

module.exports = { createComponentUninstaller, AGENT_IDS, AGENTS, TOOLS, SESSION_KINDS, removeUserPathUnder, removeProcessPathUnder, sizeOf, listProcesses, isInside };
