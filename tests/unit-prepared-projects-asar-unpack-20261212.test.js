'use strict';
// 群聊开发「立项」提示词让 AI 用系统 Node 执行 scripts/prepared-projects.js 登记项目（core/dev-file-workflow.js）。
// 装好的包里脚本和它引到的 core 模块都在 app.asar 里，系统 Node 读不了：12-12 黄区 323 包（75cbfe2d5）实测 MODULE_NOT_FOUND。
// 修法同 0dfe50be6：脚本及其整条依赖链列进 asarUnpack，提示词里的路径换到 app.asar.unpacked。
// 这里按 package.json 的 asarUnpack 真实搭一份「解压出来的目录」，用系统 Node（本进程的 node）真跑脚本。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const unpackList = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.asarUnpack;

test('立项提示词：模拟装好的包（core 在 app.asar 里）→ 登记脚本指向 app.asar.unpacked；源码树原样', () => {
  const { preparedProjectsScript, PROJECT_PREP_PROMPT } = require('../core/dev-file-workflow');
  const asarCore = path.join('C:', 'Hub', 'resources', 'app.asar', 'core');
  assert.equal(preparedProjectsScript(asarCore), path.join('C:', 'Hub', 'resources', 'app.asar.unpacked', 'scripts', 'prepared-projects.js'));
  assert.equal(preparedProjectsScript(), path.join(ROOT, 'scripts', 'prepared-projects.js'));
  assert.ok(PROJECT_PREP_PROMPT.includes(`node "${preparedProjectsScript()}" register`));
});

test('登记脚本只靠 asarUnpack 里的文件就能用系统 Node 跑起来（整条依赖链都解压了）', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-unpacked-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const unpacked = path.join(tmp, 'app.asar.unpacked');
  // 只拷 asarUnpack 里逐个列出的文件（通配目录与本脚本无关，不拷）
  for (const rel of unpackList.filter(p => !p.includes('*'))) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(path.dirname(path.join(unpacked, rel)), { recursive: true });
    fs.copyFileSync(src, path.join(unpacked, rel));
  }
  const dataDir = path.join(tmp, 'hub-data');
  fs.mkdirSync(dataDir);
  // 一个 project-prep 整理过的项目（有 .git 和 .agents/project.json）：按提示词真走 register，再 list 读回来。
  const project = path.join(tmp, 'demo-project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(path.join(project, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(project, '.agents', 'project.json'), JSON.stringify({ name: 'demo-project', trunk: 'main' }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [path.join(unpacked, 'scripts', 'prepared-projects.js'), ...args, '--data-dir', dataDir],
      { encoding: 'utf8', windowsHide: true, timeout: 30000, env: { ...process.env, CLAUDE_HUB_DATA_DIR: dataDir, NODE_PATH: '' } });
    assert.equal(r.status, 0, `系统 Node 跑解压出来的登记脚本（${args[0]}）失败：` + String(r.stderr || r.error).slice(0, 400));
    return JSON.parse(r.stdout);
  };
  run('inventory', tmp);
  run('register', project);
  const listed = JSON.stringify(run('list'));
  assert.ok(listed.includes('demo-project'), 'list 应读回刚登记的项目：' + listed.slice(0, 300));
});

// 静态核对依赖闭包（参照 unit-qwen-hook-asar-unpack 的 provider-cli-tap 检查）：从登记脚本起沿相对 require 走一遍，
// 每个包内模块都要逐个列在 asarUnpack 里，且只引 Node 内置模块——以后加了依赖忘了解压，这里先报。
test('登记脚本的整条依赖链都逐个列在 asarUnpack 里，且不引第三方包', () => {
  const builtin = new Set(require('node:module').builtinModules);
  const seen = new Set(), problems = [];
  const walk = rel => {
    if (seen.has(rel)) return; seen.add(rel);
    if (!unpackList.includes(rel)) problems.push(`${rel} 不在 asarUnpack`);
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = m[1];
      if (!spec.startsWith('.')) { if (!builtin.has(spec.replace(/^node:/, ''))) problems.push(`${rel} 引了第三方包 ${spec}`); continue; }
      let target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (!/\.(c|m)?js(on)?$/.test(target)) target += '.js';
      walk(target);
    }
  };
  walk('scripts/prepared-projects.js');
  assert.ok(seen.size >= 8, '依赖链应至少 8 个文件：' + [...seen].join(', '));
  assert.deepEqual(problems, []);
});
