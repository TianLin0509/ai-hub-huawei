'use strict';
// 底栏「分享」（2026-12-09）：分享配置（默认值、远端覆盖、缓存兜底、校验）、剪贴板多格式写入、失败提示、按钮与位置。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const share = require('../core/hub-share/share-config.js');
const openx = require('../core/app-update/openx-config.js');
const ui = require('../renderer/hub-share.js');
const { registerHubShareIpc } = require('../main/ipc/app-utility-handlers.js');
const { createVerifiedClipboardWriter } = require('../core/verified-clipboard.js');

const SITE = new URL(openx.fileSite).hostname;
const ROOT = SITE.split('.').slice(-2).join('.');
const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-share-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const res = (body, { ok = true, status = 200 } = {}) => ({ ok, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('默认值：下载页由内源 downloadPage 推导出 latest.html，群码是 https 短链，文字里两条链接都有', () => {
  const c = share.defaultShareConfig();
  assert.equal(c.downloadUrl, openx.downloadPage.replace(/\/?$/, '/') + 'latest.html');
  assert.match(c.groupQrText, /^https:\/\//);
  assert.ok(new URL(c.groupQrText).hostname.endsWith('.' + ROOT));
  assert.equal(c.intro, 'AI HUB：你的智能Agent助理', '默认介绍为产品负责人 2026-12-09 定的文案');
  const text = share.buildShareText(c);
  assert.ok(text.includes(c.downloadUrl) && text.includes(c.groupQrText) && text.startsWith(c.intro));
});

test('远端字段逐项校验：只认公司域名下的 https，坏字段用默认值，介绍超长不收', () => {
  const d = share.defaultShareConfig();
  const good = share.normalizeShareConfig({ downloadUrl: `https://${SITE}/x/latest.html`, groupQrText: `https://app.${ROOT}/qr/NEW`, groupName: '用户群 4 群', intro: '新介绍' });
  assert.deepEqual(good, { downloadUrl: `https://${SITE}/x/latest.html`, groupQrText: `https://app.${ROOT}/qr/NEW`, groupName: '用户群 4 群', intro: '新介绍' });
  const bad = share.normalizeShareConfig({ downloadUrl: 'http://evil.example/latest.html', groupQrText: `https://u:p@app.${ROOT}/qr/x`, groupName: '', intro: 'x'.repeat(200) });
  assert.deepEqual(bad, d);
  assert.equal(share.normalizeShareConfig({ downloadUrl: `https://app.${ROOT}/latest.html` }).downloadUrl, d.downloadUrl, '下载链接必须是内源站点本身');
  assert.equal(share.normalizeShareConfig({ groupQrText: `https://${ROOT}.evil.example/qr` }).groupQrText, d.groupQrText);
  assert.deepEqual(share.normalizeShareConfig(null), d);
  assert.deepEqual(share.normalizeShareConfig('garbage'), d);
});

test('远端地址：与 hub-index.json 同目录的 hub-share.json；环境变量可覆盖或写 0 关掉', () => {
  assert.equal(share.resolveShareConfigUrl({ env: {} }), openx.pagesIndexUrl.replace(/hub-index\.json$/, 'hub-share.json'));
  assert.equal(share.resolveShareConfigUrl({ env: { AI_HUB_SHARE_CONFIG_URL: '0' } }), '');
  assert.equal(share.resolveShareConfigUrl({ env: { AI_HUB_SHARE_CONFIG_URL: 'http://127.0.0.1:1/s.json' } }), 'http://127.0.0.1:1/s.json');
});

test('读配置：远端成功写缓存；6 小时内不重复读；远端失败用缓存；无缓存用默认值', async t => {
  const dataDir = tmp(t);
  let calls = 0; let now = 1000;
  const remote = { schema: 1, groupQrText: `https://app.${ROOT}/qr/REMOTE`, intro: '远端介绍' };
  const first = await share.loadShareConfig({ dataDir, env: {}, now: () => now, fetchImpl: async () => { calls++; return res(remote); } });
  assert.equal(first.source, 'remote');
  assert.equal(first.config.groupQrText, remote.groupQrText);
  assert.equal(first.config.downloadUrl, share.defaultShareConfig().downloadUrl, '远端没给的字段用默认值');
  now += 1000;
  const second = await share.loadShareConfig({ dataDir, env: {}, now: () => now, fetchImpl: async () => { calls++; return res(remote); } });
  assert.equal(second.source, 'cache'); assert.equal(calls, 1);
  now += share.CACHE_TTL_MS + 1;
  const failed = await share.loadShareConfig({ dataDir, env: {}, now: () => now, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(failed.source, 'cache'); assert.equal(failed.config.intro, '远端介绍');
  const none = await share.loadShareConfig({ dataDir: tmp(t), env: {}, fetchImpl: async () => res('', { ok: false, status: 404 }) });
  assert.equal(none.source, 'default'); assert.deepEqual(none.config, share.defaultShareConfig());
  const huge = await share.loadShareConfig({ dataDir: tmp(t), env: {}, fetchImpl: async () => res('x'.repeat(20000)) });
  assert.equal(huge.source, 'default');
  const notJson = await share.loadShareConfig({ dataDir: tmp(t), env: {}, fetchImpl: async () => res('<html>login</html>') });
  assert.equal(notJson.source, 'default');
  const off = await share.loadShareConfig({ dataDir: tmp(t), env: { AI_HUB_SHARE_CONFIG_URL: '0' }, fetchImpl: async () => { throw new Error('不该联网'); } });
  assert.equal(off.source, 'default');
});

test('远端样例 tests/fixtures/20261209-hub-share.sample.json 能被读取，省略的字段用默认值', async t => {
  const sample = fs.readFileSync(path.join(__dirname, 'fixtures', '20261209-hub-share.sample.json'), 'utf8');
  const r = await share.loadShareConfig({ dataDir: tmp(t), env: {}, fetchImpl: async () => res(sample) });
  assert.equal(r.source, 'remote');
  assert.deepEqual(r.config, share.defaultShareConfig());
});

test('远端返回不合约定的 200 JSON（如网关登录提示）不洗掉缓存；BOM 能读；cachedOnly 不联网', async t => {
  const dataDir = tmp(t); let now = 1000;
  const good = { schema: 1, groupQrText: `https://app.${ROOT}/qr/KEEP` };
  await share.loadShareConfig({ dataDir, env: {}, now: () => now, fetchImpl: async () => res(good) });
  now += share.CACHE_TTL_MS + 1;
  const gate = await share.loadShareConfig({ dataDir, env: {}, now: () => now, fetchImpl: async () => res({ code: 401, msg: 'login required' }) });
  assert.equal(gate.source, 'cache'); assert.equal(gate.config.groupQrText, good.groupQrText);
  const cached = await share.loadShareConfig({ dataDir, env: {}, now: () => now, cachedOnly: true, fetchImpl: async () => { throw new Error('不该联网'); } });
  assert.equal(cached.source, 'cache'); assert.equal(cached.config.groupQrText, good.groupQrText);
  const bom = await share.loadShareConfig({ dataDir: tmp(t), env: {}, fetchImpl: async () => res('\uFEFF' + JSON.stringify({ schema: 1, intro: '带 BOM' })) });
  assert.equal(bom.source, 'remote'); assert.equal(bom.config.intro, '带 BOM');
});

test('字段类型与地址规范化：非字符串不收、反斜杠和端口不收、返回规范化地址', () => {
  const d = share.defaultShareConfig();
  assert.equal(share.normalizeShareConfig({ intro: {} }).intro, d.intro);
  assert.equal(share.normalizeShareConfig({ groupName: ['x'] }).groupName, d.groupName);
  assert.equal(share.normalizeShareConfig({ groupQrText: `https://app.${ROOT}\\qr\\x` }).groupQrText, d.groupQrText);
  assert.equal(share.normalizeShareConfig({ groupQrText: `https://app.${ROOT}:8443/qr/x` }).groupQrText, d.groupQrText);
  assert.equal(share.normalizeShareConfig({ groupQrText: `https://APP.${ROOT}/qr/x` }).groupQrText, `https://app.${ROOT}/qr/x`);
});

test('图文版：转义介绍，链接可点，只接受 PNG data URL 作卡片图', () => {
  const c = { ...share.defaultShareConfig(), intro: '<b>x</b>' };
  const html = share.buildShareHtml(c, 'data:image/png;base64,AAAA');
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(html.includes(`<a href="${c.downloadUrl}">`));
  assert.ok(html.includes('<img src="data:image/png;base64,AAAA"'));
  assert.ok(!share.buildShareHtml(c, 'javascript:alert(1)').includes('<img'));
});

// ---- 主进程剪贴板写入 ----
function fakeImage(bytes) { const b = Buffer.from(bytes || []); return { isEmpty: () => b.length === 0, toPNG: () => b }; }
function fakeClipboard({ failWrite = false, imageNoop = false, dropHtml = false } = {}) {
  const s = { text: '', html: '', image: fakeImage(), writes: [] };
  return {
    s,
    writeText: v => { s.text = String(v); s.html = ''; s.image = fakeImage(); s.writes.push('text'); },
    readText: () => s.text,
    write: d => { if (failWrite) throw new Error('OpenClipboard failed'); s.text = d.text || ''; s.html = dropHtml ? '' : (d.html || ''); if (!imageNoop) s.image = d.image || fakeImage(); s.writes.push('multi'); },
    writeImage: img => { if (imageNoop) return; s.text = ''; s.html = ''; s.image = img; s.writes.push('image'); },
    readImage: () => s.image,
    availableFormats: () => [s.text && 'text/plain', s.html && 'text/html', !s.image.isEmpty() && 'image/png'].filter(Boolean),
  };
}
function setup(clipboard) {
  const handlers = {};
  const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
  const writer = createVerifiedClipboardWriter({ clipboard, retryDelaysMs: [0, 0], wait: async () => {}, revertGuardDelaysMs: [] });
  registerHubShareIpc(ipcMain, { clipboard, nativeImage: { createFromBuffer: fakeImage }, hubShare: { dataDir: '', fetchImpl: null } }, writer);
  return (ch, payload) => handlers[ch]({}, payload);
}

test('一键分享：一次写入文字、图文、卡片图三种格式并读回核对', async () => {
  const clip = fakeClipboard();
  const call = setup(clip);
  const c = share.defaultShareConfig();
  const text = share.buildShareText(c);
  const r = await call('hub-share:copy', { mode: 'all', text, html: share.buildShareHtml(c), png: new Uint8Array([1, 2, 3]) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.formats, ['text/plain', 'text/html', 'image/png']);
  assert.equal(clip.s.text, text);
  assert.ok(clip.s.html.includes(c.downloadUrl));
  assert.deepEqual([...clip.s.image.toPNG()], [1, 2, 3]);
});

test('只复制链接只写文字；只复制二维码图片只写图片', async () => {
  const clip = fakeClipboard();
  const call = setup(clip);
  const link = await call('hub-share:copy', { mode: 'link', text: 'intro\nhttps://x/latest.html' });
  assert.equal(link.ok, true); assert.equal(clip.s.text, 'intro\nhttps://x/latest.html'); assert.ok(clip.s.image.isEmpty());
  const img = await call('hub-share:copy', { mode: 'image', png: new Uint8Array([9]) });
  assert.equal(img.ok, true); assert.equal(clip.s.text, ''); assert.deepEqual([...clip.s.image.toPNG()], [9]);
});

test('失败给人话原因：剪贴板被占用、卡片图为空、没有文字', async () => {
  const busy = setup(fakeClipboard({ failWrite: true }));
  const r1 = await busy('hub-share:copy', { mode: 'all', text: 'a', png: new Uint8Array([1]) });
  assert.equal(r1.ok, false); assert.match(r1.error, /剪贴板/);
  const call = setup(fakeClipboard());
  const r2 = await call('hub-share:copy', { mode: 'all', text: 'a', png: new Uint8Array([]) });
  assert.equal(r2.ok, false); assert.match(r2.error, /图片生成失败/);
  const r3 = await call('hub-share:copy', { mode: 'link', text: '' });
  assert.equal(r3.ok, false); assert.match(r3.error, /没有可复制/);
});

test('读回校验：剪贴板里是旧图（写图静默失败）或图文格式丢失时判失败，不误报成功', async () => {
  const stale = fakeClipboard({ imageNoop: true }); stale.s.image = fakeImage([7, 7]);
  const callStale = setup(stale);
  const r1 = await callStale('hub-share:copy', { mode: 'image', png: new Uint8Array([1, 2]) });
  assert.equal(r1.ok, false, '旧图不能当成新图');
  const r2 = await callStale('hub-share:copy', { mode: 'all', text: 'a', html: '<p>a</p>', png: new Uint8Array([1, 2]) });
  assert.equal(r2.ok, false);
  const noHtml = setup(fakeClipboard({ dropHtml: true }));
  const r3 = await noHtml('hub-share:copy', { mode: 'all', text: 'a', html: '<p>a</p>', png: new Uint8Array([1]) });
  assert.equal(r3.ok, false, '要写图文却读不到 text/html');
});

test('IPC 参数为 null 也不抛错：复制回人话失败，读配置回默认值', async () => {
  const call = setup(fakeClipboard());
  const r = await call('hub-share:copy', null);
  assert.equal(r.ok, false); assert.match(r.error, /图片生成失败/);
  const c = await call('hub-share:get-config', null);
  assert.equal(c.ok, true); assert.equal(c.source, 'default');
});

test('读配置 IPC：没网络函数时回默认值，不抛错', async () => {
  const call = setup(fakeClipboard());
  const r = await call('hub-share:get-config', {});
  assert.equal(r.ok, true); assert.equal(r.source, 'default'); assert.deepEqual(r.config, share.defaultShareConfig());
});

// ---- 界面 ----
test('按钮：图标 + 「分享」，悬停写清用途，复制中显示「复制中…」', () => {
  const html = ui.shareButtonHtml({ busy: false, open: false });
  assert.match(html, /class="strip-hub-share"/); assert.match(html, />分享</); assert.match(html, /<svg/);
  assert.match(html, /title="[^"]*WeLink[^"]*"/); assert.match(html, /aria-expanded="false"/);
  assert.match(ui.shareButtonHtml({ busy: true }), /aria-busy="true"[\s\S]*复制中…/);
});

test('二维码矩阵由群码内容自己生成；卡片短链接只显示主机名和文件名', () => {
  const m = ui.qrMatrix(share.defaultShareConfig().groupQrText);
  assert.ok(m.length >= 21 && m.every(row => row.length === m.length));
  assert.equal(ui.shortLink(`https://${SITE}/a/b/c/latest.html`), `${SITE}/…/latest.html`);
});

test('位置：底栏「用户群」右边紧挨着「分享」；紧凑档只留图标、最小档收进「⋯」', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(read('renderer/session-list-renderer.js'), /userGroupsButtonHtml\(\) : ''\}\$\{hubShareUi\.shareButtonHtml\(\)\}/);
  const css = read('renderer/styles/footer-b.css');
  assert.match(css, /strip-user-groups-label, \.strip-hub-share-label, \.strip-update-word/);
  assert.match(css, /\.strip-user-groups, \.strip-hub-share, \.strip-sep-tools/);
  assert.match(read('renderer/status-footer-layout.js'), /\.strip-user-groups,\.strip-hub-share\)/);
});
