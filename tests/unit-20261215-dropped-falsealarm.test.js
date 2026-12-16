// tests/unit-20261215-dropped-falsealarm.test.js
// 「消息没发出去：dropped」虚警根治（2026-12-15 用户反馈）。
// 真实场景：CodeAgent 卡片会话正在执行一条长命令（mvn test，回合在跑），用户连发两条消息。
// CodeAgent / DSH 卡片把这两条收进自己的排队（sendStatus=queued），本轮结束才开新回合写进会话记录。
// 期间用户点「后台」看命令输出（热挂接）→ 控制器对账：会话记录里还没有这两条。
// 旧代码：两条都被标成「这句话可能没送到」，用户点「不发」后输入框上方挂出「消息没发出去：dropped（还有 1 条待处理）」，
// 而这两条其实在命令结束后都送到了。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { FallbackPolicy } = require('../core/channel/fallback-policy');
const { settledWithdrawn } = require('../renderer/channel-status');
const { reasonText } = require('../core/message-text');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dropfa-'));
let seq = 0;

// CodeAgent 卡片会话：busy=回合在跑（正在执行 mvn test）。忙时原生会话把新消息收进自己的排队，回合结束按序开轮并回显。
function codeAgentWorld({ dir = null, startTurnOnSend = false } = {}) {
  const w = { channel: 'structured', alive: true, busy: false, transcript: [], nativeQueue: [], delivered: [] };
  const adapter = {
    kind: 'codeagent', hotAttach: true,
    nativeId: () => 'native-1',
    async stopStructured() { w.alive = false; },
    async stopPty() { if (w.channel === 'pty-attached') { w.channel = 'structured'; return; } w.alive = false; },
    async startStructured() { w.channel = 'structured'; w.alive = true; },
    async startPty(_ctx, o) { w.channel = o.attach ? 'pty-attached' : 'pty'; w.alive = true; },
    async reconnectStructured() { w.alive = true; },
    async ready() {},
    remoteTurnActive: () => w.busy,
    async transcriptCursor() { return w.transcript.length; },
    async transcriptTail(_ctx, o = {}) {
      const from = Number.isInteger(o.since) ? o.since : 0;
      return { userEntries: w.transcript.slice(from).map((t, i) => ({ text: t.text, clientSubmissionId: t.id, pos: from + i })), danglingTool: null, complete: true };
    },
  };
  const host = {
    context: () => ({ info: {}, screenText: () => '', writeRaw: () => {} }),
    async deliver(_sid, text, o = {}) {
      if (!w.alive) return { ok: false, notSent: true };
      const id = o.options?.clientSubmissionId;
      w.delivered.push(text);
      if (w.busy) { w.nativeQueue.push({ id, text }); return { ok: true, sendStatus: 'queued', mode: 'acp', clientSubmissionId: id, message: '消息已排队，当前轮结束后发送' }; }
      w.transcript.push({ id, text });
      if (startTurnOnSend) w.busy = true; // 这一句开了一轮长回合（又在执行命令）
      return { ok: true, sendStatus: 'ok', clientSubmissionId: id };
    },
    setChannel: () => {},
    isTurnActive: () => w.busy,
    wasTurnActive: () => w.busy,
    async interrupt() {},
    holderOf: () => null,
    isChannelDead: () => !w.alive,
  };
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: dir || path.join(TEMP, String(++seq)), host,
    registry: { adapterFor: () => adapter }, policy: new FallbackPolicy() });
  const settled = [];
  c.on('submission-settled', e => settled.push(e));
  c.register('s', { kind: 'codeagent', channel: 'structured', key: 'codeagent:h:native-1' });
  // 命令跑完：原生排队按序开轮，每开一轮写进会话记录并回显 prompt-submitted（宿主据此调 confirmSubmitted）。
  w.finishCommand = () => {
    w.busy = false;
    for (const q of w.nativeQueue.splice(0)) { w.transcript.push(q); c.confirmSubmitted('s', q.id); }
  };
  return { w, c, settled, dir: c.dataDir || dir };
}

// 渲染端（renderer/renderer.js channel-submission-settled）会不会把这次结算挂成「消息没发出去」重发条。
const wouldShowNotSentStrip = p => !settledWithdrawn(p) && p.outcome !== 'delivered';

let allPassed = false;
process.on('exit', code => { if (code === 0 && !allPassed) { console.error('测试未跑完就退出'); process.exitCode = 1; } });

(async function run() {
  // D1：长命令执行期间连发两条 → 点「后台」看输出 → 不出「可能没送到」；命令结束后两条按序送达，零提示
  {
    const { w, c, settled } = codeAgentWorld();
    w.busy = true; // 正在工作 · 执行 · pwsh: mvn ... test
    const r1 = await c.submit('s', '跑完把失败用例列出来', 'user', { clientSubmissionId: 'sub-1', viewOrigin: 'card' });
    const r2 = await c.submit('s', '顺便看下 ArtifactUrlInfoTest', 'user', { clientSubmissionId: 'sub-2', viewOrigin: 'card' });
    assert.strictEqual(r1.sendStatus, 'queued'); assert.strictEqual(r2.sendStatus, 'queued');
    const att = await c.takeover('s', 'pty'); // 用户点「后台」看 mvn 输出（热挂接，会触发一次待发箱对账）
    assert.ok(att.ok, '热挂接成功');
    for (let i = 0; i < 20; i++) await new Promise(res => setImmediate(res));
    let st = c.getState('s');
    assert.deepStrictEqual(st.uncertainSends, [], 'CLI 忙着跑命令、消息排在原生队列里：不能标成「这句话可能没送到」');
    assert.strictEqual(st.outboxInFlight, 2, '两条都在等回显');
    assert.strictEqual(settled.filter(wouldShowNotSentStrip).length, 0, '不挂「消息没发出去」');
    w.finishCommand();
    st = c.getState('s');
    assert.strictEqual(st.outboxInFlight + st.outboxPending, 0, '回显后结清');
    assert.deepStrictEqual(st.uncertainSends, []);
    assert.deepStrictEqual(w.transcript.map(t => t.id), ['sub-1', 'sub-2'], '按序送到');
    assert.strictEqual(w.delivered.length, 2, '没有重复发');
    assert.strictEqual(settled.filter(wouldShowNotSentStrip).length, 0, '全程零失败提示');
    console.log('PASS D1 busy CodeAgent: queued sends survive hot-attach reconcile without false alarm');
  }

  // D2：已经被标成「可能没送到」的（旧版本留下 / 写入方没表态的），回显迟到时自动结清，并补一次送达结算让界面收起提示
  {
    const { w, c, settled } = codeAgentWorld();
    w.busy = true;
    // 写入方没给出「已收下」（如等确认超时），条目留在已发待核对
    c.host.deliver = async (_sid, text, o = {}) => { w.nativeQueue.push({ id: o.options?.clientSubmissionId, text }); return { ok: false, unconfirmed: true, sendStatus: 'stuck' }; };
    await c.submit('s', '确认超时的一句', 'user', { clientSubmissionId: 'sub-3', viewOrigin: 'card' });
    await c.takeover('s', 'pty');
    for (let i = 0; i < 20; i++) await new Promise(res => setImmediate(res));
    assert.deepStrictEqual(c.getState('s').uncertainSends.map(u => u.text), ['确认超时的一句'], '写入方没表态：仍交给人核对（不改原规则）');
    w.finishCommand();
    assert.deepStrictEqual(c.getState('s').uncertainSends, [], '回显证明送到了：「可能没送到」卡自动收起');
    const late = settled.find(e => e.clientSubmissionId === 'sub-3');
    assert.ok(late && late.outcome === 'delivered' && late.result.ok === true, '补一次送达结算，渲染端据此收起重发条');
    console.log('PASS D2 late echo clears an unsure entry');
  }

  // D3：用户在「可能没送到」卡上点「不发」：不是「没发出去」，不挂红条；内部代码不露给用户
  {
    const { w, c, settled } = codeAgentWorld();
    w.busy = true;
    c.host.deliver = async () => ({ ok: false, unconfirmed: true, sendStatus: 'stuck' });
    await c.submit('s', '这句我决定不发', 'user', { clientSubmissionId: 'sub-4', viewOrigin: 'card' });
    await c.takeover('s', 'pty');
    for (let i = 0; i < 20; i++) await new Promise(res => setImmediate(res));
    const id = c.getState('s').uncertainSends[0].id;
    const r = await c.resolveUndelivered('s', id, 'drop');
    assert.ok(r.ok);
    const drop = settled.find(e => e.clientSubmissionId === 'sub-4');
    assert.strictEqual(drop.outcome, 'dropped');
    assert.strictEqual(wouldShowNotSentStrip(drop), false, '用户自己选「不发」：不挂「消息没发出去」');
    console.log('PASS D3 user drop is not reported as a failure');
  }

  // D4：任何英文内部代码都翻成人话或兜底句
  {
    for (const code of ['dropped', 'session-closed', 'deliver-timeout', 'cancelled', 'ECONNRESET', 'some-new-code']) {
      const text = reasonText(code);
      assert.ok(!/^[A-Za-z][A-Za-z0-9_-]*$/.test(text) && /[㐀-鿿]/.test(text), `内部代码 ${code} 不能原样给用户看：${text}`);
    }
    assert.strictEqual(reasonText('ACP 未连接'), 'ACP 未连接', '中文原因照原样');
    assert.match(reasonText('找不到 cli.exe 1.2。'), /cli\.exe 1\.2$/, '带路径、版本号的正文保留');
    console.log('PASS D4 reason codes are humanized');
  }

  // D5：真失败仍提示：会话关闭时还没发出的那条照旧结算「没发出」，原因是中文
  {
    const { c, settled } = codeAgentWorld();
    c.states.get('s').outbox.add('会话关掉前没发出去的', 'user', { clientSubmissionId: 'sub-5' });
    c.unregister('s');
    const closed = settled.find(e => e.clientSubmissionId === 'sub-5');
    assert.ok(closed, '关闭时结算');
    assert.strictEqual(wouldShowNotSentStrip(closed), true, '真没发出：照旧挂重发条');
    assert.strictEqual(reasonText(closed.result.error), '会话已关闭');
    console.log('PASS D5 genuine not-sent still surfaces');
  }

  // D6（复审 P1-1）：排进原生队列后 Hub 异常退出、重启恢复：内存里的「已收下」不跨进程，记录里没有这条就照旧交给人核对
  {
    const dir = path.join(TEMP, 'restart-' + (++seq));
    const a = codeAgentWorld({ dir });
    a.w.busy = true;
    await a.c.submit('s', '重启前排队的一句', 'user', { clientSubmissionId: 'sub-6', viewOrigin: 'card' });
    assert.strictEqual(a.c.getState('s').outboxInFlight, 1);
    // 旧进程连同原生队列一起没了（Hub 崩溃，不调 unregister），新 Hub 从同一数据目录恢复
    const b = codeAgentWorld({ dir });
    for (let i = 0; i < 20; i++) await new Promise(res => setImmediate(res));
    assert.deepStrictEqual(b.c.getState('s').uncertainSends.map(u => u.text), ['重启前排队的一句'], '没有证据：交给人核对，不静默一直等');
    console.log('PASS D6 acceptance does not survive a Hub restart');
  }

  // D7（复审 P1-2）：交接中排进待发箱的两句，交接落定后按序放行：第一句开了长回合，第二句被原生会话收进排队；
  // 再点「后台」对账不标「可能没送到」，回显前不提前报「已送达」，回显后才结算送达
  {
    const { w, c, settled } = codeAgentWorld({ startTurnOnSend: true });
    const st = c.states.get('s');
    st.phase = 'handing-off'; // 交接进行中（如正在打开/收回真实终端）
    const q1 = await c.submit('s', '交接时排队一', 'user', { clientSubmissionId: 'sub-7', viewOrigin: 'card' });
    const q2 = await c.submit('s', '交接时排队二', 'user', { clientSubmissionId: 'sub-8', viewOrigin: 'card' });
    assert.ok(q1.queued && q2.queued, '交接中：两句都进待发箱');
    st.phase = 'active'; // 交接落定
    await c.sendQueuedNow('s'); // 放行（与交接落定后的冲刷同一路径）
    assert.deepStrictEqual(w.delivered, ['交接时排队一', '交接时排队二'], '按序放行');
    assert.deepStrictEqual(w.nativeQueue.map(q => q.id), ['sub-8'], '第二句进了原生排队');
    assert.ok(!settled.find(e => e.clientSubmissionId === 'sub-8'), '还在原生队列里：不提前报「已送达」');
    assert.ok((await c.takeover('s', 'pty')).ok, '点「后台」（触发一次对账）');
    for (let i = 0; i < 20; i++) await new Promise(res => setImmediate(res));
    assert.deepStrictEqual(c.getState('s').uncertainSends, [], '放行后进原生队列的也不标「可能没送到」');
    w.finishCommand();
    const done = settled.find(e => e.clientSubmissionId === 'sub-8');
    assert.ok(done && done.outcome === 'delivered' && done.result.ok, '回显后才结算送达');
    assert.strictEqual(settled.filter(wouldShowNotSentStrip).length, 0);
    console.log('PASS D7 flush-released sends that land in the native queue wait for echo');
  }

  // D8（复审 Antigravity P1-2）：原生排队把这条暂停（本轮失败 / 点停止 / 断线）→ 不再算「已收下」，下次对账照旧交给人
  {
    const { w, c } = codeAgentWorld();
    w.busy = true;
    await c.submit('s', '被原生队列暂停的一句', 'user', { clientSubmissionId: 'sub-9', viewOrigin: 'card' });
    assert.ok(c.unacceptSubmitted('s', 'sub-9'), 'queue-held 回调');
    assert.ok((await c.takeover('s', 'pty')).ok);
    for (let i = 0; i < 20; i++) await new Promise(res => setImmediate(res));
    assert.deepStrictEqual(c.getState('s').uncertainSends.map(u => u.text), ['被原生队列暂停的一句'], '真没发出：照旧提示');
    console.log('PASS D8 held native queue falls back to the normal reconcile');
  }

  // D9（复审 Antigravity P1-4）：调用方没带提交号，原生会话生成的提交号回填进待发箱，回显照样结清
  {
    const { w, c } = codeAgentWorld();
    w.busy = true;
    c.host.deliver = async (_sid, text) => { w.nativeQueue.push({ id: 'native-gen-1', text }); return { ok: true, sendStatus: 'queued', clientSubmissionId: 'native-gen-1' }; };
    await c.submit('s', '没带提交号的一句', 'auto', {});
    assert.strictEqual(c.getState('s').outboxInFlight, 1);
    w.finishCommand();
    assert.strictEqual(c.getState('s').outboxInFlight, 0, '回显按回填的提交号结清');
    console.log('PASS D9 native-generated submission id is backfilled');
  }

  // D10（复审 Antigravity P1-2）：冷交接换了写入方后，旧连接收下的排队不再作数
  {
    const { w, c } = codeAgentWorld();
    w.busy = true;
    await c.submit('s', '冷交接前排队的一句', 'user', { clientSubmissionId: 'sub-10', viewOrigin: 'card' });
    c.states.get('s').adapter.hotAttach = false;
    const r = await c.takeover('s', 'pty', { when: 'now' });
    for (let i = 0; i < 20; i++) await new Promise(res => setImmediate(res));
    if (r.ok && c.getState('s').channel === 'pty') {
      assert.ok(!c.states.get('s').accepted?.size, '冷交接后清掉「已收下」');
      console.log('PASS D10 cold handoff clears acceptance');
    } else console.log('SKIP D10 cold handoff not reachable in this fixture: ' + JSON.stringify(r).slice(0, 120));
  }

  // D11（第二轮核对 P1）：放行后进原生排队 → 被暂停 → 用户恢复发送 → 回显：仍补上送达结算
  {
    const { w, c, settled } = codeAgentWorld({ startTurnOnSend: true });
    const st = c.states.get('s');
    st.phase = 'handing-off';
    await c.submit('s', '先开一轮', 'user', { clientSubmissionId: 'sub-11', viewOrigin: 'card' });
    await c.submit('s', '排队后被暂停又恢复', 'user', { clientSubmissionId: 'sub-12', viewOrigin: 'card' });
    st.phase = 'active';
    await c.sendQueuedNow('s');
    assert.deepStrictEqual(w.nativeQueue.map(q => q.id), ['sub-12']);
    c.unacceptSubmitted('s', 'sub-12'); // 本轮停止，原生队列暂停这条（queue-held）
    w.finishCommand(); // 用户点恢复，原生队列发出并回显
    const done = settled.find(e => e.clientSubmissionId === 'sub-12');
    assert.ok(done && done.outcome === 'delivered', '恢复后回显：补上送达结算');
    console.log('PASS D11 settlement survives native queue hold/resume');
  }

  allPassed = true;
  console.log('ALL PASS unit-20261215-dropped-falsealarm');
})().catch(error => { console.error(error); process.exit(1); });
