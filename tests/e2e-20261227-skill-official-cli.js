'use strict';
// 仅在内网测试机显式指定 --npm 时检查官方市场命令声明。只读包，不运行安装脚本、市场命令或业务技能。
// 不传入账号配置，不回传源码，临时目录在本次进程结束时回收。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { npmInstallArgs, withCompanyNoProxy } = require('../core/skill-plaza/agentcenter-cloud');
const { DEFAULT_DOMAIN } = require('../core/company-domain');

const state = { phase: 'preflight' };
const temp = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(temp, 'hub-market-reader-'));
async function run() {
  const npm = process.argv[2] === '--npm' && process.argv[3];
  assert(npm && path.isAbsolute(npm) && path.basename(npm).toLowerCase() === 'npm.cmd');
  const npmCli = path.join(path.dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  assert(fs.statSync(npmCli).isFile());
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:path|pathext|windir|systemroot|comspec|systemdrive|os|processor_architecture|programfiles|programfiles\(x86\)|number_of_processors)$/i.test(key)) env[key] = value;
  }
  const home = path.join(root, 'home'), prefix = path.join(root, 'packages');
  const isolated = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'),
    TMP: path.join(root, 'tmp'), TEMP: path.join(root, 'tmp'), npm_config_cache: path.join(root, 'cache'),
    npm_config_prefix: prefix, npm_config_userconfig: path.join(home, '.npmrc'), npm_config_globalconfig: path.join(home, 'npmrc-global') };
  for (const [key, dir] of Object.entries(isolated)) {
    assert(path.resolve(dir).startsWith(root + path.sep));
    if (!/config$/.test(key)) fs.mkdirSync(dir, { recursive: true });
  }
  Object.assign(env, isolated, { NODE_USE_SYSTEM_CA: '1' });
  state.phase = 'read-package';
  const args = npmInstallArgs(DEFAULT_DOMAIN).map(a => a === '-g' ? '--prefix=' + prefix : a)
    .concat(['--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--fetch-retries=1']);
  const res = spawnSync(process.execPath, [npmCli, ...args], {
    cwd: home, env: withCompanyNoProxy(env, { homeDir: home, domain: DEFAULT_DOMAIN }),
    windowsHide: true, timeout: 200000, encoding: 'utf8',
  });
  state.npmStatus = res.status;
  if (res.status !== 0) {
    state.network = (res.stderr || '').match(/\b(?:E[0-9A-Z_]{3,32}|CERT_[0-9A-Z_]{3,50})\b/)?.[0] || res.error?.code;
    throw Error('npm');
  }
  state.phase = 'read-declarations';
  const dir = path.join(prefix, 'node_modules', '@aimarket', 'agentcenter');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  state.version = /^\d[\w.+-]{0,32}$/.test(meta.version) ? meta.version : 'unknown';
  const list = [];
  const visit = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.isSymbolicLink()) continue;
      const file = path.join(d, e.name);
      if (e.isDirectory()) visit(file);
      else if (e.isFile() && /\.(?:[cm]?js|[cm]?ts|md)$/.test(e.name) && fs.statSync(file).size < 30000000) list.push(file);
    }
  };
  visit(dir);
  const flags = ['--path', '--client', '--global', '--force', 'skill add', 'cac', 'claudecode', 'SKILL.md'];
  const names = ['path', 'client', 'config', 'skill', 'target', 'install', 'dest', 'resolve', 'opts', 'global', 'custom', 'cwd', 'skills', 'cac', 'claudecode', 'join', 'directory', 'root', 'save'];
  const tally = Object.fromEntries(flags.map(key => [key, 0]));
  const examples = [], pathRules = [];
  // 只记录命令参数的含义和安装路径的形状。不要把 npm 包的源码、仓库地址或个人目录写进输出。
  const layout = { explicit: 0, customFirst: 0, resolves: 0, pathAndName: 0, clientSubdir: 0,
    skillSubdir: 0, entry: 0, forceShort: false, flags: [], mentions: [] };
  for (const file of list) {
    const s = fs.readFileSync(file, 'utf8');
    const low = s.toLowerCase();
    if (!low.includes('skill')) continue;
    for (const k of flags) if (low.includes(k.toLowerCase())) tally[k]++;
    for (const m of s.matchAll(/--path\b/ig)) {
      const context = s.slice(Math.max(0, m.index - 600), m.index + 600).toLowerCase();
      if (context.includes('skill') && examples.length < 8) examples.push({
        help: /\.md$/i.test(file), flags: flags.filter(k => context.includes(k.toLowerCase())),
        concepts: ['自定义','路径','指定','安装目录','项目','绝对','全局','优先','覆盖','相对','客户端','保存','不支持','仅支持'].filter(k => context.includes(k)),
      });
    }
    if (file.endsWith('.md')) continue;
    if (/skill\/add\b|skill\\add\b|skill[ _-]add\b|skill\.md|skills?\b/i.test(file + ' ' + s)) {
      const compact = s.replace(/\s+/g, ' ');
      for (const match of compact.matchAll(/--path\b/g)) {
        const piece = compact.slice(Math.max(0, match.index - 650), match.index + 650);
        if (!/skill/i.test(piece)) continue;
        layout.forceShort ||= /-f.{0,8}--force/.test(piece);
        const keys = ['--path', '--client', '--global', '--force', 'cac', 'claudecode', 'skill', '保存', '存放', '路径', '根目录', '安装目录', '优先', '禁用'];
        const names = keys.filter(k => piece.includes(k));
        if (layout.flags.length < 3) layout.flags.push(names);
      }
      const skill = /[\\/]skills?[\\/].*(?:add|install)|[\\/]skills?\.[cm]?js$/i.test(file);
      if (!skill && !/SKILL\.md|skill add/i.test(s)) continue;
      for (const match of compact.matchAll(/\b\w+\.(?:path|customPath|targetPath|destDir|installPath|skillPath)\b/gi)) {
        const ctx = compact.slice(Math.max(0, match.index - 65), match.index + 285);
        if (!/(?:join|resolve|skill|mkdir)/i.test(ctx)) continue;
        layout.explicit++;
        if (/if\s*\(.{0,24}\.path\)|\.path\s*\?/i.test(ctx)) layout.customFirst++;
        if (/\bresolve\(.{0,60}\.path\b/.test(ctx)) layout.resolves++;
        if (/\bjoin\(.{0,55}\.path\b.{0,58}(?:name|skillId|skillName|slug)/i.test(ctx)) layout.pathAndName++;
        if (/['"]\.(?:cac|claude)['"]/.test(ctx)) layout.clientSubdir++;
        if (/['"]skills['"]/.test(ctx)) layout.skillSubdir++;
        if (/\bSKILL\.md/i.test(ctx)) layout.entry++;
        const tokens = ['add', 'skill', 'location', 'path', 'global', 'resolve', 'client', 'mkdir', 'join', 'name', 'id', 'root', 'return', 'custom', 'skills'];
        const keys = tokens.filter(k => ctx.toLowerCase().includes(k));
        if (layout.mentions.length < 5) layout.mentions.push(keys);
      }
    }
    for (const m of s.matchAll(/(?:\w+\.)+(?:path|customPath|targetPath|installPath|destDir|targetDir)\b/g)) {
      const context = s.slice(Math.max(0, m.index - 180), m.index + 220).toLowerCase();
      if (!context.includes('skill') || !(context.includes('join') || context.includes('resolve'))) continue;
      const rule = names.filter(k => context.includes(k)).join(',');
      if (pathRules.length < 8 && !pathRules.includes(rule)) pathRules.push(rule);
    }
  }
  state.files = list.length;
  state.layout = layout;
  state.tally = tally; state.examples = examples.slice(0, 4); state.directoryRules = pathRules;
  assert(tally['--path'] && tally['--client'] && tally.cac);
  state.phase = 'inspected';
}
run().catch(err => { state.error = err.code || err.name; process.exitCode = 1; }).finally(() => {
  try {
    assert(path.dirname(root) === temp && path.basename(root).startsWith('hub-market-reader-') && fs.realpathSync(root) === root);
    fs.rmSync(root, { recursive: true, maxRetries: 3 });
    state.cleaned = !fs.existsSync(root);
  } catch { state.cleaned = false; process.exitCode = 1; }
  console.log(JSON.stringify(state));
});
