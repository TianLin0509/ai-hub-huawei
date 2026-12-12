'use strict';
// 「/」技能菜单顶部提示（2026-12-12，323 真机发现）：技能缺元数据、名字不能当命令、单个技能读不了、配置文件坏了，
// 以及整个技能目录读不了时的兜底报错，都只写技能名 / 文件名，不带完整路径（会带出用户名和目录结构）；中英文两套都这样。
// 诊断用的能力页仍保留路径。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanCodeAgentSkills, collectCapabilities, fsReason } = require('../core/capability-catalog');
const { catalogFor } = require('../core/composer-slash-catalog');

function temp(t) {
  // 模拟「用户目录」：临时目录下再套一层像用户名的目录，断言提示里不出现它
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-skill-warn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'Users', 'someone');
}
function install(root, name, body) {
  const dir = path.join(root, 'skills', name); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body);
}
const BIG = '---\nname: big\ndescription: x\n---\n' + 'x'.repeat(2 * 1024 * 1024 + 10);
function assertNoPath(text, home) {
  assert.ok(!/[\\/]/.test(text), `提示里不能有路径分隔符：${text}`);
  assert.ok(!text.includes(home) && !text.includes('someone') && !text.includes('SKILL.md'), `提示里不能有用户目录：${text}`);
  assert.ok(!text.includes(os.homedir()), `提示里不能有本机用户目录：${text}`);
}

test('CodeAgent 技能菜单：缺元数据、名字不能当命令、超 2 MB、读不了，提示都只写技能名，其余技能照常列出', t => {
  const home = temp(t), config = path.join(home, '.cac');
  install(config, 'no-frontmatter', '# not metadata');
  install(config, 'bad-name', '---\nname: has space\ndescription: x\n---\nbody');
  install(config, 'big', BIG);
  install(config, 'locked', '---\nname: locked\ndescription: x\n---\nbody');
  install(config, 'group/nested-broken', '# not metadata');
  install(config, 'ok', '---\nname: ok\ndescription: fine\n---\nbody');
  // 「locked」读文件时权限被拒（替身 fs，其余调用走真实 fs）
  const denied = file => Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
  const fsModule = { ...fs, readFileSync: (file, ...rest) => { if (file.includes('locked')) throw denied(file); return fs.readFileSync(file, ...rest); } };
  const result = scanCodeAgentSkills(config, { fsModule });
  assert.deepEqual(result.skills.map(s => s.name), ['ok']);
  assert.deepEqual([...result.warnings].sort(), [
    '技能「bad-name」：技能名称不能用于斜杠命令',
    '技能「big」：技能文件超过 2 MB，未读取',
    '技能「locked」：没有读取权限',
    '技能「nested-broken」：缺少技能元数据',
    '技能「no-frontmatter」：缺少技能元数据',
  ]);
  for (const w of result.warnings) assertNoPath(w, home);
});

test('其他 AI 的「/」清单：所有提示（技能、二级目录、超大文件、坏配置）都不带路径', t => {
  const home = temp(t), config = path.join(home, '.claude');
  install(config, 'no-frontmatter', '# not metadata');
  install(config, 'group/nested-broken', '# not metadata');
  install(config, 'big', BIG);
  fs.writeFileSync(path.join(config, 'settings.json'), '{not json');
  const catalog = catalogFor({ kind: 'claude', cwd: '', claudeConfigDir: config }, { homeDir: home });
  assert.ok(catalog.ok);
  for (const expected of ['技能「no-frontmatter」：缺少技能元数据', '技能「nested-broken」：缺少技能元数据', '技能「big」：超过 2 MB，未读取', 'settings.json：JSON 格式无效'])
    assert.ok(catalog.warnings.includes(expected), `缺少提示 ${expected}：${JSON.stringify(catalog.warnings)}`);
  assert.ok(catalog.warnings.length >= 4);
  for (const w of catalog.warnings) assertNoPath(w, home);
});

test('整个技能目录读不了：兜底报错按错误码换成人话，不透出 Node 报错里的路径', t => {
  const home = temp(t), config = path.join(home, '.cac');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'skills'), 'not a directory');
  let caught;
  try { scanCodeAgentSkills(config); } catch (error) { caught = error; }
  assert.ok(caught, '技能目录是文件时应报错');
  assert.ok(caught.message.includes(home), '前提：Node 原始报错带路径');
  assert.equal(fsReason(caught), '不是文件夹');
  // 没有对应错误码的，去掉报错里的路径
  for (const message of [`EXDEV: cross-device link not permitted, rename '${path.join(home, 'a')}' -> '${path.join(home, 'b')}'`,
    `something failed at ${path.join(home, '.cac', 'skills')}`, 'weird error at /home/someone/.cac/skills now']) {
    const reason = fsReason(Object.assign(new Error(message), { code: 'EXDEV' }));
    assertNoPath(reason, home);
    assert.ok(reason.length > 0);
  }
  // 「/」菜单的两个 IPC 兜底都经 fsReason，不再拼 error.message
  const handlers = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  assert.match(handlers, /'读取技能失败：' \+ require\('\.\.\/\.\.\/core\/capability-catalog'\)\.fsReason\(error\)/);
  assert.match(handlers, /'读取命令与技能失败：' \+ require\('\.\.\/\.\.\/core\/capability-catalog'\)\.fsReason\(error\)/);
  assert.doesNotMatch(handlers, /'读取(?:技能|命令与技能)失败：' \+ error\.message/);
});

test('能力页（诊断）仍保留完整路径，方便定位', t => {
  const home = temp(t), config = path.join(home, '.cac');
  install(config, 'no-frontmatter', '# not metadata');
  const catalog = collectCapabilities({ homeDir: home, dataDir: path.join(home, 'data'), codeagentConfigDir: config });
  assert.ok(catalog.warnings.some(w => w.includes(path.join('no-frontmatter', 'SKILL.md')) && /缺少技能元数据/.test(w)));
});

test('英文界面：菜单把多条提示按行拼接，每行都有英文、不带路径', t => {
  // 渲染层用换行拼接（逐行翻译的前提），改回「；」会让英文整段翻不出来
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'composer-codeagent-skills.js'), 'utf8');
  assert.match(renderer, /warnings = \(result\.warnings \|\| \[\]\)\.join\('\\n'\)/);
  assert.match(renderer, /\.fi-skill-note \{ white-space:pre-line; \}/);
  delete require.cache[require.resolve('../core/i18n')];
  const i18n = require('../core/i18n');
  t.after(() => i18n.setLanguage('zh-CN'));
  i18n.loadDictionaries(path.join(__dirname, '..', 'core', 'i18n', 'locales', 'en'));
  i18n.setLanguage('en');
  const lines = ['技能「no-frontmatter」：缺少技能元数据', '技能「bad-name」：技能名称不能用于斜杠命令', '技能「big」：技能文件超过 2 MB，未读取',
    '技能「locked」：没有读取权限', '读取技能失败：不是文件夹', '读取命令与技能失败：没有读取权限', 'settings.json：JSON 格式无效', '读取技能失败：未找到这个会话的 CodeAgent 配置目录'];
  const en = i18n.translate(lines.join('\n'));
  assert.equal(en.split('\n')[0], 'Skill "no-frontmatter": missing skill metadata (front matter)');
  assert.equal(en.split('\n')[1], 'Skill "bad-name": name can\'t be used as a slash command');
  assert.ok(!i18n.hasCjk(en), en);
});
