'use strict';
// 公司助理后台不再自己冒出会话、不再空闲常驻（2026-12-10）：
// 1) 定时触发的简报只走接口 / 工具循环，不通就跳过，在助理页原有位置留一句「这次没整理成」；只有本人点的才退回助理会话。
//    待回复复核（2026-12-12 起）一律只走接口，定时的和本人点的都不退回助理会话；不通就记一笔「跳过」、按规则判断。
// 2) 简报道（简报、复核）的会话答完立即关；本人正在看这个会话就等离开后再关。
// 3) 7 天没打开助理页时的取数降频由主干 pageIdle 负责（2026-12-11 起），本文件不重复。
// 4) 定时器不重入；生成简报在取数前就占位，同一天不会排两份。
// 5) 关助理开关：在途的后台取数在会话之间停下，取完也不再整理。
// 6) 复核没走成的原因写进状态（replyReviewSkip）；复核走会话（没注入运行时的老调用方）也记用量。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../core/company-assistant/data');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { NoticeBus } = require('../core/company-assistant/notice-bus');

const NOW = Date.parse('2026-12-10T08:30:00+08:00'); // 周四，简报点（08:20）之后
const DAY = D.dayKey(NOW);
const DAY_MS = 86400000;

function snap(at = NOW) {
  const msg = { key: 'k0', sourceId: 'msg:p:k0', conv: 'p', convName: '甲', group: false, sender: '甲', mine: false, kind: 'text', text: '材料能帮我看一下吗', at: at - 2 * 3600000 };
  return { at, login: { ok: true }, conversations: [{ id: 'p', name: '甲', group: false, lastAt: msg.at }], messages: { p: [msg] }, mails: [], meetings: [], calendar: [], errors: [] };
}

function make(t, deps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-quiet-'));
  let now = deps.startAt || NOW;
  const a = new CompanyAssistant({ dataDir: root, noTools: true, noTimer: true, noArchive: true, noPrewarm: true, now: () => now,
    bus: new NoticeBus({ now: () => now }), getSession: () => null, resolveCli: () => null, ...deps });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => null; a.pump = async () => {};
  a.auth = { check: async () => {}, status: () => ({ login: { ok: true } }), close() {} };
  a.maybeSizeGroups = async () => 0;
  a.remind = () => [];
  const calls = { refresh: 0 };
  a.refresh = async () => { calls.refresh += 1; const s = snap(now); a.write('raw-' + D.dayKey(now) + '.json', s); return s; };
  // 本文件前半测「开着时」的后台行为：简报开关默认打开；switches:false 的用例测默认关。
  // 定时复核跟随「AI 复核等你回复」（aiReview，默认开）；replyReview 这个旧键留着只为兼容，不再决定行为（2026-12-12）。
  if (deps.switches !== false) a.setSettings({ dailyBrief: true, replyReview: true });
  return { a, calls, setNow: v => { now = v; }, root };
}
const settle = () => new Promise(r => setTimeout(r, 15));
const briefJobs = a => [a.lanes.brief.job, ...a.lanes.brief.queue].filter(j => j && j.type === 'brief');
const reviewJobs = a => [a.lanes.brief.job, ...a.lanes.brief.queue].filter(j => j && j.type === 'reply-review');

// 兜底链与 feature-runtime 契约一致：mode 起步，接口失败→工具循环→卡片。
function featureRuntime({ mode = 'interface', fail = true } = {}) {
  const seen = { runs: 0 };
  return {
    seen,
    resolveRuntime: () => ({ feature: 'brief', mode, source: 'company', chain: [] }),
    runInterface: async () => (fail ? { ok: false, failure: { kind: 'rate', fallback: true, message: '模型服务繁忙' } } : { ok: true, text: '{"awaiting":[]}' }),
    runToolLoop: async () => (fail ? { ok: false, failure: { kind: 'rate', fallback: true, message: '模型服务繁忙' } } : { ok: true, text: '{}' }),
    runFeature: async ({ runners, onNotice }) => {
      seen.runs += 1;
      const order = ['interface', 'toolloop', 'card'];
      for (let i = Math.max(0, order.indexOf(mode)); i < order.length; i++) {
        const r = await runners[order[i]]({ mode: order[i] });
        if (r.ok) return { ...r, mode: order[i] };
        onNotice && onNotice({ mode: order[i + 1], text: `已改用${order[i + 1]}，原因：${r.failure.message}` });
      }
      return { ok: false };
    },
  };
}
// 待回复复核的运行时（interface-first 用）：接口失败时可降级。
function reviewRuntime({ mode = 'interface', fail = true } = {}) {
  return {
    resolveRuntime: async () => ({ mode, chain: ['interface', 'card'] }),
    runInterface: async () => (fail ? { ok: false, failure: { kind: 'rate', fallback: true, message: '模型服务繁忙' } } : { ok: true, text: '```json\n{"items":[]}\n```' }),
  };
}

test('打开记录每小时最多写一次', t => {
  const { a, setNow } = make(t);
  a.notePageOpen();
  const first = a.state().pageOpenedAt;
  setNow(NOW + 10 * 60000); a.notePageOpen();
  assert.equal(a.state().pageOpenedAt, first);
  setNow(NOW + 61 * 60000); a.notePageOpen();
  assert.equal(a.state().pageOpenedAt, NOW + 61 * 60000);
});

test('定时简报：接口和工具循环都不通 → 不排助理会话，简报提示「这次没整理成」；本人点「生成」才退回会话', async t => {
  const rt = featureRuntime();
  const { a } = make(t, { featureRuntime: rt });
  a.notePageOpen();
  await a.tick();
  await settle();
  assert.equal(rt.seen.runs, 1);
  assert.equal(briefJobs(a).length, 0, '后台不起会话');
  const b = a.brief(DAY);
  assert.equal(b.organizing, false);
  assert.match(b.note, /这次没整理成/); assert.match(b.note, /重新整理/); assert.match(b.note, /模型服务繁忙/);
  await a.generateBrief({ force: true });
  await settle();
  assert.equal(briefJobs(a).length, 1, '本人点的：退回会话');
});

test('定时简报：没接运行时或设置里选了卡片 → 也不排会话', async t => {
  const { a } = make(t, { featureRuntime: featureRuntime({ mode: 'card' }) });
  a.notePageOpen();
  await a.tick();
  await settle();
  assert.equal(briefJobs(a).length, 0);
  assert.match(a.brief(DAY).note, /这次没整理成/);
});

test('复核只走接口：接口不通 → 不排会话，记一笔「跳过」并写明原因、继续按规则判断；本人点「立即复核」也不退回会话', async t => {
  const at = Date.parse('2026-12-10T19:03:00+08:00');
  const { a } = make(t, { startAt: at, runtime: reviewRuntime(), featureRuntime: featureRuntime({ fail: false }) });
  a.notePageOpen();
  a.write('raw-' + DAY + '.json', snap(at));
  assert.equal(a.maybeReviewReplies(at), true);
  await settle();
  assert.equal(reviewJobs(a).length, 0, '后台不起会话');
  const st = a.state();
  assert.equal(st.replyReviewError, '', '可选增强没调通不算出错');
  assert.match(st.replyReviewSkip?.reason || '', /模型服务繁忙/, '没走成的原因落盘');
  a.startReplyReview('manual');
  await settle();
  assert.equal(reviewJobs(a).length, 0, '本人点的也只走接口');
  assert.equal(a.state().replyReviewSkip?.slot, 'manual');
});

test('定时器不重入：取数慢时下一分钟的定时不会再排一份简报', async t => {
  const rt = featureRuntime({ fail: false });
  const { a } = make(t, { featureRuntime: rt });
  a.notePageOpen();
  let release;
  const gate = new Promise(r => { release = r; });
  a.refresh = async () => { await gate; const s = snap(); a.write('raw-' + DAY + '.json', s); return s; };
  const one = a.tick(), two = a.tick();
  const three = a.generateBrief({ background: true });
  release();
  await Promise.all([one, two, three]);
  await settle();
  assert.equal(rt.seen.runs, 1, '只整理一次');
});

test('简报道会话答完立即关；本人正在看就等离开后再关；聊天道照旧留最后一个', t => {
  let viewing = 'b2';
  const closed = [];
  const { a } = make(t, { isSessionViewed: id => id === viewing, getSession: id => ({ id }), closeSession: id => { closed.push(id); } });
  a.pool.set('b1', {}); a.pool.set('b2', {}); a.pool.set('c1', {});
  a.settleLaneSession('brief', 'b1');
  assert.deepEqual(a.pool.has('b1'), false, '没人看：立即关');
  a.settleLaneSession('brief', 'b2');
  assert.equal(a.pool.has('b2'), true, '正在看：先不关');
  a.retireUnviewed();
  assert.equal(a.pool.has('b2'), true);
  viewing = null;
  a.retireUnviewed();
  assert.equal(a.pool.has('b2'), false, '离开后关掉');
  a.settleLaneSession('chat', 'c1');
  assert.equal(a.lastSessions.chat, 'c1', '聊天道照旧');
  assert.equal(a.pool.has('c1'), true);
});

test('关助理：取数结束后不再整理简报，等着关的简报会话也关掉', async t => {
  const rt = featureRuntime({ fail: false });
  const { a } = make(t, { featureRuntime: rt });
  a.notePageOpen();
  a.started = true;
  let release;
  const gate = new Promise(r => { release = r; });
  a.refresh = async () => { await gate; const s = snap(); a.write('raw-' + DAY + '.json', s); return s; };
  const p = a.generateBrief({ background: true });
  a.pause();
  release();
  await p; await settle();
  assert.equal(rt.seen.runs, 0, '关了就不整理');
  assert.equal(briefJobs(a).length, 0);
});

test('关助理：在途的后台取数在会话之间停下', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-assistant', 'service.js'), 'utf8');
  assert.match(src, /options\.background && options\.trigger !== 'manual' && \(this\.yieldToUser \|\| this\.paused \|\| this\.closed\)/);
});

test('复核走会话也记用量', t => {
  const { a } = make(t);
  const seen = [];
  a.metering = { finish: (job, result) => seen.push([job.type, result]) };
  a.write('raw-' + DAY + '.json', snap());
  const cands = [{ c: 'c1', conv: 'p', lastKey: 'k0' }];
  const text = '```json\n' + JSON.stringify({ items: [{ c: 'c1', verdict: 'no', reason: '已知悉' }] }) + '\n```';
  a.finishReplyReview({ type: 'reply-review', day: DAY, slot: 'manual', sessionId: 's1', candidates: cands }, text, null);
  a.finishReplyReview({ type: 'reply-review', day: DAY, slot: 'manual', candidates: cands }, text, null);
  assert.deepEqual(seen, [['reply-review', 'success']], '接口作答（没有会话）不记');
});

test('助理页打开记录：status 带 page:true 才记，侧栏、头像等其他调用不记；助理页只在开着时带 page:true', async () => {
  const handlers = new Map(); let noted = 0;
  require('../main/ipc/company-assistant-handlers').registerCompanyAssistantIpc({ handle: (name, fn) => handlers.set(name, fn) },
    { notePageOpen: () => { noted += 1; }, status: () => ({ ok: true }) });
  const status = handlers.get('company-assistant:status');
  status({}); status({}, {}); status({}, { page: false });
  assert.equal(noted, 0, '其他调用不记');
  status({}, { page: true });
  assert.equal(noted, 1);
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');
  // 运行页面实际的 load，检查传给同一 IPC 的 page 值，不依赖函数的换行和首条语句。
  const body = src.match(/^  async function load\(\) \{[\s\S]*?^  \}/m)?.[0];
  assert.ok(body);
  const env = { initialBrief: null, data: null, document: {}, loadW3: async () => {}, render() {}, syncW3Ticker() {},
    call: async (name, args) => { assert.equal(name, 'status'); return status({}, args); } };
  const load = require('node:vm').runInNewContext(body + '\nload', env);
  for (const [page, state] of [[null, 'visible'], [{ hidden: true }, 'visible'], [{ hidden: false }, 'hidden'], [{ hidden: false }, 'visible']]) {
    env.page = page; env.document.visibilityState = state;
    const before = noted;
    await load();
    assert.equal(noted - before, page && !page.hidden && state === 'visible' ? 1 : 0);
  }
});

// ---- 每日 AI 简报默认关（2026-12-10 方向调整）；定时复核并进「AI 复核等你回复」一个开关，默认开（2026-12-12） ----
test('默认：新装「每日 AI 简报」关、「AI 复核等你回复」开；到点只排规则清单（不调模型、不发通知），19 点照常复核（只走接口）；关掉 AI 复核后不再定时复核，状态里不显示下次复核时间', async t => {
  const rt = featureRuntime({ fail: false });
  const { a, setNow } = make(t, { switches: false, featureRuntime: rt, runtime: reviewRuntime({ fail: false }) });
  a.migrateSwitches();
  assert.equal(a.settings().dailyBrief, false); assert.equal(a.settings().aiReview, true);
  a.notePageOpen();
  await a.tick(); await settle();
  const b = a.brief(DAY);
  assert.equal(b.by, 'list', '只排规则清单'); assert.equal(b.organizing, false); assert.equal(b.note, '');
  assert.equal(rt.seen.runs, 0, '不调模型');
  assert.equal(a.bus.items?.length || 0, 0, '不发「今日简报」');
  setNow(Date.parse('2026-12-10T19:03:00+08:00'));
  let started = 0; const start = a.startReplyReview.bind(a); a.startReplyReview = slot => { started += 1; return start(slot); };
  await a.tick(); await settle();
  assert.equal(started, 1, '默认开：19 点复核');
  assert.equal(reviewJobs(a).length, 0, '只走接口，不排会话');
  let st = a.status();
  assert.equal(st.nextBriefAt, null); assert.equal(st.replyReview.enabled, true); assert.ok(st.replyReview.next);
  a.setSettings({ aiReview: false });
  a.saveState({ replyReviewSlot: '' }); // 当作这个时段还没跑过
  await a.tick(); await settle();
  assert.equal(started, 1, '关掉后不再定时复核');
  st = a.status();
  assert.equal(st.replyReview.enabled, false); assert.equal(st.replyReview.next, null);
});

test('打开「每日 AI 简报」：到点请 AI 整理简报；19 点的复核跟随「AI 复核等你回复」（默认开），不看旧的 replyReview 键', async t => {
  const rt = featureRuntime({ fail: false });
  const { a, setNow } = make(t, { switches: false, featureRuntime: rt });
  a.setSettings({ dailyBrief: true });
  a.notePageOpen();
  await a.tick(); await settle();
  assert.equal(rt.seen.runs, 1);
  setNow(Date.parse('2026-12-10T19:03:00+08:00'));
  let reviewed = 0; a.maybeReviewReplies = () => { reviewed += 1; return false; };
  await a.tick();
  assert.equal(reviewed, 1);
});

test('开关关着时本人点「重新整理」照常请 AI 整理，并记下亲手生成的时间', async t => {
  const rt = featureRuntime({ fail: false });
  const { a } = make(t, { switches: false, featureRuntime: rt });
  await a.generateBrief({ force: true }); await settle();
  assert.equal(rt.seen.runs, 1);
  assert.equal(a.state().briefManualAt, NOW);
});

test('打开页面时自动补的简报（brief-now auto）按后台处理：开关关着只排清单、不调模型，也不记成亲手生成', async t => {
  const rt = featureRuntime({ fail: false });
  const { a } = make(t, { switches: false, featureRuntime: rt });
  const handlers = new Map();
  require('../main/ipc/company-assistant-handlers').registerCompanyAssistantIpc({ handle: (name, fn) => handlers.set(name, fn) }, a);
  await handlers.get('company-assistant:brief-now')({}, { auto: true }); await settle();
  assert.equal(rt.seen.runs, 0); assert.equal(a.brief(DAY).by, 'list'); assert.equal(a.state().briefManualAt, undefined);
  await handlers.get('company-assistant:brief-now')({}); await settle();
  assert.equal(rt.seen.runs, 1, '本人点的照常整理');
});

test('升级迁移：近 7 天标过处理 / 亲手生成 / 点过立即复核的保持开，其余按关；已存过开关的不动', t => {
  const cases = [
    [{ done: { 'msg:p:k0': NOW - 2 * DAY_MS } }, true],
    [{ briefManualAt: NOW - DAY_MS }, true],
    [{ replyReview: { at: NOW - DAY_MS, slot: 'manual', items: {} } }, true],
    [{ done: { 'msg:p:k0': NOW - 8 * DAY_MS }, briefManualAt: NOW - 9 * DAY_MS, replyReview: { at: NOW - DAY_MS, slot: '2026-12-09@540', items: {} } }, false],
    [{}, false],
  ];
  for (const [state, expect] of cases) {
    const { a } = make(t, { switches: false });
    a.write('settings.json', { briefTime: '08:30' });
    a.saveState(state);
    a.migrateSwitches();
    assert.equal(a.settings().dailyBrief, expect, JSON.stringify(state)); assert.equal(a.settings().replyReview, expect);
    assert.equal(a.settings().briefTime, '08:30', '其他设置不动');
  }
  const { a } = make(t, { switches: false });
  a.write('settings.json', { dailyBrief: false, replyReview: true });
  a.saveState({ briefManualAt: NOW });
  a.migrateSwitches();
  assert.equal(a.settings().dailyBrief, false, '用户关过的不改'); assert.equal(a.settings().replyReview, true);
});

test('助理页设置里「每日 AI 简报」一个勾选、「AI 复核等你回复」一个下拉，都随保存提交；旧的「定时复核等你回复」勾选已并进后者；复核行在开关关着时说明定时已关', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');
  assert.match(src, /data-f="dailyBrief"\$\{s\.dailyBrief \? ' checked' : ''\}>每日 AI 简报/);
  assert.doesNotMatch(src, /data-f="replyReview"/, '只留一个复核开关');
  assert.match(src, /AI 复核等你回复<select data-f="aiReview">/);
  assert.match(src, /aiReview: v\('aiReview'\) !== 'off'/);
  assert.match(src, /dailyBrief: panel\.querySelector\('\[data-f="dailyBrief"\]'\)\.checked,/);
  assert.match(src, /定时 AI 复核已关闭/);
  assert.match(src, /await generateBrief\(true\);/);
});

// ---- 审查 20261211-1838 P2-1 / P2-3 回归 ----
test('迁移兜底：settings.json 被写成 null / 数组时不抛错，按没开处理，助理照常启动', t => {
  for (const bad of [null, [], 'x']) {
    const { a } = make(t, { switches: false });
    a.write('settings.json', bad);
    assert.doesNotThrow(() => a.migrateSwitches());
    assert.equal(a.settings().dailyBrief, false); assert.equal(a.settings().replyReview, false);
  }
});

test('迁移信号：只点过「知道了」关提醒不算在用简报；标过简报条目（消息、邮件、日程、会议）才算', t => {
  for (const [key, expect] of [['prep:m1:2026-12-10', false], ['brief:2026-12-10', false], ['await:p:k0', false], ['kw:p:k0', false],
    ['msg:p:k0', true], ['mail:x1', true], ['cal:c1', true], ['meeting:m1', true]]) {
    const { a } = make(t, { switches: false });
    a.saveState({ done: { [key]: NOW - DAY_MS } });
    a.migrateSwitches();
    assert.equal(a.settings().dailyBrief, expect, key);
  }
});

test('迁移信号：点过「立即复核」后又跑了一轮定时复核，仍算近 7 天亲手复核过', async t => {
  const { a } = make(t, { switches: false });
  a.write('raw-' + DAY + '.json', snap());
  a.startReplyReview('manual'); await settle();
  a.saveState({ replyReview: { at: NOW, slot: '2026-12-10@780', items: {} } }); // 定时复核覆写了槽位
  a.migrateSwitches();
  assert.equal(a.settings().replyReview, true);
});

test('助理设置里关了总开关（没走关助理）：正在等看完再关的简报会话也照常在离开后关掉', t => {
  let viewing = 'b1';
  const { a } = make(t, { isSessionViewed: id => id === viewing, getSession: id => ({ id }), closeSession: () => {} });
  a.pool.set('b1', {});
  a.settleLaneSession('brief', 'b1');
  a.setSettings({ enabled: false });
  viewing = null;
  return a.tick().then(() => assert.equal(a.pool.has('b1'), false));
});
