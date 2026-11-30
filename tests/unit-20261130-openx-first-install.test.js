'use strict';
// 2026-11-30：从免登录下载页「直链」（带 src=hub-direct 标记）下载安装的这一版，首次启动补记一次；计数链接、Hub 自己下的不重复记。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkFirstInstall, hostUrlOf } = require('../main/openx-first-install');

const T = Date.parse('2026-11-30T10:00:00Z');
// 附件站点从配置取（源码里不写死内源域名）。
const FILE = `https://file.${new URL(require('../core/app-update/openx-config').fileSite).hostname}/openx-file/file/2026/11/30/`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-first-'));
const pages = { records: [{ id: 12912, version: 'v5.6.163 完整安装包' }, { id: 12913, version: 'v5.6.164' }],
  details: new Map([['12912', [{ id: 34975, originalFileName: 'AIHubHuawei-Setup-5.6.163.exe', url: FILE + 'a.exe' }, { id: 34976, originalFileName: 'AIHubHuawei-5.6.163-win-x64.zip', url: FILE + 'b.zip' }]],
    ['12913', [{ id: 35000, originalFileName: 'AIHubHuawei-5.6.164-manual-update.hubup', url: FILE + 'c.hubup' }]]]) };
const openxSource = { loadPages: async () => pages, projectName: () => 'demo-project' };

// 假的文件系统：「下载」文件夹里的文件和它们的来源标记。
function fakeFs(files) {
  return {
    readdirSync: () => Object.keys(files),
    statSync: f => ({ isFile: () => true, mtimeMs: files[path.basename(f)].mtime || T - 3600e3 }),
    readFileSync: f => { const name = path.basename(f).replace(/:Zone\.Identifier$/, ''); const z = files[name] && files[name].zone; if (!z) throw new Error('ENOENT'); return z; },
    mkdirSync: fs.mkdirSync, writeFileSync: fs.writeFileSync,
  };
}
const zone = host => `[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=${require('../core/app-update/openx-config').fileSite}\r\nHostUrl=${host}\r\n`;
function recorderStub(status = null) {
  const calls = [];
  return { calls, isEnabled: () => true, statusFor: () => status, record: async t => { calls.push(t); return { status: 'recorded' }; } };
}

test('来源标记：读出 Zone.Identifier 里的 HostUrl', () => {
  assert.equal(hostUrlOf(zone(FILE + 'a.exe?src=hub-direct')), FILE + 'a.exe?src=hub-direct');
  assert.equal(hostUrlOf('[ZoneTransfer]\nZoneId=3\n'), '');
});

test('从直链下载的当前版本安装包：补记一次，附件编号对上；同一版本不再重复查', async () => {
  const rec = recorderStub(), dataDir = tmp();
  const fsImpl = fakeFs({ 'ef0a483c.exe': { zone: zone(FILE + 'a.exe?src=hub-direct') } });
  const r = await checkFirstInstall({ version: '5.6.163', recorder: rec, openxSource, dataDir, dirs: ['D:/dl'], now: () => T, fsImpl, logger: {} });
  assert.equal(r.status, 'recorded');
  assert.equal(rec.calls.length, 1);
  assert.deepEqual({ v: rec.calls[0].version, r: rec.calls[0].releaseId, p: rec.calls[0].packageId, k: rec.calls[0].kind }, { v: '5.6.163', r: 12912, p: 34975, k: 'manual-installer' });
  const again = await checkFirstInstall({ version: '5.6.163', recorder: rec, openxSource, dataDir, dirs: ['D:/dl'], now: () => T, fsImpl, logger: {} });
  assert.equal(again.reason, '这一版已经查过'); assert.equal(rec.calls.length, 1);
});

test('不补记：计数链接下载的（来源没有标记）、别的版本的、太久以前的、这一版已经计过的', async () => {
  const cases = [
    { files: { 'a.exe': { zone: zone(FILE + 'a.exe') } }, why: '计数链接跳到直链时不带标记' },
    { files: { 'old.exe': { zone: zone(FILE + 'zzz.exe?src=hub-direct') } }, why: '不是这一版的安装包' },
    { files: { 'a.exe': { zone: zone(FILE + 'a.exe?src=hub-direct'), mtime: T - 40 * 24 * 3600e3 } }, why: '超过 30 天' },
    { files: { 'a.exe': {} }, why: '没有来源标记（例如同事拷来的）' },
  ];
  for (const c of cases) {
    const rec = recorderStub();
    const r = await checkFirstInstall({ version: '5.6.163', recorder: rec, openxSource, dataDir: tmp(), dirs: ['D:/dl'], now: () => T, fsImpl: fakeFs(c.files), logger: {} });
    assert.equal(rec.calls.length, 0, c.why); assert.equal(r.status, 'skipped', c.why);
  }
  const counted = recorderStub({ status: 'recorded' });
  const r = await checkFirstInstall({ version: '5.6.163', recorder: counted, openxSource, dataDir: tmp(), dirs: ['D:/dl'], now: () => T,
    fsImpl: fakeFs({ 'a.exe': { zone: zone(FILE + 'a.exe?src=hub-direct') } }), logger: {} });
  assert.equal(r.reason, '这一版已经计过'); assert.equal(counted.calls.length, 0);
  const off = { ...recorderStub(), isEnabled: () => false };
  assert.equal((await checkFirstInstall({ version: '5.6.163', recorder: off, openxSource, dataDir: tmp(), now: () => T, logger: {} })).reason, '下载记录已关闭');
});

test('免安装版 zip 从直链下载同样补记', async () => {
  const rec = recorderStub();
  const r = await checkFirstInstall({ version: '5.6.163', recorder: rec, openxSource, dataDir: tmp(), dirs: ['D:/dl'], now: () => T,
    fsImpl: fakeFs({ 'b.zip': { zone: zone(FILE + 'b.zip?src=hub-direct') } }), logger: {} });
  assert.equal(r.status, 'recorded'); assert.equal(rec.calls[0].packageId, 34976);
});

test('真实 NTFS：读得到文件旁的 Zone.Identifier 来源标记', { skip: process.platform !== 'win32' }, async () => {
  const dir = tmp(), f = path.join(dir, 'x.exe');
  fs.writeFileSync(f, 'x');
  try { fs.writeFileSync(f + ':Zone.Identifier', zone(FILE + 'a.exe?src=hub-direct')); } catch { return; }
  const rec = recorderStub();
  const r = await checkFirstInstall({ version: '5.6.163', recorder: rec, openxSource, dataDir: tmp(), dirs: [dir], now: () => Date.now(), logger: {} });
  assert.equal(r.status, 'recorded');
});
