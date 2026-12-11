'use strict';
// 322 候选包黄区实测（2026-12-12）：群聊里的千问走 QwenCliSession，千问用系统上单独的 Node 执行 Hub 钩子；
// 钩子路径按 __dirname 拼，装好的包里落在 app.asar 里面，系统 Node 读不了 → 等不到 SessionStart，60 秒「千问 CLI 启动未确认」。
// 这里用真实的 QwenCliSession 构造（真实写 settings.json）、真实 package.json 核对。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const unpack = pkg.build.asarUnpack;
const unpacked = rel => unpack.some(p => p === rel || (p.endsWith('/**') && rel.startsWith(p.slice(0, -2))));

test('千问钩子：模拟装好的包（core 在 app.asar 里）→ 钩子脚本指向 app.asar.unpacked', () => {
  const { hookScriptPath } = require('../core/qwen-cli-session');
  const asarCore = path.join('C:', 'Hub', 'resources', 'app.asar', 'core');
  assert.equal(hookScriptPath(asarCore), path.join('C:', 'Hub', 'resources', 'app.asar.unpacked', 'scripts', 'provider-cli-hook.js'));
  // 开发目录没有 app.asar：原样指向源码树里的真实文件
  assert.equal(hookScriptPath(), path.join(ROOT, 'scripts', 'provider-cli-hook.js'));
  assert.ok(fs.existsSync(hookScriptPath()));
});

test('千问钩子：真实 QwenCliSession 写进千问 settings.json 的钩子命令用的就是这个路径', t => {
  const { QwenCliSession, hookScriptPath } = require('../core/qwen-cli-session');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-hook-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.qwen'), { recursive: true });
  fs.writeFileSync(path.join(home, '.qwen', 'settings.json'), '{}');
  new QwenCliSession({ id: 'q1', kind: 'qwen', home, cwd: home, launch: { command: 'C:\\node\\node.exe', args: ['qwen.js'], env: {} }, mcpServers: [] });
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.qwen', 'settings.json'), 'utf8'));
  const command = settings.hooks.SessionStart[0].hooks[0].command;
  assert.equal(command, '& "C:\\node\\node.exe" "' + hookScriptPath() + '"');
});

test('千问钩子脚本在 asarUnpack 里，且只依赖 Node 内置模块（单独解压出来就能跑）', () => {
  assert.ok(unpacked('scripts/provider-cli-hook.js'), 'package.json build.asarUnpack 缺 scripts/provider-cli-hook.js');
  const requires = [...fs.readFileSync(path.join(ROOT, 'scripts', 'provider-cli-hook.js'), 'utf8').matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]);
  assert.deepEqual(requires.filter(r => !r.startsWith('node:')), []);
});

// 防再漏：core 里交给外部 CLI（系统 Node）执行的 scripts/ 脚本（各 *-cli-session.js 里引用的），都要在 asarUnpack 里，
// 且路径要经 dshRuntimeFile / hookScriptPath 换到 app.asar.unpacked，不能直接 path.join(__dirname, '../scripts/…')。
// 已知待修（已报发版负责人，12-12）：martty-cli-session 的 provider-cli-tap.js 同类问题，但它还 require ../core/provider-cli-protocol，
// 不是加一行能修好的，单独处理；修好后从这里删掉。
const KNOWN_PENDING = new Set(['core/martty-cli-session.js:scripts/provider-cli-tap.js']);
test('防再漏：*-cli-session.js 里交给系统 Node 的 scripts/ 脚本都已解压、路径已换', () => {
  const problems = [];
  for (const name of fs.readdirSync(path.join(ROOT, 'core')).filter(n => /-cli-session\.js$/.test(n))) {
    const src = fs.readFileSync(path.join(ROOT, 'core', name), 'utf8');
    for (const m of src.matchAll(/['"`](?:\.\.\/)+scripts\/([\w.-]+\.(?:c|m)?js)['"`]/g)) {
      const rel = 'scripts/' + m[1];
      if (KNOWN_PENDING.has(`core/${name}:${rel}`)) continue;
      if (!unpacked(rel)) problems.push(`${name}: ${rel} 不在 asarUnpack`);
      const line = src.slice(src.lastIndexOf('\n', m.index) + 1, src.indexOf('\n', m.index));
      if (/path\.join\(\s*__dirname/.test(line)) problems.push(`${name}: ${rel} 直接用 __dirname 拼路径（打包后在 app.asar 里）`);
    }
  }
  assert.deepEqual(problems, []);
});
