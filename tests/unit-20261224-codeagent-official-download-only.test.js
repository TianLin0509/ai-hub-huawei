'use strict';
// 2026-12-24：版本过旧提醒只留官方下载页。原来的「黄区专用」云盘直链里是 10-28 的旧安装包，比官方页还旧，用户点了会装回旧版。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('下载入口只有官方下载页：配置、检查结果、弹窗和安装放行名单里都没有云盘直链', async () => {
  const cfg = JSON.parse(read('core/codeagent-upgrade.json'));
  assert.deepEqual(Object.keys(cfg).filter(key => key !== '$comment'), ['downloadPage']);
  const info = await require('../core/codeagent-version-check').check({ installed: true, probe: async () => '1.2605.05.01' });
  assert.equal(info.outdated, true);
  assert.equal(info.downloadPage, cfg.downloadPage);
  assert.equal('yellowZoneDownload' in info, false);
  for (const file of ['core/codeagent-upgrade.json', 'renderer/codeagent-version-notice.js', 'main/ipc/codeagent-install-handlers.js']) {
    assert.doesNotMatch(read(file), /clouddrive|yellowZone|下载最新版（黄区专用）/, file);
  }
});
