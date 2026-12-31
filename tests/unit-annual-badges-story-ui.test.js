'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Story = require('../renderer/annual-badges-story');
const Postcard = require('../renderer/annual-badges-postcard');
const { fixture } = require('./e2e-annual-badges-story-cdp');
const tick = () => new Promise(resolve => setImmediate(resolve));

// 走实际页面事件委派。Node 只替身化 DOM、画布和用户选择，真实弹窗及排版另由 CDP 覆盖。
async function pageTest(t) {
  const f = fixture(), events = {}, modal = require('../renderer/annual-badges-modal');
  f.choice = { mode: 'api', model: 'offline' }; f.prompts = []; f.draws = [];
  t.mock.method(modal, 'createBadgeModal', () => ({
    pick: async opts => { f.prompts.push(opts); return f.choice; }, confirm: async () => f.confirm, close() {},
  }));
  t.mock.method(Postcard, 'draw', async (_, canvas, model) => { f.draws.push(model); });
  const file = require.resolve('../renderer/annual-badges-page');
  delete require.cache[file]; t.after(() => { delete require.cache[file]; });
  const nodes = {};
  const element = () => ({
    style: {}, setAttribute() {}, replaceChildren() {}, focus() {}, contains() { return false; },
    getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/png;base64,YQ==',
    addEventListener(type, fn) { events[type] = fn; },
    querySelector: sel => nodes[sel], querySelectorAll: () => [],
  });
  for (const s of ['main', 'right', 'year', 'season', 'share', 'note', 'canvas', 'scene', 'import', 'cli-strip']) nodes['[data-ab-' + s + ']'] = element();
  f.strip = nodes['[data-ab-cli-strip]'];
  f.importLayer = nodes['[data-ab-import]'];
  nodes['[data-ab="copy"]'] = element();
  const document = { body: { classList: new Set(), append() {} }, getElementById: () => null, createElement: element, addEventListener() {} };
  document.body.classList.remove = document.body.classList.delete;
  const window = { addEventListener() {}, removeEventListener() {}, atob };
  const page = require(file).createAnnualBadgesPage({ document, window, ipcRenderer: f.ipcRenderer, showMessage: m => f.messages.push(m) });
  t.after(() => page.close()); await page.open();
  f.html = () => nodes['[data-ab-main]'].innerHTML;
  f.layer = nodes['[data-ab-share]'];
  f.click = async (ab, data = {}) => {
    const btn = { dataset: { ab, ...data } };
    events.click({ target: { closest: () => btn } }); await tick();
  };
  f.open = async () => {
    const btn = f.html().match(/data-ab="story-open" data-account="([^"]+)" data-name="([^"]+)" data-style="([^"]+)"/);
    assert.ok(btn); await f.click('story-open', { account: btn[1], name: btn[2], style: btn[3] });
  };
  f.name = async checked => { events.change({ target: { matches: () => true, dataset: { abOpt: 'name' }, checked } }); await tick(); };
  f.top = async () => { await f.click('tab', { tab: 'top' }); await f.click('pick', { i: 1 }); };
  return f;
}

test('四个页签以整年导出为主，失败给图解，手动路径不自动同步', async t => {
  const f = await pageTest(t);
  const tip = '一键获取全年记录';
  const checkStrip = () => {
    assert.equal(f.strip.hidden, false);
    assert.ok(f.strip.innerHTML.includes(tip)); assert.doesNotMatch(f.strip.innerHTML, /升级到最新版|data-ab="backfill"/);
  };
  f.st.top = null; f.st.cover = {}; f.st.imports = { autoAvailable: true }; f.refresh(); await tick();
  checkStrip(); assert.ok(f.html().includes(tip));
  for (const tab of ['top', 'self', 'person', 'report']) {
    await f.click('tab', { tab }); checkStrip();
  }
  for (const state of [{ cliDown: true }, { cliDown: false, cover: { job: { phase: '存消息', added: 6 } } }, { cover: { messages: 0 } }]) {
    Object.assign(f.st, state); f.refresh(); await tick(); checkStrip();
  }
  const invoke = f.ipcRenderer.invoke.bind(f.ipcRenderer);
  let exports = 0;
  f.ipcRenderer.invoke = (key, req) => {
    if (req?.action === 'history-export') { exports++; return Promise.resolve({ ok: false, error: '请打开 WeLink 主窗口' }); }
    return invoke(key, req);
  };
  await f.click('import');
  assert.equal(exports,1);
  assert.match(f.importLayer.innerHTML, /请打开 WeLink 主窗口/);
  assert.equal((f.importLayer.innerHTML.match(/class="ab-wl-shot/g) || []).length,3);
  assert.match(f.importLayer.innerHTML, /history-folder[\s\S]*ab-cli-fallback[\s\S]*backfill/);
  assert.equal(f.calls.some(c=>c.action==='backfill'),false);
  await f.click('import-close'); await f.click('import-manual'); assert.equal(exports,1);
  await f.click('backfill'); assert.equal(f.calls.filter(c=>c.action==='backfill').length,1);
  await f.click('import-close'); await f.click('tab', { tab: 'letter' });
  assert.equal(f.strip.hidden, true);
  f.st.ready = false; f.refresh(); await tick(); await f.click('tab', { tab: 'report' });
  assert.equal(f.strip.hidden, true); assert.doesNotMatch(f.html(), /welink-cli/);
});

test('进度窗关闭后导出失败，通知本人并在图解中保留原因，换账号清空', async t => {
  const f = await pageTest(t);
  f.st.imports = { autoAvailable: true }; f.refresh(); await tick();
  const invoke = f.ipcRenderer.invoke.bind(f.ipcRenderer);
  let finish;
  f.ipcRenderer.invoke = (k, r) => r?.action === 'history-export' ? new Promise(resolve => { finish = resolve; }) : invoke(k, r);
  await f.click('import');
  assert.match(f.importLayer.innerHTML, /正在操作 WeLink/);
  await f.click('import-close');
  finish({ ok: false, error: '未识别桌面窗口' }); await tick();
  assert.match(f.messages.at(-1), /未识别桌面窗口.*手动导入/);
  await f.click('import-manual');
  assert.match(f.importLayer.innerHTML, /未识别桌面窗口[\s\S]*ab-walk/);
  await f.click('import-close'); await f.click('import'); await f.click('import-close');
  const count = f.messages.length;
  f.st.who = 'other'; f.refresh(); await tick();
  finish({ ok: false, error: '上一位的失败原因' }); await tick();
  assert.equal(f.messages.length, count);
  await f.click('import-manual'); assert.doesNotMatch(f.importLayer.innerHTML, /上一位的失败原因/);
  assert.equal(f.calls.some(c => c.action === 'backfill'), false);
});

test('匹配只接受明确的账号或别名，不猜工号前缀，不混用同名伙伴', () => {
  assert.equal(Story.matchStoryAccount('A001', [], 'a001'), true);
  assert.equal(Story.matchStoryAccount('A001', ['Alias'], 'ALIAS'), true);
  assert.equal(Story.matchStoryAccount('A001', [], '001'), false);
  assert.equal(Story.matchStoryAccount(undefined, [''], ''), false);
  assert.equal(Story.resolve({}, 'one').reading, false);
});

test('从单独看切到十佳第二位，弹窗取消零请求、确认只发眼前这位，进度和取消不串人', async t => {
  const f = await pageTest(t);
  await f.click('tab', { tab: 'person' }); await f.click('show-person', { id: 'aaaa' });
  assert.match(f.html(), /data-story="1"/); await f.open();
  assert.equal(f.st.jobs[0].account, 'demo-2'); await f.click('cancel', { id: 'writing' });
  await f.top(); f.calls.length = 0; f.choice = null; await f.open();
  assert.equal(f.calls.length, 0); assert.match(f.prompts.at(-1).description, /最多 12 处.*3,600 字目录.*2 万字.*打码/);
  assert.match(f.prompts.at(-1).reading.quick, /1 万字/);
  f.choice = { model: 'offline' }; await f.open();
  assert.deepEqual(f.calls.find(r => r.action === 'story-start'), { action: 'story-start', who: 'viewer', account: 'demo-1', name: '云朵卷', style: 'warm', choice: f.choice, readYear: true, png: false });
  assert.match(f.html(), /已写 156 字/); await f.click('next'); assert.doesNotMatch(f.html(), /已写|云朵卷/);
  await f.click('prev'); assert.match(f.html(), /data-ab="cancel" data-id="writing"/);
  await f.click('cancel', { id: 'writing' }); assert.equal(f.calls.find(r => r.action === 'cancel').id, 'writing');
  assert.match(f.html(), /开始写/);
  await f.click('tab', { tab: 'person' }); await f.click('show-person', { id: 'bbbb' });
  assert.match(f.html(), /读书小组/); assert.doesNotMatch(f.html(), /story-open|请 AI|data-story/);
});

test('三种写法、旧稿、记忆月份、确认删除和失败重试', async t => {
  const f = await pageTest(t);
  const warm = f.draft('warm'), witty = f.draft('witty');
  warm.paragraphs[0].text = '<script>示例</script>';
  f.st.stories = [warm, witty]; f.refresh(); await tick(); await f.top();
  assert.match(f.html(), /2、9 月 · 2 个片段/); assert.doesNotMatch(f.html(), /s12|<script>/);
  await f.click('story-view', { view: 'data' }); assert.match(f.html(), /谁先开口/);
  await f.click('story-view', { view: 'read' }); await f.click('story-style', { style: 'witty' });
  assert.ok(f.html().includes(witty.title)); assert.equal(f.prompts.length, 0);
  await f.click('story-style', { style: 'sincere' }); assert.equal(f.st.jobs[0].style, 'sincere');
  await f.click('cancel', { id: 'writing' }); await f.click('story-style', { style: 'warm' });
  await f.click('story-rewrite'); assert.match(f.prompts.at(-1).description, /替换/);
  Object.assign(f.st.jobs[0], { state: 'failed', error: '读取超时' }); f.refresh(); await tick();
  assert.match(f.html(), /读取超时.*重试/); assert.ok(f.html().includes(warm.title));
  await f.click('story-remove'); assert.equal(f.st.stories.length, 2);
  f.confirm = true; await f.click('story-remove'); assert.deepEqual(f.st.stories, [witty]);
});

test('仅勾选后画称呼，寄语和奖项互斥，12 幅画循环，复制和保存核对同一版本', async t => {
  const f = await pageTest(t), story = f.draft('warm');
  story.wish = '云朵卷，明年再见！'; story.award.title += ' DEMO-1';
  f.st.stories.push(story); f.refresh(); await tick(); await f.top(); await f.click('story-card');
  const last = () => f.draws.at(-1);
  assert.equal(last().card.to, ''); assert.doesNotMatch(JSON.stringify(last()), /云朵卷|后来|demo-1|年度最佳/i);
  await f.name(true); assert.equal(last().card.to, '致 云朵卷：');
  await f.click('postcard-type', { type: 'award' }); assert.equal(last().card.text, story.award.text);
  await f.name(false); assert.doesNotMatch(JSON.stringify(last()), /云朵卷|后来|demo-1|明年再见/i);
  const first = last().index, seen = new Set();
  for (let i = 0; i < 12; i++) { await f.click('postcard-scene'); seen.add(Postcard.sceneName(last().index)); }
  assert.equal(seen.size, 12); assert.equal(last().index, first);
  await f.click('copy'); await f.click('save');
  const checked = f.calls.filter(x => ['save', 'check'].includes(x.action));
  assert.deepEqual(checked.map(x => [x.action, x.id, x.at]), ['check', 'check', 'save'].map(a => [a, story.id, story.at]));
  assert.ok(checked.at(-1).png); assert.ok(f.calls.some(r => r.channel === 'message-image:write'));
  f.st.stories = [f.draft('warm')]; f.refresh(); await tick(); assert.equal(f.layer.hidden, true);
  await f.click('story-card'); assert.equal(f.layer.hidden, false);
  f.st.who = 'other'; f.refresh(); await tick(); assert.equal(f.layer.hidden, true);
});

test('复制核对尚未返回就删除故事，预览关闭且不再写入剪贴板', async t => {
  const f = await pageTest(t);
  f.st.stories.push(f.draft('warm')); f.refresh(); await tick(); await f.top(); await f.click('story-card');
  const invoke = f.ipcRenderer.invoke;
  let release;
  f.ipcRenderer.invoke = (channel, req) => req?.action === 'check'
    ? new Promise(resolve => { release = resolve; }) : invoke(channel, req);
  await f.click('copy');
  f.st.stories = []; f.refresh(); await tick();
  assert.equal(f.layer.hidden, true); release({ ok: true }); await tick();
  assert.equal(f.calls.some(r => r.channel === 'message-image:write'), false);
});

test('本机整理与核对进度、失败后重试，旧数据缺账号时不借用别人的账号', async t => {
  const f = await pageTest(t); await f.top(); await f.open();
  for (const [step, text] of [['queued', '排队'], ['local', '翻看'], ['verify', '核对']]) {
    f.st.jobs[0].step = step; f.refresh(); await tick(); assert.ok(f.html().includes(text));
  }
  f.st.jobs[0].state = 'failed'; f.refresh(); await tick(); await f.open();
  assert.equal(f.calls.filter(r => r.action === 'story-start').length, 2);
  await f.click('cancel', { id: 'writing' }); delete f.st.top.accounts; f.refresh(); await tick();
  assert.doesNotMatch(f.html(), /story-open/); assert.match(f.html(), /分享这枚徽章/);
});

test('联调降级回归：后端单项置空 award 或 wish 时页面与明信片不崩溃且自动收起不可用入口', async t => {
  const f = await pageTest(t);
  const onlyAward = { ...f.draft('warm'), wish: null };
  f.st.stories = [onlyAward]; f.refresh(); await tick(); await f.top();
  assert.doesNotMatch(f.html(), /story-copy/);
  assert.match(f.html(), /story-card/);
  await f.click('story-card');
  assert.equal(f.draws.at(-1).card.award, true);
  assert.equal(f.draws.at(-1).card.text, onlyAward.award.text);
  await f.click('share-close');

  const onlyWish = { ...f.draft('warm'), award: null };
  f.st.stories = [onlyWish]; f.refresh(); await tick();
  assert.doesNotMatch(f.html(), /年度默契奖/);
  assert.match(f.html(), /story-copy/);
  await f.click('story-card');
  assert.equal(f.draws.at(-1).card.award, false);
  await f.click('postcard-type', { type: 'award' });
  assert.equal(f.draws.at(-1).card.award, false);
  await f.click('share-close');

  const bodyOnly = { ...f.draft('warm'), award: null, wish: null };
  f.st.stories = [bodyOnly]; f.refresh(); await tick();
  assert.doesNotMatch(f.html(), /story-copy|story-card/);
});

test('审查回归 A1/B7：明信片默认匿名剥离简称、姓+工、带后缀姓名且部门改称团队、不误伤英文词', () => {
  const base = { account: 'z001', aliases: ['001'], style: 'warm', award: { title: '默契奖', text: '谢谢王工' } };
  const c1 = Postcard.content({ ...base, name: '王建国', wish: '建国，谢谢王工今年在算法部的支持，always 并肩！' }, 'wish', false, '王建国', { people: ['王建国', 'Al'], orgs: ['算法部'] });
  assert.doesNotMatch(c1.text, /王建国|建国|王工|算法部/);
  assert.match(c1.text, /团队/);
  assert.match(c1.text, /always/);

  const c2 = Postcard.content({ ...base, name: '张三丰P7', wish: '张三丰和李小四今年都很给力！' }, 'wish', false, '张三丰P7', { people: ['张三丰P7', '李小四（经理）'], orgs: [] });
  assert.doesNotMatch(c2.text, /张三丰|李小四/);
  assert.match(c2.text, /同事/);

  // 无法自动替换的非常规双字拆分（如王建）命中 calls 兜底时拒绝匿名出图
  assert.throws(() => Postcard.content({ ...base, name: '王建国', wish: '谢谢王建今年帮忙！' }, 'wish', false, '王建国', { people: ['王建国'], orgs: [] }), /姓名/);
});
