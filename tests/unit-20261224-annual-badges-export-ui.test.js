'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '../renderer/annual-badges-page.js'), 'utf8');
function modal(st) {
  const code = src.slice(src.indexOf('  function plan()'), src.indexOf('  function manualView('));
  return new Function('st', 'TOP', 'im', 'esc', 'num', 'span', code + '\nreturn { startView, runView, doneView, planOf, im };')(
    st, 30, { off: new Map() }, String, String, require('../core/company-assistant/welink-export-view').span);
}
test('近期同步移至手动导入末尾，按人补档不再默认调用命令行', () => {
  for (const cliDown of [false, true]) {
    const st = { cliDown, imports: { todo: cliDown ? null : { n: 0, top: 0, list: [] }, autoGroup: true } };
    const m = modal(st), html = m.startView();
    assert.doesNotMatch(html, /data-ab="backfill"/);
    assert.match(html, /data-ab="export-start" data-mode="list">从 WeLink 自动导出（按最近会话，最多 30 位）/);
    assert.equal((html.match(/class="ab-btn gold"/g) || []).length, 1);
    assert.ok(html.includes('class="ab-btn gold" data-ab="export-start"'));
    assert.match(html, /自己导出再选 TXT/); assert.match(html, /单独看一个人或群/); assert.match(html, /不发消息/);
    assert.deepEqual(m.planOf('list'), { limit: 30, byList: true });
  }
  assert.match(fs.readFileSync(path.join(__dirname, '../main/ipc/annual-badges-studio.js'), 'utf8'), /byList: r\.byList === true/);
});
test('同步进度不被首批私聊刷掉，同步完成后名单按选择导出', () => {
  const st = { cover: { job: { done: 2, total: 8, added: 70 } }, imports: { todo: { n: 1, top: 1, list: [{ id: 'a', name: '橙子', count: 70 }] } } };
  const m = modal(st);
  assert.match(m.startView(), /已同步 2 \/ 8 个会话.*已存 70 条/);
  st.cover.job = null;
  assert.match(m.startView(), /橙子.*70 条/);
  assert.deepEqual(m.planOf().only, ['a']);
});

test('年度徽章顶部状态条让用户明确感知 welink-cli 正在导出及已获取条数', () => {
  const { cliStrip } = require('../renderer/annual-badges-page');
  assert.equal(cliStrip({ ready: false }, 'report'), null);
  assert.equal(cliStrip({ ready: true, cover: { messages: 25982 } }, 'letter'), null);

  const liveNew = cliStrip({ ready: true, cliDown: false, cover: { messages: 1200, job: { phase: '存消息', done: 4, total: 50, added: 3450 } } }, 'report');
  assert.equal(liveNew.cls, 'live');
  assert.match(liveNew.html, /welink-cli 正在后台导出近几个月聊天/);
  assert.match(liveNew.html, /第 5 \/ 50 个会话/);
  assert.match(liveNew.html, /已获取 <b>3,450<\/b> 条/);

  const liveInc = cliStrip({ ready: true, cliDown: false, cover: { messages: 25982, job: { phase: '存消息', done: 9, total: 50, added: 180 } } }, 'top');
  assert.equal(liveInc.cls, 'live');
  assert.match(liveInc.html, /本次新获取 <b>180<\/b> 条，累计已获取 <b>25,982<\/b> 条/);

  const done = cliStrip({ ready: true, cliDown: false, cover: { messages: 25982, from: new Date(2026, 8, 1).getTime(), job: null, lastRun: { ok: true } }, imports: { rows: 14038 } }, 'report');
  assert.equal(done.cls, 'ok');
  assert.match(done.html, /本机档案 <b>25,982<\/b> 条/);
  assert.match(done.html, /9 月 1 日/);
  assert.match(done.html, /电脑版已导入 <b>14,038<\/b> 条私聊/);

  const partialFail = cliStrip({ ready: true, cliDown: false, cover: { messages: 1200, job: null, lastRun: { ok: false } } }, 'report');
  assert.equal(partialFail.cls, 'warn');
  assert.match(partialFail.html, /上次近期同步未取全.*1,200/);

  const singleSync = cliStrip({ ready: true, cliDown: false, cover: { messages: 25982, job: { trigger: 'person', phase: '存消息', done: 0, total: 1, added: 60 } } }, 'person');
  assert.equal(singleSync.cls, 'live');
  assert.match(singleSync.html, /补齐单人近几个月聊天.*已获取 <b>60<\/b> 条/);

  const empty = cliStrip({ ready: true, cliDown: false, cover: { messages: 0, job: null } }, 'self');
  assert.equal(empty.cls, 'ok');
  assert.match(empty.html, /WeLink 电脑版/);
  assert.doesNotMatch(empty.html, /welink-cli|backfill/);

  const offline = cliStrip({ ready: true, cliDown: true, cover: { messages: 25982 }, imports: { rows: 500 } }, 'person');
  assert.equal(offline.cls, 'ok');
  assert.doesNotMatch(offline.html, /welink-cli|backfill/);
  assert.match(offline.html, /手动导入/);
  assert.match(offline.html, /25,982<\/b> 条/);
  assert.match(offline.html, /500<\/b> 条/);

  // A1/A2 回归：重新打开页面先清旧提示条；仅 lastRun.ok === true 且未掉线才弹「导出完成」
  assert.match(src, /stripEl = page\.querySelector\('\[data-ab-cli-strip\]'\);\s*\r?\n\s*if \(stripEl\) \{ stripEl\.hidden = true; stripEl\.replaceChildren\(\); \}/);
  assert.match(src, /if \(!st\?\.cliDown && st\?\.cover\?\.lastRun\?\.ok === true\)/);
  assert.match(src, /这次没取全，本机已保留/);
});
test('掉线也能切前 10 或前 30，去人不递补，只导出本人所选名单', () => {
  const list = Array.from({ length: 30 }, (_, i) => ({ id: 'u' + i, name: '同事' + i, count: 50 - i }));
  const m = modal({ cliDown: true, imports: { todo: { status: 'ok', firstBatch: 10, top: 30, n: 30, list } } });
  const html = m.startView();
  assert.match(html, /把最常聊的 10 位补成全年/);
  assert.match(html, /class="ab-btn gold" data-ab="export-start">开始自动导出（约 2 分钟）/);
  assert.equal((html.match(/class="ab-btn gold"/g) || []).length, 1);
  assert.match(html, /AI HUB-H.*操作.*WeLink.*耐心等待/);
  assert.match(html, /右下角.*暂停或停止.*未读会变成已读.*不打字、不发消息/);
  assert.equal((html.match(/data-ab="im-off"/g) || []).length, 10);
  assert.deepEqual(m.planOf().only, list.slice(0, 10).map(p => p.id));
  m.im.off.set('u3', '同事3');
  assert.equal(m.planOf().only.length, 9); assert.equal(m.planOf().only.at(-1), 'u9');
  assert.match(m.startView(), /已去掉/);
  m.im.all = true;
  assert.equal(m.planOf().only.length, 29);
  m.im.off.clear();
  assert.equal(m.planOf().only.length, 30);
  assert.match(m.startView(), /开始自动导出（约 6 分钟）/);
  for (const x of list) m.im.off.set(x.id, x.name);
  assert.match(m.startView(), /data-ab="export-start" disabled/);
  assert.deepEqual(m.planOf().only, []);
});

test('索引坏了和确实空白分开提示，已经补完不再让人重复导', () => {
  const todo = { top: 0, list: [], n: 0, status: 'broken' }, m = modal({ imports: { todo } });
  assert.match(m.startView(), /暂时读不全/);
  todo.status = 'empty'; assert.match(m.startView(), /还没有私聊/);
  todo.status = 'all-reached'; todo.top = 8;
  assert.match(m.startView(), /8 位都有全年/);
  assert.doesNotMatch(m.startView(), /data-ab="export-start"/);
  // A2 回归：无长期档案（仅导入 3 位）或掉线且未满 30 位时，仍保留按列表导入口
  const mNoArc = modal({ cliDown: true, imports: { todo: { status: 'all-reached', hasArchive: false, top: 3, n: 0, list: [] } } });
  const hNoArc = mNoArc.startView();
  assert.match(hNoArc, /已补齐 3 位，还可以继续补更多同事/);
  assert.match(hNoArc, /data-ab="export-start"[^>]*data-mode="list"/);
});

test('运行中只有暂停或继续和停止，结束后可重试、手动补档或查看报告', () => {
  const m = modal({ top: {} }), { exportView } = require('../core/company-assistant/welink-export-view');
  const a = { state: 'running', done: 1, failed: 1, total: 3, current: '星星', step: 'date' };
  const actions = html => [...html.matchAll(/data-ab="([^"]+)"/g)].map(hit => hit[1]);
  const running = m.runView(exportView(a));
  assert.deepEqual(actions(running), ['export-pause', 'export-stop']);
  assert.match(running, /操作.*WeLink.*耐心等待/);
  assert.deepEqual(actions(m.runView(exportView({ ...a, state: 'paused' }))), ['export-resume', 'export-stop']);
  const end = { ...a, state: 'done', open: [{ id: 'u2', again: true }], missed: [{ name: '云朵', why: '未导出' }] };
  const done = m.doneView(end, exportView(end));
  assert.deepEqual(actions(done), ['im-restat', 'export-start', 'im-again', 'im-manual']);
  assert.match(done, /看年度报告.*只补没导的 1 位.*重新选人.*手动选 TXT 导入/);
});

// 名单来自本机档案和 TXT。使用临时档案，整个测试不打开客户端。
const { WelinkArchive } = require('../core/company-assistant/archive');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const XI = require('../core/company-assistant/welink-export-import');
const owner = 'u100', a = { id: 'u200', name: '星星' }, b = { id: 'u300', name: '月亮' }, c = { id: 'u400', name: '太阳' };
const year = require('../core/company-assistant/annual-badges-season').reportYear();
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'annual-export-'));
  const docs = path.join(dir, 'Documents');
  fs.mkdirSync(docs);
  const settings = { ignoreKeywords: [], ignoreConversations: [{ id: 'u900' }] };
  const auth = { state: 'online', login: { ok: true, uid: owner } };
  const service = { dir, settings: () => settings, auth: { status: () => auth }, now: Date.now };
  const archive = service.archive = new WelinkArchive(service);
  const idx = archive.loadIndex(owner);
  for (const [i, p] of [a, b, c].entries()) idx.convs[p.id] = { name: p.name, count: 30 - i, group: false };
  archive.saveIndex(owner, idx);
  const studio = new BadgeStudio({ service, dataDir: dir, documents: () => docs, resolveAgent: () => ({}), deskAccount: () => owner });
  studio.autoExportOn = () => true;
  t.after(() => { studio.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = (p, { folder = dir, writer = p.id, mine = owner, month = '01', name = p.name, body = '收到' } = {}) => {
    fs.mkdirSync(folder, { recursive: true });
    const f = path.join(folder, name + '.txt');
    fs.writeFileSync(f, `${p.name}(${writer})\t${year}-${month}-01 09:00:00\r\n年初事项\r\n\r\n我(${mine})\t${year}-${month}-01 09:01:00\r\n${body}\r\n`);
    const { size, mtimeMs } = fs.statSync(f);
    return { path: f, name: path.basename(f), size, mtimeMs };
  };
  return { dir, service, auth, archive, studio, file };
}
test('自动导入失败只透传五个核验布尔值，保留 false，不写入原始内容和未知字段', async t => {
  const { dir, studio, file } = fixture(t);
  const flags = { verified: true, hasTag: false, tagMatched: false, senderMatched: true, nameMatched: false };
  const malformed = { verified: '星星', hasTag: 1, tagMatched: { id: 'u200' }, senderMatched: null, nameMatched: ['收到'] };
  let current = flags;
  t.mock.method(XI, 'importOne', ({ diag }) => {
    Object.assign(diag, current, { otherFlag: true, privateText: '年初事项' });
    return { ok: false, reason: 'mismatch' };
  });
  for (const fields of [flags, malformed, {}]) {
    current = fields;
    await studio.importFiles([file(a)], { target: a, expect: owner, own: true });
  }
  const raw = fs.readFileSync(path.join(dir, 'welink-export-log.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /星星|u200|收到|年初事项|otherFlag|privateText|\.txt/);
  const records = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(row => Object.fromEntries(Object.entries(row).filter(([k]) => Object.hasOwn(flags, k)))), [flags, {}, {}]);
});
test('命令行掉线时保留档案及仅导入会话，剔除本人、忽略、群聊、已覆盖，前 30 名中默认 10 位', t => {
  const { studio, auth, archive } = fixture(t);
  const idx = archive.loadIndex(owner);
  for (let i = 0; i < 42; i++) idx.convs['q' + i] = { group: false, name: '同事' + i, count: 25 - i / 2 };
  for (const id of ['u900', owner, 'g1']) idx.convs[id] = { group: id === 'g1', name: '其他', count: 999 };
  archive.saveIndex(owner, idx);
  archive.imports().saveIndex(owner, { owner, convs: { U200: { name: a.name, rows: 0, group: false },
    u600: { name: '冰山', rows: 200, group: false }, u777: { name: '雨滴', rows: 300, group: false } },
    files: { jan: { conv: XI.h16('u777'), from: Date.UTC(year, 0, 1), to: Date.UTC(year, 3, 1) } } });
  auth.state = 'offline';
  assert.ok(studio.cliDown());
  const v = studio.todo(owner);
  assert.deepEqual([v.status, v.firstBatch, v.top, v.n], ['ok', 10, 30, 29]);
  assert.deepEqual(v.list.slice(0, 4).map(x => x.id), ['u600', a.id, b.id, c.id]);
  assert.equal(v.hasArchive, true);
});
test('补档覆盖导入后不重复计数，空索引与损坏索引有区别', async t => {
  const { studio, archive, file } = fixture(t);
  await studio.importFiles([file(a, { month: '09' })]);
  const rows = archive.imports().read(owner, a.id);
  archive.append(owner, a, rows);
  assert.equal(studio.todo(owner).list[0].count, 30);
  archive.imports().clear(owner);
  archive.saveIndex(owner, { owner, convs: {} });
  assert.equal(studio.todo(owner).status, 'empty');
  archive.loadIndex = () => { throw Error('broken'); };
  assert.equal(studio.todo(owner).status, 'broken');
});
test('主工号和纯数字旧导入只在同名且唯一时合并，覆盖到年初也算已补完', t => {
  const { studio, archive } = fixture(t);
  const idx = { owner, convs: { x00123456: { name: '云朵', count: 50, group: false } } };
  archive.saveIndex(owner, idx);
  archive.imports().saveIndex(owner, { owner, convs: { '00123456': { name: '云朵', group: false, rows: 30 } },
    files: { jan: { conv: XI.h16('00123456'), from: Date.UTC(year, 0, 1), to: Date.UTC(year, 3, 1) } } });
  assert.equal(studio.todo(owner).status, 'all-reached');
  idx.convs.y00123456 = { name: '云朵', count: 40, group: false }; archive.saveIndex(owner, idx);
  assert.deepEqual(studio.todo(owner).list.map(p => p.id), ['x00123456', 'y00123456']);
});
test('命令行在线缓存期内桌面端换号，阻断在途任务和新导出', async t => {
  const { studio, service } = fixture(t);
  let desk = owner;
  studio.deskAccount = () => desk;
  service.auth.status = () => ({ state: 'online', lastOkAt: Date.now(), login: { ok: true, uid: owner } });
  const { ExportRunner } = require('../core/company-assistant/welink-export-runner');
  const ex = studio.exporter = new ExportRunner({ studio, idle: () => ({ seconds: 0, locked: false }), occupied: async () => '', drive: async () => ({ ok: false, reason: 'no-link' }) });
  ex.job = { owner, visible: true, state: 'waiting', list: [a], done: 0, failed: [] };
  assert.equal(ex.blocked(), '');
  assert.ok(studio.state().imports.todo.list.length);
  assert.ok(studio.exportShown());
  const beforeSearch = await studio.search(a.name);
  assert.equal(beforeSearch.people.length, 1);
  desk = 'u999';
  assert.equal(studio.state().imports, undefined);
  assert.equal(studio.exportShown(), null);
  assert.match(ex.blocked(), /换了账号/);
  assert.throws(() => studio.exportStart(), /换了账号/);
  await assert.rejects(() => studio.search(a.name), /换了账号/);
});
test('审查回归 A1：桌面端换号后回到窗口触发 focus 立即重取状态并清掉旧弹层与旧名单', async () => {
  const { createAnnualBadgesPage } = require('../renderer/annual-badges-page');
  const listeners = { window: {}, doc: {}, ipc: {} };
  const bodyClasses = new Set();
  const makeEl = (tag = 'div') => ({
    tagName: tag.toUpperCase(), id: '', className: '', hidden: false, innerHTML: '', textContent: '', style: {},
    dataset: {}, children: [],
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute() {}, getAttribute: () => '', append(...cs) { this.children.push(...cs); }, appendChild(c) { this.children.push(c); return c; },
    replaceChildren() { this.innerHTML = ''; this.children = []; },
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
    closest: () => null, focus() {}, getBoundingClientRect: () => ({ right: 0, bottom: 0, height: 0 }),
  });
  let pageEl = null;
  const slots = {};
  const mount = el => {
    pageEl = el;
    el.querySelector = sel => {
      if (sel.includes(':not([hidden])')) return null;
      const m = /\[([^\]]+)\]/.exec(sel);
      if (!m) return null;
      return slots[m[1]] ||= makeEl();
    };
    el.querySelectorAll = () => [];
    return el;
  };
  const doc = {
    body: {
      classList: {
        add: c => bodyClasses.add(c), remove: c => bodyClasses.delete(c),
        contains: c => bodyClasses.has(c), [Symbol.iterator]: () => bodyClasses[Symbol.iterator](),
      },
      append: (...els) => els.forEach(mount),
      appendChild: mount,
    },
    getElementById: () => null,
    createElement: tag => makeEl(tag),
    addEventListener: (ev, fn) => { (listeners.doc[ev] ||= []).push(fn); },
  };
  const win = {
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener: (ev, fn) => { (listeners.window[ev] ||= []).push(fn); },
    removeEventListener() {},
  };
  let states = 0, deskChanged = false;
  const baseState = () => deskChanged
    ? { ok: true, season: { year, on: true, daysLeft: 10 }, ready: false, checking: false, reason: 'WeLink 换了账号', top: null, people: [], jobs: [] }
    : { ok: true, season: { year, on: true, daysLeft: 10 }, ready: true, who: 'acct-a', agent: 'AI', top: null, people: [], jobs: [],
      cover: { messages: 0, privates: 0, from: 0 },
      imports: { autoAvailable: true, todo: { status: 'ok', top: 1, n: 1, firstBatch: 10, hasArchive: true, list: [{ id: 'u200', name: '晨曦', count: 30 }] } } };
  const ipcRenderer = {
    invoke: async (_ch, req) => {
      if (req?.action === 'state') { states++; return baseState(); }
      return { ok: true };
    },
    on: (ch, fn) => { (listeners.ipc[ch] ||= []).push(fn); },
  };
  const api = createAnnualBadgesPage({ document: doc, window: win, ipcRenderer, closeOtherPanels: () => {}, showMessage: () => {} });
  await new Promise(r => setImmediate(r));
  await api.open();
  assert.ok(api.isOpen());
  const beforeCalls = states;
  deskChanged = true;
  for (const fn of listeners.window.focus || []) fn();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(states > beforeCalls, '回到窗口时必须重新请求 state 以清理换号残留');
  assert.match(slots['data-ab-main']?.innerHTML || '', /WeLink 换了账号/);
  assert.equal(slots['data-ab-import']?.hidden, true);
  api.close();
});
