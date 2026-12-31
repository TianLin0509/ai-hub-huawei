'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./e2e-annual-badges-story-cdp');
const tick = () => new Promise(resolve => setImmediate(resolve));
const row = n => ({
  id: 'qa:' + n, at: 100 + n, question: '怎么排查问题 ' + n, answer: '对比两次导出 <img>',
  points: [{ text: '核对时间范围', refs: ['1:s1', '2:s2'], months: [3, 11], peers: ['伙伴甲', '伙伴乙'] }],
  caveat: '仅依据本机抽样记录。',
});

// 复用合成年度数据和页面的实际事件入口。选择框、模型、系统剪贴板都留在内存。
async function setup(t, count = 0) {
  const f = fixture(), events = {}, nodes = {}, prompts = [], background = [{}, {}, {}];
  if (count) f.st.qa = Array.from({ length: count }, (_, i) => row(i));
  f.choice = { mode: 'api', source: 'personal', model: 'offline' };
  f.preview = { ok: true, hitSegs: 8, hitPeers: 3, chars: 2360, usedImports: true };
  t.mock.method(require('../renderer/annual-badges-modal'), 'createBadgeModal', () => ({
    pick: async opts => { prompts.push(opts); return f.choice; },
    confirm: async opts => { prompts.push(opts); return f.confirm; }, close() {},
  }));
  const file = require.resolve('../renderer/annual-badges-page');
  delete require.cache[file];
  const element = () => ({
    style: {}, value: '', innerHTML: '', setAttribute() {}, focus() {}, contains() { return false; },
    replaceChildren() { this.innerHTML = ''; }, addEventListener(type, fn) { events[type] = fn; },
    querySelector: sel => nodes[sel], querySelectorAll: sel => sel === '.ab-head,.ab-main,.ab-cli-strip' ? background : [],
  });
  for (const name of ['main', 'right', 'year', 'season', 'qa', 'share', 'import', 'cli-strip', 'question', 'menu']) nodes['[data-ab-' + name + ']'] = element();
  const layer = nodes['[data-ab-qa]'], input = nodes['[data-ab-question]'];
  input.focus = () => { f.focused = input; };
  const list = nodes['.ab-qa-list'] = element(), status = nodes['.ab-qa-status'] = element();
  const submit = nodes['[data-ab="qa-ask"]'] = element();
  const document = { body: { classList: new Set(), append() {} }, getElementById: () => null, createElement: element, addEventListener() {} };
  document.body.classList.remove = document.body.classList.delete;
  const window = { addEventListener() {}, removeEventListener() {} };
  const { invoke, on } = f.ipcRenderer;
  f.ipcRenderer.on = (ch, fn) => { if (ch === 'annual-badges:changed') f.emit = info => fn({}, info); on(ch, fn); };
  f.ipcRenderer.invoke = async (ch, r) => {
    const result = await invoke(ch, r);
    if (r.action === 'qa-preview') return f.preview;
    if (r.action === 'check' && f.check) return f.check;
    if (r.action === 'qa-remove') {
      if (f.remove) await f.remove;
      f.st.qa = f.st.qa.filter(x => r.id && x.id !== r.id);
    }
    return result;
  };
  const page = require(file).createAnnualBadgesPage({ document, window, ipcRenderer: f.ipcRenderer, showMessage: m => f.messages.push(m) });
  t.after(() => { page.close(); delete require.cache[file]; });
  const click = async (ab, data = {}) => {
    const btn = { dataset: { ab, ...data } };
    events.click({ target: { closest: () => btn } });
    await tick();
  };
  const qa = (action, data) => click('qa-' + action, data?.id && data.at ? { id: data.id, at: String(data.at) } : data);
  submit.click = () => { if (!submit.disabled) void qa('ask'); };
  const key = async (key, isComposing = false) => {
    events.keydown({ key, isComposing, target: { matches: s => s === '[data-ab-question]' }, preventDefault() {}, stopPropagation() {} });
    await tick();
  };
  await page.open();
  await qa('open');
  f.calls.length = 0;
  return Object.assign(f, { click, qa, key, page, input, status, layer, list, prompts, background, head: nodes['[data-ab-right]'],
    update: async () => { f.refresh(); await tick(); }, actions: () => f.calls.map(c => c.action || c.channel) });
}

test('报告顶栏与更多可问，十佳顶栏不加按钮。Esc 清空输入并恢复背景操作', async t => {
  const f = await setup(t);
  assert.match(f.head.innerHTML, /qa-open.*问问这一年.*data-ab="menu".*data-ab-menu.*qa-open/);
  assert.match(f.layer.innerHTML, /问问我的 2026 年[\s\S]*仅基于本机私聊抽样回答，仅本人可见、不生成公开图/);
  assert.match(f.layer.innerHTML, /maxlength="120"[\s\S]*先查本机再问 AI/);
  assert.equal(f.layer.innerHTML.match(/qa-preset"/g).length, 4);
  assert.ok(f.background.every(el => el.inert));
  await f.qa('preset', { i: '2' });
  assert.equal(f.input.value, '我和哪位老搭档一起扛过最多紧急排查？');
  await f.key('Escape');
  assert.ok(f.layer.hidden && !f.layer.innerHTML && !f.input.value && f.background.every(el => !el.inert));
  for (const tab of ['top', 'letter', 'person']) {
    await f.click('tab', { tab });
    const [bar, menu] = f.head.innerHTML.split('data-ab-menu');
    assert.doesNotMatch(bar, /qa-open/);
    assert.match(menu, /qa-open/);
    await f.click('menu'); await f.qa('open'); assert.equal(f.layer.hidden, false); await f.qa('close');
  }
  await f.click('clear');
  assert.match(f.prompts.at(-1).description, /隐形战功、记忆问答、画像（含职场 MBTI）和年度报告。聊天记录与年度来信会保留。/);
});

test('输入法组字不误发，零命中和预检失败均不弹选择框、不提交', async t => {
  const f = await setup(t);
  await f.qa('preset', { i: '0' });
  await f.key('Enter', true);
  assert.deepEqual(f.actions(), []);
  f.preview.hitSegs = 0;
  await f.key('Enter');
  assert.match(f.status.innerHTML, /本机记录里暂未找到相关片段，换个关键词或先补齐全年记录后再试/);
  f.preview = { ok: false, error: '暂时无法读取' };
  await f.qa('ask');
  assert.match(f.status.innerHTML, /暂时无法读取/);
  assert.deepEqual(f.actions(), ['qa-preview', 'qa-preview']);
  assert.equal(f.prompts.length, 0);
});

test('本机预检后披露范围和脱敏，取消保留问题，确认后才按原问题和模型提交', async t => {
  const f = await setup(t), choice = f.choice, question = '三月份的紧急决定？';
  f.input.value = ' ' + question + ' '; f.choice = null;
  await f.key('Enter');
  assert.match(f.prompts[0].description, /8 段相关私聊.*3 位伙伴.*2360 字.*同事姓名已脱敏、密码口令先打码.*仅本机私密保存不生成公开图/);
  assert.deepEqual(f.actions(), ['qa-preview']); assert.equal(f.input.value.trim(), question);
  f.choice = choice; await f.qa('ask');
  assert.deepEqual(f.calls[1], { action: 'qa-preview', who: 'viewer', question, png: false });
  assert.deepEqual(f.calls[2], { action: 'qa-ask', who: 'viewer', question, choice, png: false });
  assert.equal(f.input.value, '');
});

test('预检中重复提交只查一次，关抽屉后不弹框，选模中换号不提交', async t => {
  const f = await setup(t), preview = Promise.withResolvers(), choice = Promise.withResolvers();
  await f.qa('preset', { i: '1' });
  const stats = f.preview; f.preview = preview.promise;
  await f.qa('ask'); await f.qa('ask');
  assert.deepEqual(f.actions(), ['qa-preview']);
  await f.qa('close'); await f.qa('open');
  preview.resolve(stats); await tick(); assert.equal(f.prompts.length, 0);
  f.choice = choice.promise; await f.qa('preset', { i: '3' }); await f.qa('ask');
  assert.equal(f.prompts.length, 1);
  f.st.who = 'other'; await f.update(); choice.resolve({ model: 'offline' }); await tick();
  assert.ok(f.layer.hidden && !f.layer.innerHTML && !f.input.value);
  assert.ok(!f.actions().includes('qa-ask'));
});

test('任务阶段、字数与已用时间，按任务取消，后台完成只在抽屉外且非静默时提示', async t => {
  const f = await setup(t);
  const job = { kind: 'qa', id: 'job', state: 'running', step: 'local', startedAt: Date.now() - 4000 };
  f.st.jobs = [job]; await f.update();
  assert.match(f.status.innerHTML, /正在本机检索相关私聊.*已用 \d+ 秒/);
  job.step = 'model'; job.chars = 103; await f.update();
  assert.match(f.status.innerHTML, /正在组织回答……（已写 103 字）/);
  job.step = 'verify'; await f.update();
  assert.match(f.status.innerHTML, /正在核对依据[\s\S]*取消/);
  await f.qa('cancel', { id: 'job' });
  assert.equal(f.calls.find(c => c.action === 'cancel').id, 'job');
  assert.doesNotMatch(f.status.innerHTML, /取消/);
  const done = quiet => f.emit({ finished: { kind: 'qa', quiet } });
  done(false); await tick(); await f.qa('close'); done(true); await tick();
  assert.deepEqual(f.messages, []);
  done(false); await tick();
  assert.deepEqual(f.messages, ['年度记忆问答写好了，点「问问这一年」查看']);
});

test('最新回答在前，依据来自月份和伙伴，转义正文，核对后仅复制回答文本', async t => {
  const f = await setup(t, 2), item = f.st.qa[1];
  const html = f.layer.innerHTML + f.list.innerHTML;
  assert.match(html, /排查问题 1[\s\S]*对比两次导出 &lt;img&gt;[\s\S]*核对时间范围.*3、11 月 · 伙伴甲、伙伴乙[\s\S]*仅依据本机抽样记录。.*复制回答[\s\S]*排查问题 0/);
  assert.doesNotMatch(html, /<img>|1:s1|分享|明信片|data-ab="(?:share|postcard|save)|<canvas/);
  await f.qa('copy', item);
  assert.deepEqual(f.actions(), ['check', 'clipboard:write-text']);
  assert.deepEqual(f.calls[0], { action: 'check', id: item.id, at: item.at, png: false });
  assert.equal(f.calls[1].text, '对比两次导出 <img>\n核对时间范围 · 3、11 月 · 伙伴甲、伙伴乙\n仅依据本机抽样记录。');
});

for (const reason of ['删除', '换号', '关抽屉再打开', '关闭页面', '退出登录', '版本变化', '核对失败']) {
  test('核对期间' + reason + '阻止写入剪贴板', async t => {
    const f = await setup(t, 1), check = Promise.withResolvers();
    f.check = check.promise; f.input.value = '草稿';
    await f.qa('copy', f.st.qa[0]);
    assert.deepEqual(f.actions(), ['check']);
    if (reason === '删除') f.st.qa = [];
    if (reason === '换号') f.st.who = 'other';
    if (reason === '退出登录') f.st.ready = false;
    if (reason === '版本变化') f.st.qa[0].at++;
    if (reason === '关抽屉再打开') { await f.qa('close'); await f.qa('open'); }
    if (reason === '关闭页面') f.page.close();
    await f.update(); check.resolve({ ok: reason !== '核对失败' }); await tick();
    assert.ok(!f.actions().includes('clipboard:write-text'));
    if (['换号', '退出登录', '关闭页面'].includes(reason)) assert.ok(f.layer.hidden && !f.input.value);
  });
}

test('单条删除和清空都需确认，删除请求在途时已返回的核对也不能复制', async t => {
  const f = await setup(t, 3), item = f.st.qa[0];
  await f.qa('remove', item); await f.qa('clear');
  assert.deepEqual(f.prompts.map(p => p.action), ['删除', '清空']); assert.deepEqual(f.calls, []);
  const check = Promise.withResolvers(), remove = Promise.withResolvers();
  f.check = check.promise; f.remove = remove.promise; f.confirm = true;
  f.focused = null;
  await f.qa('copy', item); await f.qa('remove', item);
  assert.equal(f.focused, f.input);
  check.resolve({ ok: true }); await tick(); assert.ok(!f.actions().includes('clipboard:write-text'));
  remove.resolve(); await tick();
  assert.match(f.list.innerHTML, /清空问答记录/);
  await f.qa('clear');
  assert.deepEqual(f.calls.filter(c => c.action === 'qa-remove').map(c => [c.who, c.id]), [['viewer', item.id], ['viewer', '']]);
  assert.equal(f.list.innerHTML, '');
});

test('审查回归 A3：问答抽屉带 tabindex=-1，点击或划选正文后 Esc 仍留在页面焦点树内可关闭', async t => {
  const f = await setup(t, 1);
  assert.match(f.layer.innerHTML, /class="ab-dialog ab-qa"[^>]*tabindex="-1"/);
});
