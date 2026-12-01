'use strict';
// 主页背景（2026-11-28 主页 v3）：成对背景随主题取对应文件、选择持久化、每次启动随机、面板三个页签。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bg = require('../renderer/home-background.js');

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), map };
}

test('素材清单：5 对 AI 角色 + 2 对中国风，默认 p4，文件都随包在', () => {
  const index = bg.loadIndex();
  assert.equal(index.default, 'ai-p4');
  assert.equal(index.items.filter(it => it.group === 'ai').length, 5);
  assert.equal(index.items.filter(it => it.group === 'cn').length, 2);
  for (const it of index.items) {
    for (const file of [it.light, it.dark]) {
      assert.ok(fs.existsSync(path.join(__dirname, '../renderer/assets/home-bg', file)), file);
    }
    assert.ok(it.name && it.position, it.id);
  }
});

test('背景随主题取对应文件：浅色主题用 -light，深色主题用 -dark', () => {
  const index = bg.loadIndex();
  assert.equal(bg.resolveBackground(index, 'ai-p4', 'codex').url, 'assets/home-bg/ai-p4-light.jpg');
  assert.equal(bg.resolveBackground(index, 'ai-p4', 'dark').url, 'assets/home-bg/ai-p4-dark.jpg');
  assert.equal(bg.resolveBackground(index, 'ai-p4', 'frost').file, 'ai-p4-dark.jpg', '冷杉也是深色');
  assert.equal(bg.resolveBackground(index, 'cn-2', 'claude').file, 'cn-2-light.jpg');
  const solid = bg.resolveBackground(index, 'solid-2', 'dark');
  assert.equal(solid.kind, 'solid');
  assert.match(solid.color, /^var\(--/, '纯色只用主题变量');
  assert.equal(bg.resolveBackground(index, 'nope', 'codex').id, 'ai-p4', '认不出的回到默认');
});

test('选择持久化：写进存储，下次读出来还是它；读坏的存储回到默认', () => {
  const index = bg.loadIndex();
  const storage = memoryStorage();
  assert.deepEqual(bg.readChoice(storage, index), { id: 'ai-p4', random: false }, '新用户默认 p4、随机关');
  bg.writeChoice(storage, { id: 'cn-1', random: true });
  assert.deepEqual(bg.readChoice(storage, index), { id: 'cn-1', random: true });
  assert.deepEqual(bg.readChoice(memoryStorage({ [bg.STORAGE_KEY]: '{坏' }), index), { id: 'ai-p4', random: false });
  assert.equal(bg.readChoice(memoryStorage({ [bg.STORAGE_KEY]: JSON.stringify({ id: 'gone' }) }), index).id, 'ai-p4');
});

test('每次启动随机：开了就从图片背景里挑一张（纯色不参与），关着就用存下的那张', () => {
  const index = bg.loadIndex();
  assert.equal(bg.startupId(index, { id: 'solid-1', random: false }, () => 0.99), 'solid-1');
  const ids = new Set([0, 0.2, 0.4, 0.6, 0.8, 0.999].map(r => bg.startupId(index, { id: 'solid-1', random: true }, () => r)));
  assert.ok(ids.size > 3);
  for (const id of ids) assert.ok(index.items.some(it => it.id === id), id);
});

test('面板：三个页签，缩略图左半浅色右半深色，纯色 4 块，随机开关跟着状态', () => {
  const index = bg.loadIndex();
  assert.deepEqual(bg.TABS.map(t => t.label), ['AI 角色（默认）', '中国风', '纯色']);
  const ai = bg.panelHtml(index, { tab: 'ai', selected: 'ai-p4', random: false });
  assert.equal((ai.match(/data-hbg-pick="ai-p\d"/g) || []).length, 5);
  assert.match(ai, /data-hbg-pick="ai-p4" aria-pressed="true"[^>]*><span style="background-image:url\('assets\/home-bg\/ai-p4-light\.jpg'\)"><\/span><span style="background-image:url\('assets\/home-bg\/ai-p4-dark\.jpg'\)">/);
  assert.doesNotMatch(ai, /data-hbg="random" checked/);
  assert.doesNotMatch(ai, /下载/, '中国风随包带上，不写下载');
  const cn = bg.panelHtml(index, { tab: 'cn', selected: 'ai-p4', random: true });
  assert.equal((cn.match(/data-hbg-pick="cn-\d"/g) || []).length, 2);
  assert.match(cn, /data-hbg="random" checked/);
  const solid = bg.panelHtml(index, { tab: 'solid', selected: 'solid-3', random: false });
  assert.equal((solid.match(/class="hbg-solid[ "]/g) || []).length, 4);
  assert.match(solid, /data-hbg-pick="solid-3" aria-pressed="true"/);
  assert.match(ai, /<em class="hbg-thumb-name">DeepSeek · 回眸耳机<\/em>/, '图片卡片直接显示名称');
  assert.match(solid, /<span>卡片白<\/span>/, '纯色色卡直接显示名称，深浅主题下都不必盲选');
});

test('主题菜单入口统一样式：主页背景与头像/开场动画走同一规则，不回退成裸按钮', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/home-workbench.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  assert.match(css, /#theme-menu\s*>\s*button\s*\{/, '所有 #theme-menu 直系入口按钮共用统一样式');
  assert.match(css, /#theme-menu\s*>\s*button:hover\s*\{/, '入口按钮具备悬停反馈');
  for (const id of ['options-appearance', 'options-boot-splash', 'options-home-bg']) {
    assert.match(html, new RegExp(`id="${id}"`), `主题菜单包含 ${id}`);
  }
});

test('挂载：按当前主题设好背景变量；面板里换一张立即生效并存下；主题一换跟着换', () => {
  const props = new Map();
  const home = { dataset: {}, style: { setProperty: (k, v) => props.set(k, v), removeProperty: k => props.delete(k) } };
  let observer = null;
  const root = { attr: 'codex', getAttribute: () => root.attr };
  const doc = { documentElement: root, getElementById: id => (id === 'empty-state' ? home : null), addEventListener() {}, createElement() { throw new Error('panel not opened in this test'); } };
  const storage = memoryStorage();
  const win = { localStorage: storage, MutationObserver: class { constructor(cb) { observer = cb; } observe() {} } };
  const api = bg.mount({ document: doc, window: win, storage });
  assert.ok(props.get('--home-bg-image').endsWith('assets/home-bg/ai-p4-light.jpg")'), props.get('--home-bg-image'));
  assert.equal(home.dataset.homeBg, 'image');
  root.attr = 'dark'; observer();
  assert.ok(props.get('--home-bg-image').endsWith('assets/home-bg/ai-p4-dark.jpg")'), props.get('--home-bg-image'));
  assert.equal(api.select('cn-1'), true);
  assert.ok(props.get('--home-bg-image').endsWith('assets/home-bg/cn-1-dark.jpg")'), props.get('--home-bg-image'));
  assert.deepEqual(JSON.parse(storage.getItem(bg.STORAGE_KEY)), { id: 'cn-1', random: false });
  api.select('solid-4');
  assert.equal(home.dataset.homeBg, 'solid');
  assert.equal(props.get('--home-bg-image'), 'none');
  api.setRandom(true);
  assert.equal(JSON.parse(storage.getItem(bg.STORAGE_KEY)).random, true);
  // 「重启」：新挂载读到存下的选择
  const again = bg.mount({ document: doc, window: win, storage, rand: () => 0 });
  assert.equal(again.current().random, true);
  assert.equal(again.current().id, 'ai-p1', '随机开着：启动时从图片里挑（rand=0 → 第一张）');
  assert.equal(again.current().saved, 'solid-4');
});
