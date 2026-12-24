'use strict';
// 桌宠会议前台（2026-12-24）：什么时候问、问几次、谁能让它开始录、离会怎么收、会上说什么。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMeetingFlow, freshItems, isMeetingApp, LEAVE_MS, REJOIN_MS, ASK_MS, GAP_MS } = require('../core/hub-pet/meeting-flow');
const { parse } = require('../core/company-assistant/meeting-minutes');

function rig(over = {}) {
  const r = { t: 1_000_000, apps: [], reg: false, regReads: 0, sent: [], saved: [], pages: 0, asks: 0, held: null, quiet: false, hush: false, meeting: null, settings: { meetAsk: true, meetTalk: 'normal' }, reply: null, live: new Set(), controls: [] };
  Object.assign(r, over);
  const service = { live: r.live, asr: { status: () => ({ ready: r.asrReady !== false }) }, peek: id => { if (!r.meeting || r.meeting.id !== id) throw Error('none'); return r.meeting; },
    control: (id, op, value) => { r.controls.push([id, op, value]); r.meeting.answers = [...(r.meeting.answers || []), { id: 'q1', q: value.q, state: 'queued' }]; return { meeting: r.meeting }; } };
  r.flow = createMeetingFlow({ now: () => r.t, micApps: () => r.apps, readMeeting: async () => { r.regReads++; return r.reg; }, meetings: () => service,
    windows: async () => [{ hwnd: '7', title: 'CloudMeeting', minimized: false }],
    raise: async h => { r.raised = h; return r.raiseOk !== false; }, send: cmd => { if (cmd.op !== 'info') r.sent.push(cmd); if (r.reply) queueMicrotask(() => { const v = r.reply(cmd); if (v) r.flow.result({ ...v, token: cmd.token }); }); return true; },
    settings: () => r.settings, saveSettings: p => { r.saved.push(p); Object.assign(r.settings, p); }, hush: () => r.hush,
    companion: () => ({ hold: fn => { r.held = fn; }, status: () => ({ recording: r.companionRecording === true }) }), openPage: () => r.pages++, openAsk: () => r.asks++, logger: { warn() {} } });
  r.run = async (ms, step = 3000) => { for (let left = ms; left > 0; left -= step) { r.t += Math.min(step, left); await r.flow.tick({ quiet: r.quiet }); } };
  r.settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(res => setImmediate(res)); };
  r.card = () => r.flow.state()?.card || null;
  r.pill = () => r.flow.state()?.pill || null;
  r.join = async () => { r.apps = ['welinkmeeting']; await r.run(9000); };
  r.startOk = async () => { r.reply = cmd => { if (cmd.op === 'start' || cmd.op === 'continue') { r.meeting = { answers: [], summary: '', autoUnderstand: true, autoIntervalMin: 3, ...(r.meeting || {}), id: 'm1', state: 'recording', startedAt: r.t }; r.live.add('m1'); return { ok: true, meetingId: 'm1', mic: cmd.mic !== false, hwnd: '7', state: 'recording' }; } if (cmd.op === 'info') return { ok: true, state: r.capture || 'recording', mic: true, hwnd: r.infoHwnd || '7' }; if (cmd.op === 'mic') return { ok: true, mic: cmd.on }; if (cmd.op === 'stop') { r.live.delete('m1'); r.meeting.state = 'ended'; r.meeting.finalRequested = true; return { ok: true, meetingId: 'm1' }; } return { ok: true }; };
    r.flow.act('start'); await r.settle(); };
  return r;
}

test('只认云会议程序，不认 WeLink 主程序和别的占麦克风的程序', () => {
  for (const n of ['welinkmeeting', 'CloudMeeting', 'WeLinkMeeting.exe']) assert.equal(isMeetingApp(n), true, n);
  for (const n of ['welink', 'chrome', 'zoom', '']) assert.equal(isMeetingApp(n), false, n);
});

test('没开会：不举卡片；监视读得到时一分钟最多兜底核一次系统记录', async () => {
  const r = rig(); await r.run(10 * 60000);
  assert.equal(r.flow.state(), null);
  assert.ok(r.regReads <= 10, 'reads ' + r.regReads);
});

test('麦克风一闪而过不问；真入会问一次，绝不自己开始录', async () => {
  const r = rig(); r.apps = ['welinkmeeting']; await r.run(3000); r.apps = []; await r.run(60000);
  assert.equal(r.flow.state(), null, 'a short mic test is not a meeting');
  await r.join();
  assert.equal(r.card().kind, 'ask');
  assert.deepEqual(r.card().buttons.map(b => b.label), ['开始录制', '这次不用']);
  assert.equal(r.card().foot.label, '以后不再问');
  await r.run(30 * 60000);
  assert.equal(r.sent.length, 0, 'nothing starts without a click');
});

test('「这次不用」后同一场不再问，掉线重进也不问；离会 3 分钟以上再入会才算下一场', async () => {
  const r = rig(); await r.join(); r.flow.act('decline');
  await r.run(5 * 60000); assert.equal(r.flow.state(), null);
  r.apps = []; await r.run(REJOIN_MS - 60000); r.apps = ['welinkmeeting']; await r.run(60000);
  assert.equal(r.flow.state(), null, 'rejoin within three minutes');
  r.apps = []; await r.run(REJOIN_MS + 60000); await r.join();
  assert.equal(r.card()?.kind, 'ask');
});

test('没人理一分钟：卡片收成小胶囊，点胶囊还能录', async () => {
  const r = rig(); await r.join(); await r.run(ASK_MS + 6000);
  assert.equal(r.card(), null); assert.equal(r.pill().kind, 'offer');
  r.flow.act('pill'); assert.equal(r.card().kind, 'ask');
});

test('以后不再问：存下设置，之后不检测也不问', async () => {
  const r = rig(); await r.join(); r.flow.act('never');
  assert.deepEqual(r.saved, [{ meetAsk: false }]);
  r.regReads = 0; r.apps = []; await r.run(10 * 60000); await r.join();
  assert.equal(r.flow.state(), null); assert.equal(r.regReads, 0, 'switched off means no detection');
});

test('全屏时先不举卡片，退出全屏再问；安静、今天别说话、只在提醒时出现：照问一次，会上的内容不说', async () => {
  const r = rig({ quiet: true }); await r.join(); assert.equal(r.card(), null);
  r.quiet = false; await r.run(3000); assert.equal(r.card().kind, 'ask');
  const h = rig({ hush: true }); await h.join(); assert.equal(h.card().kind, 'ask');
  await h.startOk(); assert.equal(h.pill().kind, 'rec'); await h.run(18000);
  h.meeting.summary = '- [D1] 先用旧天线'; await h.run(20 * 60000); assert.equal(h.card(), null, 'no meeting content while hushed');
  h.hush = false; await h.run(3000); assert.equal(h.card().kind, 'brief');
});

test('已经在录：不问，但看得到「正在录」并能结束', async () => {
  const r = rig(); r.meeting = { id: 'm9', state: 'recording', startedAt: r.t }; r.live.add('m9');
  await r.join();
  assert.equal(r.card(), null); assert.equal(r.pill().kind, 'rec');
  r.apps = []; await r.run(LEAVE_MS + 30000);
  assert.equal(r.sent.length, 0, 'a recording the user started on the page is never stopped for them');
});

test('点「开始录制」：带着会议窗口清单请会议页开录，成功后胶囊常亮、全天伴侣让开', async () => {
  const r = rig({ companionRecording: true }); await r.join();
  assert.match(r.card().text, /全天伴侣/);
  await r.startOk();
  assert.equal(r.sent[0].op, 'start'); assert.equal(r.sent[0].windows[0].hwnd, '7');
  assert.equal(r.card().kind, 'started'); assert.equal(r.pill().kind, 'rec');
  assert.equal(r.held(), true); r.live.clear(); assert.equal(r.held(), false, 'the companion resumes once the page stops');
});

test('开始不了：照会议页的原因说，不装作在录；停在能继续的那一步，用户在页上点了开始仍算这一次', async () => {
  const r = rig(); await r.join(); r.reply = () => ({ ok: false, code: 'multiple', error: '会议软件开着 2 个窗口' });
  r.flow.act('start'); await r.settle();
  assert.equal(r.card().kind, 'error'); assert.match(r.card().text, /2 个窗口/); assert.equal(r.pill(), null);
  r.meeting = { id: 'm1', state: 'recording', startedAt: r.t, summary: '' }; r.live.add('m1');
  r.reply = () => ({ ok: true, state: 'recording', mic: true, hwnd: '7' }); await r.run(3000); await r.settle();
  assert.equal(r.pill().kind, 'rec'); assert.equal(r.flow._debug().rec.ours, true);
});

test('没开成之后用户另外录了别的窗口：不当成这一次，离会也不替他停', async () => {
  const r = rig(); await r.join(); r.reply = () => ({ ok: false, code: 'minimized', error: '最小化了' }); r.flow.act('start'); await r.settle(); r.flow.act('close');
  r.meeting = { id: 'm2', state: 'recording', startedAt: r.t, summary: '' }; r.live.add('m2');
  r.reply = () => ({ ok: true, state: 'recording', mic: null, hwnd: '99' }); await r.run(3000); await r.settle();
  assert.equal(r.flow._debug().rec.ours, false); r.apps = []; await r.run(LEAVE_MS + 30000);
  assert.ok(!r.sent.some(c => c.op === 'stop'));
});

test('离会后点「接着录」：不会马上又被当成离会停掉；再次看到在会后恢复正常收尾', async () => {
  const r = rig(); await r.join(); await r.startOk(); r.apps = []; await r.run(LEAVE_MS + 12000); await r.settle();
  r.flow.act('continue'); await r.settle(); const stops = () => r.sent.filter(c => c.op === 'stop').length;
  await r.run(60000); assert.equal(stops(), 1, 'the user knows the meeting goes on');
  r.apps = ['welinkmeeting']; await r.run(9000); r.apps = []; await r.run(LEAVE_MS + 12000); await r.settle(); assert.equal(stops(), 2);
});

test('会议窗口断开：先自动重接，接不上就写明没在录，伴侣不再让位', async () => {
  const r = rig({ companionRecording: true }); await r.join(); await r.startOk(); r.flow.act('close'); r.capture = 'lost';
  const ok = r.reply; r.reply = cmd => (cmd.op === 'rejoin' ? { ok: false, error: '找不到原来的窗口' } : ok(cmd));
  for (let i = 0; i < 8; i++) { await r.run(3000); await r.settle(); }
  assert.equal(r.sent.filter(c => c.op === 'rejoin').length, 1); assert.match(r.card().title, /没在录/); assert.equal(r.pill().lost, true); assert.equal(r.held(), false);
});

test('系统记录兜底看到一次占麦就没了：不问', async () => {
  const r = rig(); let n = 0; Object.defineProperty(r, 'reg', { get: () => ++n === 1 }); await r.run(5 * 60000); assert.equal(r.card(), null);
});

test('刚切到安静或开始放映：正举着的会议内容马上收', async () => {
  const r = rig(); await r.join(); await r.startOk(); await r.run(18000); r.meeting.summary = '- [D1] 先用旧天线'; await r.run(3000); assert.equal(r.card().kind, 'brief');
  r.quiet = true; await r.run(3000); assert.equal(r.card(), null); r.quiet = false; await r.run(3000); assert.equal(r.card().kind, 'brief');
  r.hush = true; await r.run(3000); assert.equal(r.card(), null);
});

test('会议页一直没回应：到点说清楚，不一直转圈', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = rig(); await r.join(); r.reply = null; r.flow.act('start');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(60001); for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(r.card().kind, 'error'); assert.match(r.card().text, /没有回应/);
});

test('离会一分钟没回来：自动停录并给「接着录」；一分钟内回来不停', async () => {
  const r = rig(); await r.join(); await r.startOk();
  r.apps = []; await r.run(LEAVE_MS - 12000); r.apps = ['welinkmeeting']; await r.run(60000); await r.settle();
  assert.deepEqual(r.sent.map(c => c.op), ['start', 'rejoin'], 'back in time: only reconnect');
  r.apps = []; await r.run(LEAVE_MS + 24000); await r.settle();
  assert.equal(r.sent.at(-1).op, 'stop'); assert.equal(r.sent.at(-1).auto, true);
  assert.equal(r.card().kind, 'ended'); assert.deepEqual(r.card().buttons.map(b => b.id), ['page', 'continue']);
  r.flow.act('continue'); await r.settle();
  assert.equal(r.sent.at(-1).op, 'continue'); assert.equal(r.pill().kind, 'rec');
});

test('录制中点它：结束、看纪要、问一句；结束一步到位，纪要好了再说一声', async () => {
  const r = rig(); await r.join(); await r.startOk(); r.flow.act('pill');
  assert.deepEqual(r.card().buttons.map(b => b.label), ['结束录制', '回到会议', '看纪要', '问一句']);
  r.flow.act('stop'); await r.settle();
  assert.equal(r.sent.at(-1).op, 'stop'); assert.equal(r.card().kind, 'ended'); assert.equal(r.pill(), null);
  await r.run(33000); assert.equal(r.card(), null);
  Object.assign(r.meeting, { finalRequested: false, job: null, summary: '## 决定\n- [D1] 用旧天线' }); await r.run(3000);
  assert.equal(r.card().kind, 'ready');
});

test('麦克风：开录就说明静音也照录，一键只关本人这一路，能再打开', async () => {
  const r = rig(); await r.join(); await r.startOk();
  assert.match(r.card().text, /静音.*照样会录/); assert.equal(r.card().buttons[0].id, 'mic-off');
  r.flow.act('mic-off'); await r.settle();
  assert.deepEqual([r.sent.at(-1).op, r.sent.at(-1).on], ['mic', false]);
  assert.equal(r.card().kind, 'controls'); assert.match(r.card().text, /已关/); assert.equal(r.card().mic.id, 'mic-on'); assert.equal(r.pill().kind, 'rec');
});

test('「不录我的麦克风」记住选择：下次由桌宠开录直接不录，开录卡片说明并能改回', async () => {
  const r = rig(); await r.join(); await r.startOk(); assert.equal(r.sent[0].mic, true, '默认两路都录');
  r.flow.act('mic-off'); await r.settle(); assert.equal(r.settings.meetMic, false);
  const n = rig({ settings: { meetAsk: true, meetTalk: 'normal', meetMic: false } }); await n.join(); await n.startOk();
  assert.equal(n.sent[0].mic, false);
  assert.equal(require('../core/hub-pet/settings').normalize({ meetMic: false }).meetMic, false);
  assert.match(n.card().text, /按你上次的选择/); assert.equal(n.card().buttons[0].id, 'mic-on');
});

test('回到会议：把正在录的那个窗口提到前面；窗口没了就说，录制不受影响', async () => {
  const r = rig(); await r.join(); await r.startOk(); r.flow.act('back'); await r.settle();
  assert.equal(r.raised, '7'); assert.equal(r.card(), null);
  r.raiseOk = false; r.flow.act('back'); await r.settle(); assert.match(r.card().title, /没找到会议窗口/); assert.equal(r.pill().kind, 'rec');
});

test('全天伴侣交接：会议页开成了伴侣才停；人还在会里点结束，先让伴侣接上再停会议页', async () => {
  const r = rig({ companionRecording: true }), order = []; await r.join(); await r.startOk(); assert.equal(typeof r.held, 'function');
  const reply = r.reply; r.reply = cmd => { order.push(cmd.op + ':' + (r.held === null ? 'released' : 'held')); return reply(cmd); };
  r.flow.act('pill'); r.flow.act('stop'); await r.settle(); assert.deepEqual(order, ['stop:released']);
});

test('会议窗口断开接不上：已录的收好了就如实说，并留着「接着录」；再试还是接这一场，不另开新会', async () => {
  const r = rig(); await r.join(); await r.startOk();
  r.reply = c => { if (c.op === 'info') return { ok: true, state: 'lost', mic: null, hwnd: '7' }; if (c.op === 'rejoin') { r.live.clear(); r.meeting.state = 'ended'; return { ok: false, error: '找不到窗口' }; } return { ok: false, error: '还是打不开' }; };
  await r.run(12000); await r.settle(); await r.run(6000);
  assert.equal(r.sent.at(-1).op, 'rejoin'); assert.equal(r.sent.at(-1).id, 'm1');
  assert.equal(r.card().tone, 'bad', '不能被「已停录并保存」盖掉'); assert.ok(r.card().buttons.some(b => b.id === 'continue')); assert.equal(r.pill(), null);
  r.flow.act('continue'); await r.settle();
  assert.deepEqual([r.sent.at(-1).op, r.sent.at(-1).id], ['continue', 'm1']); assert.ok(r.card().buttons.some(b => b.id === 'continue')); assert.ok(!r.card().buttons.some(b => b.id === 'start'));
});

test('伴侣比问句晚几秒开录：问句补上「只留一份」', async () => {
  const r = rig(); await r.join(); assert.equal(r.card().text, ''); r.companionRecording = true; await r.run(3000); assert.match(r.card().text, /只留一份/);
});

test('没装转写又录了声音：停录时说清要先装转写，不说「正在整理」，到点也不再报错', async () => {
  const r = rig({ asrReady: false }); await r.join(); await r.startOk(); r.meeting.events = [{ kind: 'audio', asr: 'pending' }];
  r.flow.act('pill'); r.flow.act('stop'); await r.settle(); assert.match(r.card().text, /转写还没装/); await r.run(20 * 60000); assert.equal(r.card(), null);
});

test('刚接上又断：照样再接；连着断好几次才停下来说清楚，不会悄悄没在录', async () => {
  const r = rig(); await r.join(); await r.startOk();
  r.reply = c => c.op === 'info' ? { ok: true, state: 'lost', mic: null, hwnd: '7' } : { ok: true, hwnd: '7' };
  const go = async n => { for (let i = 0; i < n; i++) { await r.run(3000); await r.settle(); } };
  await go(16); assert.ok(r.sent.filter(c => c.op === 'rejoin').length >= 2, '第二次断开也要重接');
  await go(40); assert.equal(r.sent.filter(c => c.op === 'rejoin').length, 3); assert.match(r.card().title, /没在录/); assert.equal(r.pill().lost, true);
});

test('保存出错暂停了：说没在录，点开也不写「正在录」，伴侣不再让位', async () => {
  const r = rig(); await r.join(); await r.startOk();
  r.reply = c => c.op === 'info' ? { ok: true, state: 'lost', mic: null, hwnd: '7' } : { ok: false, code: 'save', error: '没存上' };
  await r.run(12000); await r.settle(); await r.run(12000); await r.settle();
  assert.match(r.card().title, /保存出错.*没在录/); assert.equal(r.pill().lost, true); assert.equal(r.held(), false);
  r.flow.act('pill'); assert.match(r.card().title, /没在录/);
});

test('重接的那几秒伴侣仍让着，接上后再让一次；不会两边同时录', async () => {
  const r = rig(); await r.join(); await r.startOk(); let during = null; const ok = r.reply; let lost = true;
  r.reply = c => { if (c.op === 'info') return { ok: true, state: lost ? 'lost' : 'recording', mic: null, hwnd: '7' }; if (c.op === 'rejoin') { r.live.clear(); during = r.held(); r.held = null; r.live.add('m1'); lost = false; return { ok: true, hwnd: '9' }; } return ok(c); };
  await r.run(12000); await r.settle();
  assert.equal(during, true); assert.equal(r.held(), true); assert.equal(r.flow._debug().rec.hwnd, '9');
});

test('主窗口重载等把录制打断：说中断了，不说已停录在整理；能接着录', async () => {
  const r = rig(); await r.join(); await r.startOk(); r.live.clear(); r.meeting.state = 'interrupted'; await r.run(3000);
  assert.match(r.card().title, /中断/); assert.ok(r.card().buttons.some(b => b.id === 'continue'));
});

test('问着的时候用户自己去会议页录了：问句收起，录完也不再问', async () => {
  const r = rig(); await r.join(); assert.equal(r.card().kind, 'ask');
  r.meeting = { id: 'm9', state: 'recording', startedAt: r.t, answers: [], summary: '' }; r.live.add('m9'); await r.run(3000);
  assert.notEqual(r.card()?.kind, 'ask'); assert.equal(r.pill().kind, 'rec');
});

test('录制中关掉桌宠：旧状态和在途回包作废；重新打开接回这一场，离会照样自动停', async () => {
  const r = rig(); await r.join(); await r.startOk(); r.flow.reset();
  assert.equal(r.flow.state(), null); assert.equal(r.flow.shielded(), false);
  await r.run(6000); assert.equal(r.pill().kind, 'rec');
  r.apps = []; await r.run(LEAVE_MS + 40000); await r.settle();
  assert.equal(r.sent.at(-1).op, 'stop');
  const w = rig(); await w.join(); w.flow.act('start'); await w.settle(); const token = w.sent.at(-1).token; w.flow.reset(); await w.settle();
  assert.equal(w.flow.result({ token, ok: true, meetingId: 'm1' }), false); assert.equal(w.flow.state(), null);
});

test('问一句走会议自己的提问，答好了举出来', async () => {
  const r = rig(); await r.join(); await r.startOk(); r.flow.act('pill'); r.flow.act('ask'); assert.equal(r.asks, 1);
  r.flow.ask('定的哪天？'); assert.deepEqual(r.controls[0], ['m1', 'ask', { q: '定的哪天？', speed: 'fast' }]);
  Object.assign(r.meeting.answers[0], { state: 'done', answer: '下周三' }); await r.run(12000);
  assert.equal(r.card().kind, 'answer'); assert.equal(r.card().text, '下周三');
});

test('会上新定下的：最多 3 条，隔 5 分钟，没新内容不说，全屏时不说', async () => {
  const r = rig(); await r.join(); await r.startOk(); await r.run(12000);
  r.meeting.summary = ['- [T1] 天线', '- [F1] 提升 18%', '- [D1] 先用旧天线', '- [A1] 李工周三出报告', '- [A2] 张工周五给结论 [事件 3、5]', '- [Q1] 天线几号到'].join('\n');
  await r.run(3000);
  assert.deepEqual(r.card().lines.map(l => l.tag), ['新决定', '新待办', '新待办']); assert.equal(r.card().buttons[0].label, '看纪要（还有 1 条）');
  assert.doesNotMatch(r.card().lines.map(l => l.text).join(), /事件/, 'source marks are for the meeting page');
  await r.run(24000); assert.equal(r.card(), null);
  r.meeting.summary += '\n- [D2] 下周三复测'; await r.run(60000); assert.equal(r.card(), null, 'gap');
  r.quiet = true; await r.run(GAP_MS.normal); assert.equal(r.card(), null, 'fullscreen');
  r.quiet = false; await r.run(3000); assert.deepEqual(r.card().lines, [{ tag: '新决定', text: '下周三复测' }]);
  await r.run(24000); r.meeting.summary += '\n- [F9] 只多了一条事实'; await r.run(GAP_MS.normal + 60000); assert.equal(r.card(), null);
});

test('选「不说」就不说；「少说」不说待确认；模型只改编号和标点不算新', async () => {
  const items = parse('- [D1] 先用旧天线。\n- [Q1] 几号到'), told = new Set(['先用旧天线']);
  assert.deepEqual(freshItems(items, told, 'normal').map(x => x.kind), ['Q']); assert.deepEqual(freshItems(items, told, 'less'), []);
  const r = rig(); r.settings.meetTalk = 'off'; await r.join(); await r.startOk(); r.meeting.summary = '- [D1] 甲'; await r.run(20 * 60000); assert.equal(r.card(), null);
});

test('只有问句和「再试一次」能开始录', async () => {
  const r = rig(); r.flow.act('start'); await r.settle(); assert.equal(r.sent.length, 0);
  await r.join(); r.flow.act('decline'); r.flow.act('start'); await r.settle(); assert.equal(r.sent.length, 0);
});

test('监视和系统记录都读不到：沿用上次的结论，不因一次失败停录', async () => {
  const r = rig(); await r.join(); await r.startOk(); r.apps = null; r.reg = null; await r.run(5 * 60000);
  assert.deepEqual(r.sent.map(c => c.op), ['start']);
});
