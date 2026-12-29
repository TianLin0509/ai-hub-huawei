'use strict';
// 装了但用不了（Node 太低、程序损坏）时，启动窗口不能说「未安装」（2026-12-25）。
// 根因：company-api-settings.js 把这两种结论也写成 data-installed="0"，launch-f1.js 见 0 就当没装。
// 结论由真实的挑 Node（node-pick）和判定（verdict）算出来，再跑两个界面文件里的原函数；仓库没有 jsdom，节点用小替身。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { requiredNode, pickNode } = require('../core/harness-locator/node-pick');
const { classify } = require('../core/harness-locator/verdict');
const hxView = require('../renderer/harness-view');

const read = name => fs.readFileSync(path.join(__dirname, '..', 'renderer', name), 'utf8').replace(/\r\n/g, '\n');
const cut = (src, name) => { const at = Math.max(src.indexOf(`  function ${name}(`), src.indexOf(`  async function ${name}(`)); assert.ok(at > 0, name); return src.slice(at, src.indexOf('\n  }\n', at) + 5); };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// DSH 0.3.0-rc.4 的真实 engines。
const ENGINES = { node: '^24.22.3 || >=26.13.1' };
const DSH = { id: 'dsh', label: 'DSH' }, form = { kind: 'node', file: 'bin.js', pkg: { version: '0.3.0-rc.4', engines: ENGINES } };
const onNode = version => classify({ spec: DSH, form, node: pickNode([{ file: 'node.exe', source: 'path' }], new Map([['node.exe', version]]), requiredNode('22.0.0', ENGINES)), trial: null });
const missingFile = () => classify({ spec: DSH, form, node: { node: 'node.exe', version: '24.24.0' }, trial: { code: 1, stdout: '', stderr: "Error: Cannot find package '@deepseek-ai/dsh-base' imported from bin.js", ms: 5 } });

const i18n = require('../core/i18n');
const NAMES = { deepseek: 'DSH', kimi: 'Kimi Code', pi: 'pi', gemini: 'Antigravity CLI', claude: 'Claude Code' };
function paint(result, { kind = 'deepseek', inline = null, selected = true, controller = {}, located = result } = {}) {
  const calls = [], notices = [];
  const badge = { dataset: {}, hidden: true, textContent: '', title: '' }, end = { dataset: {}, innerHTML: '' };
  const button = { dataset: { kind }, style: {}, hidden: false, isConnected: true, click() { calls.push('select'); selected = true; }, classList: { contains: () => selected }, matches: () => true, querySelector: s => (s === '.lc-f1-row-end' ? end : badge), querySelectorAll: () => [badge] };
  const document = { querySelector: () => button, getElementById: () => ({}), createElement: () => ({}), head: { append() {} } };
  const window = { dispatchEvent() {} };
  new Function('document', 'window', 'located', 'hxView', 'badgeOf', 'CustomEvent', `${cut(read('company-api-settings.js'), 'paintLocated')}\nreturn paintLocated;`)(document, window, { [hxView.KIND_TO_ID[kind]]: result }, hxView, () => badge, Event)(kind);

  const src = read('launch-f1.js');
  const list = () => { const l = { children: [], hidden: false, append(b) { if (b.parentElement) b.parentElement.children = b.parentElement.children.filter(x => x !== b); b.parentElement = l; l.children.push(b); }, querySelectorAll: () => l.children }; return l; };
  const group = () => { const count = {}; return { hidden: false, count, querySelector: () => count }; };
  const grid = list(), missingList = list(), groupInstalled = group(), groupMissing = group(), status = { dataset: {}, hidden: true, innerHTML: '' };
  grid.append(button);
  const names = { coding: require('../core/coding-driver').enabled(), grid, missingList, groupInstalled, groupMissing, status, esc, left: { matches: () => false }, KIND_ORDER: [kind], KIND_META: Object.fromEntries(Object.entries(NAMES).map(([k, name]) => [k, { name }])), badgeStatus: b => b?.dataset?.status || '', wc: () => ({ harnessInstallState: () => 'unknown', ...controller }),
    connLight: () => ({ tone: 'ok' }), selectedButton: () => button, state: {}, notes: { children: [] }, dirProblem: () => null, $: () => inline, schedulePaint() {}, hxView, t: i18n.t, PROBE_KINDS: ['kimi', 'pi'], installWatches: new Set(), submit: null, setNotice: (m, tone) => notices.push([m, tone || '']), CSS: { escape: x => x }, menu: { querySelector: () => button },
    window: { __envCheck: { open: o => calls.push('envCheck:' + o.focus) } }, ipcRenderer: { invoke: async (ch, a) => { calls.push(`${ch}:${a.id}`); return located; } } };
  const f = new Function(...Object.keys(names), `${['kindInstallState', 'paintKinds', 'paintStatus', 'repairPlan', 'recheckKind', 'startRepair', 'startInstall'].map(n => cut(src, n)).join('\n')}\nreturn { kindInstallState, paintKinds, paintStatus, startInstall };`)(...Object.values(names));
  const snap = { kind, kindLabel: 'DSH', modelCards: true, modelState: 'ready', modelLabel: 'M' };
  f.paintKinds(snap); f.paintStatus(snap);
  const press = async () => { f.startInstall(/data-f1-install="(\w+)"/.exec(status.innerHTML)[1]); f.paintStatus(snap); const during = status.innerHTML; for (let i = 0; i < 20; i++) await Promise.resolve(); f.paintStatus(snap); return { calls, notices, during, after: status.innerHTML }; };
  return { press, state: f.kindInstallState(button), status: status.innerHTML, tone: status.dataset.tone, row: end.innerHTML, inMissing: button.parentElement === missingList, missingCount: groupMissing.count.textContent, installed: button.dataset.installed };
}

test('本机 Node 24.14.0、DSH 0.3.0-rc.4 要 24.22.3：不说未安装、不进未安装列表，写明 Node 太低并给修复按钮', () => {
  const verdict = onNode('24.14.0'); assert.equal(verdict.verdict, 'too-old');
  const p = paint(verdict);
  assert.doesNotMatch(p.status, /未安装/);
  assert.equal(p.inMissing, false); assert.equal(p.missingCount, '0');
  assert.match(p.status, /DSH 已安装，但需要处理：本机 Node 是 24\.14，DSH 0\.3\.0-rc\.4 要 24\.22 以上。/);
  assert.match(p.status, /data-f1-install="deepseek">查看并修复</); assert.equal(p.tone, 'warn');
  assert.match(p.row, /lc-f1-dot warn" title="本机 Node 是 24\.14/); assert.match(p.row, /data-f1-install="deepseek">修复</);
  assert.equal(p.installed, '0', '建群等处仍按「现在用不了」处理');
});

test('程序损坏：不说未安装，写明缺文件，红点加修复按钮', () => {
  const verdict = missingFile(); assert.equal(verdict.verdict, 'broken');
  const p = paint(verdict);
  assert.doesNotMatch(p.status, /未安装/); assert.equal(p.inMissing, false);
  assert.match(p.status, /DSH 已安装，但需要处理：DSH 缺文件，启动时报找不到模块/); assert.match(p.status, /查看并修复/);
  assert.equal(p.tone, 'bad'); assert.match(p.row, /lc-f1-dot bad/);
});

test('真没装：仍是「未安装」加安装按钮；修好后恢复正常', () => {
  const none = paint({ verdict: 'not-found', reason: '这台电脑上没找到 DSH' });
  assert.equal(none.state, 'missing'); assert.equal(none.inMissing, true); assert.equal(none.missingCount, '1');
  assert.match(none.status, /DSH 未安装。安装完成后即可启动。/); assert.match(none.status, /data-f1-install="deepseek">安装</); assert.match(none.row, />安装</);
  for (const v of ['ok', 'unavailable']) { const p = paint({ verdict: v, reason: 'x' }); assert.notEqual(p.state, 'repair', v); assert.equal(p.inMissing, false); assert.match(p.status, /M 可用/); }
});

test('有就地安装按钮的（Kimi 版本太低）：按钮写「重新安装」', () => {
  assert.match(paint({ verdict: 'too-old', reason: 'Kimi 是 v1.0.0，最低要 v2.0.0' }, { kind: 'kimi', inline: { hidden: false } }).status, /data-f1-install="kimi">重新安装</);
});

// 每家的按钮文字和点下去发生的事要一致（审查：以前 Kimi、pi、Antigravity 点了没反应）。
const BROKEN = kind => classify({ spec: { id: kind, label: NAMES[kind] }, form: { kind: 'exe', exe: 'x.exe' }, trial: { code: 1, stdout: '', stderr: 'boom', ms: 5 } });
test('点「查看并修复」：pi、DSH、Claude Code 打开体检里自己那一行', async () => {
  for (const [kind, focus] of [['pi', 'pi'], ['deepseek', 'dsh'], ['claude', 'claude']]) {
    const p = paint(BROKEN(kind), { kind, inline: { hidden: true, disabled: false } }); assert.match(p.status, />查看并修复</, kind);
    assert.deepEqual((await p.press()).calls, ['envCheck:' + focus], kind);
  }
});
test('pi 有就地安装按钮时写「重新安装」，点了就装', async () => {
  let clicked = 0; const p = paint(BROKEN('pi'), { kind: 'pi', inline: { hidden: false, disabled: false, click() { clicked++; this.disabled = false; } } });
  assert.match(p.status, />重新安装</); const r = await p.press(); assert.equal(clicked, 1); assert.deepEqual(r.calls, []);
});
test('pi 缺文件：体检那一行给「一键安装 pi」，不是只剩手动选择', () => {
  const { fixes } = require('../core/harness-locator/verdict'), { SPECS } = require('../core/harness-locator/specs');
  const acts = (id, reasonCode) => fixes(SPECS.find(s => s.id === id), { verdict: 'broken', reasonCode }).map(f => f.act);
  assert.equal(acts('pi', 'missing-core')[0], 'pi-install'); assert.equal(acts('dsh', 'missing-core')[0], 'harness-repair');
});
test('Kimi 损坏：就地按钮藏着也直接重装，期间显示正在装，装完再检测并说结果', async () => {
  let installs = 0; const controller = { installKimiFromLaunch: async () => { installs++; return true; } }, hidden = { hidden: true, disabled: false };
  const good = paint(BROKEN('kimi'), { kind: 'kimi', inline: hidden, controller, selected: false, located: { verdict: 'ok' } });
  assert.match(good.status, />重新安装</); const r = await good.press();
  assert.equal(installs, 1); assert.deepEqual(r.calls, ['select', 'harness:locate:kimi']); assert.match(r.during, /正在重新安装 Kimi Code，装好后自动检测/); assert.doesNotMatch(r.during, /<button/);
  assert.deepEqual(r.notices.at(-1), ['Kimi Code 能用了', '']);
  const still = await paint(BROKEN('kimi'), { kind: 'kimi', inline: hidden, controller }).press();
  assert.match(still.notices.at(-1)[0], /Kimi Code 还是用不了：运行出错/); assert.match(still.after, />重新安装</, '没修好按钮要能再点');
  const failed = await paint(BROKEN('kimi'), { kind: 'kimi', inline: hidden, controller: { installKimiFromLaunch: async () => undefined } }).press();
  assert.deepEqual([failed.calls, failed.notices], [[], []], '没装成的原因由安装流程报，不再重复检测');
});
test('Antigravity：Hub 装不了就照实说，按钮只写「重新检测」，点了真去检测', async () => {
  const p = paint(BROKEN('gemini'), { kind: 'gemini' });
  assert.match(p.status, /请按官方说明重新安装，装好后点「重新检测」。/); assert.match(p.status, />重新检测</); assert.doesNotMatch(p.status + p.row, /修复|安装</);
  const r = await p.press(); assert.deepEqual(r.calls, ['harness:locate:antigravity']); assert.match(r.notices[0][0], /正在重新检测/); assert.match(r.notices[1][0], /还是用不了/);
  assert.match(read('launch-f1.js'), /if \(api\.kindState\(kind\) === 'repair' && api\.repairPlan\?\.\(kind\) === 'manual'\) return;/, '不挂「修好后自动开会话」');
  assert.match(read('company-api-settings.js'), /!\['kimi', 'gemini'\]\.includes\(button\.dataset\.kind\) && \['broken', 'too-old'\]/, '这两家点卡片照常选中');
});

test('建群面板：装了但用不了的单独列「需要处理」，不进「未安装」', () => {
  const src = read('meeting-create-modal.js'), at = src.indexOf('function _f2Kinds()'), kinds = ['codeagent', 'deepseek-acp', 'claude', 'kimi'];
  const f = new Function('_groupKinds', 'HARNESS_PROBE_KINDS', '_kindAvailable', 'window', `${src.slice(at, src.indexOf('\n}\n', at) + 3)}\nreturn _f2Kinds;`)(() => kinds, [], k => k === 'codeagent', { LaunchF1: { kindState: k => (['deepseek', 'kimi'].includes(k) ? 'repair' : 'missing') } });
  assert.deepEqual(f(), { ready: ['codeagent'], repair: ['deepseek-acp', 'kimi'], missing: ['claude'] });
  assert.match(src, /id="mcm-f2-repair-head" hidden><span>需要处理</); assert.match(src, /id="mcm-f2-repair" role="group" aria-label="已安装但需要处理的 AI"/);
});

test('英文界面：各种原因连同整句都不夹中文', t => {
  const before = i18n.getLanguage(); i18n.setLanguage('en'); t.after(() => i18n.setLanguage(before));
  const spec = { id: 'dsh', label: 'DSH', minVersion: '2.0.0' }, exe = { kind: 'exe', exe: 'C:/x/dsh.cmd', file: 'C:/x/dsh.cmd' }, run = o => classify({ spec, form: exe, trial: { code: 1, stdout: '', stderr: '', ms: 5, ...o } });
  const reasons = [onNode('24.14.0'), onNode('24.22.1'), missingFile(), classify({ spec, form: { kind: 'placeholder', file: 'C:/x/dsh.exe' } }), classify({ spec, form, node: { none: true, required: '24.22.3' } }),
    run({ stderr: 'blocked by your administrator' }), run({ stderr: 'not a valid Win32 application' }), run({ code: 9009 }), run({ errno: 'ENOENT' }), run({ code: 0 }), run({ code: 3 }), run({ code: null }), run({ code: 0, stdout: 'v1.2.3' })].map(v => { assert.ok(['too-old', 'broken'].includes(v.verdict)); return v.reason; });
  const { dshCompanions, companions } = require('../core/harness-locator/launch'), { describeRuntimeIssue } = require('../core/dsh-cli-profile');
  reasons.push(dshCompanions({ kind: 'cmd' }, '1.2.3').reason, dshCompanions({ kind: 'cmd' }, '').reason, companions({ hook: 'pi' }, { kind: 'node', pkg: { name: '@mariozechner/pi-coding-agent', version: '0.5.0' } }).reason);
  for (const version of ['1.0.0-htrunk.2', '0.3.0']) reasons.push(dshCompanions({ kind: 'node', script: 'C:/none/node_modules/@deepseek-ai/dsh/lib/bin.js', pkg: { name: '@deepseek-ai/dsh', version, dir: 'C:/none/node_modules/@deepseek-ai/dsh' } }, version).reason);
  reasons.push(describeRuntimeIssue({ state: 'tui-no-core', tui: { root: 'C:/npm', version: '0.21.4' } }), 'DSH 的安装不完整：bin missing',
    '找到了你装的 DSH v1.2.3（压缩包或源码版），但还没构建完整（缺 3 个内置插件）。请在它的目录里运行 pnpm install 和 pnpm run build', '找到了你装的 DSH 客户端 v1.2.3，但本机的 Node 24.1.0 跑不起来，要 24.9 以上',
    'DSH v0.3.0 能运行，但按 Hub 会话的方式组装失败：boom；点「一键补齐」由 Hub 装配套的一份', 'DSH v1.0.0-htrunk.2 能运行，但按 Hub 会话的方式组装失败：没有输出（公司内部源的改造版少了一些依赖）；点「一键补齐」由 Hub 装配套的一份');
  reasons.push(...reasons.map(x => `你指定的 C:\\tools\\dsh.cmd 跑不起来：${x}`));
  for (const reason of reasons) {
    const local = hxView.reasonLocal(reason); assert.doesNotMatch(local, /[\u3400-\u9fff]/, reason);
    const p = paint({ verdict: 'broken', reason }); assert.match(p.status, /DSH is installed but needs attention: /); assert.doesNotMatch(p.status.replace(/<button.*?<\/button>/g, '') + p.row.replace(/>[^<]*</g, '><'), /[\u3400-\u9fff]/, reason);
  }
  for (const label of ['查看并修复', '重新安装', '重新检测', '修复', '需要处理', '去处理', '已安装但需要处理的 AI']) assert.doesNotMatch(i18n.translate(label), /[\u3400-\u9fff]/, label);
});

test('只差补丁号时把版本写全', () => {
  assert.equal(onNode('24.22.1').reason, '本机 Node 是 24.22.1，DSH 0.3.0-rc.4 要 24.22.3 以上');
});

test('快捷图标和自动开会话：需要处理的和没装的一样先去修，不直接开', () => {
  assert.match(read('sidebar-quick-launch.js'), /if \(\['missing', 'repair'\]\.includes\(state\(kind\)\)\) \{ f1\(\)\.installKind\(kind\); return false; \}/);
  assert.match(read('launch-f1.js'), /if \(\['missing', 'repair'\]\.includes\(api\.kindState\(kind\)\) \|\| blockingLayerOpen\(\)/);
});
