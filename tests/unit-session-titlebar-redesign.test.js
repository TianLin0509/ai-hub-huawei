'use strict';
// Session title bar redesign (2026-12-06): sidebar status counters, composer-row session actions,
// title bar without close / overflow / concise / resume strip, and the new homes of the overflow-menu items.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const radar = require('../renderer/sidebar-radar-bar');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');

test('counters: run / bg / wait / unread / error buckets (0 hidden in S2 chips), meetings skipped', () => {
  assert.deepStrictEqual(radar.RADAR_BUCKETS.map(b => b.key), ['run', 'bg', 'wait', 'unread', 'error']);
  const items = [{ s: 'run' }, { s: 'start' }, { s: 'bg' }, { s: 'wait' }, { s: 'unread' }, { s: 'error' }, { s: 'idle' }, { s: 'dorm' }, { s: 'timer' }, { s: 'quota' }, { s: 'run', _isMeeting: true }];
  assert.deepStrictEqual(radar.radarCounts(items, item => item.s), { run: 2, bg: 1, wait: 1, unread: 1, error: 1 });
  assert.equal(radar.bucketOfState('dorm'), null);
  assert.equal(radar.bucketOfState('unknown'), null);
  assert.equal(radar.bucketOfState('timer'), null);
  assert.equal(radar.bucketOfState('quota'), null);
  assert.equal(radar.bucketOfState('decide'), 'wait');
});

test('counter chips: count, pressed state and tooltips', () => {
  const html = radar.radarBarHtml({ run: 3, bg: 0, wait: 0, unread: 2, error: 0 }, 'unread');
  assert.match(html, /data-radar-filter="run" data-count="3" aria-pressed="false"/);
  assert.match(html, /data-radar-filter="unread" data-count="2" aria-pressed="true"[^>]*title="正在只看「待读」，再点一下看全部"/);
  assert.match(html, /点一下只看这 3 个/);
  assert.doesNotMatch(html, /续跑/);
  assert.equal(radar.radarLabel('bg'), '后台');
  assert.equal(radar.radarLabel('error'), '出错');
  // S2 胶囊：后台为 0 时隐藏，大于 0 时显示
  const s2Zero = radar.radarChipsHtml({ run: 1, bg: 0, wait: 0, error: 0 }, null);
  assert.doesNotMatch(s2Zero, /data-radar-filter="bg"/);
  const s2Bg = radar.radarChipsHtml({ run: 1, bg: 2, wait: 1, error: 0 }, null);
  assert.match(s2Bg, /data-radar-filter="bg" data-count="2"[^>]*>.*<span>后台<\/span><b>2<\/b>/);
});

test('sidebar: counters painted every render, filter flattens the list, team members never count as unread', () => {
  const src = read('renderer/session-list-renderer.js');
  assert.match(src, /require\('\.\/sidebar-radar-bar'\)/);
  assert.match(src, /getElementById\?\.\('sidebar-radar'\)/);
  assert.match(src, /state === 'unread' && entry\.member \? 'idle' : state/);
  assert.match(src, /if \(radarHits\) \{[\s\S]*?sidebar-radar-filter-head[\s\S]*?\} else if \(layoutV3\) appendV3Body\(\);/);
  assert.match(src, /groupedOpen, radarFilter, radarHits \? radarHits\.map\(x => x\.id\) : null\]\);/,'filter changes must invalidate the cached sidebar presentation');
  assert.doesNotMatch(src, /mountConciseView\(window\)/, 'concise toggle is no longer mounted');
  assert.match(read('renderer/index.html'), /<div class="sidebar-radar" id="sidebar-radar"[^>]*hidden><\/div>\n\s*<div class="session-list" id="session-list">/);
});

test('title bar: no close button or folder button; ask, backstage and folder docked after the skill picker', () => {
  const src = read('renderer/renderer.js');
  const paint = src.slice(src.indexOf('function paintAppToolbarForSession('), src.indexOf('const composerSessionActions'));
  assert.doesNotMatch(paint, /btn-close-session|btn-header-tool/);
  assert.match(paint, /dockSessionControls\(sessionId\)/);
  const dock = src.slice(src.indexOf('function dockSessionControls('), src.indexOf('function dockSessionControls(') + 1200);
  assert.match(dock, /\.composer-tuning-controls/);
  assert.match(dock, /__askAsideUi\?\.button[\s\S]*#backstage-control[\s\S]*composerFilesBtn/);
  assert.match(src, /queueMicrotask\(\(\) => \{ if \(\(sessionSplit\?\.focusedId\(\) \|\| activeSessionId\) === sessionId && !currentAppToolbarView\(\)\) dockSessionControls\(sessionId\); \}\);/);
  // The ask module must not pull its button back into the title bar once docked.
  assert.match(read('renderer/ask-aside-ui.js'), /button\.closest\('\.composer-session-actions'\)/);
  const css = read('renderer/styles/session-titlebar.css');
  assert.match(css, /#app-toolbar:has\(#toolbar-crumb\[data-mode="session"\]\) #toolbar-more-wrap \{ display: none; \}/);
  assert.match(css, /#backstage-control \.backstage-menu \{ bottom: calc\(100% \+ 6px\); top: auto;/, 'backstage menu opens upwards from the composer row');
  assert.match(read('renderer/index.html'), /href="styles\/session-titlebar\.css"/);
});

test('overflow-menu items keep a home: export in the sidebar right-click menu, display presets in the theme popover', () => {
  const html = read('renderer/index.html');
  assert.match(html, /data-action="export-md"[^>]*>导出这段对话</);
  assert.match(html, /data-action="export-html"[^>]*>导出为网页（离线可看）</);
  const theme = html.slice(html.indexOf('id="theme-menu"'), html.indexOf('id="options-appearance"'));
  assert.match(theme, /id="display-preset-switch"/);
  const menus = read('renderer/context-menus.js');
  assert.match(menus, /window\.__exportSession\?\.\(sid, action === 'export-html' \? 'html' : 'md'\)/);
  assert.match(read('renderer/renderer.js'), /window\.__exportSession = \(sessionId, format\)/);
});

test('rework: docking re-syncs ask / troubleshoot visibility; a focused pane without a composer takes the tool row down', () => {
  const src = read('renderer/renderer.js');
  const sync = src.slice(src.indexOf('function syncSessionActionModules('), src.indexOf('function dockSessionControls('));
  assert.match(sync, /window\.__askAsideUi\?\.sync\(visible\)/);
  assert.match(sync, /window\.__troubleshootFeedbackUi\?\.sync\(visible\)/);
  const dock = src.slice(src.indexOf('function dockSessionControls('), src.indexOf('function dockSessionControls(') + 2600);
  assert.match(dock, /if \(!tuning\) \{[\s\S]*?composerSessionActions\.remove\(\);[\s\S]*?paintComposerFilesBtn\(null\);[\s\S]*?syncSessionActionModules\(\);[\s\S]*?return;/);
  assert.match(dock, /backstageHome\.parent\.insertBefore\(backstage/);
  assert.match(dock, /syncSessionActionModules\(\);\n  fitComposerSessionActions\(\);/);
});

test('rework 2: backstage main button listens in capture phase; display settings panel lives outside the title bar', () => {
  const src = read('renderer/renderer.js');
  const i = src.indexOf("const btn = e.target.closest?.('#btn-backstage');");
  assert.ok(i > 0);
  const end = src.indexOf('\n});', i) >= 0 && src.indexOf('\n}, true);', i);
  assert.ok(end > i && end < src.indexOf('function noteBackstageOpen('), 'backstage click listener must use the capture phase');
  const html = read('renderer/index.html');
  const toolbar = html.slice(html.indexOf('<header class="app-toolbar"'), html.indexOf('\n    </header>\n'));
  assert.doesNotMatch(toolbar, /id="display-preset-settings"/);
  assert.match(html, /<aside id="display-preset-settings" hidden/);
  assert.match(read('renderer/display-presets.js'), /settings\.closest\('#theme-menu'\)/);
  assert.doesNotMatch(read('renderer/styles/session-titlebar.css'), /:\s*rgba\(52, 120, 246, \.1\);/);
});
