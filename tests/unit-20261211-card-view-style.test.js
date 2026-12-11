'use strict';
// 卡片视图「经典 | 清爽 · 纸面」（2026-12-11）：取值与记忆、默认值判定（老用户 / 新装）、
// ≡ 全部功能菜单与原竖栏＋状态栏入口逐一对齐、「更多」与原工具行对齐、Ctrl+K 指令清单、清爽样式不外溢到经典。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cvs = require('../core/card-view-style');

const ROOT = path.resolve(__dirname, '..');
// 读源码统一成 LF（Windows 上 core.autocrlf=true 检出是 CRLF，断言里的换行写的是 \n）
const lf = text => text.replace(/\r\n/g, '\n');
const read = rel => lf(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

test('取值：只认经典 / 清爽，坏记录当作没有', () => {
  assert.equal(cvs.normalizeStyle('CLEAN'), 'clean');
  assert.equal(cvs.normalizeStyle(' classic '), 'classic');
  assert.equal(cvs.normalizeStyle('dark'), '');
  assert.equal(cvs.parseRecord('{bad json'), null);
  assert.equal(cvs.parseRecord(JSON.stringify({ style: 'neon' })), null);
  assert.deepEqual(cvs.parseRecord(JSON.stringify({ style: 'clean', by: 'user', at: 5 })), { style: 'clean', by: 'user', reason: '', at: 5 });
  assert.throws(() => cvs.userRecord('x'), /不认识/);
});

test('默认值：全新安装 = 清爽；升级上来的老用户 = 经典（任一历史文件在就算老用户）；隔离实例 = 经典；环境变量可指定', () => {
  assert.deepEqual(cvs.decideDefault({ onboardingExists: false, sessions: 0, historyFiles: [] }), { style: 'clean', reason: 'fresh-install' });
  assert.deepEqual(cvs.decideDefault({ onboardingExists: true, sessions: 0 }), { style: 'classic', reason: 'upgrade' });
  assert.deepEqual(cvs.decideDefault({ onboardingExists: false, sessions: 3 }), { style: 'classic', reason: 'upgrade' });
  // 12-09 之前升级、只用过群聊或办公页的老用户：没有会话文件也没有 onboarding.json，但有 meetings / config.json 等
  for (const f of ['meetings', 'config.json', 'state.json', 'first-run-prep.json', 'first-steps.json', 'newbie-hints.json'])
    assert.deepEqual(cvs.decideDefault({ historyFiles: [f] }), { style: 'classic', reason: 'upgrade' }, f);
  assert.deepEqual(cvs.decideDefault({ isolated: true }), { style: 'classic', reason: 'isolated' });
  assert.deepEqual(cvs.decideDefault({ isolated: true, forced: 'clean' }), { style: 'clean', reason: 'forced' });
  assert.deepEqual(cvs.decideDefault({}), { style: 'clean', reason: 'fresh-install' });
  for (const f of ['sessions', 'meetings', 'config.json', 'state.json', 'onboarding.json', 'first-run-prep.json', 'first-steps.json', 'newbie-hints.json'])
    assert.ok(cvs.HISTORY_ENTRIES.includes(f), '历史文件清单缺 ' + f);
});

test('环境变量指定优先于记录、不写记录', () => {
  const rec = JSON.stringify(cvs.userRecord('classic', 1));
  const r = cvs.resolve({ record: rec, facts: { forced: 'clean' } });
  assert.equal(r.style, 'clean');
  assert.equal(r.record, null);
  assert.equal(r.changed, false);
  const view = lf(fs.readFileSync(path.join(ROOT, 'renderer/clean-paper-view.js'), 'utf8'));
  assert.match(view, /if \(forced\) \{ apply\(forced\); return; \}/, '指定时只 apply、不 writeRecord');
  assert.match(view, /addEventListener\('storage'/, '多个 Hub 窗口之间靠 storage 事件同步');
});

test('记忆：第一次按默认值判定并记下；之后以记录为准，用户切换后跨重启保留', () => {
  const first = cvs.resolve({ record: null, facts: { sessions: 0 }, now: 100 });
  assert.equal(first.style, 'clean');
  assert.equal(first.changed, true);
  assert.deepEqual(first.record, { style: 'clean', by: 'default', reason: 'fresh-install', at: 100 });
  // 第二次启动：已有会话了，但记录在，仍是记录里的样式（不会因为有了会话变回经典）
  const second = cvs.resolve({ record: JSON.stringify(first.record), facts: { sessions: 9 } });
  assert.equal(second.style, 'clean');
  assert.equal(second.changed, false);
  // 用户切到经典：记录写 by=user，重启后照旧
  const picked = cvs.userRecord('classic', 200);
  const third = cvs.resolve({ record: JSON.stringify(picked), facts: { sessions: 0 } });
  assert.equal(third.style, 'classic');
  assert.equal(third.record.by, 'user');
});

test('默认值判据由主进程只读提供（历史文件须早于本次启动、会话数、隔离实例）', () => {
  const src = read('main/ipc/first-run-handlers.js');
  assert.match(src, /ipcMain\.handle\('card-view-style:facts'/);
  assert.match(src, /listHistory\(\{ fs, path, dir: dataDir\(\), before: startedAt \}\)/);
  assert.match(src, /snapshottedHistory\(\)/);
  // 快照在可选功能初始化与状态自愈（会改写 state.json）之前拍
  const main = read('main.js');
  const snap = main.indexOf("snapshotHistory({"), opt = main.indexOf("createOptionalFeatures({"), heal = main.indexOf('stateStore.loadAndSelfHeal(');
  assert.ok(snap > 0 && snap < opt && snap < heal, '历史快照要早于可选功能初始化与状态自愈');
  assert.match(src, /AI_HUB_CARD_STYLE/);
  const view = read('renderer/clean-paper-view.js');
  assert.match(view, /card-view-style:facts/);
  assert.match(view, /style\.resolve\(/);
});

// 原左侧功能竖栏：index.html 里的静态入口 + 所有往竖栏里插按钮的渲染脚本（动态扫描：以后新文件往 #scene-rail 插入口，这里就会要求登记）。
// 不算入口的：固定钉、规则组的组按钮（组里各项单列）、主题菜单里的显示参数、精简首页的「更多」（清爽 ≡ 已把全部入口摊开）。
const NOT_ENTRIES = new Set(['rail-pin', 'btn-rail-group-rules', 'btn-display-settings', 'btn-hub-more']);
function railIdsFromScripts() {
  const dir = path.join(ROOT, 'renderer');
  const out = new Map();
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.js') && n !== 'clean-paper-view.js')) {
    const src = lf(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (!src.includes('scene-rail')) continue;
    for (const m of src.matchAll(/(?:\.id\s*=\s*|\bid:\s*|id="|id=\\")['"]?(btn-[a-z0-9-]+)/g)) out.set(m[1], f);
  }
  return out;
}

test('≡ 全部功能：原竖栏每个入口都在菜单里（静态 + 渲染脚本插入的，动态扫描）', () => {
  const html = read('renderer/index.html');
  const rail = html.slice(html.indexOf('id="scene-rail"'), html.indexOf('</nav>', html.indexOf('id="scene-rail"')));
  const staticIds = [...rail.matchAll(/<button[^>]*\bid="(btn-[a-z0-9-]+)"/g)].map(m => m[1]).filter(id => !NOT_ENTRIES.has(id));
  assert.ok(staticIds.length >= 15, '竖栏静态入口数量不对：' + staticIds.join(','));
  const covered = new Set(cvs.FUNCTION_ENTRIES.map(e => e.selector));
  for (const id of staticIds) assert.ok(covered.has('#' + id), `竖栏入口 #${id} 不在 ≡ 菜单里`);
  const scripted = railIdsFromScripts();
  assert.ok(scripted.size >= 9, '扫到的脚本插入入口太少：' + [...scripted.keys()].join(','));
  for (const [id, file] of scripted) {
    if (NOT_ENTRIES.has(id) || staticIds.includes(id)) continue;
    assert.ok(covered.has('#' + id), `${file} 往竖栏插的 #${id} 不在 ≡ 菜单里（登记到 FUNCTION_ENTRIES；运行时也有动态兜底）`);
  }
  // 运行时兜底：清单外、竖栏里可见的按钮也会收进 ≡（并带 data-hub-probe 量精简首页收起的入口）
  const view = read('renderer/clean-paper-view.js');
  assert.match(view, /\$\$\('#scene-rail button\[id\]'\)/);
  assert.match(view, /setAttribute\('data-hub-probe'/);
});

test('≡ 全部功能：原状态栏与帮助入口（系统状态、新手指引、问问 Hub、用户群、分享、反馈）都在', () => {
  const foot = cvs.FUNCTION_ENTRIES.filter(e => e.group === 'foot');
  assert.deepEqual(foot.map(e => e.label), ['系统状态', '新手指引', '问问 Hub', '用户群', '分享', '反馈']);
  const sources = { '[data-hub-guide]': 'renderer/guide-blogs-ui.js', '[data-help-ask]': 'renderer/help-ask-ui.js', '[data-welink-user-groups]': 'renderer/welink-user-groups.js', '[data-hub-share]': 'renderer/hub-share.js', '#options-feedback': 'renderer/hub-feedback.js' };
  for (const [sel, file] of Object.entries(sources)) {
    assert.ok(foot.some(e => e.selector === sel), sel + ' 不在菜单里');
    const token = sel.replace(/^\[|\]$/g, '').replace(/^#/, '');
    assert.ok(read(file).includes(token), `${file} 里已找不到 ${token}`);
  }
  // 社区、API 网关等状态在「系统状态」里点开底部状态栏查看
  assert.match(read('renderer/clean-paper-view.js'), /cp-footer-peek/);
});

test('「⋯ 更多」：输入框工具行的每个控件要么清爽下常显，要么在「更多」里（动态扫描 + 运行时兜底）', () => {
  const ids = cvs.MORE_ENTRIES.map(e => e.id);
  for (const need of ['tools', 'permission', 'thinking', 'skills', 'ask', 'backstage', 'files', 'answers-only', 'polish', 'claude-account', 'codex-account', 'antigravity-account'])
    assert.ok(ids.includes(need), '「更多」缺少 ' + need);
  const view = read('renderer/clean-paper-view.js');
  const shown = (view.match(/const SHOWN_IN_CLEAN = '([^']+)'/) || [])[1] || '';
  const selectors = cvs.MORE_ENTRIES.map(e => e.selector).join(',') + ',' + shown;
  // 工具行上的芯片按钮（composer-chip 系列）与会话动作按钮：逐个要求有着落
  const dir = path.join(ROOT, 'renderer');
  const files = fs.readdirSync(dir).filter(n => /^(renderer|composer-[\w-]+|voice-input|prompt-polish)\.js$/.test(n));
  const chips = new Set();
  for (const f of files) {
    const src = lf(fs.readFileSync(path.join(dir, f), 'utf8'));
    for (const m of src.matchAll(/className = 'composer-chip ([^']+)'/g)) chips.add(m[1].split(/\s+/).filter(c => c !== 'composer-chip-icon').pop());
  }
  assert.ok(chips.size >= 8, '扫到的工具行芯片太少：' + [...chips].join(','));
  for (const c of chips) assert.ok(selectors.includes('.' + c), `工具行控件 .${c} 在清爽下既不常显、也不在「更多」里`);
  assert.match(view, /cp-tools-open/);
  assert.match(view, /function runMore\(/);
  assert.match(view, /const MORE_SCAN = /, '运行时兜底：清单外的可见控件也收进「更多」');
});

test('Ctrl+K 指令面板：切会话、新建、切模型、问一下、后台、组队/群聊、技能、各功能页、切回经典', () => {
  const ids = cvs.PALETTE_COMMANDS.map(c => c.id);
  for (const need of ['switch-session', 'new-session', 'search-history', 'switch-model', 'ask', 'backstage', 'team', 'skills', 'thinking', 'permission', 'toc', 'view-classic', 'status', 'split', 'single', 'fork'])
    assert.ok(ids.includes(need), '指令面板缺少 ' + need);
  const view = read('renderer/clean-paper-view.js');
  // 会话逐个列出可切、功能页全部列出（与 ≡ 菜单同源）
  assert.match(view, /t\('切换到：\{0\}'/);
  assert.match(view, /functionEntries\(\)\.forEach\(e => add\(/);
  // 只在清爽下接管 Ctrl+K；经典仍是原来的面板
  assert.match(view, /if \(!isClean\(\)\) return;\s*\n\s*if \(e\.ctrlKey && !e\.shiftKey && !e\.altKey && \(k === 'k'/);
  // 与经典 Ctrl+K 同源：功能与设置搜索、最近文件；长按与弹窗守卫
  assert.match(view, /feature-search\.js/);
  assert.match(view, /getRecentFiles/);
  assert.match(view, /if \(e\.repeat\) return;/);
  assert.match(view, /modal-layer-guard\.js/);
});

test('清爽样式不外溢：clean-paper.css 每条规则要么限定在清爽下，要么只作用于本功能自己的元素', () => {
  const css = read('renderer/styles/clean-paper.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [];
  const splitTop = sel => { const out = []; let depth = 0, cur = ''; for (const ch of sel) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && !depth) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; };
  css.replace(/([^{}]+)\{[^{}]*\}/g, (_, sel) => { splitTop(sel).forEach(s => selectors.push(s.trim())); return ''; });
  assert.ok(selectors.length > 100);
  const own = /^(?:\.cp-[\w-]+|#cp-[\w-]+)(?:[\s>:.#[\w-]|$)/;
  for (const s of selectors) {
    if (!s) continue;
    const scoped = s.startsWith(':root[data-card-style="clean"]') || s.startsWith('html[data-card-style="clean"]');
    assert.ok(scoped || own.test(s), '这条规则会影响经典视图：' + s);
  }
  // index.html：样式在 one-screen.css 之前、脚本在 renderer.js 之后
  const html = read('renderer/index.html');
  assert.ok(html.indexOf('styles/clean-paper.css') > 0 && html.indexOf('styles/clean-paper.css') < html.indexOf('styles/one-screen.css'));
  assert.ok(html.indexOf('src="clean-paper-view.js"') > html.indexOf('src="renderer.js"'));
});

test('会话栏：清爽下没手动选过排列方式时按「今天 / 昨天 / 本周 / 更早」，经典照旧', () => {
  const src = read('renderer/session-list-renderer.js');
  assert.match(src, /function syncCleanGroupMode\(\)/);
  assert.match(src, /if \(picked === 'time' \|\| picked === 'folder'\) return;/);
  assert.match(src, /cardStyle === 'clean' \? 'time' : 'folder'/);
});

test('审查阻断项的样式锁：卡片层隐藏时不盖住终端与主页；单屏按钮不藏；会话栏可收起；只看回答收起文件卡；无固定 720/540 宽', () => {
  const css = read('renderer/styles/clean-paper.css');
  assert.match(css, /:is\(#msg-overlay, \.msg-overlay\)(?::not\([^)]*\))*:not\(\.hidden\) \{[^}]*display: flex !important/);
  assert.doesNotMatch(css, /data-session-layout="single"\] \{ display: none/);
  assert.match(css, /#app-container:not\(\.sidebar-collapsed\) #session-sidebar \{ width: 232px/);
  assert.match(css, /#app-container\.sidebar-collapsed #session-sidebar \{ width: 0 !important/);
  assert.match(css, /:root\[data-card-style="clean"\]\.hub-answers-only[^{]*\.turn-files/);
  assert.doesNotMatch(css, /(?<!max-)width: (720|540)px !important/);
  // 切回经典时撤掉清爽注入的节点（含文件卡徽标 .cp-fi）
  const view = read('renderer/clean-paper-view.js');
  assert.match(view, /const INJECTED = '\.cp-fi, /);
  assert.match(view, /function cleanup\(\)/);
});

test('老用户判据：历史文件按创建 / 修改时间早于本次启动才算；启动早期的快照不看时间（自愈改写 state.json 后仍算老用户）', () => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvs-hist-'));
  try {
    assert.deepEqual(cvs.listHistory({ fs, path, dir }), []);
    fs.mkdirSync(path.join(dir, 'sessions'));
    assert.deepEqual(cvs.listHistory({ fs, path, dir }), [], '空目录不算');
    fs.writeFileSync(path.join(dir, 'state.json'), '{}');
    fs.writeFileSync(path.join(dir, 'optional-features.json'), '{}');
    assert.deepEqual(cvs.listHistory({ fs, path, dir }), ['state.json', 'optional-features.json']);
    // 快照：只看在不在
    assert.deepEqual(cvs.snapshotHistory({ fs, path, dir }), ['state.json', 'optional-features.json']);
    // 之后 state.json 被原子替换（时间变成「启动之后」）：按时间不算了，但快照仍记得
    const before = Date.now() - 60000;
    assert.deepEqual(cvs.listHistory({ fs, path, dir, before }), []);
    assert.deepEqual(cvs.snapshottedHistory(), ['state.json', 'optional-features.json']);
    assert.equal(cvs.decideDefault({ historyFiles: cvs.snapshottedHistory() }).reason, 'upgrade');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('复审 r3 建议：经典下停表；分屏卡片层标记会清；快捷键守卫；文件操作出错能提示；两条英文词条', () => {
  const view = read('renderer/clean-paper-view.js');
  // 经典下观察器断开、500ms 定时器停掉；切回清爽再起；开关只在启动时放
  assert.match(view, /function stopLoop\(\) \{[\s\S]*?observer\.disconnect\(\)[\s\S]*?loop\.dispose\(\)/);
  assert.match(view, /function cleanup\(\) \{[\s\S]*?overlayDirty\.clear\(\);[\s\S]*?stopLoop\(\);/);
  assert.match(view, /if \(current === 'clean'\) \{ startLoop\(\);/);
  assert.doesNotMatch(view, /function init\(\) \{[^}]*visibleInterval/);
  assert.match(view, /function tick\(\) \{\s*if \(!isClean\(\)\) return;/);
  assert.match(view, /for \(const o of overlayDirty\) if \(o !== ov\) overlayDirty\.delete\(o\);/);
  // Ctrl+Shift+L 先判弹窗再吞键；Ctrl+K 弹窗开着不叠开；面板失焦也能 Esc 关
  assert.match(view, /if \(modalGuard && modalGuard\(doc\)\) return;[^\n]*\n\s*e\.preventDefault\(\); e\.stopPropagation\(\);\n\s*if \(e\.repeat\) return;\n\s*setStyle\(/);
  assert.match(view, /if \(!pal && modalGuard && modalGuard\(doc\)\) return;/);
  assert.match(view, /if \(pal\) closePalette\(\);   \/\/ 指令面板里输入框失焦/);
  assert.match(view, /await openPathInHub\(p\)/);
  assert.match(view, /await ipcRenderer\.invoke\('show-in-folder', p\)/);
  const en = JSON.parse(read('core/i18n/locales/en/card-view-style.json'));
  for (const k of ['全部 {0} 个会话 ›', '操作失败：{0}', '1 个问题']) assert.ok(en[k], '缺英文词条：' + k);
  const css = read('renderer/styles/clean-paper.css');
  assert.doesNotMatch(css, /var\(--accent\b/);
  assert.match(css, /#cp-toc \{ contain: layout style;/);
  // 深色纸面：dark 与 frost 两套深色皮肤都有令牌
  assert.match(css, /html\[data-card-style="clean"\]:is\(\[data-theme="dark"\], \[data-theme="frost"\]\) \{[^}]*--cp-bg:/);
});
