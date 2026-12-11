'use strict';
// E3（2026-12-10）：分身「蒸馏自己」两个复发问题的先红后绿用例。
//   #923（v5.6.300）：接口优先（v5.6.234 起）后，「改用默认模型重试」只改了命令行兜底那条路的参数，接口路照旧用原模型、
//     接口报「登录失效 / 不可降级」时直接抛错，默认模型一次都没被调用 →「切换默认也不成功」。
//   #529（v5.6.251/265）：本人发言挂在号码完全不同的另一个账号上（40 个私聊里 34 个出现同一个非对方账号），
//     历次只扩登录账号的写法变体，这类用户永远 0 条。改为 0 条时就地问「这个账号是你吗」+ 本机样本，一键确认后写进本人额外账号并自动重蒸。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createSelfDistillService } = require('../main/self-distill-service');
const sp = require('../renderer/self-portrait.js');

const NOW = Date.UTC(2026, 11, 10, 4, 0);
const MINE = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家'];
const GOOD = JSON.stringify({ tone: ['先给判断'], examples: [{ cat: 'chat', text: '周末去哪玩' }] });
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));

// ---------- #923 ----------
function assistant923() {
  const rows = [];
  for (let i = 0; i < 40; i += 1) { const t = NOW - (i + 1) * 3600000; rows.push({ at: t, a: 'u1', t: '别人' + i }); rows.push({ at: t + 1, a: 'me', m: 1, t: MINE[i % MINE.length], ct: 'TEXT' }); }
  return { dir: tmp('sde3-a-'), snapshot: () => ({ login: { ok: true, uid: 'me' }, conversations: [], messages: {} }),
    archive: { owner: () => 'me', status: () => ({ available: true, messages: 99 }), loadIndex: () => ({ convs: { u1: {} }, names: {} }), read: () => rows.slice() } };
}
function setup923(failure, { manual = false, backend = { kind: 'codeagent', model: 'GLM-X' } } = {}) {
  const calls = { iface: 0, legacy: [] }, events = [];
  const rt = { resolveRuntime: () => ({ mode: 'interface', source: 'company', model: 'GLM-X', manual, chain: manual ? ['interface'] : ['interface', 'print'] }),
    runInterface: async () => { calls.iface += 1; return { ok: false, failure }; } };
  const svc = createSelfDistillService({ dataDir: tmp('sde3-'), now: () => NOW, getAssistant: assistant923, logger: { warn() {} }, companyOnly: true,
    sendToRenderer: (ch, ev) => { if (ch === 'self-distill:progress') events.push(ev); },
    resolveBackend: () => backend, findCommand: () => '', interfaceRuntime: rt,
    runFeature: async run => { calls.legacy.push({ ...run }); return GOOD; } });
  return { svc, calls, events };
}
const AUTH = { kind: 'auth', status: 401, fallback: false, message: 'unauthorized' };
const NOMODEL = { kind: 'upstream', fallback: false, message: 'model GLM-X not found' };

test('#923 接口登录失效时点「改用默认模型重试」：跳过接口，直接走 CodeAgent 默认模型，画像出口吻', async () => {
  const { svc, calls } = setup923(AUTH);
  svc.run({ useDefault: true }); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(calls.iface, 0, '这一次不再走接口');
  assert.deepEqual(calls.legacy.map(r => [r.kind, r.model]), [['codeagent', '']]);
  assert.equal(p.noteCode, '');
  assert.ok(p.speak.tone.some(t => (t && t.text) === '先给判断'), '模型提炼的口吻进了画像');
});

test('#923 接口报模型没开通（不可降级、没手动锁定接口）：同一次自动落到 CodeAgent 默认模型再试，并写明改用了默认', async () => {
  const { svc, calls, events } = setup923(NOMODEL);
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(calls.iface, 1);
  assert.deepEqual(calls.legacy.map(r => [r.kind, r.model]), [['codeagent', '']]);
  assert.equal(p.noteCode, 'model-fallback');
  assert.ok(events.some(e => e.step === 'model' && /默认模型/.test(e.text)), '进度里说清改走默认模型');
});

test('#923 接口登录失效（没点改默认）：不自动换路，失败横幅写清走的哪条路，给「重新登录 CodeAgent」不给「改用默认」', async () => {
  const { svc, calls } = setup923(AUTH);
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(calls.legacy.length, 0, '登录失效换路用的是同一登录，不自动换');
  assert.equal(p.noteCode, 'model-failed');
  assert.equal(p.relogin, true);
  assert.match(p.noteRoute || '', /公司模型接口/);
  assert.match(p.noteRoute || '', /GLM-X/);
  assert.equal(p.retryDefault, false);
});

test('#923 手动锁定了「接口」方式：模型没开通时不偷偷换路，照实报失败', async () => {
  const { svc, calls } = setup923(NOMODEL, { manual: true });
  svc.run({}); await svc.lastJob;
  assert.equal(calls.legacy.length, 0);
  assert.equal(svc.status().portrait.noteCode, 'model-failed');
});

test('#923 失败横幅：走的路一行写出；登录失效给「重新登录 CodeAgent」按钮且点了真的调登录；非登录失败没亲手选模型也给「改用默认模型重试」', async () => {
  const calls = [];
  const mk = extra => ({ v: 1, source: { kind: 'archive', kept: 40 }, backend: { kind: 'stats-only' }, speak: { stats: {}, catchphrases: [], tone: [], examples: [] },
    habits: { hours: [], style: {}, topics: [] }, tags: [], apply: {}, note: '模型调用没成功，这次先只出统计，可点「重试」重新蒸馏', noteCode: 'model-failed', ...extra });
  const view = portrait => {
    const ipcRenderer = { on() {}, removeListener() {}, invoke: async (name, payload) => {
      calls.push([name, payload]);
      if (name === 'self-distill:status') return { ok: true, enabled: true, portrait, archiveReady: true, backendLabel: 'CodeAgent', backendOk: true, running: false };
      return { ok: true };
    } };
    return sp.createSelfPortrait({ ipcRenderer });
  };
  const a = view(mk({ noteDetail: '公司模型登录已失效', noteRoute: '公司模型接口 · GLM-X', relogin: true }));
  await a.load();
  const ha = a.html();
  assert.match(ha, /走的路：公司模型接口 · GLM-X/);
  assert.match(ha, /data-av="sd-ca-login"/);
  assert.doesNotMatch(ha, /改用默认模型重试/);
  await a.act('sd-ca-login', {});
  assert.ok(calls.some(([n]) => n === 'codeagent-pool:personal-login'), '点了真的拉起 CodeAgent 登录');
  const b = view(mk({ noteDetail: '模型进程报错或没有回答', noteRoute: 'CodeAgent · GLM-X', retryDefault: true }));
  await b.load();
  assert.match(b.html(), /data-default="1"/);
});

// ---------- #529 ----------
// 与用户诊断行同构：登录 j10000001，本人发言在 k20000001（同形状 L1+D8、号码不同），40 个私聊里 34 个有它。
function assistant529(state) {
  const convs = {}, byConv = {};
  for (let i = 0; i < 40; i += 1) {
    const peer = 'p' + String(10000000 + i); convs[peer] = { name: '同事' + i };
    const rows = [];
    for (let k = 0; k < 6; k += 1) {
      const t = NOW - (i * 6 + k + 1) * 3600000;
      rows.push({ at: t, a: peer, t: '对方的话' + k, ct: 'TEXT' });
      if (i < 34) rows.push({ at: t + 1, a: 'k20000001', t: `${MINE[(i + k) % MINE.length]}（${i}-${k}）`, ct: 'TEXT' });
      if ((i === 3 || i === 4) && k < 2) rows.push({ at: t + 2, a: 'x30000003', t: '转发：这是别人的原话', ct: 'TEXT' });
    }
    byConv[peer] = rows;
  }
  return {
    dir: state.dir, snapshot: () => ({ login: { ok: true, uid: 'j10000001' }, conversations: [], messages: {} }),
    auth: { status: () => ({ state: 'online', login: { ok: true, uid: state.authUid || 'j10000001' } }) },
    settings: () => ({ phone: { extraIds: state.extra.slice(), extraIdsOwner: 'j10000001' } }),
    setSettings: patch => { state.saved.push(patch); state.extra = patch.phone.extraIds.slice(); return {}; },
    selfAccounts: me => (state.selfAccountsOverride ? state.selfAccountsOverride(me) : [me, ...state.extra]),
    archive: { owner: () => 'j10000001', status: () => ({ available: true, messages: 999 }), loadIndex: () => ({ convs, names: {} }), read: (_o, c) => byConv[c].slice() },
  };
}
function setup529() {
  const state = { dir: tmp('sde3-529a-'), extra: [], saved: [] }, events = [];
  const dataDir = tmp('sde3-529-');
  const svc = createSelfDistillService({ dataDir, now: () => NOW, getAssistant: () => assistant529(state), logger: { warn() {} }, home: dataDir,
    sendToRenderer: (ch, ev) => { if (ch === 'self-distill:progress') events.push(ev); }, resolveBackend: () => ({ kind: 'stats-only' }) });
  return { svc, state, events, dataDir };
}

test('#529 本人发言在另一个号码上：0 条时就地问「这个账号是你吗」，候选按私聊覆盖率排好、带 2 句本机样本，诊断行照旧', async () => {
  const { svc, events, dataDir } = setup529();
  svc.run({}); await svc.lastJob;
  const empty = events.find(e => e.step === 'empty');
  assert.ok(empty);
  assert.equal(empty.code, 'identity-confirm');
  assert.match(empty.text, /40 个私聊/);
  assert.match(empty.text, /34 个/);
  const c = empty.candidates[0];
  assert.equal(c.account, 'k20000001', '最可能的排第一、默认就是它');
  assert.equal(c.convs, 34);
  assert.equal(c.samples.length, 2);
  assert.ok(c.samples.every(s => s.length <= 40));
  assert.ok(empty.diag, '诊断行保留');
  // 审计与日志里不落账号原值
  const audit = fs.readdirSync(path.join(dataDir, 'self-distill'), { recursive: true }).map(f => { try { return fs.readFileSync(path.join(dataDir, 'self-distill', String(f)), 'utf8'); } catch { return ''; } }).join('\n');
  assert.doesNotMatch(audit, /k20000001/);
  assert.deepEqual(svc.status().empty.candidates.map(x => x.account)[0], 'k20000001', '重开页面也在');
});

test('#529 点「是我」：写进本人额外账号（8 位工号）并自动重蒸，这次认出本人、出画像', async () => {
  const { svc, state, events } = setup529();
  svc.run({}); await svc.lastJob;
  const r = await svc.confirmSelf({ account: 'k20000001' });
  assert.equal(r.ok, true);
  await svc.lastJob;
  assert.deepEqual(state.saved.at(-1), { phone: { extraIds: ['20000001'] } });
  const done = events.find(e => e.step === 'done');
  assert.ok(done, '自动重蒸完成');
  assert.ok(svc.status().portrait, '画像已生成');
  assert.equal(svc.status().empty, null);
});

test('#529 WeLink 在线账号与取数账号不一致：写之前就拦下，一个字都不写，给一句人话原因', async () => {
  const { svc, state } = setup529();
  svc.run({}); await svc.lastJob;
  state.authUid = 'a00000001';
  await assert.rejects(() => svc.confirmSelf({ account: 'k20000001' }), /对不上/);
  assert.equal(state.saved.length, 0, '零写入');
});

test('#529 写后核对（纵深防御）：存了但本人清单里没有它，给一句人话原因，不进入反复询问', async () => {
  const { svc, state } = setup529();
  svc.run({}); await svc.lastJob;
  state.selfAccountsOverride = me => [me];
  await assert.rejects(() => svc.confirmSelf({ account: 'k20000001' }), /对不上/);
});

test('#529 只能确认这次列出的候选：别的账号、伪造账号一律拒', async () => {
  const { svc, state } = setup529();
  svc.run({}); await svc.lastJob;
  await assert.rejects(() => svc.confirmSelf({ account: 'p10000005' }), /候选/);
  await assert.rejects(() => svc.confirmSelf({ account: 'z99999999' }), /候选/);
  assert.equal(state.saved.length, 0);
});

test('#529 点「不是我」：换下一个候选；都不是时回到原来的说明，不写任何设置', async () => {
  const { svc, state } = setup529();
  svc.run({}); await svc.lastJob;
  const r1 = svc.rejectSelf({ account: 'k20000001' });
  assert.equal(r1.empty.candidates[0].account, 'x30000003');
  const r2 = svc.rejectSelf({ account: 'x30000003' });
  assert.ok(!r2.empty.candidates?.length);
  assert.notEqual(r2.empty.code, 'identity-confirm');
  assert.equal(state.saved.length, 0);
});

test('#529 画像页：候选条显示账号、样本和「是我」主按钮，点一下即确认；进行中按钮变「正在确认…」', async () => {
  const calls = [];
  let release;
  const empty = { code: 'identity-confirm', text: '在你 40 个私聊里，有 34 个出现了账号 k20000001 在说话。这是你本人吗？', candidates: [{ account: 'k20000001', convs: 34, samples: ['我看下', '好嘞'] }], actions: [] };
  const ipcRenderer = { on() {}, removeListener() {}, invoke: async (name, payload) => {
    calls.push([name, payload]);
    if (name === 'self-distill:status') return { ok: true, enabled: false, portrait: null, archiveReady: true, backendLabel: 'CodeAgent', backendOk: true, running: false, empty };
    if (name === 'self-distill:confirm-self') { await new Promise(r => { release = r; }); return { ok: true }; }
    return { ok: true };
  } };
  const v = sp.createSelfPortrait({ ipcRenderer });
  await v.load();
  const h = v.html();
  assert.match(h, /k20000001/);
  assert.match(h, /我看下/);
  assert.match(h, /data-av="sd-me"[^>]*data-acc="k20000001"/);
  assert.match(h, /data-av="sd-not-me"/);
  const p = v.act('sd-me', { acc: 'k20000001' });
  await new Promise(r => setImmediate(r));
  assert.match(v.html(), /正在确认…/);
  release(); await p;
  assert.ok(calls.some(([n, q]) => n === 'self-distill:confirm-self' && q.account === 'k20000001'));
});
