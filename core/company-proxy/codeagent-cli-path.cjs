'use strict';
// CodeAgent 命令行（codeagentcli.exe）在安装目录里的位置，各处共用这一个函数（Issue #850，2026-12-09）。
// 1.2615 及以前：<安装目录>\bin\codeagentcli.exe。
// 1.2616.01 起按版本分目录：<安装目录>\versions\<版本>\bin\codeagentcli.exe，current.json 记当前版本；
// 顶层 bin 有 codeagent-launcher.exe、codeagent-updater.exe，还可能残留一个旧的 codeagentcli.exe（直接运行报缺 manifest）。
// 2026-12-10：AI Hub 需兼容各版本 CodeAgent 安装布局。查找顺序见 resolveCodeAgentCli，逐级兜底。
// 只看文件结构，不运行任何程序（启动器会自己检查更新，不能拿来探路）。
const fs = require('node:fs');
const path = require('node:path');

const CLI_EXE = 'codeagentcli.exe';
const LAUNCHER_EXE = 'codeagent-launcher.exe';
const VERSIONED_MISSING_TEXT = '找不到 CodeAgent 命令行（新版安装布局）';
// 官方入口壳（安装目录顶层）：设证书（NODE_EXTRA_CA_CERTS=custom\cert.pem）和代理后再启动命令行。
// 2616 起叫 codeagentcli.bat（调 bin\codeagent-launcher.exe）；更早的是 codeagent.cmd / .bat，3.0 首版叫 cac。
const OFFICIAL_WRAPPERS = ['codeagentcli.bat', 'codeagentcli.cmd', 'codeagent.cmd', 'codeagent.bat', 'cac.cmd', 'cac.bat'];

// 符号链接不认（和 native-signer 的 plainFile 同一口径）；测试替身没有 lstatSync 时用 statSync。
const statOf = (p, fsImpl) => (fsImpl.lstatSync || fsImpl.statSync).call(fsImpl, p);
const isFile = (file, fsImpl) => {
  try { const s = statOf(file, fsImpl); return s.isFile() && !(s.isSymbolicLink && s.isSymbolicLink()); } catch { return false; }
};
const isDir = (dir, fsImpl) => {
  try { const s = statOf(dir, fsImpl); return s.isDirectory() && !(s.isSymbolicLink && s.isSymbolicLink()); } catch { return false; }
};
const isLink = (p, fsImpl) => { try { const s = statOf(p, fsImpl); return !!(s.isSymbolicLink && s.isSymbolicLink()); } catch { return false; } };
const readJson = (file, fsImpl) => {
  try {
    if (!isFile(file, fsImpl)) return null;
    const v = JSON.parse(String(fsImpl.readFileSync(file, 'utf8')).replace(/^﻿/, ''));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
};
// 版本目录名：数字开头，只含字母数字和 . _ + -（与反代的版本号格式一致）。
const VERSION_DIR = /^\d[0-9A-Za-z._+-]{0,60}$/;
const versionParts = name => String(name).split(/[.\-_]/).map(p => (/^\d+$/.test(p) ? Number(p) : -1));
function compareVersionsDesc(a, b) {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? -1) - (x[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

// 1.2616 起 codeagentcli.exe 本身是个启动壳，要读同目录 app\manifest.json；缺了直接运行报
// 「Launcher fatal error: ENOENT …\bin\app\manifest.json」（黄区真机 2026-12-10）。按结构判断，不试跑：
// bin 里有 app 目录、或这份安装已是新结构（有 current.json 或 versions）时，顶层 bin 的命令行必须带 manifest 才算能用。
function cliUsable(bin, fsImpl = fs, { newLayout = false } = {}) {
  const file = path.join(bin, CLI_EXE);
  if (!isFile(file, fsImpl)) return { ok: false, file, reason: 'missing' };
  const needsManifest = newLayout || isDir(path.join(bin, 'app'), fsImpl);
  if (needsManifest && !isFile(path.join(bin, 'app', 'manifest.json'), fsImpl)) return { ok: false, file, reason: 'no-manifest' };
  return { ok: true, file };
}

/**
 * dir：CodeAgent 安装目录（含 bin 的那层）。逐级兜底：
 *   ① current.json 指向的版本目录（官方启动器认的那份）
 *   ② versions 下版本号最高、能用的
 *   ③ 旧版平铺 bin\codeagentcli.exe（新结构下顶层残留的旧文件缺 manifest，跳过）
 *   ④ 只剩启动器、官方入口壳或新结构残骸：launcher-only。PATH 由 codeagent-config 兜底。
 * -> { file, home, layout, version, source, skipped: [{ file, reason }] }
 *   layout 'versioned'：file = dir\versions\<version>\bin\codeagentcli.exe，home 是该版本目录；source 'current' | 'versions'；
 *   layout 'flat'：旧布局，file = dir\bin\codeagentcli.exe，source 'flat'；
 *   layout 'launcher-only'：有新结构或入口壳、但没有能直接运行的命令行，file 为 ''；
 *   layout 'none'：什么都没有，file 为 ''。
 *   skipped：看过但不能用的（missing / no-manifest / bad-current / link），用来人话说明「找到了哪些、为什么不能用」。
 */
function resolveCodeAgentCli(dir, { fsImpl = fs } = {}) {
  const root = String(dir || '').trim();
  const skipped = [];
  const none = layout => ({ file: '', home: '', layout, version: '', source: '', skipped });
  if (!root) return none('none');
  // versions 这一层本身必须是真目录：是符号链接或目录联接（junction）时整层不认（复审 P1-1）。
  const versionsDir = path.join(root, 'versions');
  const versionsReal = isDir(versionsDir, fsImpl);
  if (isLink(versionsDir, fsImpl)) skipped.push({ file: versionsDir, reason: 'link' });
  const currentFile = path.join(root, 'current.json');
  const hasCurrent = isFile(currentFile, fsImpl);
  const tried = new Set();
  const tryVersion = (name, source) => {
    if (!VERSION_DIR.test(name) || tried.has(name)) return null;
    tried.add(name);
    const home = path.join(versionsDir, name);
    if (!isDir(home, fsImpl)) { skipped.push({ file: home, reason: isLink(home, fsImpl) ? 'link' : 'missing' }); return null; }
    // 版本目录里的命令行：bin 里有 app 目录就必须带 manifest（以后的版本若不再用 app 目录也照认）。
    const hit = cliUsable(path.join(home, 'bin'), fsImpl);
    if (!hit.ok) { skipped.push({ file: hit.file, reason: hit.reason }); return null; }
    return { file: hit.file, home, layout: 'versioned', version: name, source, skipped };
  };
  // ① current.json：{ "version": "1.2616.01", "path": "versions/1.2616.01" }，优先认 versions/<v>，同时自适应认安装根内任意合法相对子路径（防未来改目录名如 releases/<v>）。
  if (hasCurrent) {
    const cur = readJson(currentFile, fsImpl);
    const rel = String(cur?.path || cur?.executable || cur?.bin || (cur?.version ? 'versions/' + cur.version : '')).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    const m = rel.match(/^versions\/([^/]+)$/);
    if (m && versionsReal) {
      const hit = tryVersion(m[1], 'current');
      if (hit) return hit;
    } else if (rel && !path.isAbsolute(rel) && !rel.split('/').some(seg => !seg || seg === '.' || seg === '..')) {
      const candidate = path.resolve(root, rel);
      const base = path.resolve(root);
      const insideRel = path.relative(base, candidate);
      if (insideRel && !path.isAbsolute(insideRel) && !insideRel.startsWith('..')) {
        // 逐级确认从目标到安装根全部是真实目录/文件（无符号链接或联接）。
        let chainOk = true;
        const targetDir = /\.exe$/i.test(candidate) ? path.dirname(candidate) : candidate;
        for (let cursor = targetDir; ; cursor = path.dirname(cursor)) {
          if (!isDir(cursor, fsImpl)) { chainOk = false; break; }
          if (path.relative(base, cursor) === '') break;
          if (path.dirname(cursor) === cursor) { chainOk = false; break; }
        }
        if (chainOk) {
          const bins = /\.exe$/i.test(candidate) ? [path.dirname(candidate)] : [path.join(candidate, 'bin'), candidate];
          for (const binDir of bins) {
            if (!isDir(binDir, fsImpl)) continue;
            const hit = cliUsable(binDir, fsImpl);
            if (hit.ok) {
              const home = path.basename(binDir).toLowerCase() === 'bin' ? path.dirname(binDir) : binDir;
              const ver = VERSION_DIR.test(String(cur?.version || '')) ? String(cur.version)
                : (insideRel.split(/[\\/]/).find(seg => VERSION_DIR.test(seg)) || '');
              return { file: hit.file, home, layout: 'versioned', version: ver, source: 'current', skipped };
            }
          }
        }
      }
      skipped.push({ file: currentFile, reason: 'bad-current' });
    } else {
      skipped.push({ file: currentFile, reason: 'bad-current' });
    }
  }
  // ② versions 下版本号最高、能用的（current.json 缺失、损坏或指向的目录不在了）。
  let names = [];
  if (versionsReal) {
    try { names = fsImpl.readdirSync(versionsDir, { withFileTypes: true }).filter(e => e.isDirectory() && !(e.isSymbolicLink && e.isSymbolicLink())).map(e => e.name); } catch { names = []; }
  }
  for (const name of names.filter(n => VERSION_DIR.test(n)).sort(compareVersionsDesc)) {
    const hit = tryVersion(name, 'versions');
    if (hit) return hit;
  }
  // ③ 旧版平铺。新结构下顶层 bin 里的 codeagentcli.exe 是升级残留，缺 manifest 就跳过。
  // 新结构的标志只认 current.json 和 versions（2615 平铺装法的 bin 里会不会也有启动器说不准，不拿它判，免得误伤旧版）。
  const hasLauncher = isFile(path.join(root, 'bin', LAUNCHER_EXE), fsImpl);
  const newLayout = hasCurrent || versionsReal;
  const flat = cliUsable(path.join(root, 'bin'), fsImpl, { newLayout });
  if (flat.ok) return { file: flat.file, home: root, layout: 'flat', version: '', source: 'flat', skipped };
  if (flat.reason !== 'missing') skipped.push({ file: flat.file, reason: flat.reason });
  // ③b 自适应有界深度扫描（仅当顶层具备 CodeAgent 安装根标志时启用，避免把普通父目录误判为安装根）：防未来新版把 versions 改名为 releases / packages 等。
  const hasRootMarker = newLayout || hasLauncher || !!officialWrapper(root, { fsImpl });
  const scanned = hasRootMarker ? scanNestedCli(root, fsImpl) : null;
  if (scanned) return { ...scanned, skipped };
  // ④ 只剩启动器 / 官方入口壳 / 新结构的残骸。
  if (newLayout || hasLauncher || names.length || officialWrapper(root, { fsImpl })) return none('launcher-only');
  return none('none');
}

// 新结构（2616 起）：有 current.json 或真的 versions 目录。顶层启动器不当标志（2615 平铺装法里会不会也有说不准）。
function isNewLayout(dir, { fsImpl = fs } = {}) {
  const root = String(dir || '').trim();
  return !!root && (isFile(path.join(root, 'current.json'), fsImpl) || isDir(path.join(root, 'versions'), fsImpl));
}
// 安装目录顶层的官方入口壳；没有返回 ''。
function officialWrapper(dir, { fsImpl = fs } = {}) {
  const root = String(dir || '').trim();
  if (!root) return '';
  for (const name of OFFICIAL_WRAPPERS) { const f = path.join(root, name); if (isFile(f, fsImpl)) return f; }
  return '';
}

// 绕开官方入口壳直接运行 codeagentcli.exe 时，按壳的约定补上证书与代理（C1/C2，2026-12-10）。
// 只认壳里顶层、简单的 set 行，只认下面这些变量；值里只认 %~dp0（换成安装目录），别的变量展开、命令连接符、条件块里的都不认。
// 证书文件必须在安装目录内、沿途每一级都不是链接或目录联接（和 native-signer 同一边界）；壳里没写或写的无效时，用 custom\cert.pem。
// NODE_USE_SYSTEM_CA 只认 1；绝不关 TLS 校验（NODE_TLS_REJECT_UNAUTHORIZED 不在名单里）。
const WRAPPER_ENV_KEYS = ['NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];
const CERT_KEYS = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];
const WRAPPER_MAX_BYTES = 64 * 1024;
// 证书文件：归一后严格在 root 之下、是普通文件，且从它所在目录一直到 root 每一级都是真目录。
function certInRoot(file, root, fsImpl = fs) {
  try {
    const base = path.resolve(root), target = path.resolve(file);
    const rel = path.relative(base, target);
    if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return false;
    if (!isFile(target, fsImpl)) return false;
    for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
      if (!isDir(dir, fsImpl)) return false;
      if (path.relative(base, dir) === '') return true;
      if (path.dirname(dir) === dir) return false;
    }
  } catch { return false; }
}
function wrapperLaunchEnv(dir, { fsImpl = fs } = {}) {
  const root = String(dir || '').trim().replace(/[\\/]+$/, '');
  const out = {};
  if (!root) return out;
  const wrapper = officialWrapper(root, { fsImpl });
  let text = '';
  if (wrapper && /\.(bat|cmd)$/i.test(wrapper)) {
    try { if (statOf(wrapper, fsImpl).size <= WRAPPER_MAX_BYTES) text = String(fsImpl.readFileSync(wrapper, 'utf8')); } catch { text = ''; }
  }
  let depth = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    // 括号块（if (...) / for ... ( ... )）里的 set 是有条件的，不认；只粗略跟踪块的深度。
    const opens = (line.match(/\(/g) || []).length, closes = (line.match(/\)/g) || []).length;
    const inBlock = depth > 0 || /^\)/.test(line);
    depth = Math.max(0, depth + opens - closes);
    if (inBlock) continue;
    const quoted = line.match(/^@?\s*set\s+"([A-Za-z_][A-Za-z0-9_]*)=([^"]*)"\s*$/i);
    const plain = quoted ? null : line.match(/^@?\s*set\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/i);
    const m = quoted || plain;
    if (!m) continue;
    const key = WRAPPER_ENV_KEYS.find(k => k === m[1].toUpperCase());
    if (!key) continue;
    let value = m[2];
    if (plain && /[&|<>^"]/.test(value)) continue;          // 命令连接符、重定向：不是单纯赋值
    if (/%(?!~dp0)[^%]*%|![^!]*!/i.test(value)) continue;   // 别的变量展开不猜
    value = value.replace(/%~dp0\\?/gi, root + path.sep).trim();
    if (CERT_KEYS.includes(key)) { if (value && certInRoot(value, root, fsImpl)) out[key] = value; continue; }
    if (key === 'NODE_USE_SYSTEM_CA') { if (value === '1') out[key] = '1'; continue; }
    if (value && /\s/.test(value)) continue;                 // 代理值不该带空白
    out[key] = value;
  }
  if (!out.NODE_EXTRA_CA_CERTS) {
    const pem = path.join(root, 'custom', 'cert.pem');
    if (certInRoot(pem, root, fsImpl)) out.NODE_EXTRA_CA_CERTS = pem;
  }
  return out;
}
// 合进子进程环境。Windows 的环境变量名不分大小写，这里同样不分：
// 证书变量任一写法已有值就不动（用户自己设的保留）；清空时删掉所有写法；赋值时先删旧写法再写规范名。
function applyWrapperEnv(env, dir, options) {
  const add = wrapperLaunchEnv(dir, options);
  const variants = key => Object.keys(env).filter(k => k.toUpperCase() === key);
  for (const [key, value] of Object.entries(add)) {
    const existing = variants(key);
    if (CERT_KEYS.includes(key) && existing.some(k => String(env[k] || '').trim())) continue;
    for (const k of existing) delete env[k];
    if (value !== '') env[key] = value;
  }
  return add;
}

// 命令行的完整路径。什么都没装时退回旧布局的路径（调用方照旧按「文件不存在」处理）；
// 新结构但没有能用的命令行时返回 ''——绝不退回顶层残留的旧 codeagentcli.exe（直接运行会报缺 manifest）。
const codeagentCliFile = (dir, options) => {
  const hit = resolveCodeAgentCli(dir, options);
  return hit.file || (hit.layout === 'none' ? path.join(String(dir || ''), 'bin', CLI_EXE) : '');
};
// 命令行所在的 bin 目录（签名运行库和它放在一起）。
const codeagentCliBin = (dir, options) => { const f = codeagentCliFile(dir, options); return f ? path.dirname(f) : ''; };
const hasCodeAgentCli = (dir, options) => !!resolveCodeAgentCli(dir, options).file;
// 是新版安装布局、但里面找不到能直接运行的命令行。
const versionedCliMissing = (dir, options) => resolveCodeAgentCli(dir, options).layout === 'launcher-only';

// 「找到了哪些、为什么不能用」的人话（识别失败时给用户看，不留「没有响应」）。
const REASON_TEXT = { missing: '文件不在', 'no-manifest': '缺 app\\manifest.json（升级残留的旧文件）', 'bad-current': 'current.json 读不懂', link: '是链接或目录联接，不认' };
function describeSkipped(skipped = []) {
  return skipped.map(s => `${s.file}：${REASON_TEXT[s.reason] || s.reason}`);
}

const SKIP_SCAN_DIRS = new Set(['temp', 'tmp', 'logs', 'log', 'node_modules', 'custom', 'versions', 'bin']);
function scanNestedCli(root, fsImpl = fs, { maxDepth = 3, maxVisited = 64 } = {}) {
  if (!isDir(root, fsImpl)) return null;
  const candidates = [];
  let visited = 0;
  const walk = (dir, depth, topChild) => {
    if (depth > maxDepth || visited >= maxVisited) return;
    let entries = [];
    try { entries = fsImpl.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (visited >= maxVisited) break;
      if (!entry.isDirectory() || (entry.isSymbolicLink && entry.isSymbolicLink())) continue;
      const name = entry.name, low = name.toLowerCase();
      if (name.startsWith('.') || (depth === 0 && SKIP_SCAN_DIRS.has(low)) || ['temp', 'tmp', 'logs', 'node_modules'].includes(low)) continue;
      const sub = path.join(dir, name);
      if (!isDir(sub, fsImpl)) continue;
      visited += 1;
      // 检查 sub\bin\codeagentcli.exe 或 sub\codeagentcli.exe（要求若新布局则有 manifest 或位于版本子目录内）。
      for (const binDir of [path.join(sub, 'bin'), sub]) {
        if (!isDir(binDir, fsImpl)) continue;
        const hit = cliUsable(binDir, fsImpl, { newLayout: true });
        const fallbackHit = hit.ok ? hit : (!isDir(path.join(binDir, 'app'), fsImpl) ? cliUsable(binDir, fsImpl, { newLayout: false }) : hit);
        if (fallbackHit.ok) {
          const relSegs = path.relative(root, binDir).split(/[\\/]/);
          const ver = relSegs.find(seg => VERSION_DIR.test(seg)) || '';
          const home = path.basename(binDir).toLowerCase() === 'bin' ? path.dirname(binDir) : binDir;
          candidates.push({ file: fallbackHit.file, home, layout: 'versioned', version: ver, source: 'scan' });
          break;
        }
      }
      walk(sub, depth + 1, topChild || name);
    }
  };
  walk(root, 0, '');
  if (!candidates.length) return null;
  candidates.sort((a, b) => compareVersionsDesc(a.version || '0', b.version || '0'));
  return candidates[0];
}

// 命令行文件或它所在的目录 → 安装目录：去掉 codeagentcli.exe、bin，新布局再去掉 versions\<版本>（或顺着父目录找含 current.json / 官方入口壳的安装根）。
// 注册表登记的、Hub 传来的安装目录以这一层为准；签名运行库解压的 temp\codeagent 在这一层，新布局下也可能在 versions\<版本> 那一层（native-signer 两处都认，逐级校验到这一层）。
function installRootOf(fileOrDir, { fsImpl = fs } = {}) {
  let clean = String(fileOrDir || '').trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
  if (path.basename(clean).toLowerCase() === CLI_EXE) clean = path.dirname(clean);
  if (path.basename(clean).toLowerCase() === 'bin') clean = path.dirname(clean);
  if (path.basename(path.dirname(clean)).toLowerCase() === 'versions') return path.dirname(path.dirname(clean));
  // 若位于非 versions 命名的多版本子目录（如 releases\<v>），仅当祖先的 current.json 确实指向当前子目录时才归到该祖先。
  let cursor = clean;
  for (let i = 0; i < 3; i += 1) {
    const parent = path.dirname(cursor);
    if (!parent || parent === cursor) break;
    const cur = readJson(path.join(parent, 'current.json'), fsImpl);
    const rel = String(cur?.path || cur?.executable || cur?.bin || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (rel && !path.isAbsolute(rel)) {
      const target = path.resolve(parent, rel);
      const targetHome = /\.exe$/i.test(target) ? path.dirname(target) : target;
      if (targetHome.toLowerCase() === clean.toLowerCase() || path.dirname(targetHome).toLowerCase() === clean.toLowerCase()) return parent;
    }
    cursor = parent;
  }
  return clean;
}

module.exports = { CLI_EXE, LAUNCHER_EXE, VERSIONED_MISSING_TEXT, OFFICIAL_WRAPPERS, installRootOf, resolveCodeAgentCli, cliUsable,
  officialWrapper, isNewLayout, certInRoot, wrapperLaunchEnv, applyWrapperEnv, describeSkipped, codeagentCliFile, codeagentCliBin, hasCodeAgentCli, versionedCliMissing, compareVersionsDesc };
