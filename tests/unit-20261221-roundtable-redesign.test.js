'use strict';
// 圆桌界面重做（2026-12-21，用户反馈：底部操作区占掉近一半、按钮难看、要全屏）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const ui = read('renderer/web-roundtable-ui.js');
const css = read('renderer/styles/web-sessions.css');
const wrtCss = css.slice(css.indexOf('/* ── 圆桌群聊主界面'));
const cut = (from, to) => { const i = ui.indexOf(from), j = ui.indexOf(to, i); assert.ok(i > 0 && j > i, `找得到 ${from}`); return ui.slice(i, j); };

test('重做前的操作一个不少：圆桌、轮次、回答、下一轮四组入口都有按钮和处理', () => {
  for (const act of ['new', 'edit-members', 'export', 'remove', 'close', 'copy-round', 'handoff-codeagent', 'latest-round',
    'toggle-preset', 'save-preset', 'reset-preset', 'preview-prompts', 'close-preview', 'stop-all', 'submit-round', 'start', 'cancel-setup',
    'fullscreen', 'toggle-history', 'toggle-menu', 'cancel-preset']) {
    assert.ok(ui.includes(`data-wrt="${act}"`), `缺按钮 ${act}`);
    assert.ok(ui.includes(`act === '${act}'`), `缺处理 ${act}`);
  }
  const actions = cut('function jobActionsHtml(', 'function renderAnswerArticle(');
  for (const act of ['view', 'resend', 'accept', 'reread', 'stop', 'copy', 'quote-next', 'force', 'skip']) assert.ok(actions.includes(`btn('${act}'`), `回答缺操作 ${act}`);
  for (const attr of ['data-wrt-mode', 'data-wrt-set-style', 'data-wrt-set-depth', 'data-wrt-lead', 'data-wrt-fresh', 'data-wrt-open-member', 'data-wrt-lite']) assert.ok(ui.includes(attr), attr);
});

// 真跑 jobActionsHtml，核对每种状态第一个按钮就是此刻该点的那个。
function actionsFor(job, exists = true) {
  const src = cut("const REREADS = new Set(", '\n    function renderAnswerArticle(');
  const ACTIVE = new Set(['queued', 'preparing', 'sending', 'sent', 'streaming', 'unconfirmed']);
  const html = new Function('ACTIVE', 'memberOf', 'jobBusy', `${src}\nreturn jobActionsHtml;`)(ACTIVE, () => ({ exists }), job.busy ? new Map([['j', { act: job.busy }]]) : new Map())({}, { id: 'j', text: '', error: '', ...job });
  return [...html.matchAll(/<button type="button" class="([^"]+)" data-wrt-job="([^"]+)"([^>]*)>([^<]+)</g)].map(m => ({ cls: m[1], act: m[2], attrs: m[3], label: m[4] }));
}

test('四种状态的操作：主按钮最多一个，且排在最前', () => {
  const cases = [
    [{ status: 'done', text: '答' }, null, ['copy', 'quote-next', 'view', 'reread']],
    [{ status: 'streaming', text: '答' }, null, ['stop', 'copy', 'quote-next', 'view', 'skip']],
    [{ status: 'error', error: '网页没有回应' }, 'resend', ['resend', 'view', 'reread', 'force', 'skip']],
    [{ status: 'error', error: '该网页尚未登录。' }, 'view', ['view', 'resend', 'reread', 'force', 'skip']],
    [{ status: 'attention', text: '答' }, 'accept', ['accept', 'reread', 'copy', 'quote-next', 'view', 'force', 'skip']],
    [{ status: 'attention' }, 'reread', ['reread', 'view', 'force', 'skip']],
    [{ status: 'attention', recoveryRequired: true }, 'view', ['view', 'reread', 'force', 'skip']],
    [{ status: 'attention', recoveryRequired: true, allowSelection: true }, 'view', ['view', 'copy-answer', 'reread', 'force', 'skip']],
    [{ status: 'attention', recoveryRequired: true, allowSelection: true, text: '半截' }, 'view', ['view', 'copy-answer', 'accept', 'reread', 'copy', 'quote-next', 'force', 'skip']],
    [{ status: 'sent', reextracting: true, busy: 'reread' }, null, ['stop', 'view', 'skip']],
  ];
  for (const [job, primary, expected] of cases) {
    const got = actionsFor(job);
    assert.deepEqual(got.map(b => b.act), expected, JSON.stringify(job));
    const main = got.filter(b => b.cls === 'wrt-primary');
    assert.deepEqual(main.map(b => b.act), primary ? [primary] : []);
    if (primary) assert.equal(got[0].act, primary);
  }
  assert.ok(!actionsFor({ status: 'done', text: '答' }, false).some(b => b.act === 'view'), '网页已关闭时不出打开原网页');
});

test('重新提取点下去立刻变「提取中…」，这位成员的其他按钮一起停用', () => {
  const got = actionsFor({ status: 'attention', text: '答', busy: 'reread' });
  assert.equal(got.find(b => b.act === 'reread').label, '提取中…');
  assert.ok(got.every(b => b.attrs.includes('disabled')));
});

test('输入框是常驻节点：各重画函数都不生成它，流式刷新不会打断打字', () => {
  assert.equal(ui.split('<textarea class="wrt-draft-input"').length, 2, '只在骨架里建一次');
  assert.doesNotMatch(cut('function paintComposer(', 'async function submitRound('), /wrt-draft-input/);
});

test('全屏与会话全屏共用窗口通道；离开圆桌、打开原网页、交给 CodeAgent 前先退出', () => {
  assert.match(ui, /ipcRenderer\.invoke\('preview:set-immersive', on\)/);
  assert.match(ui, /ipcRenderer\.on\('preview:immersive-state', onImmersiveState\)/);
  assert.match(cut("if (act === 'handoff-codeagent')", 'await handoff.run('), /await setFullscreen\(false\)/);
  assert.match(cut("if (jobAct === 'view')", 'openWebSession(job.member)'), /await setFullscreen\(false\)/);
  assert.match(cut('  function close() {', '  function leave()'), /exitFullscreen\(\)/);
  assert.match(wrtCss, /\.wrt-fullscreen[^{]*\{[^}]*inset: 0 !important/);
});

test('样式只用 --hw-* 令牌，不写死颜色；输入区高度封顶', () => {
  assert.doesNotMatch(wrtCss, /#[0-9a-f]{3,8}\b(?![\w-]*[,\s{)])|rgba?\(/i);
  const vars = [...wrtCss.matchAll(/var\((--[\w-]+)/g)].map(m => m[1]);
  assert.deepEqual([...new Set(vars.filter(v => !v.startsWith('--hw-')))], []);
  const tokens = read('renderer/styles/hw-tokens.css');
  for (const v of new Set(vars)) assert.ok(tokens.includes(`${v}:`), `${v} 没有定义`);
  assert.match(wrtCss, /\.wrt-composer \{[^}]*max-height: 45%/);
});

test('状态、尺寸类名都带圆桌前缀：裸的 .ask 会撞上「问一下」侧栏的全局样式，标签被撑成整块白板', () => {
  for (const name of ['ask', 'run', 'err', 'mid', 'wide', 'danger']) {
    assert.doesNotMatch(wrtCss, new RegExp(`\\.${name}(?![\\w-])`), `样式里还有 .${name}`);
    assert.doesNotMatch(ui, new RegExp(`class="[^"$]*(?<![\\w-])${name}(?![\\w-])[^"$]*"|' ${name}'`), `界面里还有类名 ${name}`);
  }
});

test('后台接手重读后其他按钮放开：等网页加载时也能停止、跳过', () => {
  assert.ok(actionsFor({ status: 'sent', reextracting: true, busy: 'reread' }).every(b => !b.attrs.includes('disabled')));
  assert.ok(actionsFor({ status: 'sent', reextracting: true, busy: 'stop' }).every(b => b.attrs.includes('disabled')), '点了停止之后不能连点');
});

test('不能手选回答时不出「复制回答进圆桌」，主按钮改说「去原网页核对」', () => {
  assert.equal(actionsFor({ status: 'attention', recoveryRequired: true })[0].label, '去原网页核对');
  assert.equal(actionsFor({ status: 'attention', recoveryRequired: true, allowSelection: true })[0].label, '去原网页选回答');
});
test('重读失败带回的状态要收下；切到原网页只由 web-sessions-ui.js 判断，圆桌不重复跳', () => {
  assert.match(ui, /Object\.assign\(new Error\([^\n]+\), \{ state: result \}\)/);
  assert.match(ui, /if \(e\.state\?\.tables\) acceptData\(e\.state\);/);
  assert.doesNotMatch(ui, /afterReread/);
  assert.match(ui, /jobAct === 'copy-answer' \? \{ copyAnswer: true \} : \{\}/);
});
test('发起讨论失败时，提示词和预览弹层与状态保持一致：成功后才收起', () => {
  const s = cut('async function submitRound(', "root.addEventListener('click'");
  assert.ok(s.indexOf('editingPreset = false') > s.indexOf("await call('web-roundtable:ask'"));
});

// 真跑全屏这一段：窗口接口失败时，界面和窗口最终要对得上。
function fullscreenKit() {
  const src = cut('const fullscreenTarget = isSplit', "ipcRenderer.on('preview:immersive-state'");
  const settle = ui.match(/settleFullscreen: (visible => \{.*\}),/)[1];
  const native = { on: false, fail: false, calls: 0 }, windowState = { on: false, owner: null }, classes = new Set();
  const list = { toggle: (n, on) => { if (on) classes.add(n); else classes.delete(n); } };
  const ipcRenderer = { invoke: async (_ch, on) => { native.calls++; if (native.fail) return { ok: false, error: '测试' }; native.on = on; return { ok: true }; } };
  const surface = () => {
    const host = { hidden: false }, env = { isSplit: true, root: { classList: list }, host, windowState, document: { body: { classList: list } }, paint() {}, report() {}, ipcRenderer };
    return { host, ...new Function(...Object.keys(env), `let fullscreen=false,fullscreenPending=false,leftWhilePending=false,disposed=false;\n${src}\nreturn { setFullscreen, settle: ${settle}, dispose: () => { disposed = true; return setFullscreen(false); } };`)(...Object.values(env)) };
  };
  return { native, classes, surface };
}
const tick = () => new Promise(r => setTimeout(r, 5));
test('右分屏被别的页面盖住时退出全屏；窗口这次没退成，界面先还原，重新显示时再退', async () => {
  const { native, classes, surface } = fullscreenKit(), api = surface(), host = api.host;
  await api.setFullscreen(true);
  assert.ok(native.on && classes.has('wrt-fullscreen-active'));
  native.fail = true; host.hidden = true; api.settle(false); await tick();
  assert.ok(native.on, '窗口还在全屏'); assert.equal(classes.size, 0, '工具栏必须还回来');
  native.fail = false; host.hidden = false; api.settle(true); await tick();
  assert.equal(native.on, false, '重新显示时补退一次');
  const before = native.calls; api.settle(true); await tick();
  assert.equal(native.calls, before, '状态一致时不多调窗口接口');
  await api.setFullscreen(true); host.hidden = true; api.settle(false); await tick();
  assert.equal(native.on, false, '正常情况收起就退出');
  assert.match(cut('      setVisible(v) {', '      updateStatus()'), /surface\.settleFullscreen\(v\)/);
});

test('全部停止只解锁这一场的重读，不碰别的圆桌', () => {
  const loop = ui.match(/for \(const \[id, b\] of \[\.\.\.jobBusy\]\).*;/)[0];
  const jobBusy = new Map([['甲', { act: 'reread', table: 't1' }], ['乙', { act: 'reread', table: 't2' }], ['丙', { act: 'resend', table: 't1' }]]);
  new Function('jobBusy', 'REREADS', 'stopping', loop)(jobBusy, new Set(['reread']), 't1');
  assert.deepEqual([...jobBusy.keys()], ['乙', '丙']);
});

test('右分屏销毁时窗口没退成：下一块圆桌显示时补退；别的圆桌正占着全屏时不误退', async () => {
  const { native, classes, surface } = fullscreenKit(), a = surface(), b = surface();
  await a.setFullscreen(true);
  b.settle(true); await tick();
  assert.ok(native.on, 'a 正全屏，b 显示不影响它');
  native.fail = true; await a.dispose();
  assert.ok(native.on); assert.equal(classes.size, 0);
  native.fail = false; b.settle(true); await tick();
  assert.equal(native.on, false);
});
test('没退成全屏时不打开会被盖住的窗口', () => {
  for (const [from, to] of [["if (act === 'handoff-codeagent')", 'await handoff.run('], ["if (jobAct === 'view')", 'openWebSession(job.member)'], ['if (openMemberBtn)', 'openWebSession(webId)']])
    assert.match(cut(from, to), /await setFullscreen\(false\);\n\s+if \(fullscreen\) return;/, from);
});
