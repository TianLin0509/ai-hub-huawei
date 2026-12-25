'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('R1-2b 会议页就地换引擎浮层：点击换引擎或会议设置在页内打开轻量浮层，不遮挡纪要，同时兼容保留完整设置跳转', () => {
  const pageSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(pageSrc, /function openInlineSettingsPop\(\)/, '支持页内设置轻量浮层');
  assert.match(pageSrc, /data-inline-settings="full"/, '浮层顶部保留一键跳转完整设置入口');
  const pickIdx = pageSrc.indexOf('function pickEngine()');
  assert.ok(pickIdx > 0);
  assert.match(pageSrc.slice(pickIdx, pickIdx + 420), /openInlineSettingsPop/);
  assert.match(pageSrc.slice(pickIdx, pickIdx + 420), /openMeetingSettings/);
});
