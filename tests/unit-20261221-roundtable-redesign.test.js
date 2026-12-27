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
  for (const act of ['new', 'edit-members', 'export', 'remove', 'close', 'copy-round', 'handoff-codeagent', 'prev-round', 'next-round', 'latest-round', 'toggle-view', 'toggle-mode', 'unfold-all',
    'toggle-preset', 'save-preset', 'reset-preset', 'preview-prompts', 'close-preview', 'stop-all', 'submit-round', 'start', 'cancel-setup',
    'fullscreen', 'toggle-history', 'toggle-menu', 'cancel-preset']) {
    assert.ok(ui.includes(`data-wrt="${act}"`) || ui.includes(`iconAct('${act}'`) || ui.includes(`item('${act}'`), `缺按钮 ${act}`);
    assert.ok(ui.includes(`act === '${act}'`), `缺处理 ${act}`);
  }
  const actions = cut('function jobParts(', 'const iconsHtml');
  for (const act of ['view', 'resend', 'accept', 'reread', 'stop', 'copy', 'quote-next', 'force', 'skip']) assert.match(actions, new RegExp(`(btn|iconBtn)\\('${act}'`), `回答缺操作 ${act}`);
  for (const attr of ['data-wrt-mode', 'data-wrt-view', 'data-wrt-focus', 'data-wrt-rail', 'data-wrt-fold-col', 'data-wrt-left-col', 'data-wrt-expand', 'data-wrt-unquote', 'data-wrt-set-depth', 'data-wrt-lead', 'data-wrt-fresh', 'data-wrt-open-member', 'data-wrt-lite']) assert.ok(ui.includes(attr), attr);
});

// 真跑 jobActionsHtml，核对每种状态第一个按钮就是此刻该点的那个。
function actionsFor(job, exists = true) {
  const src = cut("const REREADS = new Set(", '\n    const iconsHtml');
  const ACTIVE = new Set(['queued', 'preparing', 'sending', 'sent', 'streaming', 'unconfirmed']);
  const html = new Function('data', 'icon', 'jobMenu', 'ACTIVE', 'memberOf', 'jobBusy', 'charCount', `${src}\nreturn jobActionsHtml;`)({ autoPassGate: 'allow' in job ? job.allow : true }, () => '<svg></svg>', '', ACTIVE, () => ({ exists, gateTries: job.tries || 0 }), job.busy ? new Map([['j', { act: job.busy }]]) : new Map(), t => String(t).length)({}, { id: 'j', text: '', error: '', ...job });
  return [...html.matchAll(/<button type="button" class="([^"]+)" data-wrt-job="([^"]+)"([^>]*)>(?:([^<]+)<|<svg)/g)].map(m => ({ cls: m[1], act: m[2], attrs: m[3], label: m[4] || /aria-label="([^"]+)"/.exec(m[3])[1], icon: !m[4], inMenu: html.indexOf('role="menu"') >= 0 && m.index > html.indexOf('role="menu"') }));
}

test('四种状态的操作：主按钮最多一个，且排在最前', () => {
  const cases = [
    [{ status: 'done', text: '答' }, null, ['copy', 'quote-next', 'view', 'reread']],
    [{ status: 'streaming', text: '答' }, null, ['skip', 'stop', 'copy', 'quote-next', 'view']],
    [{ status: 'error', error: '网页没有回应' }, 'resend', ['resend', 'skip', 'view', 'reread', 'force']],
    [{ status: 'error', error: '该网页尚未登录。' }, 'view', ['view', 'resend', 'skip', 'reread', 'force']],
    [{ status: 'attention', text: '答' }, 'accept', ['accept', 'reread', 'manual', 'skip', 'copy', 'quote-next', 'view', 'force']],
    [{ status: 'attention' }, 'reread', ['reread', 'manual', 'skip', 'view', 'force']],
    [{ status: 'attention', recoveryRequired: true }, 'reread', ['reread', 'manual', 'skip', 'view', 'force']],
    [{ status: 'attention', recoveryRequired: true, allowSelection: true }, 'reread', ['reread', 'manual', 'copy-answer', 'skip', 'view', 'force']],
    [{ status: 'attention', recoveryRequired: true, allowSelection: true, text: '半截' }, 'accept', ['accept', 'reread', 'manual', 'copy-answer', 'skip', 'copy', 'quote-next', 'view', 'force']],
    [{ status: 'sent', reextracting: true, busy: 'reread' }, null, ['skip', 'stop', 'view']],
    [{ status: 'skipped' }, null, ['manual', 'view']],
  ];
  for (const [job, primary, expected] of cases) {
    const got = actionsFor(job);
    assert.deepEqual(got.map(b => b.act), expected, JSON.stringify(job));
    for (const b of got.filter(x => ['manual','skip'].includes(x.act))) {
      assert.ok(!b.inMenu && !b.icon);
      assert.match(b.attrs,/data-wrt-tip="[^"]+"/);
    }
    const main = got.filter(b => b.cls === 'wrt-primary');
    assert.deepEqual(main.map(b => b.act), primary ? [primary] : []);
    if (primary) assert.equal(got[0].act, primary);
  }
  assert.ok(!actionsFor({ status: 'done', text: '答' }, false).some(b => b.act === 'view'), '网页已关闭时不出打开原网页');
});

test('答完的回答只露图标：复制、引用、原网页，其余收进「更多」；要用户处理时才出文字按钮（2026-12-22）', () => {
  const done = actionsFor({ status: 'done', text: '答' });
  assert.deepEqual(done.filter(b => !b.inMenu).map(b => [b.act, b.icon]), [['copy', true], ['quote-next', true], ['view', true]]);
  assert.deepEqual(done.filter(b => b.inMenu).map(b => b.act), ['reread']);
  for (const b of done.filter(x => x.icon)) assert.match(b.attrs, /title="[^"]+"/, '图标要有悬停名称');
  // 从「更多」里点了重新提取：菜单收起后，进度要露在外面
  const busy = actionsFor({ status: 'done', text: '答', busy: 'reread' }).find(b => b.act === 'reread');
  assert.deepEqual([busy.label, busy.inMenu], ['提取中…', false]);
});

test('自动放行没成功：第一个按钮是打开网页放行，旁边可以再自动试', () => {
  const got = actionsFor({ status: 'error', error: '公司网络拦截', gateBlocked: true });
  assert.deepEqual(got.slice(0, 2).map(b => [b.act, b.label, b.cls]), [['view', '打开网页放行', 'wrt-primary'], ['gate-retry', '再自动试一次', 'wrt-btn']]);
  assert.equal(got.filter(b => b.cls === 'wrt-primary').length, 1);
  assert.equal(got.find(b => b.act === 'resend').inMenu, true, '重新发送不和放行抢位置');
  const ask = actionsFor({ status: 'preparing', gateBlocked: true, gateConsent: true }).slice(0, 2);
  assert.deepEqual(ask.map(b => [b.act, b.label]), [['gate-allow', '以后自动放行'], ['view', '自己去点']], '没同意过时先问，不替用户点');
  for (const more of [{ tries: 3 }, { allow: false }, { gateManualOnly: true }, { gateReading: true }]) assert.ok(!actionsFor({ status: 'preparing', gateBlocked: true, ...more }).some(b => b.act === 'gate-retry'), JSON.stringify(more));
});

test('中文加粗在主界面的全局设置下显示为加粗，不露星号也不露标签', () => {
  // 12-22 绿区真机：主界面把正文里的 HTML 转成文字，自己插的 <strong> 会原样露出来。这里照搬主界面对 marked 的设置。
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const at = renderer.indexOf('marked.use({\n  renderer: {'), setup = renderer.slice(at, renderer.indexOf('\n});\n', at) + 5);
  assert.ok(at > 0 && setup.includes('&lt;'), '找到主界面的设置');
  const marked = new (require('marked').Marked)();
  new Function('marked', setup)(marked);
  const load = name => (name === 'marked' ? { marked } : name === 'dompurify' ? { sanitize: h => h } : require(path.join(__dirname, '..', 'renderer', name)));
  const markdown = new Function('require', 'esc', `${cut('const ANSWER_HTML =', 'function logoHtml(')}\nreturn markdown;`)(load, String);
  assert.match(markdown('**结论：先对齐基线。**\n\n1. 逐个看'), /^<p><strong>结论：先对齐基线。<\/strong><\/p>/);
  assert.match(markdown('**先对齐基线。**只看平均值'), /<strong>先对齐基线。<\/strong>只看平均值/);
  assert.match(markdown('结论是**“先扫负载”**再说'), /<strong>“先扫负载”<\/strong>再说/);
  assert.match(markdown('`a**b.**c`'), /<code>a\*\*b\.\*\*c<\/code>/);
  assert.match(markdown('正文里的 <b>标签</b>'), /&lt;b&gt;/);
});

test('自动放行开关：没问过显示未勾，勾选立即保存，保存失败退回原值，老主进程不出这一行', async () => {
  const src = cut("  let gateBox = null;", '  const splitSurfaces = new Set();');
  const box = { checked: false, disabled: false, addEventListener(_e, fn) { this.fire = fn; } }, field = { hidden: true };
  // 和真实页面一样：脚本执行时设置窗口还没进页面，加载完才有（12-23 绿区真机：开关行一直不出现）。
  let parsed = false, loaded;
  const env = { document: { getElementById: id => (!parsed ? null : id === 'cfg-roundtable-gate' ? box : field), addEventListener: (_e, fn) => { loaded = fn; } }, reports: [], sent: [], fail: false };
  const api = new Function('env', `let data = {}; const { document } = env; const report = e => env.reports.push(e.message);
    const call = async (ch, p) => { env.sent.push([ch, p]); if (env.fail) throw new Error('存不了'); return { autoPassGate: p.autoPassGate }; };
    const acceptData = next => { data = next; syncGateBox(); };\n${src}\nreturn { acceptData };`)(env);
  api.acceptData({ autoPassGate: null }); parsed = true; loaded(); assert.equal(field.hidden, false, '状态先到、设置窗口后到也要显示');
  api.acceptData({}); assert.equal(field.hidden, true);
  api.acceptData({ autoPassGate: null }); assert.deepEqual([field.hidden, box.checked], [false, false]);
  box.checked = true; await box.fire();
  assert.deepEqual(env.sent[0], ['web-roundtable:set-gate', { autoPassGate: true }]); assert.equal(box.checked, true);
  env.fail = true; box.checked = false; await box.fire();
  assert.deepEqual([box.checked, box.disabled, env.reports.length], [true, false, 1]);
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

test('核对失败始终可以补录，只有可核对选区才直接复制回答', () => {
  for (const allowSelection of [true,false]) {
    const buttons=actionsFor({status:'attention',recoveryRequired:true,allowSelection});
    assert.equal(buttons[0].label,'重新提取');
    assert.equal(buttons[1].label,'补录回答');
    assert.equal(buttons.some(b=>b.act==='copy-answer'),allowSelection);
    assert.ok(buttons.some(b=>b.act==='view'));
  }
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
    return { host, ...new Function(...Object.keys(env), `let fullscreen=false,fullscreenPending=false,leftWhilePending=false,fullscreenNext=null,disposed=false;\n${src}\nreturn { setFullscreen, settle: ${settle}, dispose: () => { disposed = true; return setFullscreen(false); } };`)(...Object.values(env)) };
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

test('回答正文当外部内容：控件、操作属性和样式都不放行，正文里的点击不算圆桌操作（审查发现，2026-12-22）', () => {
  const cfg = new Function(`${cut('const ANSWER_HTML = {', 'let md = null;')}\nreturn ANSWER_HTML;`)();
  assert.equal(cfg.ALLOW_DATA_ATTR, false);
  for (const tag of ['button', 'input', 'form', 'style', 'select']) assert.ok(cfg.FORBID_TAGS.includes(tag), tag);
  for (const attr of ['style', 'class', 'id']) assert.ok(cfg.FORBID_ATTR.includes(attr), attr);
  assert.match(ui, /addEventListener\('click', async event => \{\s+const t = event\.target;\s+if \(t\.closest\('\.wrt-md'\)\) return;/);
});

test('会随回答刷新的区域只改变了的节点，按下的按钮不会被换掉（审查发现，2026-12-22）', () => {
  for (const area of ['readingEl, html, true)', "+ menu, true)", "</footer>` : ''), true)"]) assert.ok(ui.includes(area), area);
});

test('全屏还没切完又点一次：这次点击不丢，以最后一次为准（绿区真机发现，2026-12-22）', async () => {
  const { native, surface } = fullscreenKit(), api = surface();
  await api.setFullscreen(true);
  const leaving = api.setFullscreen(false); void api.setFullscreen(true);
  await leaving; await tick();
  assert.equal(native.on, true, '退出途中再点进入，最后停在全屏');
  const again = api.setFullscreen(false); void api.setFullscreen(true); void api.setFullscreen(false);
  await again; await tick();
  assert.equal(native.on, false);
});
