'use strict';
// 「功能使用的 Agent」每行的「方式」：说明和选项要和实际一致（2026-12-23，公开版会议写着用卡片会话、实际走终端；PPT 选「卡片」也没有效果）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.CLAUDE_HUB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-wording-cfg-')); // 不读本机的运行方式设置
test.after(() => fs.rmSync(process.env.CLAUDE_HUB_DATA_DIR, { recursive: true, force: true }));
const choice = require('../core/feature-agent-choice'), routes = require('../core/codeagent-assistant-route');
const rowOf = (dir, id) => choice.state(dir).features.find(f => f.id === id)?.mode;
const goesCard = id => !!choice.defaultCardOpts(id, 'codeagent', {}, '');

test('建会话会切到卡片的行才列「卡片」、才写卡片；其余不提', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-wording-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let seen = 0;
  for (const id of ['meeting', 'assistant', 'ppt', 'pptMake', 'avatar', 'text', 'forum']) {
    const mode = rowOf(dir, id); if (!mode) continue; seen += 1;
    assert.equal(mode.options.some(o => o.value === 'card'), goesCard(id), `${id} 的选项`);
    if (/卡片/.test(mode.autoTitle)) assert.ok(goesCard(id), `${id} 的说明写了卡片：${mode.autoTitle}`);
  }
  assert.ok(seen >= 6, `只核到 ${seen} 行`);
  assert.equal(goesCard('ppt'), false);
});
test('以前给 PPT 存过「卡片」：下拉里仍显示这一项，不空着', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-wording-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  routes.setFeatureMode(dir, 'ppt', 'card');
  const mode = rowOf(dir, 'ppt'); assert.equal(mode.current, 'card'); assert.ok(mode.options.some(o => o.value === 'card'));
});
