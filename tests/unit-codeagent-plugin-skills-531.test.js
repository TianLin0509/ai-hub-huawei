'use strict';
// #531：CodeAgent 插件里的技能要进输入框「/」菜单。以前 codeagent:skills 只扫配置目录 skills 和 cwd/.cac，漏了已启用插件的技能。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanCodeAgentSkills } = require('../core/capability-catalog');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ca-plugin-skill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function skill(root, name, description = '插件技能') {
  const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`);
  return dir;
}
function write(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); }

test('#531 已启用插件的技能按「插件名:技能名」列出；未启用、没装、记录坏的插件跳过且不报错', t => {
  const dir = temp(t), config = path.join(dir, 'acct', '.cac');
  skill(path.join(config, 'skills'), 'own-skill');
  const review = path.join(config, 'plugins', 'cache', 'market', 'code-review', '1.0.0');
  skill(path.join(review, 'skills'), 'review-pr', '审查 PR');
  write(path.join(review, '.claude-plugin', 'plugin.json'), { name: 'code-review', skills: ['./extra-skills'] });
  skill(path.join(review, 'extra-skills'), 'lint-fix');
  const off = path.join(dir, 'off-plugin'); skill(path.join(off, 'skills'), 'hidden');
  write(path.join(config, 'settings.json'), { enabledPlugins: { 'code-review@market': true, 'off@market': false, 'gone@market': true, 'broken@market': true } });
  write(path.join(config, 'plugins', 'installed_plugins.json'), { version: 2, plugins: {
    'code-review@market': [{ scope: 'user', installPath: review, version: '1.0.0' }],
    'off@market': [{ scope: 'user', installPath: off }],
    'gone@market': [{ scope: 'user', installPath: path.join(dir, 'not-there') }],
    'broken@market': [null] } });
  const result = scanCodeAgentSkills(config);
  assert.deepEqual(result.skills.map(s => s.name), ['code-review:lint-fix', 'code-review:review-pr', 'own-skill']);
  const pr = result.skills.find(s => s.name === 'code-review:review-pr');
  assert.equal(pr.description, '审查 PR');
  assert.equal(pr.directory, path.join(review, 'skills', 'review-pr'));
  assert.equal(pr.plugin, 'code-review');
});

test('#531 插件记录读不到（JSON 坏了）时技能清单照常返回，只多一条提示', t => {
  const dir = temp(t), config = path.join(dir, '.cac');
  skill(path.join(config, 'skills'), 'own-skill');
  write(path.join(config, 'settings.json'), '{ not json');
  const result = scanCodeAgentSkills(config);
  assert.deepEqual(result.skills.map(s => s.name), ['own-skill']);
  assert.match(result.warnings.join('\n'), /插件/);
});

test('#531 没有插件配置时行为不变', t => {
  const dir = temp(t), config = path.join(dir, '.cac');
  skill(path.join(config, 'skills'), 'own-skill');
  assert.deepEqual(scanCodeAgentSkills(config), { skills: scanCodeAgentSkills(config).skills, warnings: [] });
  assert.deepEqual(scanCodeAgentSkills(config).skills.map(s => s.name), ['own-skill']);
});

test('#531 复审遗留：一个插件的 SKILL.md 读不了（超过 2 MB）不影响后面插件的技能', t => {
  const dir = temp(t), config = path.join(dir, '.cac');
  skill(path.join(config, 'skills'), 'own-skill');
  const bad = path.join(dir, 'bad-plugin'), good = path.join(dir, 'good-plugin');
  const big = skill(path.join(bad, 'skills'), 'huge');
  fs.writeFileSync(path.join(big, 'SKILL.md'), '---\nname: huge\ndescription: x\n---\n' + 'x'.repeat(2 * 1024 * 1024 + 10));
  skill(path.join(good, 'skills'), 'fine', '好插件');
  write(path.join(config, 'settings.json'), { enabledPlugins: { 'bad@market': true, 'good@market': true } });
  write(path.join(config, 'plugins', 'installed_plugins.json'), { version: 2, plugins: {
    'bad@market': [{ scope: 'user', installPath: bad }], 'good@market': [{ scope: 'user', installPath: good }] } });
  const result = scanCodeAgentSkills(config);
  assert.ok(result.skills.some(s => s.name === 'good:fine'), '后面的健康插件照常列出：' + result.skills.map(s => s.name).join(','));
  assert.ok(result.skills.some(s => s.name === 'own-skill'));
  assert.match(result.warnings.join('\n'), /bad/);
});
