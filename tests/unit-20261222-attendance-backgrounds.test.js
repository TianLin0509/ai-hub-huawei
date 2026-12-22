'use strict';
// 考勤日历背景（core/attendance-backgrounds.js）：默认图随包、按张下载、失败和取消不留半张图。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const B = require('../core/attendance-backgrounds');
const { createBackgroundPicker } = require('../renderer/attendance-background-picker');
const ASSETS = path.join(__dirname, '..', 'renderer', 'assets', 'attendance-backgrounds');
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
// 小图测试用的目录：和真目录同样的条目，只把图片大小换成夹具的。
const catalog = { ...B.CATALOG, items: B.CATALOG.items.map(x => (x.bundled ? x : { ...x, imageBytes: webp.length })) };
const packOf = (id, image = webp) => JSON.stringify({ schema: 1, id, version: '1.0.0', image: 'data:image/webp;base64,' + image.toString('base64') });
const withDir = async fn => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-att-bg-')); try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); } };
const left = dir => { const r = path.join(dir, 'attendance-backgrounds'); return fs.existsSync(r) ? fs.readdirSync(r, { recursive: true, withFileTypes: true }).filter(x => x.isFile()).map(x => x.name) : []; };

test('目录：默认图随包且不超过 500 KB，20 张都有缩略图，每个包有大小和 SHA-256', () => {
  assert.equal(B.CATALOG.items.length, 20);
  assert.equal(B.CATALOG.items[0].id, B.DEFAULT_ID);
  assert.ok(fs.statSync(path.join(ASSETS, B.DEFAULT_ID + '.webp')).size <= 500 * 1024);
  for (const x of B.CATALOG.items) {
    assert.ok(fs.existsSync(path.join(ASSETS, 'thumbs', x.id + '.webp')), x.id);
    if (!x.bundled) { assert.match(x.sha256, /^[a-f0-9]{64}$/); assert.equal(x.file, `attendance-bg-${x.id}-${B.CATALOG.version}.json`); assert.ok(x.bytes > 0); }
  }
});

test('下载成功：落盘可用、清掉中转文件，第二次不再下载', () => withDir(async dir => {
  let n = 0, asked;
  const s = B.createBackgroundStore({ dataDir: dir, catalog, download: async a => { n += 1; asked = a; fs.writeFileSync(a.dest, packOf('moon-bridge')); return { ok: true }; } });
  assert.equal(s.list().find(x => x.id === 'moon-bridge').src, '');
  const r = await s.get('moon-bridge');
  assert.ok(r.ok && r.src.startsWith('file:'));
  assert.equal(asked.openx.release, 'attendance-bg-1.0.0');
  assert.deepEqual(left(dir), ['moon-bridge-1.0.0.webp']);
  assert.ok((await s.get('moon-bridge')).ok);
  assert.equal(n, 1);
}));

test('下载失败、包内容不对：给出原因，不留半张图，可以重试', () => withDir(async dir => {
  let mode = 'net';
  const s = B.createBackgroundStore({ dataDir: dir, catalog, download: async a => {
    if (mode === 'net') return { ok: false, openxOnly: true, attempts: [{ reason: '连不上公司内源，请检查公司网络' }] };
    fs.writeFileSync(a.dest, packOf('rainbow-bridge', mode === 'bad' ? Buffer.from('<html>login</html>') : webp)); return { ok: true };
  } });
  assert.deepEqual(await s.get('rainbow-bridge'), { ok: false, error: '连不上公司内源，请检查公司网络' });
  mode = 'bad';
  assert.equal((await s.get('rainbow-bridge')).ok, false);
  assert.deepEqual(left(dir), []);
  mode = 'ok';
  assert.equal((await s.get('rainbow-bridge')).ok, true);
  assert.equal((await s.get('../x')).ok, false);
}));

test('本机的图被截断：当没下载，再点重新下；写盘失败不留临时图', () => withDir(async dir => {
  let n = 0;
  const s = B.createBackgroundStore({ dataDir: dir, catalog, download: async a => { n += 1; fs.writeFileSync(a.dest, packOf('moon-bridge')); return { ok: true }; } });
  await s.get('moon-bridge');
  const file = path.join(dir, 'attendance-backgrounds', 'moon-bridge-1.0.0.webp');
  fs.writeFileSync(file, 'R');
  assert.equal(s.list().find(x => x.id === 'moon-bridge').src, '');
  assert.equal((await s.get('moon-bridge')).ok, true);
  assert.equal(n, 2);
  fs.rmSync(file); fs.mkdirSync(file);                       // 目标位置被占：改名必然失败
  assert.equal((await s.get('moon-bridge')).ok, false);
  assert.deepEqual(left(dir), []);
}));

const picker = (over = {}) => {
  const log = [], gate = {}, ready = new Set(['none', 'bay-dusk']);
  const hold = k => new Promise(r => { gate[k] = r; });
  const p = createBackgroundPicker({ isReady: id => ready.has(id), get: id => hold('get-' + id), reload: () => hold('reload'), cancel: async () => { log.push('cancel'); }, save: async id => { log.push('save ' + id); }, ...over });
  return { p, log, gate, tick: () => new Promise(r => setImmediate(r)) };
};

test('下载完、列表还没刷新时改主意：点「无」或取消都以最后一次为准', async () => {
  for (const act of ['none', 'stop']) {
    const { p, log, gate, tick } = picker();
    const first = p.pick('moon-bridge'); gate['get-moon-bridge']({ ok: true }); await tick();
    const done = act === 'none' ? p.pick('none') : p.stop();
    gate.reload(); await first; await done;
    assert.deepEqual(log.filter(x => x.startsWith('save')), act === 'none' ? ['save none'] : [], act);
    assert.equal(p.job(), null);
  }
});

test('保存设置失败：说明原因、不再显示下载中，再点可以重试', async () => {
  let bad = true; const saved = [];
  const { p } = picker({ save: async id => { if (bad) throw new Error('写不进设置'); saved.push(id); } });
  await p.pick('bay-dusk');
  assert.deepEqual(p.job(), { id: 'bay-dusk', pct: 0, error: '写不进设置' });
  bad = false; await p.pick('bay-dusk');
  assert.deepEqual([saved, p.job()], [['bay-dusk'], null]);
});

test('下载中点了另一张：前一张取消，以后一张为准', () => withDir(async dir => {
  const s = B.createBackgroundStore({ dataDir: dir, catalog, download: a => new Promise(res => {
    if (a.expect.file.includes("moon-bridge")) return a.signal.addEventListener('abort', () => res({ ok: false, cancelled: true }));
    fs.writeFileSync(a.dest, packOf('water-town')); res({ ok: true });
  }) });
  const first = s.get('moon-bridge'), second = s.get('water-town');
  assert.deepEqual(await first, { ok: false, cancelled: true });
  assert.equal((await second).ok, true);
  assert.deepEqual(left(dir), ['water-town-1.0.0.webp']);
}));

test('设置：没存过的老用户用默认图，选「无」记得住，认不出的值回默认', () => withDir(async dir => {
  const { CompanyAttendance } = require('../core/company-attendance/service');
  const s = new CompanyAttendance({ dataDir: dir });
  assert.equal(s.settings().calendarBg, 'bay-dusk');
  s.setSettings({ calendarBg: 'none' }); s.setSettings({ autoDaily: true });
  assert.equal(new CompanyAttendance({ dataDir: dir }).settings().calendarBg, 'none');
  s.setSettings({ calendarBg: 'x"onload' });
  assert.equal(s.settings().calendarBg, 'bay-dusk');
}));
