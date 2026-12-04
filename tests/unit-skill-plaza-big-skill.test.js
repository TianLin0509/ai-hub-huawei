'use strict';
// Issue #133 大技能导入：node_modules、.venv、.git 等可重建目录跳过不算数（结果里说一句）；
// 上限放宽到 5000 个文件 / 200 MB；超限提示写清实际多少个文件、多大，以及下一步怎么做。夹具全部自造。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const source = require('../core/skill-plaza/weclaw-source');
const { SkillPlazaService } = require('../core/skill-plaza/service');

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-plaza-big-'));
  const home = path.join(base, 'home'), data = path.join(base, 'data');
  for (const d of ['.claude', '.agents', '.cac']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const root = path.join(source.weclawRoots(home)[0], 'slide-factory');
  const write = (rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  write('SKILL.md', '---\nname: slide-factory\ndescription: 做幻灯片\n---\n正文\n');
  const service = () => new SkillPlazaService({ dataDir: data, homeDir: home, findInstall: () => 'C:/fake/WeClaw Desktop.exe', locateInstall: async () => ({ file: '' }), log: () => {} });
  return { base, home, root, write, service, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('上限是 5000 个文件 / 200 MB', () => {
  assert.equal(source.LIMIT_FILES, 5000);
  assert.equal(source.LIMIT_BYTES, 200 * 1024 * 1024);
  for (const d of ['node_modules', '.git', '__pycache__', '.venv', 'venv']) assert.ok(source.SKIP_DIRS.has(d), d);
});

test('带 node_modules、.venv、.git 的技能：跳过这些目录照常导入，并说明跳过了什么', async () => {
  const s = sandbox();
  try {
    s.write('scripts/build.js', 'console.log(1)');
    s.write('templates/a.pptx', 'x');
    // 3000 个依赖文件：放宽前会超 2000，跳过后不算数
    for (let i = 0; i < 3000; i++) s.write(`node_modules/pkg${i % 30}/f${i}.js`, '');
    s.write('.venv/pyvenv.cfg', 'home = X:/python');
    s.write('.venv/Lib/site.py', 'x');
    s.write('.git/HEAD', 'ref');
    s.write('tools/__pycache__/a.pyc', 'x');
    const svc = s.service();
    const p = await svc.preview({ id: 'weclaw:slide-factory' });
    assert.equal(p.tooLarge, false);
    assert.ok(p.fileCount < 10, `只数技能本身的文件：${p.fileCount}`);
    const note = p.migrationNotes.find(n => /可重建目录/.test(n));
    assert.ok(note, '迁移说明里写明跳过了可重建目录');
    assert.match(note, /4 个/);
    assert.match(note, /node_modules/);
    const r = await svc.import({ id: 'weclaw:slide-factory', targets: ['claude'] });
    assert.equal(r.installed.length, 1);
    const dest = path.join(s.home, '.claude', 'skills', 'weclaw-slide-factory');
    assert.ok(fs.existsSync(path.join(dest, 'scripts', 'build.js')));
    assert.ok(fs.existsSync(path.join(dest, 'templates', 'a.pptx')));
    for (const d of ['node_modules', '.venv', '.git', 'tools/__pycache__']) assert.ok(!fs.existsSync(path.join(dest, d)), `${d} 不复制`);
    const origin = JSON.parse(fs.readFileSync(path.join(dest, '_origin.json'), 'utf8'));
    assert.ok(origin.conversion_notes.some(n => /可重建目录/.test(n)), '来源记录里也留一句');
  } finally { s.cleanup(); }
});

test('名叫 venv 但不是虚拟环境（没有 pyvenv.cfg）的目录照常复制', async () => {
  const s = sandbox();
  try {
    s.write('venv/samples.csv', 'a,b');
    s.write('.venv/notes.md', '数据');
    s.write('tools/venv/pyvenv.cfg', 'home = X:/python');
    s.write('tools/venv/Lib/site.py', 'x');
    const svc = s.service();
    const p = await svc.preview({ id: 'weclaw:slide-factory' });
    const note = p.migrationNotes.find(n => /可重建目录/.test(n)) || '';
    assert.match(note, /1 个/);
    assert.match(note, /tools\/venv/);
    await svc.import({ id: 'weclaw:slide-factory', targets: ['claude'] });
    const dest = path.join(s.home, '.claude', 'skills', 'weclaw-slide-factory');
    assert.ok(fs.existsSync(path.join(dest, 'venv', 'samples.csv')), '名叫 venv 的数据目录不漏');
    assert.ok(fs.existsSync(path.join(dest, '.venv', 'notes.md')));
    assert.ok(!fs.existsSync(path.join(dest, 'tools', 'venv')), '真虚拟环境照样跳过');
  } finally { s.cleanup(); }
});

test('真超限：提示写清实际多少个文件、多大、上限和下一步', async () => {
  const s = sandbox();
  try {
    for (let i = 0; i < source.LIMIT_FILES + 200; i++) s.write(`data/f${i}.bin`, 'ab');
    const svc = s.service();
    const p = await svc.preview({ id: 'weclaw:slide-factory' });
    assert.equal(p.tooLarge, true);
    assert.equal(p.fileCount, source.LIMIT_FILES + 200 + 2, '数到实际总数（源文件 + SKILL.md 改写 + 来源记录）');
    const err = await svc.import({ id: 'weclaw:slide-factory', targets: ['claude'] }).then(() => null, e => e);
    assert.ok(err);
    assert.match(err.message, new RegExp(`技能有 ${source.LIMIT_FILES + 202} 个文件、`));
    assert.match(err.message, /超过上限 5000 个文件或 200 MB/);
    assert.match(err.message, /删掉数据、样例、输出/);
    assert.ok(!fs.existsSync(path.join(s.home, '.claude', 'skills', 'weclaw-slide-factory')), '超限不落盘');
  } finally { s.cleanup(); }
});
