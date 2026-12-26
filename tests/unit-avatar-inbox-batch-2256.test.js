'use strict';
// #2256 分身待确认：按屏幕高度翻页（一屏不出滚动条）、每行勾选 + 全选本页、批量「确认发送 / 忽略」。
// 后端批量接口 avatar:finish-many 逐条套用单条同一套逻辑：一条失败不影响其余，结果逐条返回。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FleetService } = require('../core/avatar/fleet');
const welink = require('../core/company-assistant/welink');
const { createAvatarPage, paginate, inboxSize } = require('../renderer/avatar-page.js');

const ME = 'm00000001', T0 = Date.UTC(2026, 11, 13, 2, 0, 0);
const G = { id: 'g1', name: '示例群', group: true };

// ---- 后端：最小夹具，只要能存取事项、能「发送」 ----
function fleetHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-batch-'));
  const world = { now: T0, messages: {}, sent: [], failText: null };
  const assistant = {
    snapshot: () => ({ at: world.now, login: { ok: true, uid: ME }, conversations: [G], messages: world.messages }),
    settings: () => ({ myName: '测试员' }),
    auth: { status: () => ({ state: 'online', login: { ok: true } }) },
    archive: { owner: () => ME, read: () => [], loadIndex: () => ({ names: {} }) },
    welink: async (args, opts = {}) => {
      welink.checkArgs(args, opts);
      if (args[0] === 'im' && /^send-/.test(args[1])) {
        await opts.beforeRun?.();
        if (world.failText && args.some(x => String(x).includes(world.failText))) return { code: 1, stdout: '', stderr: 'network down' };
        world.sent.push(args); return { code: 0, stdout: JSON.stringify({ code: 0, data: { msgId: String(9000 + world.sent.length) } }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ chatInfo: [], conversation_info: [] }), stderr: '' };
    },
  };
  const service = new FleetService({ dataDir: dir, getAssistant: () => assistant, noTimer: true, now: () => world.now, pollMs: 1,
    listBackends: () => ({ rows: [{ id: 'auto', usable: true, models: [] }] }),
    createSession: async (_k, opts) => ({ id: opts.id }), getSession: () => null, closeSession: async () => {},
    sendPrompt: async () => ({ ok: true }), lastFinal: () => null });
  const settle = async () => { for (let i = 0; i < 200 && (service.running.size || service.ticking); i += 1) await new Promise(r => setTimeout(r, 2)); };
  return { service, world, settle, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
async function seeded(h, n = 3) {
  const r = await h.service.create({ expectedOwner: ME, tpl: 'qa', targets: [{ id: G.id, name: G.name, type: 'group' }] }); await h.settle();
  const av = r.avatars.find(a => a.id === r.createdId);
  h.service.mutate(ME, av.id, st => {
    for (let i = 1; i <= n; i += 1) st.items['x' + i] = { id: 'x' + i, conv: G.id, convName: G.name, group: true, who: '同事' + i, account: 'u' + i, state: i === n ? 'remind' : 'ready', draft: i === n ? '' : `示例回答 ${i}`, text: `示例提问 ${i}`, at: T0 + i, since: T0 + i, flags: [] };
  });
  return av;
}

test('批量忽略：逐条结案、同一分身只存一次盘；已处理过的那条单独报原因，不影响其余', async () => {
  const h = fleetHarness();
  try {
    const av = await seeded(h, 3);
    h.service.mutate(ME, av.id, st => { st.items.x2.state = 'sent'; });
    const before = h.service.saves || 0;
    const r = await h.service.finishMany('drop', [{ avatarId: av.id, itemId: 'x1' }, { avatarId: av.id, itemId: 'x2' }, { avatarId: av.id, itemId: 'x3' }, { avatarId: 'nope', itemId: 'x1' }]);
    assert.equal(r.ok, true); assert.equal(r.total, 4); assert.equal(r.succeeded, 2); assert.equal(r.failed, 2);
    assert.deepEqual(r.results.map(x => x.ok), [true, false, true, false]);
    assert.match(r.results[1].error, /已经处理过/); assert.match(r.results[3].error, /找不到这个分身/);
    assert.equal((h.service.saves || 0) - before, 1, '同一分身只存一次');
    const st = h.service.state(ME, av.id);
    assert.equal(st.items.x1.state, 'dropped'); assert.equal(st.items.x3.state, 'dropped'); assert.equal(st.items.x2.state, 'sent');
    assert.ok(Array.isArray(r.items), '带回最新状态，页面直接刷新');
  } finally { h.cleanup(); }
});

test('批量确认发送：每条走单条发送（收信方取自事项）；一条发不出、提醒类没有草稿，其余照发并逐条给原因', async () => {
  const h = fleetHarness();
  try {
    const av = await seeded(h, 4);
    h.world.failText = '示例回答 2';
    const r = await h.service.finishMany('send', [{ avatarId: av.id, itemId: 'x1' }, { avatarId: av.id, itemId: 'x2' }, { avatarId: av.id, itemId: 'x3', text: '本人改过的回答' }, { avatarId: av.id, itemId: 'x4' }]);
    assert.equal(r.succeeded, 2); assert.equal(r.failed, 2);
    assert.deepEqual(r.results.map(x => x.ok), [true, false, true, false]);
    assert.match(r.results[1].error, /没发出去/); assert.match(r.results[3].error, /提醒/);
    assert.equal(h.world.sent.length, 2);
    assert.ok(h.world.sent.every(a => a.includes(G.id)), '收信方来自事项记录');
    assert.ok(h.world.sent[1].some(x => String(x).includes('本人改过的回答')), '页面改过的稿按改后的发');
    const st = h.service.state(ME, av.id);
    assert.equal(st.items.x1.state, 'sent'); assert.equal(st.items.x2.state, 'ready', '失败的留在待确认，可重试'); assert.equal(st.items.x4.state, 'remind');
  } finally { h.cleanup(); }
});

test('批量确认发送：回上级的应承话不在批量里发出，标 needAck 留给单条确认', async () => {
  const h = fleetHarness();
  try {
    const av = await seeded(h, 2);
    h.service.mutate(ME, av.id, st => { Object.assign(st.items.x1, { conv: 'boss', group: false, account: 'boss', draft: '好的，我今天给您' }); });
    h.service.legacy.write(ME, 'settings.json', { roster: { people: { boss: { rel: 'leader', protected: true } }, groups: {} } });
    const r = await h.service.finishMany('send', [{ avatarId: av.id, itemId: 'x1' }]);
    assert.equal(r.failed, 1); assert.equal(r.results[0].needAck, true); assert.match(r.results[0].error, /单独确认/);
    assert.equal(h.world.sent.length, 0);
  } finally { h.cleanup(); }
});

test('批量接口：空列表、不认识的动作直接报人话原因', async () => {
  const h = fleetHarness();
  try {
    await assert.rejects(() => h.service.finishMany('drop', []), /没有选中/);
    await assert.rejects(() => h.service.finishMany('rm-rf', [{ avatarId: 'a', itemId: 'b' }]), /不认识/);
  } finally { h.cleanup(); }
});

test('IPC：avatar:finish-many 转到 finishMany(action, items)', async () => {
  const { registerAvatarIpc } = require('../main/ipc/avatar-handlers');
  const handlers = {}, seen = [];
  registerAvatarIpc({ handle: (name, fn) => { handlers[name] = fn; } }, () => ({ finishMany: async (action, items) => { seen.push([action, items]); return { ok: true, succeeded: 1 }; } }));
  const r = await handlers['avatar:finish-many']({}, { action: 'drop', items: [{ avatarId: 'a', itemId: 'i' }] });
  assert.equal(r.ok, true); assert.deepEqual(seen, [['drop', [{ avatarId: 'a', itemId: 'i' }]]]);
});

// ---- 页面：翻页切片、勾选、批量进度和逐条结果 ----
test('分页切片：按屏幕高度算每页条数，1440×900 约 8 条；矮屏至少 3 条', () => {
  assert.equal(inboxSize(900), 8);
  assert.equal(inboxSize(400), 3);
  assert.ok(inboxSize(1400) > inboxSize(900));
  const list = Array.from({ length: 19 }, (_, i) => i);
  assert.deepEqual(paginate(list, 2, 8).rows, [16, 17, 18]);
  assert.equal(paginate(list, 9, 8).at, 2, '页码越界收回最后一页');
});

function fakeDom() {
  const el = tag => {
    const node = { tagName: tag.toUpperCase(), hidden: false, style: {}, dataset: {}, children: [], listeners: {}, html: '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, [Symbol.iterator]() { return this.set.values(); } },
      setAttribute() {}, addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); }, querySelectorAll: () => [], querySelector: () => null,
      append(child) { node.children.push(child); }, remove() {}, getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }), contains: () => false };
    Object.defineProperty(node, 'innerHTML', { get: () => node.html, set: v => { node.html = v; if (/^<div class="avx-root">/.test(v)) node.firstChild = el('div'); } });
    return node;
  };
  const body = el('body');
  return { document: { body, createElement: el, getElementById: () => null, activeElement: null }, window: { innerHeight: 900, addEventListener() {}, removeEventListener() {} }, body };
}
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)); };
const mk = (id, name) => ({ id, name, tpl: 'qa', kind: 'pick', action: 'draft', targets: [], owners: {}, only: [], skip: [], state: { code: 'on', text: '运行中' }, pending: 0, stats: { model: 0 }, enabled: true,
  backend: { account: 'auto', model: '', effort: '' }, prefix: 'p', persona: '', notes: '', authorities: [], sources: [], session: { alive: false }, log: [] });
const row = (avatarId, id, extra = {}) => ({ id, avatarId, avatarName: '甲', who: '同事' + id, convName: '示例群', group: true, at: 1, since: 1, text: '示例提问 ' + id, state: 'ready', draft: '示例回答 ' + id, flags: [], ...extra });
function pageHarness(n, handlers = {}, setup = () => {}) {
  const { document, window, body } = fakeDom(), calls = [], on = {};
  const st = { avatars: [mk('av1', '甲')], items: Array.from({ length: n }, (_, i) => row('av1', 'i' + (i + 1))), externalItems: undefined };
  setup(st);
  const status = () => ({ ok: true, available: true, login: { ok: true }, paused: false, avatars: st.avatars, items: st.items, externalItems: st.externalItems, backends: { rows: [] } });
  const ipcRenderer = { on(name, fn) { on[name] = fn; }, removeListener() {}, invoke: async (name, payload) => { calls.push([name, payload]); if (handlers[name]) return handlers[name](payload, st, status); if (name === 'avatar:targets') return { groups: [], people: [], ready: true }; return status(); } };
  const page = createAvatarPage({ document, window, ipcRenderer, legacyUi: true });
  const section = () => body.children[0];
  const click = async dataset => { for (const fn of section().listeners.click) fn({ target: { closest: () => ({ dataset, disabled: false }) } }); await settle(); };
  const tick = async (dataset, checked) => { for (const fn of section().listeners.change) fn({ target: { dataset, checked } }); await settle(); };
  const type = (dataset, value) => { for (const fn of section().listeners.input) fn({ target: { dataset, value } }); };
  return { page, calls, st, click, tick, type, on, html: () => section().firstChild.innerHTML, of: name => calls.filter(c => c[0] === name) };
}
const listPart = html => html.split('data-sc="il"')[1].split('data-sc="id"')[0];

test('页面：19 条待确认按页切成 8 / 8 / 3，翻页控件可用；每行有勾选框', async () => {
  const h = pageHarness(19);
  h.page.open(); await settle();
  let html = h.html();
  assert.match(html, /第 1 \/ 3 页/);
  assert.equal((listPart(html).match(/data-av="item"/g) || []).length, 8);
  assert.equal((listPart(html).match(/data-ipick=/g) || []).length, 8, '每行一个勾选框');
  await h.click({ av: 'inbox-page', d: '1' }); await h.click({ av: 'inbox-page', d: '1' });
  html = h.html();
  assert.match(html, /第 3 \/ 3 页/);
  assert.equal((listPart(html).match(/data-av="item"/g) || []).length, 3);
  assert.match(html, /data-av="inbox-page" data-k="all" data-d="1" disabled/);
  h.page.destroy();
});

test('页面：全选本页 → 批量忽略先确认 → 一次调用 finish-many，结果写清成功几条、失败几条和原因，失败的可一键重试', async () => {
  let attempt = 0;
  const h = pageHarness(10, { 'avatar:finish-many': (p, st, status) => {
    attempt += 1;
    const results = p.items.map(x => ({ ...x, ok: attempt > 1 || x.itemId !== 'i2', ...(attempt > 1 || x.itemId !== 'i2' ? {} : { error: '这条已经处理过了' }) }));
    st.items = st.items.filter(r => !results.some(x => x.ok && x.itemId === r.id));
    return { ...status(), ok: true, action: p.action, total: results.length, succeeded: results.filter(x => x.ok).length, failed: results.filter(x => !x.ok).length, results };
  } });
  h.page.open(); await settle();
  await h.tick({ ipickAll: '1' }, true);
  assert.match(h.html(), /已选 8 条/);
  await h.click({ av: 'batch', op: 'drop' });
  assert.match(h.html(), /忽略选中的 8 条/, '忽略前二次确认');
  assert.equal(h.of('avatar:finish-many').length, 0);
  await h.click({ av: 'confirm-yes' });
  const calls = h.of('avatar:finish-many');
  assert.equal(calls.length, 1, '忽略一次调用批量接口');
  assert.equal(calls[0][1].action, 'drop'); assert.equal(calls[0][1].items.length, 8);
  let html = h.html();
  assert.match(html, /已忽略 7 条，1 条没成功/);
  assert.match(html, /同事i2：这条已经处理过了/);
  assert.match(html, /data-av="batch-retry"/);
  await h.click({ av: 'batch-retry' });
  assert.equal(h.of('avatar:finish-many').length, 2);
  assert.deepEqual(h.of('avatar:finish-many')[1][1].items.map(x => x.itemId), ['i2'], '只重试失败的');
  html = h.html();
  assert.match(html, /已忽略 1 条/);
  h.page.destroy();
});

test('页面：批量确认发送逐条调用，过程中显示「正在发送 x / n」；回上级的应承话标出来让单条确认', async () => {
  const seen = [];
  const h = pageHarness(3, { 'avatar:finish-many': (p, st, status) => {
    seen.push(h.html());
    const x = p.items[0], needAck = x.itemId === 'i3';
    if (!needAck) st.items = st.items.filter(r => r.id !== x.itemId);
    return { ...status(), ok: true, action: 'send', total: 1, succeeded: needAck ? 0 : 1, failed: needAck ? 1 : 0, results: [{ ...x, ok: !needAck, ...(needAck ? { needAck: true, error: '回上级的这句话在应承一件事，请点开这条单独确认发送' } : {}) }] };
  } });
  h.page.open(); await settle();
  await h.tick({ ipick: 'av1|i1' }, true); await h.tick({ ipick: 'av1|i3' }, true);
  assert.match(h.html(), /已选 2 条/);
  await h.click({ av: 'batch', op: 'send' });
  assert.match(h.html(), /发送选中的 2 条草稿/);
  await h.click({ av: 'confirm-yes' });
  const calls = h.of('avatar:finish-many');
  assert.equal(calls.length, 2, '发送逐条调用，才能报进度');
  assert.deepEqual(calls.map(c => c[1].items.length), [1, 1]);
  assert.match(seen[0], /正在发送 1 \/ 2/); assert.match(seen[1], /正在发送 2 \/ 2/);
  const html = h.html();
  assert.match(html, /已发送 1 条，1 条没成功/);
  assert.match(html, /请点开这条单独确认发送/);
  h.page.destroy();
});

// ---- 复审返工（P1-1 / P1-2 / P2-2 / P2-3） ----
test('后端：提醒类在批量发送里标 noDraft（不可重试）；超过 200 条直接报错，不静默截断', async () => {
  const h = fleetHarness();
  try {
    const av = await seeded(h, 2);
    const r = await h.service.finishMany('send', [{ avatarId: av.id, itemId: 'x2' }]);
    assert.equal(r.results[0].ok, false); assert.equal(r.results[0].noDraft, true);
    const many = Array.from({ length: 201 }, (_, i) => ({ avatarId: av.id, itemId: 'y' + i }));
    await assert.rejects(() => h.service.finishMany('drop', many), /一次最多批量处理 200 条/);
  } finally { h.cleanup(); }
});

test('页面：批量发送的二次确认按收信方列出发给谁几条，标出提醒条数和不在当前页的条数', async () => {
  const h = pageHarness(12, {}, st => {
    st.items[1] = { ...st.items[1], group: false, convName: '', who: '同事乙' };
    st.items[2] = { ...st.items[2], state: 'remind', draft: '' };
  });
  h.page.open(); await settle();
  for (const k of ['i1', 'i2', 'i3', 'i4']) await h.tick({ ipick: 'av1|' + k }, true);
  await h.click({ av: 'inbox-page', d: '1' });
  await h.tick({ ipick: 'av1|i10' }, true);
  await h.click({ av: 'batch', op: 'send' });
  const html = h.html();
  assert.match(html, /发送选中的 5 条/);
  assert.match(html, /将发给：示例群 3 条、同事乙（私聊）1 条/);
  assert.match(html, /其中 1 条是提醒，没有草稿，不会发出/);
  assert.match(html, /其中 4 条不在当前页/);
  assert.match(html, /data-av="confirm-yes">发送 4 条</, '确认按钮写真正会发的条数');
  h.page.destroy();
});

test('页面：提醒类失败不进「重试没成功的 K 条」，结果框单独说明需单独处理', async () => {
  const h = pageHarness(3, { 'avatar:finish-many': (p, st, status) => {
    const x = p.items[0], remind = x.itemId === 'i2';
    if (!remind) st.items = st.items.filter(r => r.id !== x.itemId);
    return { ...status(), ok: true, results: [{ ...x, ok: !remind, ...(remind ? { noDraft: true, error: '这条只是提醒，没有草稿可发' } : {}) }] };
  } }, st => { st.items[1] = { ...st.items[1], state: 'remind', draft: '' }; });
  h.page.open(); await settle();
  await h.tick({ ipick: 'av1|i1' }, true); await h.tick({ ipick: 'av1|i2' }, true);
  await h.click({ av: 'batch', op: 'send' }); await h.click({ av: 'confirm-yes' });
  const html = h.html();
  assert.match(html, /已发送 1 条，1 条没成功/);
  assert.doesNotMatch(html, /data-av="batch-retry"/);
  assert.match(html, /提醒 1 条没有草稿，需单独处理/);
  h.page.destroy();
});

test('页面：批量运行中右侧单条按钮禁用、单条操作被挡住，后台刷新不插队重画', async () => {
  let during = '', h;
  h = pageHarness(2, { 'avatar:finish-many': async (p, st, status) => {
    during = h.html();
    const before = h.of('avatar:status').length;
    h.on['avatar:changed']?.(); await settle();
    assert.equal(h.of('avatar:status').length, before, '批量进行中不做软刷新');
    await h.click({ av: 'drop', a: 'av1', i: 'i2' });
    assert.equal(h.of('avatar:drop').length, 0, '批量进行中单条操作被挡住');
    st.items = st.items.filter(r => r.id !== p.items[0].itemId);
    return { ...status(), ok: true, results: [{ ...p.items[0], ok: true }] };
  } });
  h.page.open(); await settle();
  await h.tick({ ipick: 'av1|i1' }, true);
  await h.click({ av: 'batch', op: 'send' }); await h.click({ av: 'confirm-yes' });
  for (let i = 0; i < 50 && /avx-bbar run/.test(h.html()); i += 1) await settle();
  assert.match(during, /data-av="send"[^>]*disabled/);
  assert.match(during, /data-av="drop"[^>]*disabled/);
  assert.match(during, /class="avx-bbar run" data-keep="bbar-run"/);
  assert.doesNotMatch(h.html(), /data-av="send"[^>]*disabled/, '结束即恢复');
  h.page.destroy();
});

test('页面：重试用草稿框里最新的改稿；失败条目已被处理光时给人话终态，不静默', async () => {
  // 一直发不出去：看重试带的稿子、以及条目被别处处理光以后的终态。
  const h = pageHarness(2, { 'avatar:finish-many': (p, st, status) => ({ ...status(), ok: true, results: p.items.map(x => ({ ...x, ok: false, error: '没发出去：网络断了' })) }) });
  h.page.open(); await settle();
  await h.tick({ ipick: 'av1|i1' }, true); await h.tick({ ipick: 'av1|i2' }, true);
  await h.click({ av: 'batch', op: 'send' }); await h.click({ av: 'confirm-yes' });
  assert.match(h.html(), /重试没成功的 2 条/);
  h.type({ edit: 'av1|i1' }, '改过的新稿');
  await h.click({ av: 'batch-retry' });
  const retry = h.of('avatar:finish-many').slice(2);
  assert.equal(retry[0][1].items[0].itemId, 'i1');
  assert.equal(retry[0][1].items[0].text, '改过的新稿', '重试带最新改稿');
  assert.match(h.html(), /重试没成功的 2 条/);
  // 两条在别处被处理掉了（状态刷新后不在待确认里），再点重试 → 人话终态，不再调用接口。
  h.st.items = []; h.on['avatar:changed']?.(); await settle();
  await h.click({ av: 'batch-retry' });
  const before = h.of('avatar:finish-many').length;
  assert.match(h.html(), /没有需要重试的了，已被处理/);
  assert.equal(h.of('avatar:finish-many').length, before);
  h.page.destroy();
});

test('页面：本页全是群分身转交时「全选本页」不可点', async () => {
  const h = pageHarness(2, {}, st => {
    st.avatars = [mk('av1', '甲'), { ...mk('a9', '群答疑'), tpl: 'qa' }];
    st.externalItems = Array.from({ length: 10 }, (_, i) => ({ id: 'q' + i, status: 'pending', kind: 'draft', confidence: 40, askerName: '同事' + i, question: '示例 ' + i, avatarId: 'a9' }));
  });
  h.page.open(); await settle();
  assert.match(h.html(), /data-ipick-all="all"\s+disabled/);
  h.page.destroy();
});

test('页面：批量发送进行中草稿框只读、改稿不生效，后面那条按确认时的内容发（复审 P1）', async () => {
  let during = '', n = 0, h;
  h = pageHarness(2, { 'avatar:finish-many': async (p, st, status) => {
    n += 1;
    if (n === 1) { during = h.html(); h.type({ edit: 'av1|i2' }, '运行中改的稿'); }
    st.items = st.items.filter(r => r.id !== p.items[0].itemId);
    return { ...status(), ok: true, results: [{ ...p.items[0], ok: true }] };
  } });
  h.page.open(); await settle();
  await h.tick({ ipick: 'av1|i1' }, true); await h.tick({ ipick: 'av1|i2' }, true);
  await h.click({ av: 'batch', op: 'send' }); await h.click({ av: 'confirm-yes' });
  for (let i = 0; i < 50 && /avx-bbar run/.test(h.html()); i += 1) await settle();
  assert.match(during, /<textarea id="avx-draft"[^>]*readonly/, '批量进行中草稿框只读');
  const sent = h.of('avatar:finish-many').map(c => c[1].items[0]);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, undefined, '运行中输入的改稿没有混进这一批');
  assert.doesNotMatch(h.html(), /<textarea id="avx-draft"[^>]*readonly/, '结束即恢复可改');
  h.page.destroy();
});
