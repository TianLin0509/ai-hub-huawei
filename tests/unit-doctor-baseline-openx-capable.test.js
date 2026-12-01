'use strict';
// 2026-11-29（黄区实测）：Hub 在内源生效时只按随程序带的 PPT Doctor 清单快照装「完整基线」，不补增量，
// 之后的更新交给 PPT Doctor 自己。基线若早于 2.1.10，PPT Doctor 只认 GitHub 更新源（内源源是 2.1.10 加的），
// 公司里连不上 GitHub，全新用户就永远停在基线上（实测 151 装出 2.0.7，检查更新报「GitHub 代理连接失败」）。
// 所以快照里的完整基线必须是能从内源自更新的版本。
const test = require('node:test');
const assert = require('node:assert');
const { compareVersions } = require('../core/app-update/manifest');
const { bundledDoctorManifest, fullArchive } = require('../core/company-assistant/ppt-doctor-install');

const FIRST_OPENX_CAPABLE = '2.1.10';

test('自带的 PPT Doctor 快照：完整基线能从公司内源自己更新（≥ 2.1.10）', () => {
  const manifest = bundledDoctorManifest();
  assert.ok(manifest, '快照应能读出');
  const meta = fullArchive(manifest, 'https://mirror.example.invalid/pptutor/manifest.json');
  assert.ok(compareVersions(meta.version, FIRST_OPENX_CAPABLE) >= 0,
    `完整基线 v${meta.version} 早于 ${FIRST_OPENX_CAPABLE}，装上后在公司里升不上去`);
  assert.ok(compareVersions(meta.version, manifest.version) <= 0, '基线不能高于清单版本');
  assert.match(meta.sha256, /^[a-f0-9]{64}$/);
});
