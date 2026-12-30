'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Postcard = require('../renderer/annual-badges-postcard');
const { fixture } = require('./e2e-annual-badges-story-cdp');
const tick = () => new Promise(resolve => setImmediate(resolve));

// 沿用双人故事的合成十佳与事件入口，剪贴板、文件和模型请求只记录在内存。
async function setup(t, count = 0) {
  const f = fixture(), events = {}, nodes = {}, prompts = [], draws = [];
  const choice = { mode: 'api', source: 'personal', model: 'offline' };
  f.choice = choice;
  const draft = i => ({
    id: 'greeting:demo' + i + ':newyear:warm', at: 100 + i, name: f.st.top.result.people[i].name,
    account: 'partner-' + i, aliases: ['DEMO-' + i], occasion: 'newyear', tone: 'warm',
    hook: '一起核对第 ' + i + ' 张图', text: '新年再一起画图 ' + i,
  });
  if (count) f.st.greetings = Array.from({ length: count }, (_, i) => draft(i));
  t.mock.method(require('../renderer/annual-badges-modal'), 'createBadgeModal', () => ({
    pick: async opts => { prompts.push(opts); return f.choice; },
    confirm: async opts => { prompts.push(opts); return f.confirm; }, close() {},
  }));
  t.mock.method(Postcard, 'draw', async (_, canvas, model) => { draws.push(model); });
  const file = require.resolve('../renderer/annual-badges-page');
  delete require.cache[file];
  t.after(() => { delete require.cache[file]; });
  const element = () => ({
    style: {}, setAttribute() {}, focus() {}, contains() { return false; }, replaceChildren() { this.innerHTML = ''; },
    getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/png;base64,YQ==',
    addEventListener(type, fn) { events[type] = fn; },
    querySelector: sel => nodes[sel], querySelectorAll: () => [],
  });
  for (const s of ['main', 'right', 'year', 'season', 'greetings', 'share', 'note', 'canvas', 'scene', 'import', 'cli-strip']) nodes['[data-ab-' + s + ']'] = element();
  nodes['[data-ab="copy"]'] = element();
  const document = { body: { classList: new Set(), append() {} }, getElementById: () => null, createElement: element, addEventListener() {} };
  document.body.classList.remove = document.body.classList.delete;
  const window = { addEventListener() {}, removeEventListener() {}, atob };
  const origOn = f.ipcRenderer.on;
  const listeners = {};
  f.ipcRenderer.on = (ch, fn) => { listeners[ch] = fn; return origOn(ch, fn); };
  const page = require(file).createAnnualBadgesPage({ document, window, ipcRenderer: f.ipcRenderer, showMessage: m => f.messages.push(m) });
  t.after(() => page.close());
  await page.open();
  const click = async (ab, data = {}) => {
    const btn = { dataset: { ab, ...data } };
    events.click({ target: { closest: () => btn } }); await tick();
  };
  const gr = (action, i) => {
    const g = typeof i === 'number' ? f.st.greetings[i] : null;
    return click('greetings-' + action, g ? { id: g.id, at: String(g.at) } : i);
  };
  const layer = nodes['[data-ab-greetings]'];
  await click('tab', { tab: 'top' });
  await gr('open');
  return Object.assign(f, { click, gr, draft, prompts, draws, choice, layer, html: () => layer.innerHTML,
    emit: (ch, info) => listeners[ch]?.({}, info),
    head: nodes['[data-ab-right]'], share: nodes['[data-ab-share]'], canvas: nodes['[data-ab-canvas]'], note: nodes['[data-ab-note]'],
    esc: () => events.keydown({ key: 'Escape', stopPropagation() {} }),
    update: async () => { f.refresh(); await tick(); },
    named: async checked => { events.change({ target: { matches: () => true, dataset: { abOpt: 'name' }, checked } }); await tick(); },
  });
}

test('十佳和更多双入口，默认五人、清空与选择，选模取消不提交，确认精确发送范围', async t => {
  const f = await setup(t);
  assert.match(f.head.innerHTML, /greetings-open.*给老搭档拜个年.*share-top.*data-ab-menu.*greetings-open/);
  assert.match(f.html(), /给老搭档们拜个年.*绝不自动替你发消息/);
  assert.equal(f.html().match(/greetings-toggle/g).length, 10);
  assert.match(f.html(), /已选 5 位/);
  await f.gr('all'); assert.match(f.html(), /已选 10 位/);
  await f.gr('all'); assert.match(f.html(), /已选 0 位/);
  for (const i of [4, 1, 4, 7]) await f.gr('toggle', { account: 'demo-' + i });
  assert.match(f.html(), /已选 2 位/);
  await f.gr('occasion', { value: 'spring' }); await f.gr('tone', { value: 'brief' });
  const choice = f.choice;
  f.choice = null; f.calls.length = 0;
  await f.gr('start');
  assert.deepEqual(f.calls, []);
  assert.match(f.prompts.at(-1).description, /2 位.*复用已有故事.*3,500 字.*密码、口令先打码.*预计.*秒.*绝不自动发消息/);
  f.choice = choice; await f.gr('start');
  assert.deepEqual(f.calls[0], { action: 'greetings-start', who: 'viewer', accounts: ['demo-1', 'demo-7'], occasion: 'spring', tone: 'brief', choice, single: false, png: false });
  f.esc(); assert.ok(f.layer.hidden);
  await f.click('clear'); assert.match(f.prompts.at(-1).description, /双人故事、定制祝福、隐形战功、记忆问答、画像/);
});

test('进度中逐张展示，单人失败、相似提示和旧稿可以共存，取消只针对本次任务', async t => {
  const f = await setup(t);
  const job = { kind: 'greetings', id: 'batch', state: 'running', total: 5, done: 1, current: '云朵卷', startedAt: Date.now(), tone: 'warm', occasion: 'newyear' };
  f.st.jobs = [job]; f.st.greetings = [{ ...f.draft(0), similar: true, hook: '<img>' }]; await f.update();
  assert.match(f.html(), /第 2 \/ 5 位（云朵卷）.*已用/);
  assert.match(f.html(), /最佳接球手/); assert.match(f.html(), /共同记忆：&lt;img&gt;/);
  assert.match(f.html(), /措辞与另一位略接近，建议换一句/);
  assert.match(f.html(), /生成 \/ 更新选中 5 位/);
  f.st.greetings.push(f.draft(1)); job.failedAccounts = [{ name: '星辰花', reason: '本机对话太少' }]; await f.update();
  assert.match(f.html(), /星辰花：本机对话太少/); assert.match(f.html(), /新年再一起画图 1/);
  await f.gr('cancel', { id: 'batch' });
  assert.equal(f.calls.find(c => c.action === 'cancel').id, 'batch');
  assert.doesNotMatch(f.html(), /greetings-cancel/);
});

test('单条换一句经过确认，只重写这一位，失败保留旧稿，确认删除使用标准账号', async t => {
  const f = await setup(t, 2);
  await f.gr('rewrite', 1);
  assert.match(f.prompts.at(-1).title, /云朵卷.*换一句/);
  assert.deepEqual(f.calls.find(c => c.action === 'greetings-start'), { action: 'greetings-start', who: 'viewer', accounts: ['demo-1'], occasion: 'newyear', tone: 'warm', choice: f.choice, single: true, png: false });
  f.st.jobs = [{ kind: 'greetings', occasion: 'newyear', tone: 'warm', state: 'failed', error: '生成超时' }]; await f.update();
  assert.match(f.html(), /生成超时/); assert.match(f.html(), /新年再一起画图 1/);
  await f.gr('remove', 1); assert.ok(!f.calls.some(c => c.action === 'greetings-remove'));
  f.confirm = true; await f.gr('remove', 1);
  assert.deepEqual(f.calls.find(c => c.action === 'greetings-remove'), { action: 'greetings-remove', who: 'viewer', account: 'partner-1', occasion: 'newyear', tone: 'warm', png: false });
  await f.gr('tone', { value: 'witty' }); assert.doesNotMatch(f.html(), /新年再一起画图|生成超时/);
});

test('单条与全部复制都先逐份核对，切换账号或其中一张变更就停止', async t => {
  const f = await setup(t, 2), [a, b] = f.st.greetings;
  f.calls.length = 0;
  await f.gr('copy', 1); await f.gr('copy-all');
  assert.deepEqual(f.calls.map(c => c.action || c.channel), ['check', 'clipboard:write-text', 'check', 'check', 'clipboard:write-text']);
  assert.deepEqual(f.calls.filter(c => c.action === 'check').map(c => [c.id, c.at]), [b, a, b].map(g => [g.id, g.at]));
  assert.equal(f.calls[1].text, b.text); assert.equal(f.calls.at(-1).text, `【小木船】\n${a.text}\n\n【云朵卷】\n${b.text}`);
  let release;
  const invoke = f.ipcRenderer.invoke;
  f.ipcRenderer.invoke = (channel, r) => r?.action === 'check' && r.id === b.id ? new Promise(resolve => { release = resolve; }) : invoke(channel, r);
  f.calls.length = 0;
  await f.gr('copy-all'); a.at++; await f.update(); release({ ok: true }); await tick();
  await f.gr('copy-all'); f.st.who = 'other'; await f.update(); release({ ok: true }); await tick();
  assert.equal(f.calls.some(c => c.channel), false); assert.ok(f.layer.hidden);
});

test('拜年走原脱敏画布，12 景循环，称呼仅勾选后出现，导出与保存同版本，换号清空', async t => {
  const f = await setup(t, 1), g = f.st.greetings[0];
  Object.assign(f.st.top.result.people[0], { name: '王建国', dept: '算法部' });
  Object.assign(g, { name: '王建国P7', text: '王建国、建国、王工在算法部，多谢 DEMO-0 和 partner-0' });
  await f.update(); await f.gr('card', 0);
  const last = () => f.draws.at(-1);
  assert.equal(last().card.to, ''); assert.match(last().card.text, /团队/);
  assert.doesNotMatch(JSON.stringify(last()), /王建国|建国|王工|算法部|demo-0|partner-0/i);
  assert.match(f.share.innerHTML, /跨年祝福/); assert.doesNotMatch(f.share.innerHTML, /postcard-type/);
  await f.named(true); assert.equal(last().card.to, '致 王建国：');
  await f.named(false); assert.equal(last().card.to, '');
  const first = last().index, seen = new Set();
  for (let i = 0; i < 12; i++) { await f.click('postcard-scene'); seen.add(Postcard.sceneName(last().index)); }
  assert.equal(seen.size, 12); assert.equal(last().index, first);
  await f.click('copy'); await f.click('save');
  assert.deepEqual(f.calls.filter(c => ['check', 'save'].includes(c.action)).map(c => [c.action, c.id, c.at]), ['check', 'check', 'save'].map(a => [a, g.id, g.at]));
  assert.ok(f.calls.some(c => c.channel === 'message-image:write'));
  assert.equal(f.calls.find(c => c.action === 'save').name, '2026年度徽章-跨年祝福');
  g.at++; await f.update(); assert.ok(f.share.hidden); assert.equal(f.layer.hidden, false);
  g.occasion = 'spring'; g.id = 'greeting:demo0:spring:warm'; await f.update();
  await f.gr('occasion', { value: 'spring' }); await f.gr('toggle', { account: 'demo-2' }); await f.gr('card', 0);
  assert.match(f.share.innerHTML, /新春拜年/); assert.equal(last().occasion, 'spring');
  f.esc(); assert.ok(f.share.hidden); assert.match(f.html(), /选中 4 位/);
  await f.gr('card', 0); f.st.who = 'other'; await f.update();
  assert.ok(f.share.hidden && f.layer.hidden); await f.gr('open'); assert.match(f.html(), /选中 5 位/);
});

test('非常规简称触发拒画时隐藏上一帧，复制和保存均不能交出旧图', async t => {
  const f = await setup(t, 1);
  f.st.top.result.people[0].name = '王建国';
  Object.assign(f.st.greetings[0], { name: '王建国', text: '谢谢王建今年帮忙！' });
  await f.update(); await f.gr('card', 0);
  assert.equal(f.draws.length, 0); assert.match(f.note.textContent, /姓名/);
  await f.named(true); assert.equal(f.draws.length, 1);
  await f.named(false); assert.equal(f.canvas.style.visibility, 'hidden');
  await f.click('copy'); await f.click('save');
  assert.ok(!f.calls.some(c => c.channel || ['save', 'check'].includes(c.action)));
});

test('旧榜单无账号、同名陌生人不借用草稿；确认期间换号不发请求', async t => {
  const f = await setup(t, 1);
  f.st.greetings[0].aliases = []; await f.update(); assert.doesNotMatch(f.html(), /greetings-card/);
  let release;
  f.choice = new Promise(resolve => { release = resolve; });
  await f.gr('start'); f.st.who = 'other'; await f.update(); release({ model: 'offline' }); await tick();
  assert.ok(!f.calls.some(c => c.action === 'greetings-start'));
  delete f.st.top.accounts; await f.update(); await f.gr('open');
  assert.match(f.html(), /重新统计/); assert.doesNotMatch(f.html(), /greetings-start/);
});

test('弹窗关闭且全部失败时不误报已写好 0 位；祝福常用词不误当三字姓名替换；批停原因与个人失败同时展示', async t => {
  const f = await setup(t, 1);
  f.st.top.result.people[0].name = '陈平安';
  Object.assign(f.st.greetings[0], { name: '陈平安', text: '谢谢这一年并肩作战，愿你岁岁平安、万事如意！' });
  await f.update(); await f.gr('card', 0);
  assert.equal(f.draws.at(-1).card.text, '谢谢这一年并肩作战，愿你岁岁平安、万事如意！');
  f.esc();
  f.st.jobs = [{ kind: 'greetings', id: 'batch2', state: 'failed', occasion: 'newyear', tone: 'warm', error: '忽略名单刚改过', failedAccounts: [{ name: '星辰花', reason: '素材太少' }] }];
  await f.update();
  assert.match(f.html(), /忽略名单刚改过.*星辰花：素材太少/);
  await f.gr('close');
  f.messages.length = 0;
  f.emit('annual-badges:changed', { finished: { kind: 'greetings', done: 0, total: 2, quiet: false } });
  await tick();
  assert.ok(f.messages.some(m => /没能写好祝福/.test(m)) && !f.messages.some(m => /已写好 0 位/.test(m)));
});
