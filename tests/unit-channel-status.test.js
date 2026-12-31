'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  STALE_OUTPUT_MS, PENDING_HINT, formatAge, createChannelStateStore,
  deriveChannelStatus, deriveChannelDecisions,
} = require('../renderer/channel-status.js');

const NOW = 10_000_000;

test('外接服务连接提示不压住无响应提示，普通错误和等待审批仍优先', () => {
  const { canCheckSilence } = require('../renderer/channel-status');
  const s = { nativeRuntime: {state:'running', connection:'connected'}, nativeActionError:'服务「构建」启动失败' };
  assert.equal(canCheckSilence(s), false, '不能凭文案放行');
  s.nativeActionErrorKind = 'dsh-tool-connection';
  assert.equal(canCheckSilence(s), true);
  s.nativeRuntime.requests = [{id:'confirm'}];
  assert.equal(canCheckSilence(s), false);
  s.nativeRuntime.requests = [];
  s.nativeRuntime.configurationError = 'bad config';
  assert.equal(canCheckSilence(s), false);
});
const working = meta => ({ state: 'running', meta });
const S = Object.freeze({ channelPrimary: 'structured' });

test('老的纯终端会话没有通道信息时不改状态行', () => {
  const r = deriveChannelStatus({ kind: 'claude' }, null, { now: NOW, runtime: working('00:10') });
  assert.equal(r.channel, null);
  assert.equal(r.text, '');
  assert.equal(r.backstageDot, false);
});

test('结构化正在工作：状态行只写「正在工作」一项（用时、最近输出在卡片实况与静默行里）', () => {
  const session = { channelPrimary: 'structured', nativeFeedback: { receivedAt: NOW - 3000 } };
  const r = deriveChannelStatus(session, null, { now: NOW, runtime: working('01:12') });
  assert.equal(r.text, '正在工作');
  assert.equal(r.tone, 'run');
  assert.equal(r.stale, false);
  assert.equal(r.takeoverLabel, '在真实终端打开');
  assert.equal(r.takeoverTo, 'pty');
  assert.equal(r.composerHint, '');
});

test('结构化空闲：通道不说话，只显示原有的运行结论', () => {
  const r = deriveChannelStatus({ channelPrimary: 'structured' }, null, { now: NOW, runtime: { state: 'completed' } });
  assert.equal(r.text, '');
  assert.equal(r.tone, 'idle');
});

test('3 分钟没有真实输出：提示点后台并给后台按钮小圆点，有输出复原', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's1', channel: 'structured', phase: 'active', lastOutputAt: NOW - STALE_OUTPUT_MS - 2000 });
  const session = { channelPrimary: 'structured' };
  const stale = deriveChannelStatus(session, store.get('s1'), { now: NOW, runtime: working('03:00') });
  assert.equal(stale.stale, true);
  assert.equal(stale.backstageDot, true);
  assert.equal(stale.staleText, '最近输出 3 分 2 秒前 · 点这里打开真实终端（会中断这一轮）');
  assert.equal(stale.tone, 'warn');
  assert.equal(stale.text, '正在工作');
  // 179 秒还不算
  store.apply({ sessionId: 's1', channel: 'structured', lastOutputAt: NOW - 179_000 });
  assert.equal(deriveChannelStatus(session, store.get('s1'), { now: NOW, runtime: working('03:00') }).stale, false);
  // 新输出到达：复原
  store.apply({ sessionId: 's1', channel: 'structured', lastOutputAt: NOW - 1000 });
  const fresh = deriveChannelStatus(session, store.get('s1'), { now: NOW, runtime: working('03:00') });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.backstageDot, false);
  assert.equal(fresh.text, '正在工作');
});

test('不在工作时即使很久没输出也不提示', () => {
  const r = deriveChannelStatus({ channelPrimary: 'structured', lastOutputAt: NOW - 600_000 }, null,
    { now: NOW, runtime: { state: 'idle' } });
  assert.equal(r.stale, false);
  assert.equal(r.backstageDot, false);
});

test('最近输出取三个真实来源里最新的一个', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', lastOutputAt: NOW - 200_000 });
  const session = { channelPrimary: 'structured', nativeFeedback: { receivedAt: NOW - 185_000 }, lastOutputAt: NOW - 190_000 };
  assert.equal(deriveChannelStatus(session, store.get('s'), { now: NOW, runtime: working('') }).staleAge, '最近输出 3 分 5 秒前');
});

test('真实终端开着：状态行不说「接管」；这一轮在跑时提示卡片里发的话排到本轮结束；收起只在 ⋯ 里', () => {
  const { channelStatusAction } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 4 });
  const r = deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: NOW, runtime: working('00:05') });
  assert.equal(r.text, '真实终端已打开');
  assert.equal(r.composerHint, '终端这一轮在跑：这里发的话排到这一轮结束后发送');
  assert.equal(deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: NOW }).composerHint, '', '终端空闲：不提示（发了先回到卡片再发）');
  assert.equal(r.takeoverLabel, '收起真实终端');
  assert.equal(r.takeoverTo, 'structured');
  assert.equal(channelStatusAction(r), null, '状态行不常驻收起按钮');
  assert.equal(r.backstageDot, false);
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 5, outboxPending: 2 });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '真实终端已打开 · 正在送出排队的话');
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 5, outboxPending: 1, cardQueued: 1, deferredTo: 'structured', deferReason: 'card-queued' });
  const q = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(q.text, '排队中 · 终端这一轮结束后发送', '卡片排队的不算「正在送进终端」');
  assert.deepEqual(channelStatusAction(q), { kind: 'channel-takeover-now', label: '打断并发送', to: 'send-now' });
  // 终端这一轮停在等你确认
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 5, outboxPending: 1, cardQueued: 1, deferredTo: 'structured', deferReason: 'card-queued', terminalNeedsInput: true });
  const n = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(n.text, '排队中 · 终端在等你确认，确认后这一轮结束再发送');
  assert.equal(n.tone, 'warn');
  assert.equal(channelStatusAction(n).to, 'send-now');
  // Codex 热附着、没登记延后时，终端里的审批也在状态行提示
  store.apply({ sessionId: 'a', channel: 'pty-attached', phase: 'active', fence: 5, outboxPending: 0, approvalPending: true });
  const ap = deriveChannelStatus(S, store.get('a'), { now: NOW });
  assert.equal(ap.text, '终端里有一个待确认的审批，请在终端里确认');
  assert.equal(ap.tone, 'warn');
});

test('Codex 热附着：两边同活；一边回合在跑时另一边的话排到这一轮结束', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty-attached', phase: 'active', outboxPending: 2 });
  const r = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(r.text, '真实终端已打开 · 排队 2 条');
  assert.equal(r.composerHint, '', '空闲时卡片发话直接走 app-server，不提示');
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW, runtime: working('00:05') }).composerHint, '终端这一轮在跑：这里发的话排到这一轮结束后发送');
  assert.equal(r.takeoverLabel, '收起真实终端');
  // 组队队列自己扣着的条数并进显示
  store.apply({ sessionId: 's', channel: 'pty-attached', phase: 'active', outboxPending: 0, heldElsewhere: 3 });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '真实终端已打开 · 排队 3 条');
  // 终端接管（非挂接）时扣着的条数不算「正在送进终端」，不暂停按键的提示
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', outboxPending: 0, heldElsewhere: 3 });
  assert.equal(deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: NOW }).text, '真实终端已打开');
});

test('正在切换 · 约 N 秒（没有步骤名时）', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', phase: 'handing-off', step: 3, stepTotal: 10, etaSec: 2 });
  const r = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(r.text, '正在切换', '没实测过的家族不写秒数');
  assert.equal(deriveChannelStatus({ kind: 'claude', channelPrimary: 'structured' }, store.get('s'), { now: NOW }).text, '正在切换 · 约 8 秒', 'Claude 接管实测约 8 秒');
  assert.equal(deriveChannelStatus({ kind: 'codeagent', channelPrimary: 'structured' }, store.get('s'), { now: NOW }).text, '正在切换 · 约 10 秒', 'CodeAgent 挂接实测约 10 秒（v2.1 R1）');
  assert.equal(deriveChannelStatus({ kind: 'deepseek-acp', channelPrimary: 'structured' }, store.get('s'), { now: NOW }).text, '正在切换 · 约 6 秒', 'DSH 冷接实测约 6 秒（v2.1 R2）');
  assert.equal(r.busy, true);
  // 修订 5 B1：交接中随时可以强制用终端打开
  assert.equal(r.takeoverLabel, '强制用终端打开');
  assert.equal(r.takeoverTo, 'force');
});

test('DSH 终端接管保留完整秒数，超过通常用时不再显示预计时间', () => {
  const session = { kind: 'deepseek-acp', channelPrimary: 'structured' };
  for (const n of [1, 8, 27, 149]) {
    const detail = `正在接回 DSH 终端 · 已等待 ${n} 秒`;
    const stepDetail = n > 6 ? detail + '（通常约 6 秒）' : detail;
    const s = deriveChannelStatus(session, { phase: 'handing-off', channel: 'pty', handoffTo: 'pty', stepDetail, outboxPending: 2 });
    assert.ok(s.text.includes(detail), s.text);
    assert.equal(s.text.includes('约 6 秒'), n <= 6);
    assert.match(s.text, /待发 2 条/);
    assert.ok(s.title.includes(stepDetail));
  }
});

test('DSH 原地重连显示实际等待，刷新或新消息不重置，也不让用户重复连接', () => {
  const store = createChannelStateStore(), s = { ...S, kind: 'deepseek-acp' };
  const event = { sessionId: 's', phase: 'handing-off', channel: 'structured', handoffTo: 'structured',
    epoch: 3, step: 1, stepTotal: 2, reason: '正在重连 · ACP 连接已断开', reconnectStartedAt: NOW };
  const status = ms => deriveChannelStatus(s, store.get('s'), { now: NOW + ms });
  const note = () => require('../renderer/channel-status').sidebarChannelNote(s, store.get('s'));
  store.apply(event);
  assert.equal(status(0).text, '正在自动重连');
  assert.equal(note().label, '重连中');
  assert.equal(status(5000).text, '正在自动重连 · 已等待 5 秒');
  store.apply({ ...event, outboxPending: 1, heldElsewhere: 1 });
  const mid = status(10999);
  assert.equal(mid.text, '正在自动重连 · 已等待 10 秒 · 待发 2 条');
  assert.doesNotMatch(mid.title + mid.composerHint, /请重新连接|ACP|交接/);
  assert.match(mid.title, /断开/);
  assert.equal(mid.forceAvailable, true);
  const i18n = require('../core/i18n'), original = i18n.getLanguage();
  try {
    i18n.setLanguage('en');
    assert.equal(i18n.translate(mid.text), 'Reconnecting · 10s elapsed · 2 waiting');
    assert.equal(i18n.translate(status(0).text), 'Reconnecting · 2 waiting');
    assert.equal(i18n.translate(note().label), 'Reconnecting');
    assert.equal(i18n.translate(mid.title), 'Connection lost');
    assert.equal(i18n.translate(mid.composerHint), 'Reconnecting. Messages will be sent when the connection is back.');
    store.apply(event);
    assert.equal(i18n.translate(status(0).text), 'Reconnecting');
    assert.equal(i18n.translate(status(5000).text), 'Reconnecting · 5s elapsed');
  } finally { i18n.setLanguage(original); }
  store.apply({ ...event, stepDetail: '正在重试 · 已等待 12 秒' });
  assert.equal(status(12100).text.match(/等待/g).length, 1);
  store.apply({ ...event, reconnectStartedAt: NOW + 14000, epoch: 4 });
  assert.equal(status(12000).text, '正在自动重连', '时钟回拨不显示负数');
  assert.equal(status(15500).text, '正在自动重连 · 已等待 1 秒');
  store.apply({ ...event, phase: 'failed' });
  assert.equal(status(16000).text, '需要到后台继续'); assert.match(status(16000).title, /请重新连接/);
  assert.equal(note().tone, 'error');
  store.apply({ sessionId: 's', phase: 'active', channel: 'structured' });
  assert.doesNotMatch(status(20000).text, /重连|已等待/);
});

test('回到卡片、打开终端和旧版事件保留原提示，不冒用重连秒数', () => {
  const store = createChannelStateStore(), s = { ...S, kind: 'deepseek-acp' };
  const event = { sessionId: 's', phase: 'handing-off', channel: 'pty', handoffTo: 'structured' };
  store.apply(event);
  const text = () => deriveChannelStatus(s, store.get('s'), { now: NOW }).text;
  assert.equal(text(), '正在切换 · 约 1 秒');
  store.apply({ ...event, channel: 'structured', handoffTo: 'pty', reconnectStartedAt: NOW - 30000 });
  assert.equal(text(), '正在切换 · 约 6 秒');
});

test('自动兜底：已转到终端继续 · 原因，原因一直保留到回到结构化', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', reason: '结构化进程 10 分钟内退出 2 次', auto: true, fence: 6 });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '已转到终端继续 · 原因：结构化进程 10 分钟内退出 2 次');
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).tone, 'warn');
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 6 });
  assert.match(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, /^已转到终端继续/);
  store.apply({ sessionId: 's', channel: 'structured', phase: 'active', fence: 7 });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '');
});

test('交接失败显示原因，通道仍按事件给出', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', phase: 'failed', reason: '终端 8 秒内没有就绪' });
  const r = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(r.text, '需要到后台继续');
  assert.equal(r.takeoverLabel, '在真实终端打开');
});

test('事件按到达顺序生效（修订 5：不做 fence 丢弃，主进程 IPC 本身有序）', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active' });
  store.apply({ sessionId: 's', channel: 'structured', phase: 'active' });
  assert.equal(store.get('s').channel, 'structured');
});

test('非法事件被忽略，通知按会话发出', () => {
  const store = createChannelStateStore();
  const seen = [];
  store.onChange(id => seen.push(id));
  assert.equal(store.apply(null), null);
  assert.equal(store.apply({ channel: 'pty' }), null);
  store.apply({ sessionId: 'a', channel: 'weird' });
  assert.equal(store.get('a').channel, null);
  assert.deepEqual(seen, ['a']);
});

test('结果不明卡：两个按钮，绝无自动继续；处理后变灰留痕，主进程清掉后消失', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', unknownTool: { id: 't1', name: 'Bash' }, fence: 2 });
  let cards = deriveChannelDecisions(store.get('s'));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, '上一步结果不明：Bash 可能执行了一半');
  assert.deepEqual(cards[0].actions.map(a => a.id), ['continue', 'discard']);
  assert.deepEqual(cards[0].actions.map(a => a.label), ['已核对，继续', '放弃这一步']);
  assert.equal(cards[0].done, '');
  store.markUnknownResolved('s', 'discard');
  // 主进程还没清掉前又推了一次同一工具：保持已处理
  store.apply({ sessionId: 's', channel: 'pty', unknownTool: { id: 't1', name: 'Bash' }, fence: 2 });
  cards = deriveChannelDecisions(store.get('s'));
  assert.equal(cards[0].done, '已放弃这一步');
  // 换了一个新的不明工具：重新要用户决定
  store.apply({ sessionId: 's', channel: 'pty', unknownTool: { id: 't2', name: 'Edit' }, fence: 3 });
  assert.equal(deriveChannelDecisions(store.get('s'))[0].done, '');
  store.apply({ sessionId: 's', channel: 'pty', unknownTool: null, fence: 3 });
  assert.equal(deriveChannelDecisions(store.get('s')).length, 0);
});

test('需要在终端里做卡：附一键接管，可关闭', () => {
  const store = createChannelStateStore();
  store.markNeedsTerminal('s', '/login');
  let cards = deriveChannelDecisions(store.get('s'));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].kind, 'needs-terminal');
  assert.equal(cards[0].title, '这条需要在终端里做');
  assert.match(cards[0].desc, /^\/login /);
  assert.deepEqual(cards[0].actions.map(a => a.id), ['takeover', 'dismiss']);
  store.resolveNeedsTerminal('s', '已在终端里接管');
  assert.equal(deriveChannelDecisions(store.get('s'))[0].done, '已在终端里接管');
  // 后续 channel-state 事件不抹掉留痕
  store.apply({ sessionId: 's', channel: 'pty', fence: 1 });
  assert.equal(deriveChannelDecisions(store.get('s'))[0].done, '已在终端里接管');
  store.resolveNeedsTerminal('s', '');
  assert.equal(deriveChannelDecisions(store.get('s')).length, 0);
});

test('时长格式', () => {
  assert.equal(formatAge(0), '0 秒');
  assert.equal(formatAge(59_999), '59 秒');
  assert.equal(formatAge(92_000), '1 分 32 秒');
  assert.equal(formatAge(3_720_000), '1 小时 2 分');
});

test('结果不明未确认前状态行显示「等你确认上一步」，确认后恢复', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', unknownTool: { id: 't', name: 'Bash' }, fence: 1 });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '等你确认上一步 · 见对话最下方');
  store.markUnknownResolved('s', 'continue');
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '');
});

test('交接阶段的人话原因接在后面（终端那一轮还在收尾）', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty-attached', phase: 'handing-off', reason: '终端那一轮还在收尾' });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '正在切换 · 终端那一轮还在收尾');
});

test('可能没送到的话：每条一张卡，重发 / 不发，处理后留痕，主进程移除后消失', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', fence: 2,
    uncertainSends: [{ id: 'o1', text: '帮我\n跑一下测试' }, { id: 'o2', text: 'x'.repeat(80) }, { text: '无 id 忽略' }] });
  let cards = deriveChannelDecisions(store.get('s'));
  assert.equal(cards.length, 2);
  assert.equal(cards[0].title, '结果不明：这句话可能没送到');
  assert.match(cards[0].desc, /^你发的这句话/);
  assert.equal(cards[0].quote, '「帮我 跑一下测试」', '用户原话单独放在 quote（界面上不翻译）');
  assert.match(cards[1].quote, /…」$/, '长原话截到 40 字');
  assert.deepEqual(cards[0].actions.map(a => a.label), ['重发', '不发']);
  store.markSendHandled('s', 'o1', 'drop');
  store.apply({ sessionId: 's', channel: 'structured', fence: 2, uncertainSends: [{ id: 'o1', text: 'a' }, { id: 'o2', text: 'b' }] });
  cards = deriveChannelDecisions(store.get('s'));
  assert.equal(cards[0].done, '已决定不发');
  assert.equal(cards[1].done, '');
  assert.equal(store.markSendHandled('s', 'nope', 'drop'), null);
  store.apply({ sessionId: 's', channel: 'structured', fence: 2, uncertainSends: [] });
  assert.equal(deriveChannelDecisions(store.get('s')).length, 0);
});

test('不是自动兜底的切换不显示「已转到终端继续」', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', reason: '用户点了接管', fence: 1 });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '真实终端已打开 · 用户点了接管');
});

test('状态行拼接：通道在前，原结论在后；已在后台时不再指路', () => {
  const { composeStatusText, channelStatusAction } = require('../renderer/channel-status.js');
  assert.equal(composeStatusText({ channel: null }, '已完成 · 刚刚'), '已完成 · 刚刚');
  assert.equal(composeStatusText({ channel: 'structured', text: '' }, '已完成 · 刚刚'), '已完成 · 刚刚');
  assert.equal(composeStatusText({ channel: 'structured', text: '待发 1 条' }, '已完成 · 刚刚'), '待发 1 条');
  assert.equal(composeStatusText({ channel: 'structured', text: '正在工作', override: true }, '正在工作 · 5s'), '正在工作');
  assert.equal(composeStatusText({ channel: 'pty', text: '真实终端已打开' }, '在等你回答'), '真实终端已打开 · 在等你回答');
  const stale = deriveChannelStatus({ channelPrimary: 'structured' }, { channel: 'structured', phase: 'active', lastOutputAt: NOW - 190_000 },
    { now: NOW, runtime: working('02:00') });
  assert.deepEqual(channelStatusAction(stale), { kind: 'channel-open-backstage', label: '最近输出 3 分 10 秒前 · 点这里打开真实终端（会中断这一轮）' });
  assert.equal(channelStatusAction(stale, { inBackstage: true }), null);
  assert.equal(composeStatusText(stale, '', { inBackstage: true }), '正在工作 · 最近输出 3 分 10 秒前');
  const pty = deriveChannelStatus(S, { channel: 'pty', phase: 'active' }, { now: NOW });
  assert.equal(channelStatusAction(pty), null, '真实终端开着时状态行不给收起按钮（在 ⋯ 里）');
  // 交接中的「强制用终端打开」只在「⋯」菜单里，状态行不再给。
  const busy = deriveChannelStatus(S, { channel: 'pty', phase: 'handing-off', step: 1, stepTotal: 3 }, { now: NOW });
  assert.equal(channelStatusAction(busy), null);
});

test('core 的状态形态：manual:false + 「已转到终端继续 · 原因：…」认作自动兜底，不重复前缀', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 5, manual: false, reason: '已转到终端继续 · 原因：结构化进程退出' });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '已转到终端继续 · 原因：结构化进程退出');
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 5, manual: true, reason: null });
  assert.match(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, /^已转到终端继续 · 原因：结构化进程退出/);
});

test('接管中回到卡片失败、结构化下的附加原因如实显示', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', fence: 5, manual: true, reason: '回到卡片失败：结构化进程没起来' });
  const r = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(r.text, '真实终端已打开 · 回到卡片失败：结构化进程没起来');
  assert.equal(r.tone, 'warn');
  store.apply({ sessionId: 't', channel: 'structured', phase: 'active', fence: 1, reason: '接管没有完成：终端未就绪' });
  assert.equal(deriveChannelStatus(S, store.get('t'), { now: NOW }).text, '接管没有完成：终端未就绪');
});

test('3 分钟提示排除工具运行：工具在跑时不算没有输出', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', lastOutputAt: NOW - 200_000 });
  const base = { channelPrimary: 'structured' };
  assert.equal(deriveChannelStatus(base, store.get('s'), { now: NOW, runtime: working('05:00') }).stale, true);
  assert.equal(deriveChannelStatus({ ...base, currentCardActivity: { status: 'running', label: 'Bash：npm test' } }, store.get('s'),
    { now: NOW, runtime: working('05:00') }).stale, false);
  assert.equal(deriveChannelStatus({ ...base, liveToolActivities: [{ status: 'done' }, { status: 'running' }] }, store.get('s'),
    { now: NOW, runtime: working('05:00') }).backstageDot, false);
  store.apply({ sessionId: 's', channel: 'structured', lastOutputAt: NOW - 200_000, toolRunning: true });
  assert.equal(deriveChannelStatus(base, store.get('s'), { now: NOW, runtime: working('05:00') }).stale, false);
});

test('交接中提示消息会排队；结果不明时提示直接发话即视为已核对（K8）', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', phase: 'handing-off', step: 2, stepTotal: 10 });
  assert.match(deriveChannelStatus(S, store.get('s'), { now: NOW }).composerHint, /切好后自动发出/);
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', unknownTool: { id: 't', name: 'Bash' } });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).composerHint, '上一步结果不明：你直接发话就算已核对，会照常发出', 'K8 与控制器一致');
});

test('长原因在状态行截成短句，完整内容放 hover', () => {
  const { shortReason } = require('../renderer/channel-status.js');
  const long = '结构化进程 10 分钟内意外退出 2 次，最后一次退出码 3221225786，已按进程树结束并转到终端';
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', auto: true, reason: long, fence: 2 });
  const r = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.ok(r.text.length < 50, r.text);
  assert.match(r.text, /^已转到终端继续 · 原因：结构化进程 10 分钟内意外退出 2 次/);
  assert.equal(r.title, '已转到终端继续 · 原因：' + long);
  assert.equal(shortReason('短句'), '短句');
  assert.ok(shortReason('x'.repeat(40)).endsWith('…'));
});

test('K2 双向延后：接管与交回都默认本轮结束后做，可立即（会打断）或取消', () => {
  const { channelStatusAction, channelSecondaryAction } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', phase: 'active', deferredTo: 'pty' });
  const r = deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: NOW, runtime: working('00:30') });
  // 结构化这一侧的延后（⋯ 里点了在真实终端打开）不进状态行，只在「⋯」菜单里给取消 / 立即打开。
  assert.equal(r.text, '正在工作');
  assert.equal(r.terminalDeferred, true);
  assert.equal(channelStatusAction(r), null);
  assert.equal(channelSecondaryAction(r), null);
  const { realTerminalMenuItems } = require('../renderer/channel-status.js');
  assert.deepEqual(realTerminalMenuItems(r).map(i => i.to), ['cancel', 'pty-now']);
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', deferredTo: 'structured' });
  const back = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(back.text, '这一轮结束后收起真实终端');
  assert.deepEqual(channelStatusAction(back), { kind: 'channel-takeover-now', label: '立即收起（会打断）', to: 'structured-now' });
  assert.deepEqual(channelSecondaryAction(back), { kind: 'channel-cancel-deferred', label: '取消' });
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', deferredTo: null });
  const plain = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(plain.deferred, false);
  assert.equal(channelSecondaryAction(plain), null);
});

test('Codex 挂接中终端有待确认审批，交回延后到审批确认后，立即交回提示会中断命令', () => {
  const { channelStatusAction, channelSecondaryAction } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty-attached', phase: 'active', deferredTo: 'structured', approvalPending: true });
  const r = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.equal(r.text, '终端里有一个待确认的审批，请在终端里确认');
  assert.deepEqual(channelStatusAction(r), { kind: 'channel-takeover-now', label: '立即收起（会中断这次命令）', to: 'structured-now' });
  assert.deepEqual(channelSecondaryAction(r), { kind: 'channel-cancel-deferred', label: '取消' });
  store.apply({ sessionId: 's', channel: 'pty-attached', phase: 'active', deferredTo: 'structured', deferReason: 'terminal-approval' });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '终端里有一个待确认的审批，请在终端里确认');
  store.apply({ sessionId: 's', channel: 'pty-attached', phase: 'active', deferredTo: null });
  assert.notEqual(deriveChannelStatus(S, store.get('s'), { now: NOW }).text, '终端里有一个待确认的审批，请在终端里确认');
});

test('修订 5 B1 + 切换失败时右键菜单有「强制用终端打开」，状态行直接给「打开后台」', () => {
  const { channelStatusAction, realTerminalMenuItems } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', phase: 'failed', reason: '交接 20 秒超时，已回到结构化' });
  const r = deriveChannelStatus(S, store.get('s'), { now: NOW });
  assert.deepEqual(channelStatusAction(r), { kind: 'channel-takeover-now', label: '打开后台', to: 'force' }, '2026-12-29：不去后台就继续不了时，状态行直接给入口');
  assert.deepEqual(realTerminalMenuItems(r).map(i => [i.to, i.label]), [['force', '强制用终端打开']]);
});

test('可提升 2 + 交接完成后 60 秒内「已带上：模型 · 思考」只进悬停说明，状态行正文不写交接字样', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', carried: { model: 'claude-haiku-4-5', effort: 'high' } });
  const at = store.get('s').carriedAt;
  const soon = deriveChannelStatus(S, store.get('s'), { now: at + 1000 });
  assert.equal(soon.text, '真实终端已打开');
  assert.match(soon.title, /已带上：模型 claude-haiku-4-5 · 思考 high/);
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: at + 61_000 }).title, '');
  // 同样的 carried 重复推送不会把计时重新拉满
  store.apply({ sessionId: 's', channel: 'pty', phase: 'active', carried: { model: 'claude-haiku-4-5', effort: 'high' } });
  assert.equal(store.get('s').carriedAt, at);
  store.apply({ sessionId: 's', channel: 'structured', phase: 'active', carried: { model: 'gpt-5.5', effort: '' } });
  assert.equal(deriveChannelStatus(S, store.get('s'), { now: Date.now() }).text, '');
});

test('K9 交接中显示步骤名，不显示「第 k/n 步」；原因接在后面，全文进 hover', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', phase: 'handing-off', step: 3, stepTotal: 10, stepDetail: '等结构化进程退出', etaSec: 2 });
  assert.equal(deriveChannelStatus({ kind: 'claude', channelPrimary: 'structured' }, store.get('s'), { now: NOW }).text, '正在切换 · 等结构化进程退出 · 约 8 秒');
  store.apply({ sessionId: 's', channel: 'pty-attached', phase: 'handing-off', stepDetail: '关掉终端', etaSec: 1, reason: '终端那一轮还在收尾' });
  const r = deriveChannelStatus({ kind: 'codeagent', channelPrimary: 'structured' }, store.get('s'), { now: NOW });
  assert.equal(r.text, '正在切换 · 关掉终端 · 约 1 秒 · 终端那一轮还在收尾', 'Codex 交回实测约 1 秒');
  assert.equal(r.title, '关掉终端\n终端那一轮还在收尾');
});

test('needsTerminal 也可由 channel-state 带来（合同 {text,at}）：重复推送不重复出卡，清空后卡片消失，已处理的留痕', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', needsTerminal: { text: '/login --sso', at: 100 } });
  let cards = deriveChannelDecisions(store.get('s'));
  assert.equal(cards.length, 1);
  assert.match(cards[0].desc, /^\/login /);
  const key = cards[0].key;
  store.apply({ sessionId: 's', channel: 'structured', needsTerminal: { text: '/login --sso', at: 100 } });
  assert.equal(deriveChannelDecisions(store.get('s'))[0].key, key);
  store.apply({ sessionId: 's', channel: 'structured', needsTerminal: null });
  assert.equal(deriveChannelDecisions(store.get('s')).length, 0);
  store.apply({ sessionId: 's', channel: 'structured', needsTerminal: { text: '/logout', at: 200 } });
  store.resolveNeedsTerminal('s', '已在终端里接管');
  store.apply({ sessionId: 's', channel: 'pty', needsTerminal: null });
  assert.equal(deriveChannelDecisions(store.get('s'))[0].done, '已在终端里接管');
  // 不带该字段的事件不动本地卡
  store.apply({ sessionId: 's', channel: 'pty' });
  assert.equal(deriveChannelDecisions(store.get('s'))[0].done, '已在终端里接管');
});

test('「后台」新口径（2026-12-21）：结构化卡片点「后台」立即打开真实终端（open-pty），按钮文案保持「后台」不变；已在后台回卡片永不收终端', () => {
  const { backstageClickAction } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  const pick = (ev, inBackstage) => { store.apply({ sessionId: 's', phase: 'active', ...ev }); return backstageClickAction(deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: NOW }), { inBackstage }).action; };
  assert.equal(backstageClickAction(deriveChannelStatus({ kind: 'claude' }, null, { now: NOW }), { inBackstage: false }).action, 'toggle', '非受管会话照旧');
  assert.equal(pick({ channel: 'structured', deferredTo: null }, false), 'open-pty', '卡片里点 = 立即打开真实终端');
  assert.equal(pick({ channel: 'structured', deferredTo: null }, true), 'toggle', '已在后台（看工作记录）时点 = 回卡片');
  assert.equal(pick({ channel: 'structured', deferredTo: 'pty' }, true), 'toggle', '⋯ 里登记的延后不改变回卡片');
  assert.equal(pick({ channel: 'pty', deferredTo: null }, true), 'toggle', '真实终端里点 = 回卡片，终端保持开着');
  assert.equal(pick({ channel: 'pty-attached', deferredTo: null }, false), 'toggle', '真实终端已开着，在卡片里点 = 回到真实终端');
  assert.equal(pick({ channel: 'pty', deferredTo: 'structured' }, true), 'toggle', '排队 / 延后中也只切视图');
  assert.equal(pick({ channel: 'structured', phase: 'handing-off' }, false), 'opening', '正在打开时再点：不重复发起，也不翻进工作记录');
  const label = (ev, inBackstage) => { store.apply({ sessionId: 's', phase: 'active', deferredTo: null, ...ev }); return backstageClickAction(deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: NOW }), { inBackstage }).label; };
  assert.equal(label({ channel: 'structured' }, false), '', '卡片里保持「后台」');
  assert.equal(label({ channel: 'structured' }, true), '', '已在后台仍保持「后台」');
  assert.equal(label({ channel: 'pty' }, true), '', '真实终端里保持「后台」');
  assert.equal(label({ channel: 'pty' }, false), '', '真实终端已开在卡片里保持「后台」');
  assert.equal(label({ channel: 'pty', deferredTo: 'structured' }, true), '', '延迟收起时仍保持「后台」');
  assert.equal(backstageClickAction(deriveChannelStatus({ kind: 'claude' }, null, { now: NOW }), { inBackstage: true }).label, '', '纯终端会话按钮文字不变');
});

test('状态行不再常驻「用终端打开」；真实终端入口就是「后台」按钮，右键菜单只放管理项；延后交回时副按钮是「取消」', () => {
  const { channelSecondaryAction, channelStatusAction, realTerminalMenuItems } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  const at = (ev, runtime) => { store.apply({ sessionId: 's', phase: 'active', deferredTo: null, ...ev }); return deriveChannelStatus({ channelPrimary: 'structured' }, store.get('s'), { now: NOW, runtime }); };
  const calm = at({ channel: 'structured' });
  assert.equal(channelSecondaryAction(calm), null);
  assert.equal(channelStatusAction(calm), null);
  assert.deepEqual(realTerminalMenuItems(calm).map(i => [i.to, i.label]), [], '点「后台」就是打开，不再另给一个选项');
  const failed = at({ channel: 'structured', phase: 'failed', reason: '超时' });
  assert.equal(channelSecondaryAction(failed), null);
  assert.equal(channelStatusAction(failed).to, 'force');
  assert.equal(realTerminalMenuItems(at({ channel: 'structured', phase: 'handing-off' }))[0].to, 'force');
  assert.deepEqual(realTerminalMenuItems(at({ channel: 'pty' })).map(i => [i.to, i.label]), [['structured', '收起真实终端']], '开着时 ⋯ 里可以收起');
  assert.deepEqual(realTerminalMenuItems(at({ channel: 'pty', deferredTo: 'structured' })).map(i => i.to), ['cancel', 'structured-now']);
  assert.deepEqual(realTerminalMenuItems(at({ channel: 'pty', deferredTo: 'structured', deferReason: 'card-queued' })), [], '卡片排队的延后由气泡处理');
  assert.deepEqual(realTerminalMenuItems(deriveChannelStatus({ kind: 'claude' }, null, { now: NOW })), [], '纯终端会话没有这个入口');
  assert.equal(channelSecondaryAction(at({ channel: 'pty', deferredTo: 'structured' })).kind, 'channel-cancel-deferred');
  assert.equal(channelSecondaryAction(at({ channel: 'pty' })), null);
});


// ---- HUB-H 专属：三家族、只对结构化会话生效 ----

test('HUB-H 门控：非结构化会话即使收到通道事件也不显示任何通道信息（Lite / 卡片接力 / 纯终端）', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'pty', phase: 'handing-off', reason: '交接中' });
  for (const session of [{ kind: 'claude' }, { kind: 'codeagent', codeagentRunMode: 'serve' }, { kind: 'deepseek-acp', cardRunMode: 'card' }]) {
    const r = deriveChannelStatus(session, store.get('s'), { now: NOW, runtime: working('00:10') });
    assert.equal(r.channel, null, JSON.stringify(session));
    assert.equal(r.text, '');
    assert.equal(r.backstageDot, false);
  }
  const { channelOf } = require('../renderer/channel-status.js');
  assert.equal(channelOf({ kind: 'claude', channelPrimary: 'pty' }, { channel: 'structured' }), null, 'channelPrimary 不是 structured 一律不认');
  assert.equal(channelOf({ kind: 'claude', channelPrimary: 'structured' }, null), 'structured');
});

test('HUB-H「后台」右键菜单：没开终端时没有真实终端条目；CodeAgent 开着时的条目带权限档 ⓘ', () => {
  const { realTerminalMenuItems, CODEAGENT_PERMISSION_INFO } = require('../renderer/channel-status.js');
  const at = (kind, ev = {}) => {
    const store = createChannelStateStore();
    store.apply({ sessionId: 's', phase: 'active', channel: 'structured', ...ev });
    return realTerminalMenuItems(deriveChannelStatus({ kind, channelPrimary: 'structured' }, store.get('s'), { now: NOW }));
  };
  for (const kind of ['claude', 'codeagent', 'deepseek-acp']) assert.deepEqual(at(kind), [], kind);
  assert.match(CODEAGENT_PERMISSION_INFO, /终端自身的权限档（完全放行）/);
  assert.equal(at('claude', { channel: 'pty' })[0].info, '');
  assert.deepEqual(at('codeagent', { channel: 'pty-attached' }).map(i => [i.to, i.label]), [['structured', '收起真实终端']]);
  assert.equal(at('codeagent', { channel: 'pty-attached' })[0].info, CODEAGENT_PERMISSION_INFO);
});

test('HUB-H 结果不明口径（v2.1 R4-6）：15 秒没起回合标「可能未送达，可重发」，不说已送达也不自动重发', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured', uncertainSends: [{ id: 'o1', text: '跑测试', why: 'not-started' }, { id: 'o2', text: '另一句' }] });
  const cards = deriveChannelDecisions(store.get('s'));
  assert.equal(cards[0].title, '可能未送达，可重发');
  assert.match(cards[0].desc, /没有自动重发/);
  assert.equal(cards[1].title, '结果不明：这句话可能没送到');
  assert.deepEqual(cards[0].actions.map(a => a.label), ['重发', '不发']);
});

test('HUB-H serverQueued：主进程报了才记数，没报为 null', () => {
  const store = createChannelStateStore();
  store.apply({ sessionId: 's', channel: 'structured' });
  assert.equal(store.get('s').serverQueued, null);
  store.apply({ sessionId: 's', channel: 'structured', serverQueued: 2 });
  assert.equal(store.get('s').serverQueued, 2);
  store.apply({ sessionId: 's', channel: 'structured', serverQueued: 0 });
  assert.equal(store.get('s').serverQueued, 0);
});

test('写权没能落盘（fencePersistFailed）：保留这个阶段，状态行 warn 写原因、拒写提示，「⋯」里能强制用终端打开；终端不可写', () => {
  const { realTerminalMenuItems } = require('../renderer/channel-status.js');
  const store = createChannelStateStore();
  store.apply({ sessionId: 'f', channel: 'structured', phase: 'fencePersistFailed', reason: '磁盘写满，写权文件没能保存' });
  assert.equal(store.get('f').phase, 'fencePersistFailed');
  // 主进程也可能只带布尔字段
  store.apply({ sessionId: 'g', channel: 'pty', phase: 'active', fencePersistFailed: true });
  assert.equal(store.get('g').phase, 'fencePersistFailed');
  const r = deriveChannelStatus({ channelPrimary: 'structured' }, store.get('f'), { now: NOW });
  assert.equal(r.tone, 'warn');
  assert.match(r.text, /^写权没能保存，暂停发送 · 原因：磁盘写满/);
  assert.match(r.composerHint, /暂停发送/);
  assert.equal(r.forceAvailable, true);
  assert.ok(realTerminalMenuItems(r).some(item => item.to === 'force'));
  const src = require('fs').readFileSync(require('path').join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /function channelTerminalWritable\(sessionId\) \{\n[^}]*if \(st && \(st\.phase === 'handing-off' \|\| st\.phase === 'fencePersistFailed'\)\) return false;/);
});

test('结构化 Claude 连不上模型服务（无状态码重试第 2 次起）：状态行写原因代替「正在工作」；限流重试仍写正在工作（真机 F06）', () => {
  const make = retry => ({ channelPrimary: 'structured', nativeFeedback: { receivedAt: NOW - 3000 },
    nativeRuntime: { state: 'running', userMessageId: 'u', apiRetry: { userMessageId: 'u', maxRetries: 10, ...retry } } });
  assert.equal(deriveChannelStatus(make({ status: null, attempt: 4 }), null, { now: NOW, runtime: working('00:40') }).text, '连不上模型服务 · 自动重试 4/10');
  assert.equal(deriveChannelStatus(make({ status: null, attempt: 1 }), null, { now: NOW, runtime: working('00:01') }).text, '正在工作');
  assert.equal(deriveChannelStatus(make({ status: 529, attempt: 4 }), null, { now: NOW, runtime: working('00:40') }).text, '正在工作');
  const old = { ...make({ status: null, attempt: 4 }) }; delete old.channelPrimary;
  assert.equal(deriveChannelStatus(old, null, { now: NOW, runtime: working('00:40') }).text, '', '非结构化不变');
});
