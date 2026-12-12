'use strict';
// 仅供测试：按 IPC 契约 v1 模拟主进程的 filelib:* / unisearch:*（文件库 + 统一搜索，2026-12-11）。
// 生产代码不引用本文件。两种用法：
//   1) 单测：createMockIpc({ scenario }) 得到一个带 invoke / on / removeListener / emit 的假 ipcRenderer；
//   2) 隔离 Hub 截图：在渲染进程里 install(require('electron').ipcRenderer, { scenario, root })，
// 场景：normal（28 个文件、索引就绪）、fresh（全新用户，0 个文件）、building（索引建立中 63%）、slow（结果页：邮件慢、PPT 失败）。
const path = require('path');

const DAY = 86400000;
const SESSIONS = [
  { key: 'hub:s-align', title: '信道仿真 对齐线 3', agent: 'Claude Opus', provider: 'claude' },
  { key: 'codex:default:s-sched', title: '调度器 PF vs AI', agent: 'Codex', provider: 'codex' },
  { key: 'hub:s-l2', title: 'L2 资源调度 立项', agent: 'Claude Opus', provider: 'claude' },
  { key: 'hub:s-field', title: '外场问题定界', agent: 'Claude Sonnet', provider: 'claude' },
  { key: 'codex:default:s-msg', title: 'MSG 门限扫参', agent: 'Codex', provider: 'codex' },
  { key: 'hub:s-week', title: '周报助手', agent: 'Claude Sonnet', provider: 'claude' },
  { key: 'hub:s-contest', title: '大赛复盘', agent: 'Claude Opus', provider: 'claude' },
];
// [文件名, 会话下标, 距今小时, 操作, 大小]
const FILES = [
  ['SRS调度对齐-六小区对比.csv', 0, 0.5, 'create', 88064], ['对齐线3-首个不一致定位.md', 0, 1.1, 'modify', 12288], ['srs_align_probe.py', 0, 1.6, 'modify', 7168],
  ['六小区 SINR CDF 对比.png', 1, 3.4, 'create', 219136], ['周报-第49周.docx', 5, 4.9, 'create', 38912], ['L2 资源调度 立项评审.pptx', 2, 5.6, 'modify', 4404019],
  ['20261211-调度器对比报告.html', 1, 6.2, 'create', 655360], ['MSG 门限扫参-结果汇总.csv', 4, 26, 'create', 53248], ['airview_sweep_batch2.py', 4, 28, 'create', 9216],
  ['无线算法大赛复盘.pptx', 6, 31, 'modify', 7130317], ['外场问题定界-时间线.md', 3, 50, 'create', 15360], ['cellDT-537-低速率用户.xlsx', 3, 53, 'modify', 312320],
  ['调度器收益口径.docx', 1, 75, 'modify', 45056], ['pf_vs_ai_metrics.json', 1, 77, 'create', 4096], ['MSG 门限-推荐值.md', 4, 98, 'create', 6144],
  ['立项答辩-问题清单.md', 2, 120, 'create', 9216], ['srs_period_patch.diff', 0, 140, 'create', 3072], ['六小区拓扑示意.svg', 0, 170, 'create', 22528],
  ['外场日志解析.py', 3, 200, 'modify', 18432], ['资源调度 预算表.xlsx', 2, 230, 'create', 66560], ['大赛第二轮方案.docx', 6, 260, 'modify', 98304],
  ['调度器 A-B 对照.csv', 1, 300, 'create', 30720], ['beam_mgmt_notes.txt', 3, 330, 'create', 2048], ['评审纪要-整理.md', 2, 360, 'modify', 11264],
  ['SINR 分布-外场.png', 3, 400, 'create', 180224], ['msg_threshold_sweep.yaml', 4, 430, 'create', 1024], ['复盘-得分曲线.html', 6, 470, 'create', 204800],
  ['旧版对齐脚本.py', 0, 500, 'modify', 5120],
];
const KIND = { csv: 'sheet', xlsx: 'sheet', md: 'doc', docx: 'doc', txt: 'doc', diff: 'other', pptx: 'slide', py: 'code', json: 'code', yaml: 'code', html: 'web', svg: 'web', png: 'image' };

function buildFiles({ root = 'D:\\Work\\filelib-demo', now = Date.now() } = {}) {
  return FILES.map(([name, si, hours, op, size], i) => {
    const s = SESSIONS[si];
    const ext = (name.match(/\.([^.]+)$/) || [])[1] || '';
    return {
      path: path.join(root, s.title.replace(/\s+/g, '-'), name), name, ext, kind: KIND[ext] || 'other', sizeBytes: size,
      exists: i !== 11, sessionKey: s.key, sessionTitle: s.title, provider: s.provider, agentLabel: s.agent, op, ts: now - hours * 3600000,
      versions: op === 'modify' ? 2 + (i % 3) : 1, pinned: [0, 4, 5, 7].includes(i), openCount: 10 - (i % 7),
    };
  });
}

function hitsFor(source, q, now) {
  const H = (id, title, snippet, meta, hoursAgo, action) => {
    const hl = [];
    for (const w of String(q).split(/\s+/).filter(Boolean)) { let i = snippet.toLowerCase().indexOf(w.toLowerCase()); while (i >= 0) { hl.push([i, i + w.length]); i = snippet.toLowerCase().indexOf(w.toLowerCase(), i + w.length); } }
    return { id, title, snippet, highlights: hl, ts: now - hoursAgo * 3600000, meta, action };
  };
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const keep = list => list.filter(h => words.some(w => (h.title + h.snippet).toLowerCase().includes(w)));
  return keep(allHits());
  function allHits() {
  if (source === 'sessions') return [
    H('s1', '信道仿真 对齐线 3', '第 37 拍 C3 的 SRS 调度和参考平台不一致，SINR 差 0.38 dB；先回到 20 拍确认对齐，再放大到 100 拍。', 'Claude Opus · 第 96 条消息', 2, { type: 'open-session', payload: { sessionKey: 'hub:s-align', title: '信道仿真 对齐线 3' } }),
    H('s2', 'SRS 信道估计调参', 'SRS 周期从 20 ms 改到 10 ms 后，DMRS 插值误差下降 1.2 dB，对齐线可以复用这组配置。', 'Codex', 26, { type: 'open-session', payload: { sessionKey: 'codex:default:s-sched', title: 'SRS 信道估计调参' } }),
  ];
  if (source === 'files') return [
    H('f1', 'SRS调度对齐-六小区对比.csv', '六小区 × 100 拍 SRS 调度对齐，首个不一致在第 37 拍 C3，其余五个小区零不一致。', '信道仿真 对齐线 3 · Claude Opus 生成', 0.5, { type: 'open-file', payload: { path: 'D:\\Work\\filelib-demo\\信道仿真-对齐线-3\\SRS调度对齐-六小区对比.csv' } }),
    H('f2', '对齐线3-首个不一致定位.md', '对齐线 3 首个不一致定位：SRS 周期配置在 C3 被覆盖为 40 ms，导致第 37 拍调度错位。', '信道仿真 对齐线 3 · Claude Opus 修改', 1.1, { type: 'open-file', payload: { path: 'D:\\Work\\filelib-demo\\信道仿真-对齐线-3\\对齐线3-首个不一致定位.md' } }),
  ];
  if (source === 'memos') return [H('m1', '12-09 备忘 · SRS 对齐先小后大', 'SRS 对齐先跑 20 拍，零不一致再放到 100 拍；长单只用来确认，不用来找问题。', '12-09 记下', 46, { type: 'open-memo', payload: { id: 'memo-1209' } })];
  if (source === 'meetings') return [
    H('t1', '12-10 周会纪要 · 第 3 项 SRS 对齐', '结论：对齐线 3 先在 100 拍内修掉 C3 问题，再派 400 拍；周五前给结论。', '无线 AI 周会', 20, { type: 'open-meeting', payload: { id: 'meet-1210' } }),
    H('t2', '资源调度立项预审纪要', '评委关注 SRS 调度对齐的收益口径，要求补充六小区数据和 参考平台对照。', '立项预审会', 70, { type: 'open-meeting', payload: { id: 'meet-1208' } }),
  ];
  if (source === 'outlook') return [H('o1', 'RE: 六小区 SRS 对齐进展同步', 'C3 的 SRS 周期覆盖问题这边也复现了，参考平台侧配置是 20 ms，对齐时以参考平台为准。', 'Outlook · 邮件', 22, { type: 'open-mail', payload: { id: 'mail-1' } })];
  if (source === 'ppt') return [H('p1', 'L2 资源调度 立项评审.pptx · 第 7 页', 'SRS 调度对齐收益：六小区边缘速率 +11.2%，对齐误差 < 0.1 dB。', '第 7 / 24 页', 5, { type: 'open-ppt', payload: { file: 'L2 资源调度 立项评审.pptx', page: 7 } })];
  return [];
  }
}

function createMockIpc({ scenario = 'normal', root, now = () => Date.now(), delays = {} } = {}) {
  const listeners = new Map();
  const files = scenario === 'fresh' ? [] : buildFiles({ root, now: now() });
  const visible = scenario === 'building' ? files.slice(0, 9) : files;
  const indexState = scenario === 'building' ? { state: 'building', done: 63, total: 100, searchable: 9412 }
    : { state: 'ready', done: 100, total: 100, searchable: scenario === 'fresh' ? 0 : 14206 };
  const timers = new Set();
  const calls = [];
  const emit = (channel, payload) => { for (const fn of listeners.get(channel) || []) fn({}, payload); };
  const later = (ms, fn) => { if (ms == null || ms < 0) return; const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
  const cancelled = new Set();

  function list(req = {}) {
    const q = String(req.q || '').toLowerCase();
    let rows = visible.filter(f => (!q || [f.name, f.sessionTitle, f.agentLabel].some(x => String(x).toLowerCase().includes(q))));
    const kinds = { all: rows.length };
    for (const f of rows) kinds[f.kind] = (kinds[f.kind] || 0) + 1;
    const bySession = new Map();
    for (const f of rows) { const s = bySession.get(f.sessionKey) || { key: f.sessionKey, title: f.sessionTitle, count: 0, ts: 0 }; s.count++; s.ts = Math.max(s.ts, f.ts); bySession.set(f.sessionKey, s); }
    if (req.kind && req.kind !== 'all') rows = rows.filter(f => f.kind === req.kind);
    if (req.sessionKey) rows = rows.filter(f => f.sessionKey === req.sessionKey);
    if (req.pinnedOnly) rows = rows.filter(f => f.pinned);
    rows = rows.slice().sort((a, b) => b.ts - a.ts);
    const size = Number(req.pageSize) || 10, page = Number(req.page) || 1;
    if (req.includeFacets === false) return { ok: true, items: rows.slice((page - 1) * size, page * size).map(f => ({ ...f })), total: rows.length, facets: null, index: { ...indexState } };
    return { ok: true, items: rows.slice((page - 1) * size, page * size).map(f => ({ ...f })), total: rows.length,
      facets: { kinds, sessions: [...bySession.values()].sort((a, b) => b.ts - a.ts).map(({ key, title, count }) => ({ key, title, count })) }, index: { ...indexState } };
  }

  const handlers = {
    'filelib:list': list,
    'filelib:history': ({ path: p }) => {
      const f = files.find(x => x.path === p);
      if (!f) return { ok: true, entries: [] };
      return { ok: true, entries: Array.from({ length: f.versions }, (_, i) => ({ ts: f.ts - i * 3.5 * 3600000, op: i === f.versions - 1 ? 'create' : 'modify', sessionKey: f.sessionKey, sessionTitle: f.sessionTitle, agentLabel: f.agentLabel })) };
    },
    'filelib:pin': ({ path: p, pinned }) => { const f = files.find(x => x.path === p); if (f) f.pinned = !!pinned; return { ok: true }; },
    'filelib:open': ({ path: p }) => { const f = files.find(x => x.path === p); if (f) f.openCount++; return { ok: true }; },
    'filelib:reveal': () => ({ ok: true }),
    'filelib:add-pins': ({ paths }) => ({ ok: true, added: (paths || []).length }),
    'unisearch:cancel': ({ requestId }) => { cancelled.add(requestId); return { ok: true }; },
    'unisearch:query': ({ q, scope, requestId }) => {
      const t = now();
      const group = (source, extra = {}) => { const items = hitsFor(source, q, t); return { source, status: 'done', elapsedMs: 40, total: items.length, items, ...extra }; };
      const local = ['sessions', 'files', 'memos'].map(s => group(s));
      if (scope !== 'full') return { ok: true, requestId, groups: local };
      const slow = scenario === 'slow';
      const push = (ms, g) => later(ms, () => { if (!cancelled.has(requestId)) emit('unisearch:group', { requestId, group: g }); });
      push(delays.meetings ?? 900, group('meetings', { elapsedMs: 900 }));
      if (slow) {
        // 邮件一直在搜（截图「搜索中·已用 X 秒」），PPT 失败。
        push(delays.ppt ?? 600, { source: 'ppt', status: 'error', reason: 'PPT Doctor 没有响应（可能正在建索引）', elapsedMs: 600, total: 0, items: [] });
        if (delays.outlook != null) push(delays.outlook, group('outlook', { elapsedMs: delays.outlook }));
      } else {
        push(delays.ppt ?? 1200, group('ppt', { elapsedMs: 1200 }));
        push(delays.outlook ?? 2500, group('outlook', { elapsedMs: 2500 }));
      }
      return { ok: true, requestId, groups: [...local, { source: 'meetings', status: 'pending', elapsedMs: 0, total: 0, items: [] }, { source: 'ppt', status: 'pending', elapsedMs: 0, total: 0, items: [] }, { source: 'outlook', status: 'pending', elapsedMs: 0, total: 0, items: [] }] };
    },
  };

  const owns = channel => /^(filelib|unisearch):/.test(channel);
  async function invoke(channel, payload) {
    calls.push({ channel, payload });
    if (scenario === 'missing' || !handlers[channel]) throw new Error(`Error invoking remote method '${channel}': Error: No handler registered for '${channel}'`);
    const delay = delays.invoke || 0;
    if (delay) await new Promise(r => setTimeout(r, delay));
    return handlers[channel](payload || {});
  }
  const api = {
    invoke, emit, calls, files, owns,
    on(channel, fn) { if (!listeners.has(channel)) listeners.set(channel, new Set()); listeners.get(channel).add(fn); return api; },
    removeListener(channel, fn) { listeners.get(channel)?.delete(fn); return api; },
    pushIndex(state) { Object.assign(indexState, state); emit('filelib:index-state', { ...indexState }); },
    dispose() { for (const t of timers) clearTimeout(t); timers.clear(); },
  };
  return api;
}

function install(ipcRenderer, options = {}) {
  const mock = createMockIpc(options);
  const realInvoke = ipcRenderer.__filelibRealInvoke || ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.__filelibRealInvoke = realInvoke;
  ipcRenderer.invoke = (channel, ...args) => (mock.owns(channel) ? mock.invoke(channel, ...args) : realInvoke(channel, ...args));
  mock.on('filelib:index-state', (e, p) => ipcRenderer.emit('filelib:index-state', e, p));
  mock.on('unisearch:group', (e, p) => ipcRenderer.emit('unisearch:group', e, p));
  if (options.scenario !== 'missing') mock.pushIndex({});
  return mock;
}

module.exports = { createMockIpc, install, buildFiles, SESSIONS };
