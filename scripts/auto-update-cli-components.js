#!/usr/bin/env node
'use strict';
// CLI 组件每周自动跟版（2026-12-25），在发布机上跑：查上游最新版 → 只打比底目录新的 → 每个新包解开后真跑一遍冒烟 → 签出新目录。
// 只在输出目录里生成文件，不上传、不碰线上镜像；上传仍走原来的组件同步。
//
//   node scripts/auto-update-cli-components.js --out <目录> --key <私钥.pem> --base <线上 components.json 地址或本地文件>
//   node scripts/auto-update-cli-components.js --out <目录> --base <…> --dry-run        只查版本、打印计划，不下载
//
// 选项：--only claude,codex,…（默认全部组件）  --report <文件>（默认 <out>/auto-update-report.json）  --registry <npm 源>
//       --node-line 24（Node 跟哪个大版本；DSH 0.3 起要 24.22.3 以上，22 系列跑不了）
//       --base-public-key <hex>（底目录用测试钥匙签的才需要；默认用程序内置公钥）
//       --keep-staging（留下临时目录排查用）
//       --allow-major all|dsh,node（放行大版本变化；默认拦下，见 isMajorChange）
//       --allow-node-minor all|dsh（放行「要的 Node 小版本，旧版客户端补装不了」的新版；默认拦下，见 nodeMinorGap）
//       --exclude dsh（这几个不查也不更新）  --config <发布配置.json>（读里面的 exclude，和 --exclude 合并）
//
// 坏包隔离：某个组件下载失败、缺依赖、补丁对不上、冒烟没过，只丢掉它的新包、目录里原样留旧条目，其他组件照常更新；
// 大版本变化（主版本号变了，或 0.x 阶段次版本变了；Codex、千问的 0.x 次版本除外）默认不打包、不进目录，记进报告的 held，人工实测后用 --allow-major 放行；Node 小版本门槛变高的同样进 held。
// 至少有一个组件更新成功才重签目录。退出码：0 全部正常（含没有新版），2 有组件失败，1 整体没跑成。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const build = require('./build-cli-components');
const catalogLib = require('../core/cli-tools/catalog');
const { extractTgz } = require('../core/cli-tools/tar');
const { compareVersions, isNewer, parseVersion } = require('../core/cli-tools/versions');
const { versionAtLeast } = require('../core/harness-locator/node-pick');

// Node 排最前：其他组件的冒烟要用目录里那份 Node 跑（用户装到的就是它，不是发布机上的）。
const ORDER = ['node', 'git', 'claude', 'codex', 'dsh', 'pi', 'opencode', 'hermes', 'kimi', 'qwen', 'zcode'];
const NODE_RUN = new Set(['dsh', 'pi', 'qwen', 'zcode']);
const KIMI_LATEST = 'https://code.kimi.com/kimi-code/latest';
const HERMES_INDEX = 'https://pypi.tuna.tsinghua.edu.cn/simple/hermes-agent/';
const SMOKE_MS = 90 * 1000;
const ACP_MS = 10 * 1000;
const log = (...args) => console.log('[cli-auto-update]', ...args);

function parseArgs(argv) {
  const o = { only: ORDER, nodeLine: '24', registry: build.DEFAULTS.registry, exclude: [] };
  const known = ids => { for (const id of ids) if (!ORDER.includes(id)) throw new Error('不认识的组件：' + id); return ids; };
  const list = v => known(v.trim() === 'all' ? ORDER : v.split(',').map(s => s.trim()).filter(Boolean));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} 缺少参数`); return v; };
    if (a === '--out') o.out = path.resolve(next());
    else if (a === '--key') o.key = path.resolve(next());
    else if (a === '--base') o.base = next();
    else if (a === '--base-public-key') o.basePublicKey = next();
    else if (a === '--only') { const ids = next().split(',').map(s => s.trim()).filter(Boolean); for (const id of ids) if (!ORDER.includes(id)) throw new Error('不认识的组件：' + id); o.only = ORDER.filter(id => ids.includes(id)); }
    else if (a === '--report') o.report = path.resolve(next());
    else if (a === '--registry') o.registry = next().replace(/\/+$/, '');
    else if (a === '--node-line') o.nodeLine = next();
    else if (a === '--allow-major') o.allowMajor = list(next());
    else if (a === '--allow-node-minor') o.allowNodeMinor = list(next());
    else if (a === '--exclude') o.exclude = o.exclude.concat(list(next()));
    else if (a === '--config') { const { exclude = [] } = JSON.parse(fs.readFileSync(path.resolve(next()), 'utf8').replace(/^\uFEFF/, '')); if (!Array.isArray(exclude)) throw new Error('发布配置里的 exclude 要写成列表'); o.exclude = o.exclude.concat(known(exclude)); }
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--keep-staging') o.keepStaging = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('不认识的参数：' + a);
  }
  if (o.help) return o;
  if (!o.out) throw new Error('请用 --out 指定输出目录');
  if (!o.base && !fs.existsSync(path.join(o.out, 'components', 'components.json'))) throw new Error('没有底目录：请加 --base <线上 components.json>');
  if (!o.key && !o.dryRun) throw new Error('请用 --key 指定签名私钥');
  o.report = o.report || path.join(o.out, 'auto-update-report.json');
  return o;
}

// ---------- 上游最新版 → build 的参数 ----------
async function resolveOptions(id, o) {
  const latest = async pkg => (await build.getJson(`${o.registry}/${pkg}/latest`)).version;
  const base = { ...build.DEFAULTS, registry: o.registry, out: o.out };
  if (id === 'node') return { ...base, node: o.nodeLine };
  if (id === 'dsh') { const [dsh, dshTui] = await Promise.all([latest('@deepseek-ai/dsh'), latest('@deepseek-harness-tui/dsh-tui')]); return { ...base, dsh, dshTui }; }
  if (id === 'pi') return { ...base, pi: await latest(require('../core/pi-cli-profile').PI_PACKAGE) };
  if (id === 'qwen') return { ...base, qwen: await latest(require('../core/qwen-acp-profile').QWEN_PACKAGE) };
  if (id === 'zcode') { const zp = require('../core/zcode-acp-profile'); const [zcode, zcodeAcp] = await Promise.all([latest(zp.ZCODE_PACKAGE), latest(zp.ZCODE_ACP_PACKAGE)]); return { ...base, zcode, zcodeAcp }; }
  if (id === 'opencode') return { ...base, opencode: 'latest' };
  if (id === 'kimi') return { ...base, kimi: (await build.getText(KIMI_LATEST)).trim() };
  if (id === 'hermes') return { ...base, hermes: await latestHermes() };
  return { ...base, claude: 'latest', codex: 'latest', git: 'latest', mirrorClaude: o.mirrorClaude };
}
// 清华源没有 /pypi/<包>/json，用标准的 simple 接口（JSON 格式）；只取正式版，整版被撤回的不算。
async function latestHermes(fetchImpl = fetch) {
  const r = await fetchImpl(HERMES_INDEX, { headers: { accept: 'application/vnd.pypi.simple.v1+json' } });
  if (!r.ok) throw new Error(`${HERMES_INDEX} → HTTP ${r.status}`);
  const j = await r.json();
  const usable = new Set((j.files || []).filter(f => !f.yanked).map(f => (/^hermes[_-]agent-(\d+\.\d+\.\d+)(?:-|\.tar\.gz$)/.exec(f.filename) || [])[1]).filter(Boolean));
  const best = (j.versions || []).filter(v => usable.has(v)).sort(compareVersions).pop();
  if (!best) throw new Error('清华源上没有可用的 hermes-agent 正式版');
  return best;
}

// ---------- 冒烟 ----------
// 干净环境：只留系统必需的几项，用户目录全指到临时目录。不带任何令牌、代理和本机配置，程序也就没有可用来调模型的东西。
function smokeEnv(home) {
  const env = {};
  for (const k of ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS']) if (process.env[k]) env[k] = process.env[k];
  const root = env.SystemRoot || 'C:\\Windows';
  const dirs = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: path.join(home, 'tmp'), TMP: path.join(home, 'tmp') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  return { ...env, ...dirs, PATH: [path.join(root, 'System32'), root, path.join(root, 'System32', 'WindowsPowerShell', 'v1.0')].join(path.delimiter),
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', KIMI_CODE_NO_AUTO_UPDATE: '1' };
}
function killTree(child) {
  return new Promise(resolve => {
    if (!child.pid || child.exitCode !== null) return resolve();
    if (process.platform !== 'win32') { child.kill('SIGKILL'); return resolve(); }
    spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('close', () => resolve()).on('error', () => resolve());
  });
}
// ACP：真起一次子进程，发一条 initialize（协议握手，不登录、不调模型），10 秒内有应答才算过。
function acpHandshake(file, args, { env, cwd, timeoutMs = ACP_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', settled = false;
    const finish = error => { if (settled) return; settled = true; clearTimeout(timer); void killTree(child).then(() => (error ? reject(error) : resolve('ACP 握手通过'))); };
    const timer = setTimeout(() => finish(new Error(`ACP ${timeoutMs / 1000} 秒内没有应答${err ? '：' + err.trim().slice(0, 200) : ''}`)), timeoutMs);
    child.on('error', error => finish(new Error('ACP 起不来：' + error.message)));
    child.on('exit', code => finish(new Error(`ACP 没应答就退出了（退出码 ${code}${code > 0x7fffffff ? '，多半缺 DLL' : ''}）${err ? '：' + err.trim().slice(0, 200) : ''}`)));
    child.stdin.on('error', () => {});
    child.stderr.on('data', d => { err = (err + d).slice(-2000); });
    child.stdout.on('data', d => {
      out += d;
      for (const line of out.split(/\r?\n/)) { try { const m = JSON.parse(line); if (m.id === 1 && m.result) return finish(); if (m.id === 1 && m.error) return finish(new Error('ACP 握手被拒：' + JSON.stringify(m.error).slice(0, 200))); } catch { /* 还没收完整 */ } }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } } }) + '\n');
  });
}
// 版本输出里要有完整的版本号（2.1.35 不能当成 2.1.358）。
function hasVersion(text, version) {
  const v = String(version).split('+')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^0-9.])${v}($|[^0-9A-Za-z.-]|\\.(?!\\d))`, 'm').test(String(text));
}
async function smoke(entry, tgz, { dir, node, nodeVersion }) {
  const root = path.join(dir, 'pkg'), home = path.join(dir, 'home');
  await extractTgz(tgz, root, { strip: entry.install.strip || '' });
  const env = smokeEnv(home), opts = { env, cwd: home, timeout: SMOKE_MS };
  const at = rel => path.join(root, ...rel.split('/'));
  for (const rel of [entry.install.bin, ...(entry.install.check || [])].filter(Boolean)) if (!fs.existsSync(at(rel))) throw new Error('包里缺少 ' + rel);
  const checks = [];
  const step = async (name, fn) => { const t = Date.now(); let note; try { note = await fn(); } catch (error) { throw Object.assign(new Error(`${name}：${String(error.stderr || error.message).trim().slice(0, 400)}`), { checks }); } checks.push({ name, ms: Date.now() - t, ...(note ? { note: String(note).slice(0, 200) } : {}) }); };
  const nm = path.join(root, 'node_modules');
  if (NODE_RUN.has(entry.id)) {
    const need = entry.install.minNodeVersion;
    await step('Node 版本够用', async () => { if (need && !versionAtLeast(nodeVersion, need)) throw new Error(`要 Node ${need}，目录里的 Node 是 ${nodeVersion}，用户装上也跑不起来`); return `要 ${need || '22'}，用 ${nodeVersion}`; });
  }
  const main = NODE_RUN.has(entry.id) ? [node, [at(entry.install.check[0])]] : [at(entry.install.bin), []];
  await step('--version', async () => {
    const out = entry.id === 'hermes'
      ? await build.run(main[0], ['-I', '-c', "import importlib.metadata as m, acp_adapter, hermes_cli; print(m.version('hermes-agent'))"], opts)
      : await build.run(main[0], [...main[1], '--version'], opts);
    if (!hasVersion(entry.id === 'git' ? out.replace('.windows.', '+windows.') : out, entry.version)) throw new Error(`版本号对不上：输出「${out.split('\n')[0]}」，应为 ${entry.version}`);
    return out.split('\n')[0];
  });
  if (entry.id === 'dsh') {
    await step('peer 依赖齐全', async () => { const gaps = build.missingPeers(nm); if (gaps.length) throw new Error('缺 ' + gaps.slice(0, 8).join('；')); return '缺 0 个'; });
    await step('app-boot 动态加载', () => build.dshBootProbe(root, node));
    await step('界面包兼容', () => build.dshTuiCompat(root, node));
    await step('hub-cli 启动配置', () => dshProfileCheck(root, node, env, dir));
  }
  if (entry.id === 'git') await step('bash 能执行命令', async () => { const out = await build.run(at('bin/bash.exe'), ['-lc', 'ls / >/dev/null && echo a | grep -c a'], opts); if (out.trim() !== '1') throw new Error('输出不对：' + out); });
  if (entry.id === 'zcode') {
    const { patchZcodeRuntime } = require('./zcode-runtime-patch');
    await step('藏窗补丁全部命中', async () => { const again = patchZcodeRuntime(nm); if (again.length) throw new Error('这几处没打上：' + again.join('、')); });
    const acp = at(entry.install.check[2]);
    await step('ACP 桥 --version', () => build.run(node, [acp, '--version'], opts));
    await step('ACP 桥启动', () => acpHandshake(node, [acp], { env: { ...env, ZCODE_ACP_REMOTE: '0' }, cwd: home }));
  }
  if (entry.id === 'opencode' || entry.id === 'kimi') await step('acp 子命令', () => acpHandshake(main[0], ['acp'], opts));
  if (entry.id === 'qwen') await step('--acp', () => acpHandshake(node, [...main[1], '--acp'], opts));
  return checks;
}
// 和 Hub 建 DSH 会话同一种组装方式（定位中心的 dshBootCheck）：临时 DSH_HOME + hub-cli profile + --dump-config，不连模型。
async function dshProfileCheck(root, node, env, tmpDir) {
  const { HarnessLocator } = require('../core/harness-locator/locator');
  const { tuiAt } = require('../core/dsh-cli-profile');
  const locator = new HarnessLocator({ env, tmpDir, readConfig: () => ({}), readRegistryPath: async () => [], readCodeagentInstalls: async () => [], readDshInstalls: async () => ({ dirs: [], drives: [], ok: false }) });
  const r = await locator.dshBootCheck({ command: node, args: [path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')], env },
    { modules: path.join(root, 'node_modules'), tuiPackage: tuiAt(root).name }, { env, platform: process.platform });
  if (!r.ok) throw new Error(r.timedOut ? '20 秒没有回应' : r.error || '没有输出');
}

// 大版本变化：主版本号变了；0.x 阶段次版本变了也算（0.x 的次版本可以不兼容）。版本读不懂时当大版本处理，留给人看。
// Codex、千问的常规小更新就是升 0.x 的次版本，这两个只拦主版本号变化。
const ROUTINE_MINOR = new Set(['codex', 'qwen']);
function isMajorChange(from, to, id = '') {
  const a = parseVersion(from), b = parseVersion(to);
  if (!a || !b) return true;
  return a.nums[0] !== b.nums[0] || (a.nums[0] === 0 && a.nums[1] !== b.nums[1] && !ROUTINE_MINOR.has(id));
}

// 5.6.403 及更早的客户端只看目录里的整数 minNode：要 24.22.3 时，本机是 24.0～24.21 的电脑不会顺带补装新 Node，装完跑不起来或提示有误。
// 新版要的 Node 带小版本、又比旧条目的门槛高，就先不进目录。pi、ZCode 的 22.19 写死在这些客户端里，按它算旧门槛。
const CLIENT_NODE = { pi: '22.19.0', zcode: '22.19.0' };
function nodeMinorGap(id, before, after) {
  const need = after?.minNodeVersion;
  if (!need || /^\d+\.0+\.0+$/.test(need)) return null;
  const listed = before?.minNodeVersion || `${before?.minNode || 22}.0.0`, builtin = CLIENT_NODE[id];
  const from = builtin && versionAtLeast(builtin, listed) ? builtin : listed;
  return versionAtLeast(from, need) ? null : { from, need };
}

// ---------- 主流程 ----------
// deps 给单测换掉联网和打包的几步；合并、隔离、签名走同一份代码。
async function autoUpdate(o, deps = {}) {
  const d = { resolveOptions, plan: (id, opts) => build.PLANNERS[id](opts), buildComponent: build.buildComponent, smoke, nodeExe: build.downloadNodeExe, ...deps };
  const outRoot = path.join(o.out, 'components');
  const key = o.basePublicKey ? catalogLib.publicKey(o.basePublicKey) : catalogLib.publicKey();
  const src = o.base || path.join(outRoot, 'components.json');
  const previous = await build.loadBase(src, { key });
  const old = id => previous.find(c => c.id === id) || null;
  // Claude Code 的包放不放自家源，跟着底目录走。
  o = { ...o, mirrorClaude: !!old('claude')?.files[0].url };
  const report = { startedAt: new Date().toISOString(), base: { from: src, versions: Object.fromEntries(previous.map(c => [c.id, c.version])), sha256: Object.fromEntries(previous.map(c => [c.id, c.files.map(f => f.sha256).join(',')])) }, updated: [], unchanged: [], held: [], failed: [], catalog: null };
  const fail = (id, stage, error, version = null) => { report.failed.push({ id, version, keep: old(id)?.version || null, stage, error: String(error.message || error).slice(0, 1200), ...(error.checks ? { passed: error.checks } : {}) }); log(`✗ ${id}${version ? ' ' + version : ''} ${stage}没过，目录里保留 ${old(id)?.version || '（原来就没有）'}：${error.message}`); };
  const plans = [], excluded = new Set(o.exclude || []);
  for (const id of o.only.filter(x => excluded.has(x) && old(x))) { report.held.push({ id, version: old(id).version, upstream: null, reason: 'excluded' }); log(`⏸ ${id} 在排除名单里，保留 ${old(id).version}`); }
  for (const r of await Promise.all(o.only.filter(id => !excluded.has(id)).map(async id => {
    try { const opts = await d.resolveOptions(id, o); return { id, opts, plan: await d.plan(id, opts) }; } catch (error) { return { id, error }; }
  }))) {
    if (r.error) fail(r.id, '查上游版本', r.error);
    else if (old(r.id) && !isNewer(r.plan.version, old(r.id).version) && compareVersions(r.plan.version, old(r.id).version) !== null) report.unchanged.push({ id: r.id, version: old(r.id).version, upstream: r.plan.version });
    else if (old(r.id) && !(o.allowMajor || []).includes(r.id) && isMajorChange(old(r.id).version, r.plan.version, r.id)) {
      report.held.push({ id: r.id, version: old(r.id).version, upstream: r.plan.version });
      log(`⏸ ${r.id} ${old(r.id).version} → ${r.plan.version} 是大版本变化，先不更新；实测后加 --allow-major ${r.id} 放行`);
    } else plans.push(r);
  }
  for (const { id, plan } of plans) log(`计划：${id} ${old(id)?.version || '（新增）'} → ${plan.version}`);
  const save = () => { report.finishedAt = new Date().toISOString(); fs.mkdirSync(path.dirname(o.report), { recursive: true }); fs.writeFileSync(o.report, JSON.stringify(report, null, 2) + '\n', 'utf8'); return report; };
  if (o.dryRun) { report.dryRun = true; report.planned = plans.map(p => ({ id: p.id, from: old(p.id)?.version || null, to: p.plan.version })); return save(); }
  const staging = path.join(o.out, '.staging', `auto-${crypto.randomBytes(4).toString('hex')}`);
  const rebuilt = [];
  // 冒烟用的 Node：目录里最终会有的那一版（这次更新成功就是新的，否则是底目录里的），用到时才下。
  let nodeReady = null;
  const nodeForSmoke = () => {
    const version = (rebuilt.find(c => c.id === 'node') || old('node'))?.version;
    if (!version) throw new Error('目录里没有 Node 组件');
    nodeReady ||= (async () => { const exe = path.join(staging, 'smoke-node', 'node.exe'); await d.nodeExe('v' + version, exe); return { node: exe, nodeVersion: version }; })();
    return nodeReady;
  };
  try {
    for (const { id, plan, opts } of plans) {
      const work = path.join(staging, id), dest = build.packageDir(plan, o), existed = fs.existsSync(dest);
      let stage = '打包';
      const t0 = Date.now();
      try {
        fs.mkdirSync(work, { recursive: true });
        const b = await d.buildComponent(plan, path.join(work, 'build'), opts);
        stage = '冒烟';
        const node = NODE_RUN.has(id) ? await nodeForSmoke() : {};
        const checks = await d.smoke(b.entry, b.file, { dir: path.join(work, 'smoke'), ...node });
        const gap = old(id) && !(o.allowNodeMinor || []).includes(id) ? nodeMinorGap(id, old(id).install, b.entry.install) : null;
        if (gap) {
          report.held.push({ id, version: old(id).version, upstream: plan.version, reason: 'node-minor', nodeFrom: gap.from, nodeNeed: gap.need });
          log(`⏸ ${id} ${old(id).version} → ${plan.version}：要 Node ${gap.need}，旧版客户端只按大版本补装，先不更新；确认客户端都升上来后加 --allow-node-minor ${id} 放行`);
          if (!existed) await fs.promises.rm(dest, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(e => log('没进目录的包没删干净：' + e.message));
          continue;
        }
        rebuilt.push(b.entry);
        report.updated.push({ id, from: old(id)?.version || null, to: b.entry.version, bytes: b.entry.files[0].bytes, sha256: b.entry.files[0].sha256, file: path.relative(o.out, b.file).split(path.sep).join('/'), seconds: Math.round((Date.now() - t0) / 1000), checks });
        log(`✓ ${id} ${b.entry.version}：${checks.map(c => c.name).join('、')}`);
      } catch (error) {
        fail(id, stage, error, plan.version);
        // 坏包不留在要上传的目录里；这个版本目录本来就有的（以前打过）不动。
        if (!existed) await fs.promises.rm(dest, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(e => log('坏包目录没删干净：' + e.message));
      }
      if (!o.keepStaging) await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(e => log('临时目录没删干净：' + e.message));
    }
    if (rebuilt.length) {
      const ids = rebuilt.map(c => c.id);
      const components = build.mergeComponents(previous, rebuilt, ids);
      report.catalog = build.writeCatalog({ outRoot, components, previous, only: ids, keyFile: o.key });
    }
  } finally {
    if (!o.keepStaging) await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(e => log('临时目录没删干净：' + e.message));
  }
  return save();
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 19).join('\n')); return; }
  // 发布机也是日常用的电脑：自己和起的子进程都降低优先级，不抢前台。
  try { require('os').setPriority(require('os').constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 降不了就照常跑 */ }
  const r = await autoUpdate(o);
  log(`${o.dryRun ? `可更新 ${r.planned.length} 个` : `更新 ${r.updated.length} 个`}，没有新版 ${r.unchanged.length} 个，暂留旧版 ${r.held.length} 个，失败 ${r.failed.length} 个。报告：${o.report}`);
  if (r.failed.length) process.exitCode = 2;
}

if (require.main === module) main().catch(error => { console.error('[cli-auto-update] 没跑成：' + error.message); process.exit(1); });
module.exports = { ORDER, parseArgs, autoUpdate, isMajorChange, nodeMinorGap, smoke, smokeEnv, acpHandshake, hasVersion, latestHermes };
