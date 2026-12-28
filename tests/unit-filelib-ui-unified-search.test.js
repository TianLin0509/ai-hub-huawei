'use strict';
// 用假 DOM（tests/helpers/filelib-fake-dom.js）+ 按契约的假 IPC（tests/helpers/filelib-mock-ipc.js），不起 Electron。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const { createUnifiedSearch } = require(path.join(ROOT, 'renderer', 'unified-search.js'));
const { createMockIpc } = require(path.join(ROOT, 'tests', 'helpers', 'filelib-mock-ipc.js'));
const { createFakeDocument } = require(path.join(ROOT, 'tests', 'helpers', 'filelib-fake-dom.js'));

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 2000) { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('等待超时'); await sleep(10); } }

function setup({ ipc = createMockIpc(), palette } = {}) {
  const { document, window, byId } = createFakeDocument();
  const ran = [], messages = [], dedicated = [];
  const paletteItems = palette || (q => ({
    features: [{ label: '考勤', sub: '页面', title: '左栏 → 考勤', run: () => ran.push('feature:考勤') }].filter(x => !q || x.label.includes(q) || q === 'SRS 对齐'),
    actions: [{ label: '新建会话', sub: '常用命令', run: () => ran.push('action:new') }].filter(x => !q),
    sessions: [{ label: 'SRS 对齐线（打开中）', sub: 'claude', run: () => ran.push('live:srs') }].filter(x => !q || /SRS/.test(q)),
    files: [],
  }));
  const api = createUnifiedSearch({
    document, window, ipcRenderer: ipc, paletteItems, showMessage: m => messages.push(m),
    openSessionSearch: q => dedicated.push(['sessions', q]), openFileLibrary: q => dedicated.push(['files', q]),
    openSessionHit: async payload => ran.push('session:' + (payload && payload.sessionKey)),
  });
  const input = byId('unisearch-input') || byId('unisearch-bar').querySelector('input');
  const page = () => byId('unisearch-page');
  const done = () => { api.close(); if (ipc.dispose) ipc.dispose(); };
  return { api, ipc, document, window, input, byId, page, ran, messages, dedicated, done };
}

test('顶栏挂上了输入框，Ctrl+K 占位提示在；没输入时列出常用操作和打开中的会话（原命令面板条目不丢）', async () => {
  const h = setup();
  try {
    assert.ok(h.byId('unisearch-bar'), '顶栏搜索框挂到 #app-toolbar');
    assert.match(h.byId('unisearch-bar').innerHTML, /Ctrl K/);
    h.api.open('');
    await until(() => h.api.state().dropdown.groups.length > 0);
    const groups = h.api.state().dropdown.groups;
    assert.equal(groups[0].source, 'feature');
    assert.ok(groups[0].items.some(x => x.title === '新建会话'), '常用命令在功能组里');
    assert.equal(groups[1].source, 'sessions');
    assert.match(h.byId('unisearch-drop').innerHTML, /常用操作/);
  } finally { h.done(); }
});

test('分组合并：功能组只用本地 feature-search 的结果，服务端给的 feature 组被忽略；顺序按契约来源顺序；打开中的会话排在会话组最前', async () => {
  const base = createMockIpc();
  const seen = [];
  const ipc = { ...base, invoke: async (ch, p) => {
    seen.push({ channel: ch, payload: p });
    if (ch === 'unisearch:query') {
      return { ok: true, requestId: p.requestId, groups: [
        { source: 'memos', status: 'done', total: 1, elapsedMs: 3, items: [{ id: 'm', title: 'SRS 备忘', snippet: '', highlights: [], ts: 0, meta: '', action: { type: 'open-memo', payload: {} } }] },
        { source: 'feature', status: 'done', total: 9, items: [{ id: 'evil', title: '服务端假功能', snippet: '', highlights: [] }] },
        { source: 'sessions', status: 'done', total: 1, elapsedMs: 3, items: [{ id: 's', title: 'SRS 信道估计', snippet: 'SRS', highlights: [[0, 3]], ts: Date.now(), meta: '', action: { type: 'open-session', payload: { sessionKey: 'hub:x' } } }] },
        { source: 'files', status: 'done', total: 0, items: [] },
      ] };
    }
    return base.invoke(ch, p);
  } };
  const h = setup({ ipc });
  try {
    h.api.open('SRS 对齐');
    await until(() => h.api.state().dropdown.groups.some(g => g.source === 'memos'));
    const groups = h.api.state().dropdown.groups;
    assert.deepEqual(groups.map(g => g.source), ['feature', 'sessions', 'files', 'memos']);
    const feature = groups[0];
    assert.deepEqual(feature.items.map(x => x.title), ['考勤'], '功能组 = 本地 paletteItems 的 features + actions');
    assert.ok(!feature.items.some(x => x.title === '服务端假功能'));
    const sessions = groups[1];
    assert.equal(sessions.items[0].title, 'SRS 对齐线（打开中）', '打开中的会话排最前');
    assert.equal(sessions.items[1].title, 'SRS 信道估计');
    assert.equal(sessions.total, 2);
    assert.equal(seen.find(c => c.channel === 'unisearch:query').payload.scope, 'quick');
  } finally { h.done(); }
});

// 两个目录同名文件、三个相似标题会话，检索索引还没覆盖刚预览的本地文件。
const recent = ['D:\\北区\\交付清单.txt', 'D:\\南区\\交付清单.txt'];
function setupRecent(files = [], history = [], filesStatus = 'done') {
  const base = createMockIpc(), launched = [];
  const h = setup({
    palette: () => ({
      sessions: ['北区', '南区', '东区'].map((area, i) => ({ hubSessionId: 's' + i, label: '交付清单 · ' + area, run: () => launched.push(i) })),
      files: recent.map(file => ({ label: '交付清单.txt', title: file, run: () => launched.push(file) })),
    }),
    ipc: { ...base, invoke: async (ch, p) => ch !== 'unisearch:query' ? base.invoke(ch, p) : {
      ok: true, requestId: p.requestId, groups: [
        { source: 'sessions', status: 'done', items: history },
        { source: 'files', status: filesStatus, items: files, reason: filesStatus === 'done' ? '' : '索引失败' },
        { source: 'memos', status: 'done', items: [] },
      ],
    } },
  });
  return { ...h, launched };
}
const getGroup = (h, where, key) => h.api.state()[where].groups.find(g => g.source === key);

function inputQueries() {
  const ipc = createMockIpc(), calls = [];
  const h = setup({ ipc: { ...ipc, invoke: async (ch, p) => {
    if (ch !== 'unisearch:query') return ipc.invoke(ch, p);
    calls.push([p.scope, p.q]);
    return { ok: true, requestId: p.requestId, groups: [] };
  } } });
  h.api.open('');
  return { ...h, calls };
}

test('顶栏中文选词期间没有半截查询，确认后只用最终文字查一次', async () => {
  const h = inputQueries();
  try {
    h.input.value = '周报';
    h.input.fire('input');
    h.input.fire('compositionstart');
    h.input.value = '周报qing';
    h.input.fire('input', { isComposing: true });
    await sleep(155);
    assert.deepEqual(h.calls, []);
    h.input.value = '周报清单';
    h.input.fire('input', { isComposing: true });
    h.input.fire('compositionend');
    // Chromium can also emit a last input after compositionend.
    h.input.fire('input', { isComposing: false });
    await until(() => h.calls.length > 0);
    await sleep(115);
    assert.deepEqual(h.calls, [['quick', '周报清单']]);
  } finally { h.done(); }
});

test('建议框已收起但搜索仍有焦点时，新一轮中文组词只在确认后重新查询', async () => {
  const h = inputQueries();
  try {
    h.api.close();
    assert.equal(h.document.activeElement, h.input);
    h.input.fire('compositionstart');
    h.input.value = 'qingdan';
    h.input.fire('input', { isComposing: true });
    await sleep(150);
    assert.deepEqual(h.calls, []);
    h.input.value = '清单';
    h.input.fire('compositionend', { data: '清单' });
    await sleep(150);
    assert.equal(h.api.isDropOpen(), true);
    assert.deepEqual(h.calls, [['quick', '清单']]);
  } finally { h.done(); }
});

test('索引进度通知保留选中行，不会把正在浏览的下拉列表拉回去', () => {
  const h = setup();
  try {
    h.api.open('');
    h.input.fire('keydown', { key: 'ArrowDown' });
    assert.equal(h.api.state().dropdown.sel, 0);
    let scrolled = 0;
    const drop = h.byId('unisearch-drop');
    // Replacing the contents of the dropdown creates new rows. Observe the
    // selected row looked up after the repaint, not the detached old row.
    const find = drop.querySelector.bind(drop);
    drop.querySelector = selector => {
      const row = find(selector);
      if (row && selector === '.us-hit.is-sel') row.scrollIntoView = () => { scrolled++; };
      return row;
    };
    h.ipc.pushIndex({ state: 'building', done: 40, total: 100 });
    assert.match(drop.innerHTML, /索引建立中 40%/);
    assert.equal(h.api.state().dropdown.sel, 0);
    assert.equal(scrolled, 0);
  } finally { h.done(); }
});

test('组词结束没有额外 input 也查，失焦迟到的结束事件不会重开下拉框', async () => {
  const h = inputQueries();
  try {
    h.input.fire('compositionstart');
    h.input.value = 'qingdan';
    h.input.fire('input', { isComposing: true });
    h.input.value = '清单';
    h.input.fire('compositionend');
    await until(() => h.calls.length > 0);
    h.input.fire('compositionstart');
    h.input.value = '清单bei';
    h.input.fire('input', { isComposing: true });
    h.api.close();
    h.input.blur();
    h.input.fire('compositionend', { data: '备' });
    await sleep(155);
    assert.equal(h.api.isDropOpen(), false);
    assert.deepEqual(h.calls, [['quick', '清单']]);
  } finally { h.done(); }
});

test('结果页给输入法保留候选上下键和确认键，普通回车仍可搜索', async () => {
  const h = inputQueries();
  try {
    h.api.openResults('清单');
    const field = h.page().querySelector('[data-us-q]');
    field.value = 'huiyi';
    for (const key of ['Enter','ArrowUp','ArrowDown']) {
      assert.equal(field.fire('keydown', { key, isComposing: true }).defaultPrevented, false, key);
      assert.equal(field.fire('keydown', { key, keyCode: 229 }).defaultPrevented, false, key);
    }
    field.value = '会议';
    assert.equal(field.fire('keydown', { key: 'Enter' }).defaultPrevented, true);
    assert.deepEqual(h.calls, [['full', '清单'], ['full', '会议']]);
  } finally { h.done(); }
});

test('快速搜索：索引补入同名文件后，回车仍打开刚才用方向键选中的完整路径', async () => {
  const indexed = { id: 'archive', title: '交付清单.txt', action: { type: 'open-file', payload: { path: 'D:\\归档\\交付清单.txt' } } };
  const h = setupRecent([indexed]);
  try {
    h.api.open('交付清单');
    // Three live titles precede the two recent files, before the async reply.
    for (let n = 0; n < 4; n++) h.input.fire('keydown', { key: 'ArrowDown' });
    assert.equal(h.api.state().dropdown.sel, 3);
    await until(() => getGroup(h, 'dropdown', 'memos'));
    assert.equal(h.api.state().dropdown.sel, 4);
    h.input.fire('keydown', { key: 'Enter' });
    assert.deepEqual(h.launched, [recent[0]]);
  } finally { h.done(); }
});

test('快速搜索：服务中断重建功能组后，保留原功能，不能按同名或行号猜', async () => {
  for (const changed of [false, true]) {
    let lookups = 0;
    const calls = [];
    const h = setup({ ipc: createMockIpc({ scenario:'missing' }), palette: () => {
      const id = ++lookups > 1 && changed ? 'new' : 'original';
      return { features: [{ label:'考勤', searchTarget:id, run:()=>calls.push(id) }] };
    } });
    try {
      h.api.open('考勤');
      h.input.fire('keydown', { key: 'ArrowDown' });
      assert.equal(h.api.state().dropdown.sel, 0);
      await until(() => h.api.state().dropdown.service);
      assert.equal(h.api.state().dropdown.sel, changed ? -1 : 0);
      h.input.fire('keydown', { key: 'Enter' });
      assert.deepEqual(calls, changed ? [] : ['original']);
    } finally { h.done(); }
  }
});

test('快速搜索：原会话被挤出前三条时取消选中，不套用同一个行号', async () => {
  const history = { id: 'archived', title: '交付清单 · 历史', action: { type: 'open-session', payload: { sessionKey: 'old' } } };
  const h = setupRecent([], [history]);
  try {
    h.api.open('交付清单');
    for (let n = 0; n < 3; n++) h.input.fire('keydown', { key: 'ArrowDown' });
    assert.equal(h.api.state().dropdown.sel, 2);
    await until(() => getGroup(h, 'dropdown', 'memos'));
    assert.equal(h.api.state().dropdown.sel, -1);
    h.input.fire('keydown', { key: 'Enter' });
    assert.deepEqual(h.ran, []);
    assert.deepEqual(h.launched, []);
    assert.ok(h.api.isPageOpen());
  } finally { h.done(); }
});

test('快速搜索：同一路径从内部预览变成系统打开时不能沿用回车动作', async () => {
  const h = setupRecent([{ id: 'same', title: '交付清单.txt', action: { type: 'open-file', payload: { path: recent[0] } } }]);
  try {
    h.api.open('交付清单');
    for (let n = 0; n < 4; n++) h.input.fire('keydown', { key: 'ArrowDown' });
    assert.equal(h.api.state().dropdown.sel, 3);
    await until(() => getGroup(h, 'dropdown', 'memos'));
    assert.equal(h.api.state().dropdown.sel, -1);
  } finally { h.done(); }
});

test('快速搜索：闭合后重开同一关键词，前一次晚到的答复不覆盖新结果', async () => {
  const base = createMockIpc(), replies = [];
  const h = setup({ ipc: { ...base, invoke(ch, p) {
    if (ch !== 'unisearch:query') return base.invoke(ch, p);
    return new Promise(resolve => replies.push(title => resolve({
      ok: true, groups: [{ source: 'memos', items: [{ id: title, title }] }],
    })));
  } } });
  try {
    h.api.open('SRS');
    assert.equal(replies.length, 1);
    h.input.fire('keydown', { key: 'Escape' });
    h.api.open('SRS');
    assert.equal(replies.length, 2);
    replies[1]('新结果');
    await until(() => getGroup(h, 'dropdown', 'memos'));
    replies[0]('旧结果');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getGroup(h, 'dropdown', 'memos').items[0].title, '新结果');
  } finally { replies.forEach(reply => reply('清理')); h.done(); }
});

test('快速搜索：清空文字后不再显示上一次请求的错误', async () => {
  const h = setup({ ipc: createMockIpc({ scenario: 'missing' }) });
  try {
    h.api.open('交付清单');
    await until(() => h.api.state().dropdown.service);
    h.input.value = '';
    h.input.fire('input');
    await until(() => h.api.state().dropdown.q === '');
    assert.equal(h.api.state().dropdown.service, null);
    assert.doesNotMatch(h.byId('unisearch-drop').innerHTML, /us-service/);
  } finally { h.done(); }
});

test('快速搜索：关闭后取消还没发出的检索，重开时只查最后一次输入', async () => {
  const base = createMockIpc(), queries = [];
  const h = setup({ ipc: { ...base, invoke(ch, p) {
    if (ch === 'unisearch:query') queries.push(p.q);
    return base.invoke(ch, p);
  } } });
  try {
    h.api.open('');
    h.input.value = '周报';
    h.input.fire('input');
    h.input.fire('keydown', { key: 'Escape' });
    await sleep(150);
    assert.deepEqual(queries, []);
    h.api.open('周报');
    await until(() => getGroup(h, 'dropdown', 'memos'));
    assert.deepEqual(queries, ['周报']);
  } finally { h.done(); }
});

test('索引正常但还没有命中：下拉和全部结果都可找到第三个打开的会话和两份同名预览', async () => {
  const h = setupRecent();
  try {
    h.api.open('交付清单');
    await until(() => getGroup(h, 'dropdown', 'memos'));
    h.api.openResults('交付清单');
    await until(() => getGroup(h, 'results', 'memos')?.status === 'done');
    for (const where of ['dropdown', 'results']) {
      const sessions = getGroup(h, where, 'sessions'), files = getGroup(h, where, 'files');
      assert.equal(sessions.total, 3);
      assert.equal(sessions.items[2].title, '交付清单 · 东区');
      assert.equal(files.total, 2);
      assert.deepEqual(files.items.map(x => x.action.payload.path), recent);
    }
    getGroup(h, 'results', 'sessions').items[2].run();
    getGroup(h, 'results', 'files').items[1].run();
    assert.deepEqual(h.launched, [2, recent[1]]);
  } finally { h.done(); }
});

test('索引已有同一文件时保留原命中和操作，文件用完整路径去重，历史正文仍占前 3', async () => {
  const indexed = { id: 'f1', title: '交付清单.txt', snippet: '已归档', action: { type: 'open-file', payload: { path: 'd:/北区/交付清单.TXT', sessionKey: 'hub:n' } } };
  const history = { id: 'h1', title: '审阅记录', snippet: '上次交付清单', action: { type: 'open-session', payload: { key: 'hub:h' } } };
  const h = setupRecent([indexed], [history]);
  try {
    h.api.open('交付清单');
    await until(() => getGroup(h, 'dropdown', 'memos'));
    const g = getGroup(h, 'dropdown', 'files');
    assert.equal(g.total, 2);
    assert.deepEqual(g.items[0], indexed);
    assert.equal(g.items[1].meta, recent[1]);
    const s = getGroup(h, 'dropdown', 'sessions');
    assert.equal(s.total, 4);
    assert.deepEqual(s.items[2], history);
    assert.equal(s.items[3].title, '交付清单 · 东区');
  } finally { h.done(); }
});

test('文件索引报错仍可打开最近预览，推送重算去重和数量，保留旧请求隔离', async () => {
  const h = setupRecent([], [], 'error');
  try {
    h.api.openResults('交付清单');
    const files = () => getGroup(h, 'results', 'files');
    await until(() => files()?.status === 'error');
    assert.equal(files().reason, '索引失败');
    assert.equal(files().items.length, 2);
    const requestId = h.api.state().results.requestId;
    const push = (source, items, id = requestId) => h.ipc.emit('unisearch:group', { requestId: id, group: { source, status: 'done', items } });
    push('files', [], 'expired');
    assert.equal(files().status, 'error');
    push('files', [{ id: 'i', title: '交付清单.txt', action: { type: 'open-file', payload: { path: recent[1] } } }]);
    assert.equal(files().total, 2);
    assert.equal(files().items[0].id, 'i');
    push('files', []);
    assert.deepEqual(files().items.map(x => x.meta), recent);
    push('sessions', []);
    assert.equal(getGroup(h, 'results', 'sessions').total, 3);
  } finally { h.done(); }
});

test('打开中的会话和正文用会话 ID 合并，不会按标题冲掉其他会话，保留定位正文的动作', async () => {
  const hit = { id: 'hub:s2', title: '交付清单 · 东区', snippet: '已签收', action: { type: 'open-session', payload: { hubSessionId: 's2', eventId: 'e1' } } };
  const sameTitle = { ...hit, id: 'hub:archive', action: { type: 'open-session', payload: { hubSessionId: 'archive' } } };
  const h = setupRecent([], [hit, sameTitle]);
  try {
    h.api.open('交付清单');
    await until(() => getGroup(h, 'dropdown', 'memos'));
    const g = getGroup(h, 'dropdown', 'sessions');
    assert.equal(g.total, 4);
    assert.deepEqual(g.items.slice(2), [hit, sameTitle]);
  } finally { h.done(); }
});

test('两个长路径下的同名文件，列表能直接分清所在目录，动作一直用全路径', async () => {
  const paths = ['北区', '南区'].map(area => 'D:\\交付文件\\' + '跨年专题\\'.repeat(13) + area + '\\交付清单.txt');
  const h = setup({ palette: () => ({ files: paths.map(title => ({ title, label: '交付清单.txt' })) }) });
  try {
    h.api.open('交付清单');
    await until(() => getGroup(h, 'dropdown', 'memos'));
    const items = getGroup(h, 'dropdown', 'files').items.filter(x => x.local);
    assert.equal(items.length, 2);
    assert.match(items[0].snippet.slice(0, 35), /北区/);
    assert.match(items[1].snippet.slice(0, 35), /南区/);
    assert.deepEqual(items.map(x => x.action.payload.path), paths);
    assert.deepEqual(items.map(x => x.meta), paths);
  } finally { h.done(); }
});

test('键盘：↓ 选中、↑ 回到输入框、回车打开选中项（功能项在本地执行）、Esc 收起', async () => {
  const h = setup();
  try {
    h.api.open('SRS 对齐');
    await until(() => h.api.state().dropdown.groups.some(g => g.source === 'files' && g.items.length));
    assert.equal(h.api.isDropOpen(), true);
    assert.equal(h.api.state().dropdown.sel, -1);
    const down = h.input.fire('keydown', { key: 'ArrowDown' });
    assert.equal(down.defaultPrevented, true);
    assert.equal(h.api.state().dropdown.sel, 0);
    h.input.fire('keydown', { key: 'ArrowDown' });
    assert.equal(h.api.state().dropdown.sel, 1);
    h.input.fire('keydown', { key: 'ArrowUp' });
    h.input.fire('keydown', { key: 'ArrowUp' });
    assert.equal(h.api.state().dropdown.sel, -1, '↑ 到顶回到输入框');
    h.input.fire('keydown', { key: 'ArrowUp' });
    assert.ok(h.api.state().dropdown.sel > 0, '在输入框按 ↑ 跳到最后一条');
    // 回到第一条（功能组「考勤」）回车：本地 run，不进结果页
    h.input.fire('keydown', { key: 'ArrowDown' });
    assert.equal(h.api.state().dropdown.sel, -1);
    h.input.fire('keydown', { key: 'ArrowDown' });
    h.input.fire('keydown', { key: 'Enter' });
    await sleep(10);
    assert.deepEqual(h.ran, ['feature:考勤']);
    assert.equal(h.api.isDropOpen(), false);
    assert.equal(h.api.isPageOpen(), false);
    // Esc
    h.api.open('SRS 对齐');
    assert.equal(h.api.isDropOpen(), true);
    const esc = h.input.fire('keydown', { key: 'Escape' });
    assert.equal(esc.defaultPrevented, true);
    assert.equal(h.api.isDropOpen(), false);
  } finally { h.done(); }
});

test('没选中时回车进结果页（scope=full），「查看全部」同样', async () => {
  const h = setup();
  try {
    h.api.open('SRS 对齐');
    await until(() => h.api.state().dropdown.groups.length > 1);
    h.input.fire('keydown', { key: 'Enter' });
    assert.equal(h.api.isPageOpen(), true);
    assert.equal(h.api.isDropOpen(), false);
    await until(() => h.ipc.calls.some(c => c.channel === 'unisearch:query' && c.payload.scope === 'full'));
    assert.match(h.byId('unisearch-drop').innerHTML, /查看全部/);
  } finally { h.done(); }
});

test('结果页：慢源逐组到达；进行中显示「搜索中·已用 X 秒」，失败写原因并给「去专用搜索」，超时也落终态', async () => {
  const ipc = createMockIpc({ scenario: 'slow', delays: { meetings: 20, ppt: 30 } });
  const h = setup({ ipc });
  try {
    h.api.openResults('SRS 对齐');
    const page = h.page();
    const strip = page.slot('strip'), list = page.slot('list'), stat = page.slot('stat'), sources = page.slot('sources');
    // 刚发出时：会话、文件、备忘、会议、PPT、邮件都在搜
    assert.match(stat.innerHTML, /搜索中·已用 0 秒/);
    await until(() => { const g = new Map(h.api.state().results.groups.map(x => [x.source, x])); return g.get('ppt').status === 'error' && g.get('meetings').status === 'done'; });
    const g = new Map(h.api.state().results.groups.map(x => [x.source, x]));
    assert.equal(g.get('feature').status, 'done');
    assert.equal(g.get('sessions').status, 'done');
    assert.equal(g.get('meetings').items.length, 2);
    assert.equal(g.get('outlook').status, 'pending', '邮件还在搜');
    assert.match(strip.innerHTML, /<b>邮件<\/b><span data-us-elapsed>搜索中·已用 \d+ 秒/);
    assert.match(strip.innerHTML, /<b>PPT 页<\/b>没搜成：PPT Doctor 没有响应[^<]*<button[^>]*data-us="dedicated" data-src="ppt">去专用搜索/);
    assert.match(sources.innerHTML, /data-s="ppt"[\s\S]*?us-bad/, '来源栏 PPT 标红');
    assert.match(sources.innerHTML, /data-s="outlook"[\s\S]*?fl-spin/, '来源栏邮件转圈');
    assert.match(list.innerHTML, /us-row/, '已到达的结果先列出来，不等慢源');
    // 后端推一组超时
    ipc.emit('unisearch:group', { requestId: h.api.state().results.requestId, group: { source: 'outlook', status: 'timeout', reason: 'Outlook 25 秒没回', elapsedMs: 25000, total: 0, items: [] } });
    assert.equal(h.api.state().results.groups.find(x => x.source === 'outlook').status, 'timeout');
    assert.match(strip.innerHTML, /超时：Outlook 25 秒没回.*去专用搜索/);
    assert.doesNotMatch(stat.innerHTML, /搜索中/, '全部落终态后不再显示「搜索中」');
    // 别的请求的推送不串台
    ipc.emit('unisearch:group', { requestId: 'other', group: { source: 'outlook', status: 'done', total: 1, items: [{ id: 'x', title: '串台' }] } });
    assert.equal(h.api.state().results.groups.find(x => x.source === 'outlook').status, 'timeout');
  } finally { h.done(); }
});

test('结果页：新的搜索取消上一次还在跑的慢源（unisearch:cancel）', async () => {
  const ipc = createMockIpc({ scenario: 'slow', delays: { meetings: 5000, ppt: 5000 } });
  const h = setup({ ipc });
  try {
    h.api.openResults('SRS');
    await until(() => ipc.calls.some(c => c.payload && c.payload.scope === 'full'));
    const first = h.api.state().results.requestId;
    await sleep(20);
    h.api.openResults('对齐');
    await until(() => ipc.calls.some(c => c.channel === 'unisearch:cancel'));
    assert.equal(ipc.calls.find(c => c.channel === 'unisearch:cancel').payload.requestId, first);
  } finally { h.done(); }
});

test('结果页空结果：说明搜了几类来源，给专用搜索入口', async () => {
  const ipc = createMockIpc({ delays: { meetings: 5, ppt: 5, outlook: 10 } });
  const h = setup({ ipc, palette: () => ({ features: [], actions: [], sessions: [], files: [] }) });
  try {
    h.api.openResults('PUCCH 格式4 跳频');
    await until(() => h.api.state().results.groups.every(g => g.status !== 'pending'));
    const list = h.page().slot('list').innerHTML;
    assert.match(list, /没找到“PUCCH 格式4 跳频”/);
    assert.match(list, /已搜完 7 类来源/);
    assert.match(list, /data-src="outlook"/);
    assert.match(list, /data-us="requery" data-q="PUCCH"/, '多词给「换个说法」');
  } finally { h.done(); }
});

test('后端通道不存在（No handler registered）：下拉不崩，功能组照常，会话退回打开中的会话，并说明原因', async () => {
  const ipc = createMockIpc({ scenario: 'missing' });
  const h = setup({ ipc });
  try {
    h.api.open('SRS 对齐');
    await until(() => h.api.state().dropdown.service);
    const st = h.api.state().dropdown;
    assert.equal(st.service.missing, true);
    assert.deepEqual(st.groups.map(g => g.source), ['feature', 'sessions', 'files']);
    assert.equal(st.groups[1].items[0].title, 'SRS 对齐线（打开中）');
    assert.match(h.byId('unisearch-drop').innerHTML, /搜索服务还没就绪/);
    // 结果页同样不崩：本地组照常，其余组落成「没搜成」，不留「搜索中」
    h.api.openResults('SRS 对齐');
    await until(() => h.api.state().results.groups.every(g => g.status !== 'pending'));
    const g = new Map(h.api.state().results.groups.map(x => [x.source, x]));
    assert.equal(g.get('feature').status, 'done');
    assert.equal(g.get('outlook').status, 'error');
    assert.equal(g.get('outlook').reason, '搜索服务还没就绪');
    assert.match(h.page().slot('strip').innerHTML, /搜索服务<\/b>还没就绪/);
  } finally { h.done(); }
});

test('ipcRenderer 没有 on（不支持推送）也能创建，不抛异常', () => {
  const { document, window } = createFakeDocument();
  const ipc = { invoke: async () => { throw new Error("No handler registered for 'unisearch:query'"); } };
  const api = createUnifiedSearch({ document, window, ipcRenderer: ipc });
  assert.equal(typeof api.toggle, 'function');
  api.close();
});

// P1-3（2026-12-12 审查修复）：功能项 / 打开中的会话在底层切换，执行前要收起结果页和文件库；打开结果页时收起所有已挂的全屏页。
const QUICK_LIMIT_TEST = { feature: 3, sessions: 3, files: 3, memos: 2 };
function flatIndexOf(groups, q, pred) {
  let i = 0;
  for (const g of groups) {
    const shown = g.items.slice(0, q ? QUICK_LIMIT_TEST[g.source] || 3 : 4);
    for (const hit of shown) { if (pred(hit)) return i; i += 1; }
  }
  return -1;
}
async function pickInDrop(h, q, pred) {
  h.api.open(q);
  await until(() => flatIndexOf(h.api.state().dropdown.groups, q, pred) >= 0 && h.api.state().dropdown.groups.some(g => g.source === 'files' && g.items.length));
  const idx = flatIndexOf(h.api.state().dropdown.groups, q, pred);
  for (let k = 0; k <= idx; k += 1) h.input.fire('keydown', { key: 'ArrowDown' });
  assert.equal(h.api.state().dropdown.sel, idx);
  h.input.fire('keydown', { key: 'Enter' });
  await sleep(10);
}

for (const [label, pred, expectRan] of [
  ['打开中的会话', hit => hit.title === 'SRS 对齐线（打开中）', 'live:srs'],
  ['功能项', hit => hit.title === '考勤', 'feature:考勤'],
]) {
  test(`选中「${label}」：先收起结果页和文件库，再在底层切换`, async () => {
    const h = setup();
    let fileLibraryHidden = 0;
    h.window.__fileLibraryHide = () => { fileLibraryHidden += 1; };
    try {
      h.api.openResults('SRS 对齐');
      assert.equal(h.api.isPageOpen(), true);
      fileLibraryHidden = 0;
      await pickInDrop(h, 'SRS 对齐', pred);
      assert.deepEqual(h.ran, [expectRan]);
      assert.equal(h.api.isPageOpen(), false, '结果页已收起');
      assert.ok(fileLibraryHidden >= 1, '文件库也收起');
    } finally { h.done(); }
  });
}

test('打开结果页：所有挂在 window.__*Hide 上的全屏页都收起（含审查列出的 11 个），不收自己', async () => {
  const h = setup();
  const names = ['__profileHide', '__communityHide', '__teamHide', '__avatarHide', '__teammatesHide', '__weclawHide', '__skillPlazaHide', '__cloudHide',
    '__welinkBlackboardHide', '__webSessionHide', '__webRoundtableHide', '__companyRoomsHide', '__fileLibraryHide', '__someFuturePageHide'];
  const hidden = [];
  for (const n of names) h.window[n] = () => hidden.push(n);
  h.window.__brokenHide = () => { throw new Error('那一页自己坏了'); };
  try {
    h.api.openResults('SRS');
    assert.equal(h.api.isPageOpen(), true, '别的页收起出错也不挡结果页');
    assert.deepEqual(hidden.sort(), [...names].sort());
  } finally { h.done(); }
});

test('P2-2：点备忘直达个人助理的备忘并选中那条，不再跳到公司助理', async () => {
  const h = setup();
  const shown = [];
  h.window.__assistantShowMemos = id => shown.push(id);
  let flHidden = 0;
  h.window.__fileLibraryHide = () => { flHidden += 1; };
  try {
    await h.api.openDedicated('memos', '季度报告', { id: 'm1' });
    assert.deepEqual(shown, ['m1']);
    assert.ok(flHidden >= 1, '从文件库里点进来也收起文件库');
    const src = require('node:fs').readFileSync(path.join(ROOT, 'renderer', 'unified-search.js'), 'utf8');
    assert.match(src, /memos: 'btn-assistant'/, '没有直达入口时退回左栏「助理」');
  } finally { h.done(); }
});
