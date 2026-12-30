'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./e2e-annual-badges-story-cdp');

const tick = () => new Promise(resolve => setImmediate(resolve));
const draft = () => ({
  id: 'merits:2031', at: 700, agent: 'offline', scopeFrom: '2031-02-03', scopeTo: '2031-12-20',
  usedImports: true, peerCount: 8, msgCount: 1234, hasNewer: true, caveat: '仅覆盖部分对话。', summary: '今年协助排查采集问题。',
  items: ['breakthrough', 'expertise', 'enablement'].map((category, i) => ({
    category, title: ['定位记录缺失', '讲解采集参数', '整理操作手册'][i], context: '联调时缺少数据。', action: '比对两次导出。',
    evidence: '同事已调整配置。', verifyNote: '确认是否补全。', refs: ['1:s4', '2:s9'], months: [3, 11],
  })),
});

// 通过页面的真实点击和变更事件验证。模型、账号、剪贴板只用内存样例。
async function setup(t, saved = false) {
  const f = fixture(), events = {}, nodes = {}, prompts = [];
  f.st.season.year = 2031;
  if (saved) f.st.merits = draft();
  f.choice = { mode: 'api', source: 'personal', model: 'offline' };
  t.mock.method(require('../renderer/annual-badges-modal'), 'createBadgeModal', () => ({
    pick: async opts => { prompts.push(opts); return f.choice; },
    confirm: async opts => { prompts.push(opts); return f.confirm; }, close() {},
  }));
  const file = require.resolve('../renderer/annual-badges-page');
  delete require.cache[file];
  const element = () => ({
    style: {}, setAttribute() {}, replaceChildren() {}, addEventListener(type, fn) { events[type] = fn; },
    querySelector: sel => nodes[sel], querySelectorAll: () => [],
  });
  for (const name of ['main', 'right', 'year', 'season', 'greetings', 'share', 'import', 'cli-strip']) nodes['[data-ab-' + name + ']'] = element();
  const document = { body: { classList: new Set(), append() {} }, getElementById: () => null, createElement: element, addEventListener() {} };
  document.body.classList.remove = document.body.classList.delete;
  const window = { addEventListener() {}, removeEventListener() {} };
  const { invoke, on } = f.ipcRenderer;
  f.ipcRenderer.on = (channel, fn) => { if (channel === 'annual-badges:changed') f.emit = info => fn({}, info); on(channel, fn); };
  f.ipcRenderer.invoke = async (channel, req) => {
    if (req.action === 'merits-start') f.st.jobs = [{ id: 'writing', kind: 'merits', state: 'running', step: 'local', startedAt: Date.now() }];
    if (req.action === 'merits-remove') { f.st.merits = null; f.st.jobs = []; }
    const response = await invoke(channel, req);
    return req.action === 'check' && f.check ? f.check : response;
  };
  const page = require(file).createAnnualBadgesPage({ document, window, ipcRenderer: f.ipcRenderer, showMessage: m => f.messages.push(m) });
  t.after(() => { page.close(); delete require.cache[file]; });
  const click = async (ab, data = {}) => {
    const b = { dataset: { ab, ...data } };
    events.click({ target: { closest: () => b } });
    await tick();
  };
  await page.open();
  await click('tab', { tab: 'self' });
  const r = f.st.top.result;
  r.report = { persona: { name: '昼快起简', line: '短句回复', dims: [] }, reply: { ms: 1200 }, week: [1, 2, 3, 4, 5, 6, 7], phrases: [], chars: 128, avg: 9 };
  const update = async () => { f.refresh(); await tick(); };
  await update();
  const select = (view = 'merits') => click('merits-view', { view });
  const act = (action, data) => click('merits-' + action, { ...(f.st.merits && { id: f.st.merits.id, at: String(f.st.merits.at) }), ...data });
  return Object.assign(f, { prompts, click, act, update, select, page, html: () => nodes['[data-ab-main]'].innerHTML });
}

test('默认沟通画像，保留本机和 AI 分享，切换到当年私密引导且换号复位', async t => {
  const f = await setup(t);
  assert.match(f.html(), /share-persona.*分享我的画像/s);
  assert.match(f.html(), /aria-pressed="true">沟通画像.*隐形战功（述职素材）.*ab-why.*请 AI 写十佳故事与画像/s);
  f.st.top.result.self = { strengths: [{ t: '倾听', basis: '先提问' }], blindspots: [] };
  await f.update();
  assert.match(f.html(), /share-self.*沟通画像.*你的长处/s);
  await f.select();
  assert.match(f.html(), /高频工作私聊.*仅本机私密保存，不出公开海报.*请 AI 整理 2031 隐形战功/s);
  assert.doesNotMatch(f.html(), /share-|postcard|明信片|分享我的画像/);
  f.st.who = 'other'; await f.update();
  assert.match(f.html(), /aria-pressed="true">沟通画像/);
  await f.select(); await f.click('tab', { tab: 'top' }); await f.click('tab', { tab: 'self' });
  assert.match(f.html(), /share-self/);
});

test('取消选模不发请求，确认后按本人启动，流式阶段与取消只对应战功任务', async t => {
  const f = await setup(t), choice = f.choice;
  await f.select(); f.calls.length = 0; f.choice = null;
  await f.act('start');
  assert.deepEqual(f.calls, []);
  assert.match(f.prompts[0].description, /前 10 位.*最多 1 万字.*同事姓名已脱敏.*密码、口令先打码.*仅本机私密保存.*不生成公开海报/);
  f.choice = choice; await f.act('start');
  assert.deepEqual(f.calls[0], { action: 'merits-start', who: 'viewer', choice, png: false });
  assert.match(f.html(), /正在筛选工作对话片段.*data-ab-elapsed.*已用.*data-ab="cancel" data-id="writing"/s);
  Object.assign(f.st.jobs[0], { step: 'model', chars: 356, raw: '未核实原文' }); await f.update();
  assert.match(f.html(), /正在提炼关键贡献……（已写 356 字）/);
  assert.doesNotMatch(f.html(), /未核实原文|merits-start/);
  f.st.jobs[0].step = 'verify'; await f.update();
  assert.match(f.html(), /正在核对依据与防夸大/);
  await f.click('cancel', { id: 'writing' });
  assert.deepEqual(f.calls.find(c => c.action === 'cancel'), { action: 'cancel', id: 'writing', png: false });
  assert.match(f.html(), /merits-start/);
});

test('私密草稿支持四段、分类与折叠依据，不生成公开分享入口，模型文本转义', async t => {
  const f = await setup(t, true);
  f.st.merits.items[0].context = '<img src=x>';
  await f.update(); await f.select();
  assert.match(f.html(), /仅本机私密保存 · 不提供公开分享图.*有新记录，可重整.*2031-02-03 至 2031-12-20.*8 位伙伴.*1,234 条.*含导入记录.*仅覆盖部分对话.*年度个人亮点.*今年协助/s);
  assert.match(f.html(), /全部.*啃下的难题.*被求助专长.*隐形推进/s);
  assert.match(f.html(), /背景与问题.*&lt;img src=x&gt;.*我的动作.*记录中可见进展\/结果.*待本人核实.*<details><summary>看看记忆依据（涉及 3、11 月 · 2 个片段）.*伙伴 1 的第 4 段/s);
  assert.doesNotMatch(f.html(), /<img|share-|postcard|明信片|分享图片/);
  assert.equal(f.html().match(/复制这条/g).length, 3);
  await f.act('filter', { category: 'expertise' });
  assert.match(f.html(), /讲解采集参数.*data-i="1"/s);
  assert.doesNotMatch(f.html(), /定位记录缺失|整理操作手册/);
});

test('每次复制先核对 id 和 at，单条按原序号，整份无视筛选且保留核实说明', async t => {
  const f = await setup(t, true);
  await f.select(); await f.act('filter', { category: 'expertise' });
  f.calls.length = 0;
  await f.act('copy', { i: '1' }); await f.act('copy');
  const check = { action: 'check', id: 'merits:2031', at: 700, png: false };
  assert.deepEqual(f.calls.filter(c => c.action), [check, check]);
  const [, one, , all] = f.calls;
  assert.equal(one.channel, 'clipboard:write-text'); assert.equal(all.channel, one.channel);
  assert.match(one.text, /^### 讲解采集参数.*待本人核实.*确认是否补全/s);
  assert.doesNotMatch(one.text, /定位记录缺失|整理操作手册/);
  assert.match(all.text, /^# 2031 年度述职草稿.*年度个人亮点.*## 啃下的难题.*定位记录缺失.*讲解采集参数.*整理操作手册/s);
  assert.equal(all.text.match(/待本人核实/g).length, 3);
  assert.doesNotMatch(all.text, /1:s4|伙伴 1|offline|<[^>]*>/);
});

for (const change of ['换号', '删除', '替换']) test('复制核对期间' + change + '，即使旧核对成功也不写剪贴板', async t => {
  const f = await setup(t, true);
  await f.select();
  let resolve;
  f.check = new Promise(done => { resolve = done; });
  await f.act('copy', { i: '0' }); await f.act('copy');
  assert.equal(f.calls.filter(c => c.action === 'check').length, 2);
  if (change === '换号') f.st.who = 'other';
  if (change === '删除') f.st.merits = null;
  if (change === '替换') f.st.merits.at++;
  await f.update(); resolve({ ok: true }); await tick();
  assert.ok(!f.calls.some(c => c.channel === 'clipboard:write-text'));
});

test('后端拒绝过期稿件时停止复制，重新整理失败保留旧稿，确认才删除', async t => {
  const f = await setup(t, true);
  await f.select();
  f.check = { ok: false, error: '稿件已失效' }; await f.act('copy');
  assert.equal(f.messages.at(-1), '稿件已失效');
  assert.ok(!f.calls.some(c => c.channel === 'clipboard:write-text'));
  await f.act('start');
  assert.match(f.prompts.at(-1).description, /成功后才会替换旧稿/);
  assert.match(f.html(), /正在筛选.*定位记录缺失/s);
  Object.assign(f.st.jobs[0], { state: 'failed', error: '素材不足' }); await f.update();
  assert.match(f.html(), /素材不足.*上一份草稿已保留.*定位记录缺失/s);
  await f.act('remove');
  assert.match(f.prompts.at(-1).title, /删除隐形战功/);
  assert.ok(!f.calls.some(c => c.action === 'merits-remove'));
  f.confirm = true; await f.act('remove');
  assert.deepEqual(f.calls.find(c => c.action === 'merits-remove'), { action: 'merits-remove', who: 'viewer', png: false });
  assert.doesNotMatch(f.html(), /定位记录缺失/);
});

test('仅在年度徽章关闭且非静默时通知完成', async t => {
  const f = await setup(t);
  const finished = { kind: 'merits' };
  f.emit({ finished }); await tick();
  f.page.close();
  f.emit({ finished: { ...finished, quiet: true } }); await tick();
  assert.deepEqual(f.messages, []);
  f.emit({ finished }); await tick();
  assert.deepEqual(f.messages, ['隐形战功整理好了，在「我的画像」里查看']);
});
