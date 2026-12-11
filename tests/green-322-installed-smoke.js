'use strict';
// 发版准入（12-12）：用这次要发的安装包实测——绿区上按当前代码打成员版便携 ZIP（与 CI 同一 electron-builder 配置），
// 用发布物自带的 install-release.ps1 装进隔离目录，再用装好的 exe 起隔离 Hub，跑：
//   普通单会话（--singles，默认 codeagent、deepseek-acp）各收发一轮 + 千问群聊（--kinds qwen）+ 后台日志告警行。
// 用法：node tests/green-322-installed-smoke.js [--version 5.6.322] [--singles codeagent,deepseek-acp] [--rounds 3] [其余参数原样传给 e2e-gc-kimi-qwen-real-cdp.js]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const take = (name, fallback) => { const i = argv.indexOf('--' + name); if (i < 0) return fallback; const v = argv[i + 1]; argv.splice(i, 2); return v; };
let VERSION = take('version', '5.6.322');
const SINGLES = take('singles', 'codeagent,deepseek-acp');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'h322-'));
const dist = path.join(work, 'dist');
const t0 = Date.now();
const log = (...a) => console.log(`[322smoke +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts });
  return { code: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') + (r.error ? String(r.error.message) : '') };
};

// 1. 安装包：--zip 给了现成的候选包（发版同学在绿区打好的）就复制一份来用，不自己打；文件名里的版本号照用。
const GIVEN_ZIP = take('zip', '');
fs.mkdirSync(dist, { recursive: true });
let zip;
if (GIVEN_ZIP) {
  let resolved = GIVEN_ZIP.replace(/%USERPROFILE%/gi, os.homedir());
  // 给的是目录：取里面唯一的便携包 AIHubHuawei-x.y.z-win-x64.zip
  try { if (fs.statSync(resolved).isDirectory()) { const hit = fs.readdirSync(resolved).filter(n => /^AIHubHuawei-\d+\.\d+\.\d+-win-x64\.zip$/i.test(n)); if (hit.length === 1) resolved = path.join(resolved, hit[0]); else { log('目录里便携包不是 1 个', resolved, hit.join(',')); process.exit(2); } } } catch { /* 下面报找不到 */ }
  if (!fs.existsSync(resolved)) { log('找不到候选包', resolved); process.exit(2); }
  const m = path.basename(resolved).match(/^AIHubHuawei-(\d+\.\d+\.\d+)-win-x64\.zip$/i);
  if (!m) { log('候选包文件名不认识', path.basename(resolved)); process.exit(2); }
  VERSION = m[1];
  zip = path.join(dist, path.basename(resolved));
  fs.copyFileSync(resolved, zip);
  log('用现成候选包', resolved);
} else {
  // 没给包：只出 zip；版本号按这次要发的写进包里的 package.json，与 member-release 升版号同效
  log('打包开始', VERSION);
  const builder = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
  const env = { ...process.env,
    ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
    ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/' };
  const b = run(process.execPath, [builder, '--win', 'zip', '--x64', '--publish', 'never', `-c.extraMetadata.version=${VERSION}`, `-c.directories.output=${dist}`], { env });
  zip = path.join(dist, `AIHubHuawei-${VERSION}-win-x64.zip`);
  if (b.code !== 0 || !fs.existsSync(zip)) {
    log('打包失败 code=' + b.code);
    console.log((b.out + '\n' + b.err).split(/\r?\n/).filter(Boolean).slice(-40).join('\n'));
    process.exit(2);
  }
}
const zipSize = fs.statSync(zip).size;
log('打包完成', path.basename(zip), (zipSize / 1048576).toFixed(1) + ' MB');

// 2. 用发布物自带的安装脚本装进隔离目录（不建快捷方式、不自动启动）
const sums = path.join(dist, 'SHA256SUMS.txt');
const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(zip)).digest('hex').toUpperCase();
fs.writeFileSync(sums, `${hash}  ${path.basename(zip)}`);
const receipt = path.join(work, 'install-result.json');
const inst = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'install-release.ps1'),
  '-Version', VERSION, '-PackagePath', zip, '-ChecksumPath', sums, '-Destination', path.join(work, 'inst'), '-NoLaunch', '-NoShortcut', '-ResultPath', receipt]);
let rec = null;
try { rec = JSON.parse(fs.readFileSync(receipt, 'utf8').replace(/^﻿/, '')); } catch { /* 下面报 */ }
if (!rec || !rec.ok || !rec.executable || !fs.existsSync(rec.executable)) {
  log('安装失败 code=' + inst.code);
  console.log((inst.out + '\n' + inst.err).split(/\r?\n/).filter(Boolean).slice(-30).join('\n'));
  process.exit(3);
}
log('安装完成', JSON.stringify({ version: rec.version, sha256: String(rec.archiveSha256 || '').slice(0, 16), exe: rec.executable }));
console.log('KQ_INSTALL ' + JSON.stringify({ version: rec.version, zipMB: +(zipSize / 1048576).toFixed(1), sha256: rec.archiveSha256, exe: rec.executable, packageSource: rec.packageSource }));

// 3. 用装好的 exe 跑单会话 + 千问群聊（复用群聊冒烟脚本）
const e2e = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'e2e-gc-kimi-qwen-real-cdp.js'), '--exe', rec.executable, '--singles', SINGLES, '--label', 'pkg322', ...argv],
  { cwd: ROOT, stdio: 'inherit', windowsHide: true });
log('实测结束 code=' + e2e.status);
process.exit(e2e.status == null ? 4 : e2e.status);
