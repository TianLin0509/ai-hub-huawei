'use strict';
// DSH 冷启动 A/B：两个代码根交替启动，只走到 ACP initialize，不发 session/new 和任何模型请求。
// 隔离测试用法：
//   node dsh-init-ab.cjs --base <基线代码根> --cand <候选代码根> --entry <dsh lib/bin.js> --out <新的结果目录>
//     [--runs 20] [--timeout-ms 150000] [--budget-min 120] [--modules <node_modules>] [--inner]
// 依赖（js-yaml 等）由 NODE_PATH 提供。stdout 只给不超过 4KB 的无路径汇总；脱敏明细留在 --out。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const cp = require('node:child_process');
const { createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');

const DSH_VERSION = '0.4.0-rc.1';
const MARK = 'INITAB_RESULT ';
const SIDES = ['base', 'cand'];
const SLOW_MS = 30000;

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (['inner', 'sample'].includes(key)) out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

// ---------- 脱敏 ----------
// 只保留像错误说明的行；堆栈帧、源码摘录一律丢弃，路径、网址、长串、邮箱、地址替换掉。
function scrub(line) {
  const text = String(line).replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!/(error|warn|fail|timeout|timed out|denied|refused|ERR_|\bE[A-Z]{3,}\b)/i.test(text)) return null;
  if (/^(at |\^|\d+\s*\||>)/.test(text) || /[{};]\s*$|=>|\b(const|let|function|return|require|import|throw)\b/.test(text)) return null;
  return text
    .replace(/(file|https?|wss?):\/\/[^\s'")]+/gi, '<url>')
    .replace(/[A-Za-z]:[\\/][^'"\n]*?(?=['"]|$)/g, '<path>')
    .replace(/\\\\[^\s'"]+|(?:\.{0,2}\/)[\w.@-]+(?:\/[\w.@-]*)+/g, '<path>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<mail>')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<addr>')
    .replace(/\b(sk-[\w.-]+|[A-Za-z0-9+_=-]{24,})\b/g, '<token>')
    .slice(0, 160);
}
const codesOf = lines => [...new Set(lines.join('\n').match(/\b(ERR_[A-Z_]+|E(?:ADDRINUSE|ACCES|PERM|NOENT|BUSY|CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|MFILE|EXIST|PIPE|AGAIN)|MODULE_NOT_FOUND|[A-Z][a-z]+Error)\b/g) || [])];

// ---------- 进程与 CPU ----------
function cpuTimes() {
  return os.cpus().reduce((sum, { times }) => {
    const total = Object.values(times).reduce((a, b) => a + b, 0);
    return { total: sum.total + total, idle: sum.idle + times.idle };
  }, { total: 0, idle: 0 });
}
const busy = (a, b) => (b.total > a.total ? Math.round(100 * (1 - (b.idle - a.idle) / (b.total - a.total))) : null);

// 全部进程：pid、父进程、创建时间、累计 CPU 毫秒。查不到返回 null（回收状态记为未核实）。
function processTable() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const script = "Get-CimInstance Win32_Process | ForEach-Object { '{0},{1},{2},{3}' -f $_.ProcessId,$_.ParentProcessId," +
    '$(if($_.CreationDate){$_.CreationDate.Ticks}else{0}),[long](($_.KernelModeTime+$_.UserModeTime)/10000) }';
  return new Promise(resolve => cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
    { windowsHide: true, timeout: 20000, maxBuffer: 1 << 24 }, (error, stdout) => {
      if (error) return resolve(null);
      resolve(stdout.trim().split(/\r?\n/).map(row => {
        const [pid, ppid, born, cpu] = row.split(',').map(Number);
        return { pid, ppid, born, cpu };
      }));
    }));
}
function treeOf(table, root) {
  const found = table.filter(p => p.pid === root);
  for (let i = 0; i < found.length; i++) {
    for (const p of table) if (p.ppid === found[i].pid && p.born >= found[i].born && !found.some(f => f.pid === p.pid)) found.push(p);
  }
  return found;
}

// ---------- 单次冷启动（独立 node 进程） ----------
async function sample(o) {
  const work = o.work;
  const out = { ok: false, kind: 'setup', ms: null, stderr: [], codes: [] };
  const raw = [];
  let host, requests = 0;
  const seen = new Map();
  let bornFloor = Infinity;
  const server = http.createServer((req, res) => { requests++; res.end('{"data":[]}'); });
  const timers = [];
  let probing = Promise.resolve();
  const probe = () => (probing = probing.then(async () => {
    const pid = host?.client?.proc?.pid || out.pid;
    if (!pid) return;
    const table = await processTable();
    if (!table) return;
    const tree = treeOf(table, pid);
    for (const p of tree) seen.set(p.pid + ':' + p.born, p);
    if (tree.length) out.dshCpuMs = tree.reduce((sum, p) => sum + p.cpu, 0);
  }));
  try {
    await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
    const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1';
    const home = path.join(work, 'userhome');
    const dataDir = path.join(work, 'hubdata');
    const cwd = path.join(work, 'project');
    for (const dir of [dataDir, cwd]) fs.mkdirSync(dir, { recursive: true });
    for (const [folder, name] of [['.dsh', 'ab-dsh-skill'], ['.agents', 'ab-agents-skill']]) {
      const dir = path.join(home, folder, 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: startup fixture\n---\nReturn OK.\n');
    }
    const fixture = path.join(work, 'mcp-fixture.js');
    const started = path.join(work, 'mcp-started');
    fs.writeFileSync(fixture, 'require("fs").writeFileSync(' + JSON.stringify(started) + ',"1");process.stdin.resume();');
    fs.writeFileSync(path.join(home, '.dsh', 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'ab-personal-mcp',
      name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'abfixture', transport: 'stdio', command: process.execPath, args: [fixture] } }] }]));

    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.NODE_PATH; // 缓存依赖只给本测试装载代码用，不带进 DSH 子进程。
    for (const key of ['TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_HUB_DATA_DIR', 'AI_HUB_CLI_TOOLS_DIR']) {
      env[key] = key === 'CLAUDE_HUB_DATA_DIR' ? dataDir : path.join(work, key);
      fs.mkdirSync(env[key], { recursive: true });
    }

    out.kind = 'build';
    const { buildAcpOptions } = require(path.join(o.root, 'core', 'acp-profiles'));
    const { DshCardHost } = require(path.join(o.root, 'core', 'dsh-card-host'));
    const { AcpClient } = require(path.join(o.root, 'main', 'acp-client'));
    const inner = o.inner ? { command: process.execPath, nodeArgs: [], env: {}, version: DSH_VERSION } : undefined;
    const options = buildAcpOptions('deepseek-acp', {
      id: 'init-ab', cwd, dshCardAcp: true, dshCardScope: 'a'.repeat(24), dshStreamTap: path.join(work, 'stream', 'tap.jsonl'),
      dshCliRuntime: { entryPath: o.entry, modules: o.modules, ...(inner ? { inner } : {}) },
    }, { companyCli: true, dshBackend: 'api', dshApiBaseUrl: baseURL, dshApiKey: 'mock', dshApiModel: 'mock-1',
      acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: o.entry } } } }, dataDir, env);
    const patch = JSON.parse(fs.readFileSync(options.launch.args[options.launch.args.indexOf('--patch') + 1], 'utf8'));
    const skills = patch.find(row => row.id === 'skill-filesystem')?.config || {};
    out.personalSkillRoots = ['dshHome', 'agentsHome'].filter(k => skills[k]).length;
    out.sessionTools = !!options.createSessionTools;

    host = new DshCardHost({ scope: 'init-ab', index: 0, tag: 'init-ab', createClient: clientOptions => {
      const client = new AcpClient(clientOptions);
      client.on('diagnostic', line => { if (raw.length < 400) raw.push(line); });
      return client;
    } });
    host.setLaunch({ ...options.launch, cwd: options.home });
    for (const at of new Set([SLOW_MS, o.timeoutMs - 10000])) if (at > 0 && at < o.timeoutMs) timers.push(setTimeout(probe, at));
    out.kind = 'initialize';
    // .NET 本地时间刻度，用来排除本次启动之前就存在的进程。
    bornFloor = (Date.now() - new Date().getTimezoneOffset() * 60000 - 1000) * 10000 + 621355968000000000;
    const before = cpuTimes();
    const from = performance.now();
    const pending = host.ensure();
    out.pid = host.pid;
    try {
      const init = await pending;
      out.ok = true;
      out.kind = 'ok';
      out.agent = String(init?.agentInfo?.version || '').replace(/[^\w.+-]/g, '').slice(0, 40);
    } finally {
      out.ms = Math.round(performance.now() - from);
      out.cpu = busy(before, cpuTimes());
    }
    await probe();
  } catch (error) {
    if (out.kind === 'initialize') {
      out.kind = error.timeoutMs || /超时/.test(error.message) ? 'timeout' : error.processExited ? 'exit' : 'protocol';
    }
    out.error = codesOf([String(error.name), String(error.code || ''), String(error.message)]).join('|') || 'Error';
    const exit = /ACP 进程退出 \((-?\d+|SIG\w+)\)/.exec(error.message || '');
    if (exit) out.exit = exit[1];
    const line = scrub('error ' + error.message);
    if (line) raw.push(line);
  } finally {
    timers.forEach(clearTimeout);
    await probing;
    const proc = host?.client?.proc;
    host?.stop();
    const stopped = performance.now();
    await pause(800); // 等 stderr 收尾和进程退出。
    const table = out.pid ? await processTable() : null;
    if (!table) out.recycle = out.pid ? 'unverified' : 'none';
    else {
      // 本次见过的进程，加上仍挂在 DSH 根进程号下的后代；按创建时间核对，避免 PID 复用误杀。
      const left = table.filter(p => seen.has(p.pid + ':' + p.born) || (p.ppid === out.pid && p.born >= bornFloor && p.pid !== process.pid));
      const record = (stage, entries) => {
        (out.stopChecks ||= []).push({ stage, elapsedMs: Math.round(performance.now()-stopped),
          rootExited: proc?.exitCode != null || proc?.signalCode != null,
          root: entries.some(p=>p.pid===out.pid), children: entries.filter(p=>p.pid!==out.pid).length });
      };
      record('initial',left);
      out.initialLeftover = left.length;
      out.recycle = 'unverified';
      {
        // Every sample gets the same five-second observation, even when the
        // first snapshot is empty. Never clean a PID that has been reused.
        for (const p of left) seen.set(p.pid+':'+p.born,p);
        const match = rows => rows.filter(p=>seen.has(p.pid+':'+p.born) && p.born>=bornFloor);
        await pause(Math.max(0,Math.ceil(5000-(performance.now()-stopped))));
        out.finalCheckStartMs = Math.round(performance.now()-stopped);
        const again = await processTable();
        if (again) {
          const remaining = match(again);
          record('five-seconds',remaining);
          out.leftover = remaining.length;
          out.recycle = remaining.length ? 'left' : 'clean';
          out.cleanup = [];
          for (const p of remaining) {
            const killed = cp.spawnSync('taskkill.exe', ['/pid', String(p.pid), '/f'], { windowsHide: true, stdio: 'ignore', timeout: 7000 });
            out.cleanup.push({root:p.pid===out.pid,status:killed.status,code:killed.error?.code});
          }
          if (remaining.length) {
            const after = await processTable();
            if (after) record('after-cleanup',match(after));
            else out.cleanupUnverified = true;
          }
        } else out.cleanupUnverified = true;
      }
    }
    delete out.pid;
    server.close();
    server.closeAllConnections();
    out.modelRequests = requests;
    out.mcpStarted = fs.existsSync(path.join(work, 'mcp-started'));
    out.stderrLines = raw.length;
    out.stderr = raw.map(scrub).filter(Boolean).slice(-40);
    out.codes = codesOf(raw.map(String));
    process.stdout.write('\n' + MARK + JSON.stringify(out) + '\n', () => process.exit(0));
  }
}

// ---------- 总控 ----------
function removeTree(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 }); return true; } catch { return false; }
}
function runSample(o, side, timeoutMs) {
  const work = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dsh-init-ab-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|windir|SystemDrive|ComSpec|Path|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|ProgramData|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|NODE_PATH)$/i.test(key)));
  // 产品自己的启动超时（core/dsh-card-host.js），显式给定保证两边一致。
  env.AI_HUB_DSH_START_TIMEOUT_MS = String(timeoutMs);
  env.TEMP = env.TMP = work;
  // 测试进程自身也不读真实用户目录。
  const procHome = path.join(work, 'proc-home');
  fs.mkdirSync(procHome);
  env.HOME = env.USERPROFILE = env.APPDATA = env.LOCALAPPDATA = procHome;
  const childArgs = [__filename, '--sample', '--root', o.roots[side], '--entry', o.entry, '--modules', o.modules,
    '--work', work, '--timeout-ms', String(timeoutMs), ...(o.inner ? ['--inner'] : [])];
  return new Promise(resolve => {
    let stdout = '', stderr = '', killed = false;
    const child = cp.spawn(process.execPath, childArgs, { env, cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => { stdout = (stdout + d).slice(-200000); });
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-20000); });
    const guard = setTimeout(() => {
      killed = true;
      cp.spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
      child.kill();
    }, timeoutMs + 90000);
    const done = code => {
      clearTimeout(guard);
      let result;
      try {
        const line = stdout.split('\n').reverse().find(l => l.startsWith(MARK));
        result = JSON.parse(line.slice(MARK.length));
      } catch {
        const lines = stderr.split('\n').map(scrub).filter(Boolean).slice(-20);
        result = { ok: false, kind: killed ? 'harness-hang' : 'harness-crash', exit: code, stderr: lines, codes: codesOf(lines), recycle: 'unverified' };
      }
      result.tempLeft = !removeTree(work);
      resolve(result);
    };
    child.once('error', () => done(-1));
    child.once('close', done);
  });
}

const count = list => list.reduce((m, k) => (m[k] = (m[k] || 0) + 1, m), {});
function stats(list) {
  const v = list.filter(n => Number.isFinite(n)).sort((a, b) => a - b);
  if (!v.length) return null;
  return [v[0], v[Math.ceil(v.length * 0.5) - 1], v[Math.ceil(v.length * 0.95) - 1], v.at(-1)];
}

function summarize(meta, rows, runs) {
  const sides = {};
  for (const side of SIDES) {
    const mine = rows.filter(r => r.side === side);
    const bad = mine.filter(r => !r.ok);
    sides[side] = {
      attempted: mine.length, ok: mine.length - bad.length, fail: bad.length, notRun: runs - mine.length,
      okMs_min_p50_p95_max: stats(mine.filter(r => r.ok).map(r => r.ms)),
      cpuBusy_min_p50_p95_max: stats(mine.map(r => r.cpu)),
      dshCpuMs_min_p50_p95_max: stats(mine.map(r => r.dshCpuMs)),
      over30s: mine.filter(r => r.ms > SLOW_MS).length,
      failKinds: count(bad.map(r => r.kind)),
      stderrCodes: count(mine.flatMap(r => r.codes || [])),
      recycle: count(mine.map(r => r.recycle)), tempLeft: mine.filter(r => r.tempLeft).length,
      personalSkillRoots: count(mine.map(r => r.personalSkillRoots ?? 'na')),
      sessionTools: count(mine.map(r => String(r.sessionTools ?? 'na'))),
      mcpStarted: mine.filter(r => r.mcpStarted).length,
      modelRequests: mine.reduce((n, r) => n + (r.modelRequests || 0), 0),
      agent: [...new Set(mine.map(r => r.agent).filter(Boolean))],
    };
  }
  const failed = rows.filter(r => !r.ok).map(r => [r.seq, r.side, r.kind, r.ms, r.cpu, r.dshCpuMs ?? null, r.exit ?? null, (r.codes || []).slice(0, 3).join('|') || r.error || '']);
  const summary = { ...meta, sides, failed, failedOmitted: 0 };
  while (Buffer.byteLength(JSON.stringify(summary)) > 3900 && summary.failed.length) { summary.failed.pop(); summary.failedOmitted++; }
  return JSON.stringify(summary);
}

async function main(o) {
  const runs = Number(o.runs || 20);
  const timeoutMs = Number(o['timeout-ms'] || 150000);
  const budgetMs = Number(o['budget-min'] || 120) * 60000;
  const meta = { test: 'dsh-init-ab', node: process.version, planned: runs, timeoutMs };
  const rows = [];
  let out;
  const emit = () => {
    const text = summarize(meta, rows, runs);
    if (out) fs.writeFileSync(path.join(out, '20261229-init-ab-summary.json'), text + '\n');
    console.log(text);
  };
  let opts;
  try {
    meta.preflight = 'args';
    if (!(runs >= 1) || !(timeoutMs >= 1000) || !o.base || !o.cand || !o.entry || !o.out) throw Error('args');
    meta.preflight = 'out';
    fs.mkdirSync(path.resolve(o.out), { recursive: true });
    if (fs.readdirSync(path.resolve(o.out)).some(n => n.startsWith('20261229-init-ab-'))) throw Error('out not empty');
    out = path.resolve(o.out);
    meta.preflight = 'entry';
    const entry = fs.realpathSync(path.resolve(o.entry));
    const modules = o.modules ? path.resolve(o.modules) : path.resolve(path.dirname(entry), '../../..');
    meta.preflight = 'roots';
    opts = { entry, modules, inner: !!o.inner, roots: { base: path.resolve(o.base), cand: path.resolve(o.cand) } };
    meta.fingerprint = {};
    for (const side of SIDES) {
      meta.fingerprint[side] = ['core/dsh-card-host.js', 'core/acp-profiles.js'].map(file => createHash('sha256')
        .update(fs.readFileSync(path.join(opts.roots[side], file), 'utf8').replace(/\r/g, '')).digest('hex').slice(0, 10));
    }
    meta.preflight = 'version';
    const packageFile = o.inner ? path.resolve(path.dirname(entry), '../package.json') :
      path.join(modules, '@deepseek-ai/dsh/package.json');
    const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    meta.dsh = String(pkg.version).replace(/[^\w.+-]/g, '').slice(0, 40);
    meta.dshSource = o.inner ? 'inner' : 'open';
    if (!meta.dsh.startsWith(DSH_VERSION)) throw Error('dsh version');
    meta.preflight = 'ok';
  } catch (error) {
    meta.preflightError = codesOf([String(error.code || ''), String(error.name)]).join('|') || 'check';
    process.exitCode = 2;
    return emit();
  }
  const startedAt = Date.now();
  for (let i = 0; i < runs * 2; i++) {
    const side = SIDES[i % 2];
    // 预算不够跑完最坏一次时停止开新的，剩下的记为未执行。
    if (Date.now() - startedAt + timeoutMs + 60000 > budgetMs) { meta.stopped = 'budget'; break; }
    const row = { seq: i + 1, side, ...await runSample(opts, side, timeoutMs) };
    rows.push(row);
    fs.appendFileSync(path.join(out, '20261229-init-ab-runs.jsonl'), JSON.stringify(row) + '\n');
  }
  emit();
  process.exitCode = rows.length === runs * 2 && rows.every(r => r.ok && r.recycle === 'clean') ? 0 : 1;
}

const o = args(process.argv.slice(2));
if (o.sample) {
  o.timeoutMs = Number(o['timeout-ms']);
  sample(o);
} else main(o).catch(error => { console.log(JSON.stringify({ test: 'dsh-init-ab', harnessError: error.name, code: error.code || null })); process.exitCode = 3; });
