'use strict';
// 2026-12-01：PPT Doctor 及其组件自 11-25 起只发内源，镜像清单停在 PPT Doctor 2.1.19 / 完整基线 2.0.7、素材包 1.1.0。
// 发版机配了镜像地址，member-release.js 每次发版按镜像刷新随程序带的快照——会把已推进到内源真实版本的快照改回旧版。
// 锁住：镜像比现有快照旧时保留现有快照并给警告；镜像更新时照常刷新。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const refresh = require('../scripts/refresh-bundled-manifests');

const ROOT = path.resolve(__dirname, '..');
const read = file => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\uFEFF/, ''));
const HEX = c => c.repeat(64);
const bump = v => v.split('.').map((n, i) => (i === 2 ? Number(n) + 1 : n)).join('.');
const drop = v => { const p = v.split('.').map(Number); p[1] = Math.max(0, p[1] - 1); return p.join('.'); };

function doctorMirror(version, fullVersion) {
  return { version, notes: `PPT Doctor v${version} full`, edition: 'full', entry: 'PPT-Doctor.exe',
    files: { 'PPT-Doctor.exe': { hash: HEX('a'), size: 1 } },
    full: { version: fullVersion, path: `PPT-Doctor-v${fullVersion}.zip`, sha256: HEX('b') } };
}
function materialsMirror(version) {
  return { version, kind: 'materials', items: 1, files: { 'team-materials.pptx': { hash: HEX('c'), size: 1 } },
    archive: { name: 'component.zip', hash: HEX('d'), size: 1 } };
}

async function withMirror(map, fn) {
  const saved = { fetch: global.fetch, env: process.env.AI_HUB_RELEASE_MIRRORS };
  process.env.AI_HUB_RELEASE_MIRRORS = JSON.stringify(['https://mirror.example.invalid/']);
  global.fetch = async url => {
    const rel = String(url).replace('https://mirror.example.invalid/', '');
    if (!(rel in map)) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(map[rel]), { status: 200 });
  };
  try { return await fn(); } finally {
    global.fetch = saved.fetch;
    if (saved.env === undefined) delete process.env.AI_HUB_RELEASE_MIRRORS; else process.env.AI_HUB_RELEASE_MIRRORS = saved.env;
  }
}

test('镜像上的 PPT Doctor 清单、素材包清单比程序快照旧：不回退，给警告', async () => {
  const doc = read(refresh.DOCTOR_FILE), mat = read(refresh.MATERIALS_FILE);
  const { changed, warnings } = await withMirror({
    'pptutor/manifest.json': doctorMirror(doc.version, drop(doc.full.version)),
    'pptutor/materials/component.json': materialsMirror(drop(mat.version)),
  }, () => refresh.fetchBundledManifests(ROOT));
  const files = changed.map(c => c.file);
  assert.ok(!files.includes(refresh.DOCTOR_FILE), 'PPT Doctor 快照不应被旧镜像改回');
  assert.ok(!files.includes(refresh.MATERIALS_FILE), '素材包快照不应被旧镜像改回');
  assert.ok(warnings.some(w => /PPT Doctor 清单.*不回退/.test(w)), warnings.join('\n'));
  assert.ok(warnings.some(w => /团队素材包清单.*不回退/.test(w)), warnings.join('\n'));
});

test('镜像上的清单更新：照常刷新快照', async () => {
  const doc = read(refresh.DOCTOR_FILE), mat = read(refresh.MATERIALS_FILE);
  const next = bump(doc.full.version);
  const { changed } = await withMirror({
    'pptutor/manifest.json': doctorMirror(next, next),
    'pptutor/materials/component.json': materialsMirror(bump(mat.version)),
  }, () => refresh.fetchBundledManifests(ROOT));
  const byFile = Object.fromEntries(changed.map(c => [c.file, JSON.parse(c.content)]));
  assert.strictEqual(byFile[refresh.DOCTOR_FILE] && byFile[refresh.DOCTOR_FILE].full.version, next);
  assert.ok(!('files' in byFile[refresh.DOCTOR_FILE]), '快照不带逐文件列表');
  assert.strictEqual(byFile[refresh.MATERIALS_FILE] && byFile[refresh.MATERIALS_FILE].version, bump(mat.version));
});

test('随程序带的团队素材包快照：1.2.0 起（与内源 ppt-materials-1.2.0 一致）且能通过 Hub 校验', () => {
  const { bundledTeamManifest } = require('../core/company-assistant/ppt-materials');
  const { compareVersions } = require('../core/app-update/manifest');
  const m = bundledTeamManifest();
  assert.ok(m, '快照应能读出并通过 validTeamManifest');
  assert.ok(compareVersions(m.version, '1.2.0') >= 0, `素材包快照 v${m.version} 早于内源已发的 1.2.0`);
  assert.ok(Number.isSafeInteger(m.archive.size) && m.archive.size > 0);
});
