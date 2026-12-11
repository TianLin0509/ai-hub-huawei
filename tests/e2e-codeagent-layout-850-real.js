'use strict';
// 真机回归 Issue #850：CodeAgent 1.2616 起按版本分目录安装（<安装目录>\versions\<版本>\bin\codeagentcli.exe，顶层 bin 只剩启动器）。
// 在本机真实 CodeAgent 上跑公司模型反代的「读配置 → 首次签名初始化」（以前在新布局下停在 SIGNER_INIT_CLI_FAILED）：
//   ① 旧布局：本机现有安装原样；
//   ② 新布局：把本机安装整份复制成 <副本>\versions\<版本>\…，顶层 bin 只放一个空的 codeagent-launcher.exe；
//   ③ 新布局缺命令行：把副本里的 codeagentcli.exe 改名，应报「找不到 CodeAgent 命令行（新版安装布局）」，且不启动任何程序。
// 每项用独立的数据目录和签名缓存（强制做一次首次签名初始化），不写本机安装、生产 Hub 的数据目录和 CodeAgent 账号。
// 接口同 e2e-isolated-hub 的 driver：
//   node tests/e2e-isolated-hub.js --driver tests/e2e-codeagent-layout-850-real.js --driver-args "--codeagent-dir \"C:\Program Files\CodeAgentCLI\"" --out <dir>/report.json
//   直接跑：<AI Hub Community.exe 副本> 在 ELECTRON_RUN_AS_NODE=1 下运行本文件，或 node tests/e2e-codeagent-layout-850-real.js --entry <源码树>
// 结果写 <root>/out/report.json（checks / passed），root 路径写到 --root-file。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');

const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const EXE = arg('--exe', process.execPath);
const ENTRY = path.resolve(arg('--entry', path.join(__dirname, '..')));
const CODEAGENT_DIR = arg('--codeagent-dir', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'CodeAgentCLI'));
const CASE_TIMEOUT_MS = Number(arg('--case-timeout-ms', '180000'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-850-'));
const rootFile = arg('--root-file');
if (rootFile) fs.writeFileSync(rootFile, root);
const out = path.join(root, 'out'); fs.mkdirSync(out, { recursive: true });
const report = { root, codeagentDir: CODEAGENT_DIR, checks: [], cases: {}, passed: false, pids: [] };
const save = () => fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); console.log((ok ? '通过 ' : '失败 ') + name, detail === undefined ? '' : JSON.stringify(detail)); save(); return !!ok; };

// 子进程里跑：读配置 + 首次签名初始化，只回类别、布尔值和路径（不回签名值、日志正文）。
const RUNNER = `
import { pathToFileURL } from 'node:url';
const [entry, dataDir, codeagentDir] = process.argv.slice(2);
const up = await import(pathToFileURL(entry + '/core/company-proxy/upstream-profile.mjs').href);
const cliPath = (await import('node:module')).createRequire(import.meta.url)(entry + '/core/company-proxy/codeagent-cli-path.cjs');
const env = { ...process.env }; delete env.HWTRAN_AUTH_DIR; delete env.ELECTRON_RUN_AS_NODE;
const r = { layout: cliPath.resolveCodeAgentCli(codeagentDir).layout, cliFile: cliPath.resolveCodeAgentCli(codeagentDir).file };
try {
  const profile = await up.resolveUpstreamProfile({ dataDir, env });
  r.profileDir = profile.codeagentDir; r.version = profile.codeagentVersion || ''; r.versionSource = profile.sources?.codeagentVersion || '';
  profile.signerCacheDir = dataDir + '/company-model-proxy/signer-cache';
  profile.signerInit = { needed: true, reason: 'e2e-850', text: 'e2e-850', tried: [] };
  const loaded = await up.loadSigner(profile, { workDir: dataDir + '/company-model-proxy' });
  r.ready = true; r.firstInit = { ran: loaded.firstInit.ran, cliRuns: loaded.firstInit.cliRuns, ms: loaded.firstInit.ms,
    logVersionStatus: loaded.firstInit.probe?.logVersionStatus || null, nativeRuntimeRetained: loaded.firstInit.probe?.nativeRuntimeRetained ?? null };
} catch (error) {
  r.ready = false; r.code = error?.code || 'unknown'; r.message = String(error?.message || error).slice(0, 600);
  r.cliRuns = error?.firstInit?.cliRuns ?? null; r.probeError = error?.firstInit?.probe?.error || null;
}
process.stdout.write('RESULT ' + JSON.stringify(r) + '\\n');
process.exit(0);
`;

function runCase(name, codeagentDir) {
  const dataDir = path.join(root, 'data-' + name);
  fs.mkdirSync(path.join(dataDir, 'company-model-proxy'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'company-model-proxy', 'upstream.json'), JSON.stringify({ codeagentDir }));
  const runner = path.join(root, 'runner-850.mjs');
  if (!fs.existsSync(runner)) fs.writeFileSync(runner, RUNNER);
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  return new Promise(resolve => {
    const child = spawn(EXE, [runner, ENTRY, dataDir, codeagentDir], { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    report.pids.push(child.pid); save();
    let text = '';
    child.stdout.on('data', d => { text += d; }); child.stderr.on('data', d => { text += d; });
    const timer = setTimeout(() => { if (!child.pid) return; try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {} }, CASE_TIMEOUT_MS);
    child.on('exit', code => {
      clearTimeout(timer);
      const line = text.split(/\r?\n/).find(l => l.startsWith('RESULT '));
      let result = null; try { result = line ? JSON.parse(line.slice(7)) : null; } catch { result = null; }
      resolve(result || { ready: false, code: 'RUNNER_FAILED', exit: code, tail: text.slice(-800) });
    });
  });
}

// 整份复制成新布局：原安装的全部内容放进 versions\<版本>，顶层 bin 只放启动器占位文件。
function makeVersionedCopy(version) {
  const copy = path.join(root, 'ca850', 'CodeAgentCLI');
  const home = path.join(copy, 'versions', version);
  fs.mkdirSync(path.dirname(home), { recursive: true });
  fs.cpSync(CODEAGENT_DIR, home, { recursive: true, dereference: true, errorOnExist: false,
    filter: src => !/[\\/](temp|logs?)$/i.test(src.slice(CODEAGENT_DIR.length)) });
  fs.mkdirSync(path.join(copy, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(copy, 'bin', 'codeagent-launcher.exe'), '');
  fs.writeFileSync(path.join(copy, 'bin', 'codeagent-updater.exe'), '');
  return { copy, cli: path.join(home, 'bin', 'codeagentcli.exe') };
}

// 运行库落在哪（定因用）：列出这些位置下 since 之后新出现的 signer-x64-win32-* 目录。
function signerDirsSince(bases, since) {
  const found = [];
  for (const base of bases) {
    let names = [];
    try { names = fs.readdirSync(base); } catch { continue; }
    for (const name of names) {
      if (!/^signer-x64-win32-/.test(name)) continue;
      try { const st = fs.statSync(path.join(base, name)); if (st.mtimeMs >= since - 2000) found.push(path.join(base, name)); } catch {}
    }
  }
  return found;
}

async function main() {
  try {
    report.hubVersion = (() => { try { return JSON.parse(fs.readFileSync(path.join(ENTRY, 'package.json'), 'utf8')).version; } catch { return null; } })();
    if (!check('本机有旧布局的 CodeAgent 安装', fs.existsSync(path.join(CODEAGENT_DIR, 'bin', 'codeagentcli.exe')), CODEAGENT_DIR)) throw Error('没有可用的 CodeAgent 安装');

    // ① 旧布局
    const a = report.cases.old = await runCase('old', CODEAGENT_DIR); save();
    check('① 旧布局：识别为 flat，用顶层 bin 的命令行', a.layout === 'flat' && a.cliFile === path.join(CODEAGENT_DIR, 'bin', 'codeagentcli.exe'), { layout: a.layout });
    check('① 旧布局：首次签名初始化完成（signer ready）', a.ready === true && a.firstInit?.cliRuns >= 1, { code: a.code, message: a.message, firstInit: a.firstInit, version: a.version });

    // ② 新布局（复制目录模拟）
    const version = a.version || '1.2616.01';
    const t = Date.now();
    const { copy, cli } = makeVersionedCopy(version);
    report.copyMs = Date.now() - t;
    const bStart = Date.now();
    const b = report.cases.versioned = await runCase('versioned', copy); save();
    report.versionedSignerDirs = signerDirsSince([
      path.join(copy, 'versions', version, 'temp', 'codeagent'), path.join(copy, 'temp', 'codeagent'),
      path.join(CODEAGENT_DIR, 'temp', 'codeagent'), path.join(os.tmpdir(), 'codeagent'), os.tmpdir()], bStart); save();
    check('② 新布局：识别为 versioned，命令行在 versions 下', b.layout === 'versioned' && b.cliFile === cli, { layout: b.layout, cliFile: b.cliFile });
    check('② 新布局：读到版本号', !!b.version, { version: b.version, source: b.versionSource, code: b.code, message: b.message });
    check('② 新布局：首次签名初始化完成（signer ready），不再停在 SIGNER_INIT_CLI_FAILED', b.ready === true && b.firstInit?.cliRuns >= 1,
      { code: b.code, message: b.message, probeError: b.probeError, firstInit: b.firstInit });

    // ③ 新布局缺命令行
    fs.renameSync(cli, cli + '.850bak');
    const c = report.cases.missing = await runCase('missing', copy); save();
    check('③ 缺命令行：识别为 launcher-only', c.layout === 'launcher-only', { layout: c.layout });
    check('③ 缺命令行：提示「找不到 CodeAgent 命令行（新版安装布局）」', c.ready === false && /找不到 CodeAgent 命令行（新版安装布局）/.test(c.message || ''), { code: c.code, message: c.message });
    check('③ 缺命令行：不再说「Windows 没能建立安全的后台运行环境」，也没有启动程序', !/Windows 没能建立安全的后台运行环境/.test(c.message || '') && !c.cliRuns, { cliRuns: c.cliRuns });
  } catch (error) {
    report.error = String(error.stack || error).slice(0, 2000);
  } finally {
    // 复制的安装体积大（约 350 MB），跑完当场删掉。
    try { fs.rmSync(path.join(root, 'ca850'), { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); report.copyRemoved = true; } catch (e) { report.copyRemoved = String(e.message || e); }
    report.passed = !report.error && report.checks.length > 0 && report.checks.every(c => c.ok);
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exit(report.passed ? 0 : 1);
  }
}
main();
