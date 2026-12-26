#!/usr/bin/env node
'use strict';
// 打 CLI 一键安装的组件包（2026-11-07），在发布机上跑；只生成文件，不上传任何地方。
//
//   node scripts/build-cli-components.js --only pi --base https://<自家主机>/hub-update/components/components.json --out D:\AI-Artifacts\cli-components --key <私钥.pem>
//   node scripts/build-cli-components.js --only claude,codex,dsh,node,git,pi --out <目录> --key <私钥.pem>   全量重打，不需要底目录
//   node scripts/build-cli-components.js --dry-run                 只打印计划（会查版本号，不下载）
//   node scripts/build-cli-components.js --gen-key <私钥.pem>      生成签名钥匙对，打印公钥（写进 core/cli-tools/catalog.js）
//
// 选项：--only claude,codex,dsh,node,git   --claude-version latest|stable|x.y.z   --codex-version latest|x.y.z
//       --git-version latest|2.56.0.windows.4（Git for Windows，取 npm 国内镜像上的完整 tar.bz2，和 GitHub 发布的 sha256 核对）
//       --dsh-version 0.2.1-rc.2 --dsh-tui-version 0.16.1   --dsh-from <已装好的运行环境目录>（直接打包它，不再 npm install）
//       --node-version v22.x.y（默认取 22 系列最新）   --registry https://registry.npmmirror.com
//       --pi-version 1.5.2（pi 终端 Agent，--only 里写 pi 才打）
//       --hermes-version 0.19.0（Hermes Agent，--only 里写 hermes 才打；本机要有 uv：装独立 Python 3.12 再 pip 装 hermes-agent[acp]，整包打成 tgz）
//       --qwen-version 0.29.6（Qwen Code，--only 里写 qwen 才打；npm 装 @qwen-code/qwen-code 整包打成运行环境 tgz，和 pi 同一做法，要 Node 22+）
//       --zcode-version 4.2.0-53 --zcode-acp-version 0.116.3（ZCode，--only 里写 zcode 才打；npm 装 zcode-app-cli + zcode-acp-server 打成一个运行环境 tgz，要 Node 22.19+）
//       --kimi-version 2.9.1（Kimi Code，--only 里写 kimi 才打；官方 code.kimi.com 的 win32-x64 压缩包原样转存，解开后和官方清单核对 kimi.exe 的 sha256）
//       --opencode-version 1.19.6（opencode 终端 Agent，--only 里写 opencode 才打；npm 上的 opencode-windows-x64 原包，单个 exe）
//       --mirror-claude（Claude Code 也放一份到自家源，默认只写官方地址；许可见报告）
//       --base <线上 components.json 的 https 地址或本地文件>（r41：以线上目录为底增量合并，验签后其余组件原样保留）
//         不加 --base 时，输出目录里已有的 components.json 就是底目录，同样先用程序内置公钥验签，验不过、读不懂都直接停
//       --fresh（新目录：components.json 只含 --only 里的组件，不读任何底目录，不能和 --base 同用；
//         输出目录里旧组件的包文件不删，只是不再列进目录。不加时，只打部分组件又没有底目录会直接报错）
//
// 产物：<out>/components/components.json（已签名）和 <out>/components/<组件>/<版本>/<文件>。
// 上传时把 <out>/components 整个目录原样放到自家主机的 /hub-update/components/ 下。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { packTgz, listTree, extractTgz } = require('../core/cli-tools/tar');
const catalogLib = require('../core/cli-tools/catalog');

const DEFAULTS = { registry: 'https://registry.npmmirror.com', claude: 'latest', codex: 'latest', dsh: '0.2.1-rc.2', dshTui: '0.16.1', node: '22', git: 'latest',
  pi: require('../core/pi-cli-profile').PI_VERSION, opencode: require('../core/opencode-cli-profile').OPENCODE_VERSION, hermes: require('../core/hermes-cli-profile').HERMES_VERSION,
  kimi: require('../core/kimi-acp-profile').KIMI_VERSION, qwen: require('../core/qwen-acp-profile').QWEN_VERSION,
  zcode: require('../core/zcode-acp-profile').ZCODE_VERSION, zcodeAcp: require('../core/zcode-acp-profile').ZCODE_ACP_VERSION };
const KIMI_BINARIES = 'https://code.kimi.com/kimi-code/binaries';
const GIT_MIRROR = 'https://registry.npmmirror.com/-/binary/git-for-windows';
const GIT_RELEASES = 'https://api.github.com/repos/git-for-windows/git/releases/tags';
const NPMJS = 'https://registry.npmjs.org';
const CLAUDE_RELEASES = 'https://downloads.claude.ai/claude-code-releases';
const NODE_MIRROR = 'https://registry.npmmirror.com/-/binary/node';

function parseArgs(argv) {
  const o = { only: ['claude', 'codex', 'dsh', 'node'] }; // git 要显式 --only 才打
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} 缺少参数`); return v; };
    if (a === '--out') o.out = path.resolve(next());
    else if (a === '--key') o.key = path.resolve(next());
    else if (a === '--gen-key') o.genKey = path.resolve(next());
    else if (a === '--only') o.only = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--claude-version') o.claude = next();
    else if (a === '--codex-version') o.codex = next();
    else if (a === '--dsh-version') o.dsh = next();
    else if (a === '--dsh-tui-version') o.dshTui = next();
    else if (a === '--dsh-from') o.dshFrom = path.resolve(next());
    else if (a === '--node-version') o.node = next();
    else if (a === '--pi-version') o.pi = next();
    else if (a === '--opencode-version') o.opencode = next();
    else if (a === '--hermes-version') o.hermes = next();
    else if (a === '--kimi-version') o.kimi = next();
    else if (a === '--qwen-version') o.qwen = next();
    else if (a === '--zcode-version') o.zcode = next();
    else if (a === '--zcode-acp-version') o.zcodeAcp = next();
    else if (a === '--git-version') o.git = next();
    else if (a === '--registry') o.registry = next().replace(/\/+$/, '');
    else if (a === '--mirror-claude') o.mirrorClaude = true;
    else if (a === '--base') o.base = next();
    else if (a === '--fresh') o.fresh = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('不认识的参数：' + a);
  }
  if (o.base && o.fresh) throw new Error('--base 和 --fresh 不能同时用：--base 以线上目录为底合并，--fresh 是只含 --only 组件的新目录');
  for (const id of o.only) if (!catalogLib.IDS.includes(id)) throw new Error('不认识的组件：' + id);
  return { ...DEFAULTS, ...o };
}

const mb = n => (n / 1024 / 1024).toFixed(1) + ' MB';
const log = (...args) => console.log('[cli-components]', ...args);

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}
async function getText(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.text();
}

// 下载到 dest（先写 .part），边下边算 sha256 / sha512；已存在且 sha 对得上就复用。
async function download(url, dest, { sha512b64, sha256 } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) {
    const h = await hashFile(dest);
    if ((!sha512b64 || h.sha512b64 === sha512b64) && (!sha256 || h.sha256 === sha256)) { log('复用已下载的', path.basename(dest)); return { ...h, bytes: fs.statSync(dest).size }; }
  }
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error(`${url} → HTTP ${r.status}`);
  const part = dest + '.part';
  const out = fs.createWriteStream(part);
  const h256 = crypto.createHash('sha256'), h512 = crypto.createHash('sha512');
  let bytes = 0, last = 0;
  for await (const chunk of r.body) {
    const b = Buffer.from(chunk);
    h256.update(b); h512.update(b); bytes += b.length;
    if (!out.write(b)) await new Promise(resolve => out.once('drain', resolve));
    if (Date.now() - last > 3000) { last = Date.now(); log(`  ${path.basename(dest)} ${mb(bytes)}`); }
  }
  await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()));
  const got = { sha256: h256.digest('hex'), sha512b64: h512.digest('base64'), bytes };
  if (sha512b64 && got.sha512b64 !== sha512b64) { fs.rmSync(part, { force: true }); throw new Error(`${url} 的 sha512 与 npm 登记的不一致`); }
  if (sha256 && got.sha256 !== sha256) { fs.rmSync(part, { force: true }); throw new Error(`${url} 的 sha256 与官方清单不一致`); }
  fs.renameSync(part, dest);
  return got;
}
async function hashFile(file) {
  const h256 = crypto.createHash('sha256'), h512 = crypto.createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) { h256.update(chunk); h512.update(chunk); }
  return { sha256: h256.digest('hex'), sha512b64: h512.digest('base64') };
}
const sha512Of = integrity => { const m = /^sha512-(.+)$/.exec(String(integrity || '')); return m ? m[1] : null; };

function run(file, args, opts = {}) {
  return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout: 20 * 60 * 1000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', ...opts },
    (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve(String(stdout || '').trim())));
}

async function npmMeta(registry, pkg, spec) { return getJson(`${registry}/${pkg}/${encodeURIComponent(spec)}`); }
function officialTarballs(pkg, file) { return [`https://registry.npmmirror.com/${pkg}/-/${file}`, `${NPMJS}/${pkg}/-/${file}`]; }

// ---------- 增量合并（r41） ----------
// 读底目录：https 地址或本地文件；必须用程序里的公钥（或测试传入的 key）验签通过，返回原始 components（不做归一化，保证原样保留）。
async function loadBase(src, { key = catalogLib.publicKey(), fetchText = getText } = {}) {
  const text = /^https:\/\//i.test(src) ? await fetchText(src) : fs.readFileSync(src, 'utf8');
  const raw = JSON.parse(text);
  catalogLib.validateCatalog(raw, { key });
  return raw.components || [];
}
// 定底目录（r41 返工）：--fresh 不要底目录；--base 用指定的；否则用输出目录里已有的 components.json。
// 本地已有的那份和 --base 一样先验签——没签名、被改过、JSON 坏了都直接报错，免得把不可信条目重新签成可信目录；只有文件不存在才算没有底目录。
async function resolveBase(o, outRoot, opts = {}) {
  if (o.fresh) return { previous: [], from: null };
  if (o.base) return { previous: await loadBase(o.base, opts), from: o.base };
  const local = path.join(outRoot, 'components.json');
  if (!fs.existsSync(local)) return { previous: [], from: null };
  try { return { previous: await loadBase(local, opts), from: local }; }
  catch (error) { throw new Error(`输出目录里已有的 ${local} 验证不通过（${error.message}），不拿它当底目录；请改用 --base <线上 components.json>，或确认要新目录时加 --fresh`); }
}
// 底目录里不在 only 里的组件原样保留，再放进这次新打的；按 IDS 顺序排。
function mergeComponents(previous, rebuilt, only) {
  const kept = (previous || []).filter(c => c && !only.includes(c.id)).map(c => JSON.parse(JSON.stringify(c)));
  const all = [...kept, ...rebuilt];
  const ids = all.map(c => c.id);
  if (new Set(ids).size !== ids.length) throw new Error('合并后有重复的组件：' + ids.join(','));
  return all.sort((a, b) => catalogLib.IDS.indexOf(a.id) - catalogLib.IDS.indexOf(b.id));
}
// 签名前后核对：底目录里不在 only 里的组件，必须一个不少、逐字节相同。
function assertKept(previous, merged, only) {
  for (const c of previous || []) {
    if (!c || only.includes(c.id)) continue;
    const hit = merged.find(m => m.id === c.id);
    if (!hit) throw new Error(`合并后丢了组件 ${c.id}`);
    if (JSON.stringify(hit) !== JSON.stringify(c)) throw new Error(`合并后组件 ${c.id} 的条目变了`);
  }
}

// ---------- 各组件的计划 ----------
async function planClaude(o) {
  const pkg = '@anthropic-ai/claude-code-win32-x64';
  const meta = await npmMeta(o.registry, pkg, o.claude);
  const file = path.basename(new URL(meta.dist.tarball).pathname);
  return { id: 'claude', name: 'Claude Code', version: meta.version, pkg, meta, file, license: 'Anthropic 专有许可（见包内 LICENSE.md）',
    preferOfficial: true, mirror: !!o.mirrorClaude, official: officialTarballs(pkg, file),
    install: { strip: 'package', bin: 'claude.exe', pathDirs: ['.'], versionArgs: ['--version'] } };
}
async function planCodex(o) {
  const base = o.codex === 'latest' ? (await npmMeta(o.registry, '@openai/codex', 'latest')).version : o.codex;
  const meta = await npmMeta(o.registry, '@openai/codex', `${base}-win32-x64`);
  const file = path.basename(new URL(meta.dist.tarball).pathname);
  return { id: 'codex', name: 'Codex', version: base, pkg: '@openai/codex', meta, file, license: meta.license || 'Apache-2.0',
    preferOfficial: false, mirror: true, official: officialTarballs('@openai/codex', file),
    install: { strip: 'package/vendor/x86_64-pc-windows-msvc', bin: 'bin/codex.exe', pathDirs: ['bin', 'codex-path'], versionArgs: ['--version'] } };
}
async function planDsh(o) {
  let dsh = o.dsh, tui = o.dshTui;
  if (o.dshFrom) {
    const read = rel => JSON.parse(fs.readFileSync(path.join(o.dshFrom, 'node_modules', rel, 'package.json'), 'utf8'));
    dsh = read('@deepseek-ai/dsh').version; tui = read('@deepseek-harness-tui/dsh-tui').version;
  }
  const version = `${dsh}+tui.${tui}`;
  return { id: 'dsh', name: 'DSH 运行环境', version, dsh, tui, file: `dsh-runtime-${dsh}-tui-${tui}-win32-x64.tgz`, license: 'MIT（@deepseek-ai/dsh、@deepseek-harness-tui/dsh-tui；依赖各自许可）',
    preferOfficial: false, mirror: true, official: [],
    install: { requires: ['node'], minNode: 22, versionArgs: ['--version'], check: ['node_modules/@deepseek-ai/dsh/lib/bin.js', 'node_modules/@deepseek-harness-tui/dsh-tui/package.json'] } };
}
// opencode（2026-11-26）：npm 上 opencode-windows-x64-baseline 的原包（里面只有 bin/opencode.exe），和 Codex 一样原样转存到内源。
// 用 baseline 版：不要求 CPU 支持 AVX2，老电脑也能跑（复审 P2-5）；版本号取 npm 实际解析出的版本，传 latest 也不会过不了目录校验。
async function planOpencode(o) {
  const pkg = 'opencode-windows-x64-baseline';
  const meta = await npmMeta(o.registry, pkg, o.opencode);
  const file = path.basename(new URL(meta.dist.tarball).pathname);
  return { id: 'opencode', name: 'opencode 终端 Agent', version: meta.version, pkg, meta, file, license: meta.license || 'MIT',
    preferOfficial: false, mirror: true, official: officialTarballs(pkg, file),
    install: { strip: 'package', bin: 'bin/opencode.exe', versionArgs: ['--version'] } };
}
// Kimi Code（2026-12-08）：官方发布的 win32-x64 压缩包（里面只有 kimi.exe），原样转存到内源；官方地址留作后备。
// 官方安装脚本同样下这个包，并用发布清单 manifest.json 里的 sha256 核对解出来的 kimi.exe。终端工具要 Git Bash，requires git。
async function planKimi(o) {
  const version = String(o.kimi || '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Kimi Code 版本请写成 x.y.z（--kimi-version）');
  const manifest = await getJson(`${KIMI_BINARIES}/${version}/manifest.json`);
  const checksum = manifest?.platforms?.['win32-x64']?.checksum;
  if (!/^[a-f0-9]{64}$/.test(String(checksum || ''))) throw new Error('Kimi Code 发布清单里没有 win32-x64 的校验值');
  const file = `kimi-code-${version}-win32-x64.tgz`;
  return { id: 'kimi', name: 'Kimi Code', version, file, checksum, license: 'MIT（Kimi Code CLI）',
    preferOfficial: false, mirror: true, official: [`${KIMI_BINARIES}/${version}/kimi-code-win32-x64.tar.gz`],
    install: { bin: 'kimi.exe', requires: ['git'], versionArgs: ['--version'] } };
}
async function buildKimi(p, dir, staging) {
  const dest = path.join(dir, p.file);
  const got = await download(p.official[0], dest);
  const probe = path.join(staging, 'kimi-probe');
  fs.rmSync(probe, { recursive: true, force: true });
  await extractTgz(dest, probe, {});
  const bin = path.join(probe, 'kimi.exe');
  if (!fs.existsSync(bin)) throw new Error(`${p.file} 里没有 kimi.exe`);
  if ((await hashFile(bin)).sha256 !== p.checksum) throw new Error('kimi.exe 与官方发布清单的 sha256 不一致，停止');
  log('kimi.exe 与官方发布清单 sha256 一致');
  p.probeVersion = await run(bin, p.install.versionArgs);
  if (!p.probeVersion.includes(p.version)) throw new Error('装出来的 Kimi Code 版本不对：' + p.probeVersion);
  // 刚跑完的 kimi.exe（130 MB）会被杀毒扫描占住一会儿：删试运行目录时多等几次。
  fs.rmSync(probe, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  return { file: dest, bytes: got.bytes, sha256: got.sha256 };
}
// Hermes（2026-11-28）：hermes-agent 是 Python 包。用 uv 装一份独立 Python（python-build-standalone，可整体搬走），
// 把 hermes-agent[acp] 直接装进它的 site-packages，再整包打成 tgz；Hub 用里面的 python.exe 跑 -m acp_adapter（经 core/hermes-acp-launch.py）。
// 不装 [all]：浏览器、语音、各家消息平台在公司内网用不上，包也小一半。Scripts 下的 exe 写死了打包机路径，删掉不打。
async function planHermes(o) {
  const { HERMES_PACKAGE, HERMES_PYTHON } = require('../core/hermes-cli-profile');
  if (!/^\d+\.\d+\.\d+$/.test(String(o.hermes))) throw new Error('Hermes 版本请写成 x.y.z（--hermes-version）');
  return { id: 'hermes', name: 'Hermes Agent（含 Python）', version: o.hermes, pkg: HERMES_PACKAGE, python: HERMES_PYTHON,
    file: `hermes-agent-${o.hermes}-py${HERMES_PYTHON}-win-x64.tgz`, license: 'MIT（hermes-agent）；Python 运行时 PSF；依赖各自许可',
    preferOfficial: false, mirror: true, official: [],
    install: { bin: 'python/python.exe', requires: ['git'], versionArgs: ['--version'], check: ['python/Lib/site-packages/acp_adapter/__main__.py'] } };
}
// 只删标准库自带的测试与图形界面（Lib 下这几个目录和根目录的 tcl），第三方包一个不动；各处的 __pycache__ 到用户电脑上会重新生成。
const PRUNE_STDLIB = ['test', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip'];
function pruneTree(py) {
  for (const name of PRUNE_STDLIB) fs.rmSync(path.join(py, 'Lib', name), { recursive: true, force: true });
  fs.rmSync(path.join(py, 'tcl'), { recursive: true, force: true });
  const walk = dir => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const full = path.join(dir, d.name);
      if (d.name === '__pycache__') fs.rmSync(full, { recursive: true, force: true });
      else walk(full);
    }
  };
  walk(py);
}
async function buildHermes(p, dir, staging, o) {
  const root = path.join(staging, 'hermes-runtime');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  const uv = o.uv || 'uv';
  const pyStore = path.join(staging, 'uv-python');
  log(`uv 安装独立 Python ${p.python}…`);
  await run(uv, ['python', 'install', p.python, '--install-dir', pyStore, '--no-bin'], { env: { ...process.env, UV_PYTHON_INSTALL_DIR: pyStore } });
  const found = fs.readdirSync(pyStore).find(n => n.startsWith(`cpython-${p.python}.`) && n.endsWith('-windows-x86_64-none'));
  if (!found) throw new Error('uv 没装出 Python ' + p.python);
  const py = path.join(root, 'python');
  fs.cpSync(path.join(pyStore, found), py, { recursive: true });
  fs.rmSync(path.join(py, 'Lib', 'EXTERNALLY-MANAGED'), { force: true });
  const python = path.join(py, 'python.exe');
  log(`pip 装 ${p.pkg}[acp]==${p.version}…`);
  await run(uv, ['pip', 'install', '--python', python, '--link-mode', 'copy', '--no-cache', `${p.pkg}[acp]==${p.version}`]);
  fs.rmSync(path.join(py, 'Scripts'), { recursive: true, force: true });
  pruneTree(py);
  for (const rel of p.install.check) if (!fs.existsSync(path.join(root, ...rel.split('/')))) throw new Error('Hermes 运行环境不完整：' + rel);
  p.probeVersion = await run(python, ['-I', '-c', `import importlib.metadata as m, acp_adapter, hermes_cli; print('hermes-agent', m.version('${p.pkg}'), 'acp', m.version('agent-client-protocol'))`]);
  if (!p.probeVersion.includes(p.version)) throw new Error('装出来的 Hermes 版本不对：' + p.probeVersion);
  const entries = listTree(root);
  log(`打包 Hermes 运行环境：${entries.length} 个文件…`);
  const dest = path.join(dir, p.file);
  await packTgz(entries, dest);
  const h = await hashFile(dest);
  p.fileCount = entries.length;
  return { file: dest, bytes: fs.statSync(dest).size, sha256: h.sha256 };
}
// pi（r39）：@earendil-works/pi-coding-agent 连同依赖装好后整包打成 tgz，和 DSH 一样由 Hub 用 node 跑入口脚本。
async function planPi(o) {
  const { PI_PACKAGE, PI_ENTRY } = require('../core/pi-cli-profile');
  return { id: 'pi', name: 'pi 终端 Agent', version: o.pi, pkg: PI_PACKAGE, file: `pi-runtime-${o.pi}.tgz`, license: 'MIT（@earendil-works/pi-coding-agent；依赖各自许可）',
    preferOfficial: false, mirror: true, official: [],
    install: { requires: ['node'], minNode: 22, versionArgs: ['--version'], check: ['node_modules/' + PI_ENTRY] } };
}
// Qwen Code（2026-12-08）：npm 包 @qwen-code/qwen-code（Apache-2.0），和 pi 一样装成运行环境整包打 tgz；Hub 用自己找到的 Node 22+ 跑 cli.js。
async function planQwen(o) {
  const { QWEN_PACKAGE, QWEN_ENTRY } = require('../core/qwen-acp-profile');
  if (!/^\d+\.\d+\.\d+$/.test(String(o.qwen || ''))) throw new Error('Qwen Code 版本请写成 x.y.z（--qwen-version）');
  return { id: 'qwen', name: 'Qwen Code（千问）', version: o.qwen, pkg: QWEN_PACKAGE, file: `qwen-runtime-${o.qwen}.tgz`, license: 'Apache-2.0（@qwen-code/qwen-code；依赖各自许可）',
    preferOfficial: false, mirror: true, official: [],
    install: { requires: ['node'], minNode: 22, versionArgs: ['--version'], check: ['node_modules/' + QWEN_ENTRY] } };
}
// ZCode（2026-12-12，公司版）：两个 npm 包装进同一个运行环境——zcode-app-cli（终端界面 + zcode 运行时 vendor/zcode.cjs；
// 运行时 Apache-2.0，外壳 MIT）和 zcode-acp-server（官方 ACP 桥，Apache-2.0，卡片用）。
// 为什么不自己从源码构建：源码是整套 pnpm 单仓 + Electron 桌面端，构建链长、跟版难；npm 包里的运行时就是官方桌面版发布物里取出的同一份，
// 包内带 SHA-512 完整性，本机 Node 22/24 实测能跑、自带 Windows 支持。
// 装完删掉卡片和终端都用不到的大件（约 360 MB）：桥只在它自己的终端模式里才加载的 zcode-acp-martty*（及其依赖 @deepseek-ai、@openma），
// 语音识别 sherpa-onnx*。Hub 的终端用 zcode 自己的界面，不用桥的终端模式。
// 删哪些、给上游包补哪几处 windowsHide（独立进程不藏窗口会弹黑框）都在 scripts/zcode-runtime-patch.js，绿区预装同一份；补丁对不上整个打包失败。
const { ZCODE_PRUNE, patchZcodeRuntime } = require('./zcode-runtime-patch');
async function planZcode(o) {
  const zp = require('../core/zcode-acp-profile');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(String(o.zcode || '')) || !/^\d+\.\d+\.\d+$/.test(String(o.zcodeAcp || ''))) throw new Error('ZCode 版本请写成 x.y.z（--zcode-version / --zcode-acp-version）');
  return { id: 'zcode', name: 'ZCode（智谱）', version: o.zcode, pkg: zp.ZCODE_PACKAGE, deps: { [zp.ZCODE_PACKAGE]: o.zcode, [zp.ZCODE_ACP_PACKAGE]: o.zcodeAcp },
    prune: ZCODE_PRUNE, patch: root => patchZcodeRuntime(path.join(root, 'node_modules')), file: `zcode-runtime-${o.zcode}.tgz`, license: 'Apache-2.0（zcode 运行时、zcode-acp-server）+ MIT（zcode-app-cli 外壳）；依赖各自许可',
    preferOfficial: false, mirror: true, official: [],
    install: { requires: ['node'], minNode: 22, versionArgs: ['--version'], check: ['node_modules/' + zp.ZCODE_ENTRY, 'node_modules/' + zp.ZCODE_RUNTIME, 'node_modules/' + zp.ZCODE_ACP_ENTRY] } };
}
// pi、Qwen Code、ZCode 共用：npm 装成运行环境（node_modules 整包）再打 tgz。
async function buildPi(p, dir, staging, o) {
  const root = path.join(staging, p.id + '-runtime');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: `ai-hub-${p.id}-runtime`, private: true, dependencies: p.deps || { [p.pkg]: p.version } }, null, 2));
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!fs.existsSync(npmCli)) throw new Error('找不到 npm：' + npmCli);
  log(`npm install ${Object.entries(p.deps || { [p.pkg]: p.version }).map(([k, v]) => `${k}@${v}`).join(' ')}（${o.registry}）…`);
  await run(process.execPath, [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund', '--registry', o.registry], { cwd: root });
  for (const rel of p.install.check) if (!fs.existsSync(path.join(root, ...rel.split('/')))) throw new Error(`${p.name} 运行环境不完整：` + rel);
  // 先裁掉用不到的大件再试跑：裁剪弄坏了启动，打包时就报出来，不等同事装完才发现。
  for (const name of p.prune || []) fs.rmSync(path.join(root, 'node_modules', ...name.split('/')), { recursive: true, force: true });
  if (typeof p.patch === 'function') log(`${p.name} 运行环境补丁：改了 ${p.patch(root).length} 个文件`);
  for (const rel of p.install.check) if (!fs.existsSync(path.join(root, ...rel.split('/')))) throw new Error(`${p.name} 裁剪后运行环境不完整：` + rel);
  p.probeVersion = await run(process.execPath, [path.join(root, ...p.install.check[0].split('/')), '--version']);
  p.install = withNodeNeed(p.install, path.join(root, 'node_modules'), Object.keys(p.deps || { [p.pkg]: 1 }));
  const entries = listTree(path.join(root, 'node_modules'), 'node_modules');
  for (const name of ['package.json', 'package-lock.json']) if (fs.existsSync(path.join(root, name))) entries.push({ name, file: path.join(root, name) });
  log(`打包 ${p.name} 运行环境：${entries.length} 个文件…`);
  const dest = path.join(dir, p.file);
  await packTgz(entries, dest);
  const h = await hashFile(dest);
  p.licenseDetail = `${p.pkg} ${JSON.parse(fs.readFileSync(path.join(root, 'node_modules', p.pkg, 'package.json'), 'utf8')).license || '未写'}`;
  p.fileCount = entries.length;
  return { file: dest, bytes: fs.statSync(dest).size, sha256: h.sha256 };
}
async function planNode(o) {
  let version = o.node;
  if (!/^v\d+\.\d+\.\d+$/.test(version)) {
    const index = await getJson(`${NODE_MIRROR}/index.json`);
    const hit = index.find(r => r.version.startsWith(`v${String(version).replace(/^v/, '')}.`) && (r.files || []).includes('win-x64-exe'));
    if (!hit) throw new Error('npmmirror 上找不到 Node ' + version + ' 的 Windows 版');
    version = hit.version;
  }
  return { id: 'node', name: 'Node.js 运行环境', version: version.replace(/^v/, ''), nodeTag: version, file: `node-${version}-win-x64.tgz`, license: 'MIT（Node.js）',
    preferOfficial: false, mirror: true, official: [], install: { bin: 'node.exe', pathDirs: ['.'], versionArgs: ['--version'] } };
}

// Git for Windows（2026-11-07）：版本号 2.56.0.windows.4 → 组件版本 2.56.0+windows.4，文件 Git-2.56.0.4-64-bit.tar.bz2。
async function planGit(o) {
  let tag = o.git;
  if (!/^v?\d+\.\d+\.\d+\.windows\.\d+$/.test(tag)) {
    const list = await getJson(GIT_MIRROR + '/');
    const tags = list.map(r => String(r.name).replace(/\/$/, '')).filter(n => /^v\d+\.\d+\.\d+\.windows\.\d+$/.test(n));
    const num = n => n.slice(1).split(/\.windows\.|\./).map(Number);
    tags.sort((a, b) => { const x = num(a), y = num(b); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; });
    tag = tags[tags.length - 1];
    if (!tag) throw new Error('npm 国内镜像上找不到 Git for Windows 的正式版');
  }
  tag = tag.startsWith('v') ? tag : 'v' + tag;
  const [, base, build] = /^v(\d+\.\d+\.\d+)\.windows\.(\d+)$/.exec(tag);
  const asset = `Git-${build === '1' ? base : base + '.' + build}-64-bit.tar.bz2`;
  return { id: 'git', name: 'Git for Windows', version: `${base}+windows.${build}`, tag, asset, file: `git-for-windows-${base}.${build}-64-bit.tgz`,
    license: 'GPL-2.0（Git for Windows）', preferOfficial: false, mirror: true, official: [],
    install: { bin: 'cmd/git.exe', pathDirs: ['cmd'], versionArgs: ['--version'], check: ['bin/bash.exe', 'usr/bin/bash.exe', 'usr/bin/ls.exe', 'usr/bin/grep.exe'] } };
}

// ---------- 各组件的打包 ----------
async function buildNpmTarball(p, dir, staging) {
  const dest = path.join(dir, p.file);
  const got = await download(p.meta.dist.tarball, dest, { sha512b64: sha512Of(p.meta.dist.integrity) });
  // 解开核对一遍：主程序在不在、能不能跑；Claude 再和官方发布清单里的 claude.exe sha256 对一次。
  const probe = path.join(staging, p.id + '-probe');
  fs.rmSync(probe, { recursive: true, force: true });
  await extractTgz(dest, probe, { strip: p.install.strip });
  const bin = path.join(probe, ...p.install.bin.split('/'));
  if (!fs.existsSync(bin)) throw new Error(`${p.file} 里没有 ${p.install.bin}`);
  if (p.id === 'claude') {
    try {
      const manifest = await getJson(`${CLAUDE_RELEASES}/${p.version}/manifest.json`);
      const want = manifest.platforms?.['win32-x64']?.checksum;
      const have = (await hashFile(bin)).sha256;
      if (want && want !== have) throw new Error('npm 包里的 claude.exe 与官方发布清单的 sha256 不一致，停止');
      log(want ? 'claude.exe 与官方发布清单 sha256 一致' : '官方发布清单里没有 win32-x64 校验值，跳过对照');
    } catch (error) {
      if (/不一致/.test(error.message)) throw error;
      log('警告：读不到 Claude 官方发布清单，跳过对照（' + error.message + '）；需要代理时设 NODE_USE_ENV_PROXY=1');
    }
  }
  p.probeVersion = await run(bin, p.install.versionArgs).catch(error => { throw new Error(`${p.install.bin} 试运行失败：${error.message}`); });
  fs.rmSync(probe, { recursive: true, force: true });
  return { file: dest, bytes: got.bytes, sha256: got.sha256 };
}

// 这些包的 engines.node 合起来最低要哪一版 Node（写进目录，安装器据此决定要不要顺带装 Node）。和定位中心挑 Node 同一套算法。
function nodeNeed(nm, pkgs, floor = '22.0.0') {
  const { requiredNode } = require('../core/harness-locator/node-pick');
  return pkgs.reduce((min, name) => {
    let engines = null;
    try { engines = JSON.parse(fs.readFileSync(path.join(nm, ...name.split('/'), 'package.json'), 'utf8')).engines; } catch { /* 没写就按下限 */ }
    return requiredNode(min, engines);
  }, floor);
}
function withNodeNeed(install, nm, pkgs) {
  const need = nodeNeed(nm, pkgs);
  return { ...install, minNode: Number(need.split('.')[0]), minNodeVersion: need };
}

// 缺的必需 peer → 版本范围（同名取第一个声明的范围），用于补装。
function missingPeerSpecs(nm) {
  const out = {};
  for (const g of missingPeers(nm, { detail: true })) if (!out[g.name]) out[g.name] = g.range;
  return out;
}

// 包里每个包声明的必需 peer 依赖（peerDependenciesMeta 里没标 optional 的）都要能按 Node 解析规则找到（自己目录往上逐级 node_modules）。
function missingPeers(nm, { detail = false } = {}) {
  const gaps = [];
  const pkgDirs = [];
  const walk = dir => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n.startsWith('.')) continue;
      const d = path.join(dir, n);
      if (n.startsWith('@')) { walk(d); continue; }
      if (fs.existsSync(path.join(d, 'package.json'))) { pkgDirs.push(d); const inner = path.join(d, 'node_modules'); if (fs.existsSync(inner)) walk(inner); }
    }
  };
  walk(nm);
  const resolvable = (from, name) => {
    for (let d = from; d.startsWith(nm) || d === path.dirname(nm); d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, 'node_modules', ...name.split('/'), 'package.json'))) return true;
      if (d === path.dirname(d)) break;
    }
    return fs.existsSync(path.join(nm, ...name.split('/'), 'package.json'));
  };
  for (const d of pkgDirs) {
    let pj; try { pj = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')); } catch { continue; }
    const meta = pj.peerDependenciesMeta || {};
    for (const name of Object.keys(pj.peerDependencies || {})) if (!meta[name]?.optional && !resolvable(d, name)) gaps.push(detail ? { name, range: pj.peerDependencies[name] || '*', by: pj.name } : `${pj.name} 要 ${name}`);
  }
  return gaps;
}

// 真起一次 app-boot：按 dsh 入口包的依赖把 @deepseek-ai/*app-boot* 动态 import 一遍（只加载模块、不跑会话），漏装依赖在这里就报出来。
async function dshBootProbe(root, node = process.execPath) {
  const scope = path.join(root, 'node_modules', '@deepseek-ai');
  const boots = fs.existsSync(scope) ? fs.readdirSync(scope).filter(n => /app-boot/.test(n)) : [];
  for (const b of boots) {
    const code = `import(${JSON.stringify('@deepseek-ai/' + b)}).then(()=>console.log('boot-ok'),e=>{console.error(e&&e.code||'',e&&e.message);process.exit(3)})`;
    const out = await run(node, ['--input-type=module', '-e', code], { cwd: root }).catch(error => { throw new Error(`DSH 运行环境试加载 @deepseek-ai/${b} 失败：${error.message}`); });
    if (!/boot-ok/.test(String(out))) throw new Error(`DSH 运行环境试加载 @deepseek-ai/${b} 没有回报成功`);
    log(`试加载 @deepseek-ai/${b}：通过`);
  }
  if (!boots.length) log('DSH 运行环境里没有 app-boot 包，跳过试加载');
}

// 用 DSH 自己的判断核对界面包：声明不支持这个 DSH 版本时，DSH 会拒绝加载，终端打不开（2026-12-25 0.3.0-rc.4 配界面包 0.21.3，卡片能用、终端起不来）。
async function dshTuiCompat(root, node = process.execPath) {
  const code = `import fs from 'node:fs';
const { evaluatePluginCompatibility: judge } = await import('@deepseek-ai/dsh-app-boot');
if (typeof judge !== 'function') throw new Error('DSH 里找不到兼容判断，要人工核对');
const issue = judge(JSON.parse(fs.readFileSync('node_modules/@deepseek-harness-tui/dsh-tui/package.json', 'utf8')));
console.log('compat:' + JSON.stringify(issue ? { tui: issue.version, dsh: issue.runtimeVersion, unmet: Object.keys(issue.requirements) } : null));`;
  const out = String(await run(node, ['--input-type=module', '-e', code], { cwd: root }).catch(error => { throw new Error('核对界面包兼容失败：' + error.message); }));
  const line = out.split(/\r?\n/).find(l => l.startsWith('compat:'));
  if (!line) throw new Error('核对界面包兼容没有结果');
  const issue = JSON.parse(line.slice(7));
  if (issue) throw new Error(`界面包 ${issue.tui} 没声明支持 DSH ${issue.dsh}（${issue.unmet.length} 项不符，如 ${issue.unmet[0]}），终端会打不开`);
  return '界面包声明支持这个 DSH 版本';
}

async function buildDsh(p, dir, staging, o) {
  let root = o.dshFrom;
  if (!root) {
    root = path.join(staging, 'dsh-runtime');
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'ai-hub-dsh-runtime', private: true,
      dependencies: { '@deepseek-ai/dsh': p.dsh, '@deepseek-harness-tui/dsh-tui': p.tui } }, null, 2));
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!fs.existsSync(npmCli)) throw new Error('找不到 npm：' + npmCli);
    log(`npm install @deepseek-ai/dsh@${p.dsh} @deepseek-harness-tui/dsh-tui@${p.tui}（${o.registry}）…`);
    // 12-16 DSH 0.3 坏包：legacy-peer-deps 跳过了 peer 依赖（dsh-app-boot 静态 import 的 cordis-plugin-group 没装），启动即 ERR_MODULE_NOT_FOUND。
    // 不能直接关 legacy-peer-deps：npm 11 的 arborist 解析这棵树的 peer 时会崩（can-place-dep: Cannot read properties of null (reading 'children')）。
    // 做法：照旧 legacy 装一遍，再把缺的必需 peer 按它声明的版本范围写成顶层依赖补装，最多补 3 轮。
    const install = () => run(process.execPath, [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund', '--legacy-peer-deps', '--registry', o.registry], { cwd: root });
    await install();
    for (let round = 1; round <= 3; round++) {
      const want = missingPeerSpecs(path.join(root, 'node_modules'));
      if (!Object.keys(want).length) break;
      log(`补装 peer 依赖（第 ${round} 轮）：${Object.entries(want).map(([k, v]) => `${k}@${v}`).join(' ')}`);
      const pj = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      pj.dependencies = { ...pj.dependencies, ...want };
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pj, null, 2));
      await install();
    }
  }
  for (const rel of p.install.check) if (!fs.existsSync(path.join(root, ...rel.split('/')))) throw new Error('DSH 运行环境不完整：' + rel);
  const peerGaps = missingPeers(path.join(root, 'node_modules'));
  if (peerGaps.length) throw new Error('DSH 运行环境缺 peer 依赖（启动会 ERR_MODULE_NOT_FOUND）：' + peerGaps.slice(0, 8).join('；'));
  await dshBootProbe(root);
  log(await dshTuiCompat(root));
  p.install = withNodeNeed(p.install, path.join(root, 'node_modules'), ['@deepseek-ai/dsh', '@deepseek-harness-tui/dsh-tui']);
  const entries = listTree(path.join(root, 'node_modules'), 'node_modules');
  for (const name of ['package.json', 'package-lock.json']) if (fs.existsSync(path.join(root, name))) entries.push({ name, file: path.join(root, name) });
  log(`打包 DSH 运行环境：${entries.length} 个文件…`);
  const dest = path.join(dir, p.file);
  await packTgz(entries, dest);
  const h = await hashFile(dest);
  const licenses = ['@deepseek-ai/dsh', '@deepseek-harness-tui/dsh-tui'].map(rel => `${rel} ${JSON.parse(fs.readFileSync(path.join(root, 'node_modules', rel, 'package.json'), 'utf8')).license || '未写'}`);
  p.licenseDetail = licenses.join('；');
  p.fileCount = entries.length;
  return { file: dest, bytes: fs.statSync(dest).size, sha256: h.sha256 };
}

// 官方原版 node.exe（核对 SHASUMS256）：打 Node 组件、给其他组件冒烟都用它。
async function downloadNodeExe(nodeTag, exe) {
  const sums = await getText(`${NODE_MIRROR}/${nodeTag}/SHASUMS256.txt`);
  const line = sums.split(/\r?\n/).find(l => /\swin-x64\/node\.exe$/.test(l));
  if (!line) throw new Error('SHASUMS256.txt 里没有 win-x64/node.exe');
  const want = line.split(/\s+/)[0];
  await download(`${NODE_MIRROR}/${nodeTag}/win-x64/node.exe`, exe, { sha256: want });
  return want;
}
async function buildNode(p, dir, staging) {
  const exe = path.join(staging, 'node', 'node.exe');
  const want = await downloadNodeExe(p.nodeTag, exe);
  p.probeVersion = await run(exe, ['--version']);
  const notice = `Node.js ${p.nodeTag} for Windows x64, unmodified official binary (sha256 ${want}).\nLicense: MIT, see https://github.com/nodejs/node/blob/${p.nodeTag}/LICENSE\n`;
  const dest = path.join(dir, p.file);
  await packTgz([{ name: 'node.exe', file: exe }, { name: 'NOTICE.txt', data: notice }], dest);
  const h = await hashFile(dest);
  return { file: dest, bytes: fs.statSync(dest).size, sha256: h.sha256 };
}

// 解开官方 tar.bz2（Windows 自带的 tar.exe），硬链接按链接打包（同一个 git.exe 有几十个别名，展开会多出约 67 MB），
// 符号链接（dev/fd、etc/mtab 这类，Git 自己的运行库会模拟）不打包。解出来试跑 git --version 和一条 bash 命令。
async function buildGit(p, dir, staging) {
  const src = path.join(staging, 'git-dl', p.asset);
  const got = await download(`${GIT_MIRROR}/${p.tag}/${p.asset}`, src);
  try {
    const rel = await getJson(`${GIT_RELEASES}/${p.tag}`);
    const want = String((rel.assets || []).find(a => a.name === p.asset)?.digest || '').replace(/^sha256:/, '');
    if (want && want !== got.sha256) throw new Error(`${p.asset} 与 GitHub 发布的 sha256 不一致，停止`);
    log(want ? `${p.asset} 与 GitHub 发布的 sha256 一致` : 'GitHub 发布信息里没有 sha256，跳过对照');
  } catch (error) {
    if (/不一致/.test(error.message)) throw error;
    log('警告：读不到 GitHub 发布信息，跳过 sha256 对照（' + error.message + '）');
  }
  const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const listing = await run(tarExe, ['-tvjf', src]);
  const links = new Map(), symlinks = [];
  for (const line of listing.split(/\r?\n/)) {
    const hard = /^h\S*\s+.*?\d\d:\d\d (.+) link to (.+)$/.exec(line);
    if (hard) links.set(hard[1], hard[2]);
    const sym = /^l\S*\s+.*?\d\d:\d\d (.+) -> (.+)$/.exec(line);
    if (sym) symlinks.push(sym[1]);
  }
  const tree = path.join(staging, 'git-tree');
  fs.rmSync(tree, { recursive: true, force: true });
  fs.mkdirSync(tree, { recursive: true });
  await run(tarExe, ['-xjf', src, '-C', tree, ...symlinks.flatMap(s => ['--exclude', s])]);
  for (const rel of p.install.check) if (!fs.existsSync(path.join(tree, ...rel.split('/')))) throw new Error('Git 包里缺少 ' + rel);
  p.probeVersion = await run(path.join(tree, 'cmd', 'git.exe'), ['--version']);
  const bashOut = await run(path.join(tree, 'bin', 'bash.exe'), ['-lc', 'ls / >/dev/null && echo a | grep -c a']);
  if (bashOut.trim() !== '1') throw new Error('Git Bash 试跑结果不对：' + bashOut);
  const entries = listTree(tree).filter(e => !links.has(e.name));
  for (const [name, target] of links) entries.push({ name, link: target });
  const notice = `Git for Windows ${p.tag} (64-bit), unmodified official files repacked as tgz by AI HUB (source asset ${p.asset}, sha256 ${got.sha256}).\n`
    + `License: GPL-2.0 and others, see LICENSE.txt. Source code: https://github.com/git-for-windows/git/releases/tag/${p.tag}\n`;
  entries.push({ name: 'AI-HUB-NOTICE.txt', data: notice });
  log(`打包 Git for Windows：${entries.length} 个条目（其中硬链接 ${links.size} 个，略过符号链接 ${symlinks.length} 个）…`);
  const dest = path.join(dir, p.file);
  await packTgz(entries, dest);
  const h = await hashFile(dest);
  p.fileCount = entries.length;
  fs.rmSync(tree, { recursive: true, force: true });
  return { file: dest, bytes: fs.statSync(dest).size, sha256: h.sha256 };
}

const PLANNERS = { claude: planClaude, codex: planCodex, dsh: planDsh, node: planNode, git: planGit, pi: planPi, opencode: planOpencode, hermes: planHermes, kimi: planKimi, qwen: planQwen, zcode: planZcode };
// 不放自家源的组件放到 official-only/，免得和要上传的文件混在一起被误传。
function packageDir(p, o) { return p.mirror ? path.join(o.out, 'components', p.id, p.version) : path.join(o.out, 'official-only', p.id, p.version); }
// 打一个组件：返回目录条目和汇总。
async function buildComponent(p, staging, o) {
  const dir = packageDir(p, o);
  fs.mkdirSync(dir, { recursive: true });
  log(`== ${p.name} ${p.version}`);
  const built = p.id === 'dsh' ? await buildDsh(p, dir, staging, o) : (p.id === 'pi' || p.id === 'qwen' || p.id === 'zcode') ? await buildPi(p, dir, staging, o) : p.id === 'hermes' ? await buildHermes(p, dir, staging, o) : p.id === 'kimi' ? await buildKimi(p, dir, staging) : p.id === 'node' ? await buildNode(p, dir, staging)
    : p.id === 'git' ? await buildGit(p, dir, staging) : await buildNpmTarball(p, dir, staging);
  const rel = `${p.id}/${p.version}/${p.file}`;
  // 不放自家源的组件（默认 Claude Code）：文件仍留在输出目录方便核对，但不进目录的 url，也不用上传。
  return { file: built.file,
    entry: { id: p.id, name: p.name, version: p.version, kind: 'tgz', license: p.license, preferOfficial: p.preferOfficial,
      files: [{ name: p.file, bytes: built.bytes, sha256: built.sha256, ...(p.mirror ? { url: rel } : {}), ...(p.official.length ? { official: p.official } : {}) }],
      install: p.install },
    summary: { id: p.id, version: p.version, file: rel, bytes: built.bytes, upload: p.mirror, probe: p.probeVersion || '', files: p.fileCount || null, license: p.licenseDetail || p.license } };
}
// 签名并写出 components.json。先写临时文件再改名：别的程序不会读到写了一半的目录。
function writeCatalog({ outRoot, components, previous, only, keyFile }) {
  let catalog = { schema: 1, publishedAt: new Date().toISOString(), components };
  if (keyFile) {
    const privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile));
    catalog = catalogLib.sign(catalog, privateKey);
    const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('hex');
    if (pub !== catalogLib.PUBLIC_KEY_HEX) log('警告：这把私钥和程序里的公钥对不上，Hub 会拒绝这份目录');
    catalogLib.validateCatalog(catalog, { key: crypto.createPublicKey(privateKey) });
  } else catalogLib.validateCatalog(catalog, { key: null });
  assertKept(previous, catalog.components, only);
  fs.mkdirSync(outRoot, { recursive: true });
  const file = path.join(outRoot, 'components.json'), temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  fs.renameSync(temp, file);
  return file;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 22).join('\n')); return; }
  if (o.genKey) {
    if (fs.existsSync(o.genKey)) throw new Error('钥匙文件已存在，不覆盖：' + o.genKey);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.mkdirSync(path.dirname(o.genKey), { recursive: true });
    fs.writeFileSync(o.genKey, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    console.log('公钥（写进 core/cli-tools/catalog.js 的 PUBLIC_KEY_HEX）：' + publicKey.export({ type: 'spki', format: 'der' }).toString('hex'));
    return;
  }
  // 先定底目录再查版本：底目录不可信、或只打部分却没有底目录时，在联网和下载之前就停。
  let previous = [], outRoot = null;
  if (!o.dryRun) {
    if (!o.out) throw new Error('请用 --out 指定输出目录');
    outRoot = path.join(o.out, 'components');
    const base = await resolveBase(o, outRoot);
    previous = base.previous;
    if (base.from) log(`底目录：${base.from}（验签通过，${previous.map(c => c.id + '@' + c.version).join(' ') || '空'}）`);
    else if (o.fresh) log('--fresh：新目录只含 ' + o.only.join(',') + '，输出目录里旧组件的包文件不删、不列进目录');
    const partial = catalogLib.IDS.some(id => !o.only.includes(id));
    if (partial && !previous.length && !o.fresh) throw new Error('只打部分组件（' + o.only.join(',') + '）却没有底目录，会丢掉其他组件；请加 --base <线上 components.json>，或确认要新目录时加 --fresh');
  }
  const plans = [];
  for (const id of o.only) plans.push(await PLANNERS[id](o));
  log('计划：');
  for (const p of plans) {
    const where = [p.mirror ? '自家源' : null, ...(p.official.length ? ['官方地址 ' + p.official.map(u => new URL(u).hostname).join(' / ')] : [])].filter(Boolean).join(' + ');
    log(`  ${p.id.padEnd(6)} ${p.version.padEnd(24)} ${p.file}  [${where}${p.preferOfficial ? '，官方优先' : ''}]  许可：${p.license}`);
  }
  if (o.dryRun) { log('--dry-run：没有下载、没有写文件'); return; }
  if (!o.key) log('警告：没有 --key，组件目录不签名；Hub 会拒绝未签名的目录');
  const staging = path.join(o.out, '.staging');
  fs.mkdirSync(staging, { recursive: true });
  const rebuilt = [];
  const summary = [];
  for (const p of plans) { const b = await buildComponent(p, staging, o); rebuilt.push(b.entry); summary.push(b.summary); }
  const components = mergeComponents(previous, rebuilt, o.only);
  assertKept(previous, components, o.only);
  writeCatalog({ outRoot, components, previous, only: o.only, keyFile: o.key });
  fs.rmSync(staging, { recursive: true, force: true });
  log('完成：' + path.join(outRoot, 'components.json'));
  for (const s of summary) log(`  ${s.id.padEnd(6)} ${s.version.padEnd(24)} ${mb(s.bytes).padStart(9)}  ${s.upload ? '要上传' : '不上传（只走官方地址）'}  ${s.file}${s.files ? `（${s.files} 个文件）` : ''}${s.probe ? `  试运行：${s.probe.split('\n')[0]}` : ''}`);
  log('上传：把 ' + outRoot + ' 下「要上传」的文件和 components.json 按相同相对路径放到自家主机 /hub-update/components/ 下；components.json 最后传。');
}

if (require.main === module) main().catch(error => { console.error('[cli-components] 失败：' + error.message); process.exit(1); });
module.exports = { DEFAULTS, NODE_MIRROR, PLANNERS, packageDir, buildComponent, writeCatalog, downloadNodeExe, nodeNeed, getJson, getText, run, log, parseArgs, loadBase, resolveBase, mergeComponents, assertKept, missingPeers, missingPeerSpecs, dshBootProbe, dshTuiCompat };
