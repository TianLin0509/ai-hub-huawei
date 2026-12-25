'use strict';
// 内源 #2913（CodeAgent 1.2616.02）：恢复会话时 Hub 没认出模型菜单，日志「模型命令尚未确认…未自动补发回车」，首条消息被退回。
// 画面是在已实录的 1.2615 样式上改了文案的样本（还没有 1.2616.02 的真实录屏），用来证明：官方改文案时消息照发、说清当前选中的模型；
// 菜单还开着时绝不发。跑的是真实 pickModel 与真实 runCodeAgentPick（从源码取出），只替换终端和会话登记。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module');
const ROOT = path.join(__dirname, '..');
const WANT = 'GLM-5.3-CodeAgent-Auto', USING = 'MiniMax-M3-Auto';
const KNOWN_INPUT = ['❯ ', `  Bypass (Cycle shift+tab) | ${USING}      @  ✲  ↵  ▷`];
const NEW_INPUT = ['上次的回答在这里', '┌────────┐', '» 说说你想做什么', '└────────┘', `当前 ${USING} · 用时 12 秒`];
const NEW_MENU = ['挑一个模型', '» GLM 系列', '  MiniMax 系列', 'Enter 确定，Esc 返回'];

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-2913-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// escWorks=false：Esc 关不掉菜单，画面一直停在菜单上。
function terminal({ input, escWorks = true, menuFrame = NEW_MENU, reply = null }) {
  const file = path.join(ROOT, 'core', 'codeagent-model-picker.js');
  const state = { clock: 1000, mode: 'input', ticks: 0 };
  const FakeDate = class extends Date { static now() { return state.clock; } };
  const screen = { dispose() {}, lines: async () => (state.mode === 'menu' ? menuFrame : typeof input === 'function' ? input(state) : input).map(l => l.replace('12 秒', `${12 + (state.ticks += 1)} 秒`)) };
  const context = vm.createContext({ module: { exports: {} }, process, Buffer, Date: FakeDate, screen, console,
    setTimeout: (fn, ms) => { state.clock += ms || 0; fn(); return 0; }, clearTimeout: () => {}, require: createRequire(file) });
  new vm.Script(fs.readFileSync(file, 'utf8') + '\nopenSessionScreen = async () => screen;', { filename: file }).runInContext(context);
  const write = (_sid, key) => { if (key === '\x1b' && escWorks) state.mode = 'input'; };
  // 真实发送入口认不出菜单时的回执原文（core/group-chat-watcher.js）。
  const sendToPty = async () => { state.models = (state.models || 0) + 1; if (reply) return reply(state); state.mode = 'menu'; return { ok: true, sendStatus: 'stuck', message: '模型命令尚未确认，请查看终端；未自动补发回车' }; };
  return { picker: context.module.exports, state, write, sendToPty };
}
async function launch(t, { input = NEW_INPUT, escWorks, menuFrame, before, reply, selection, policy = 'auto-switch-notify', known = { models: [WANT, USING], authoritative: true }, session: extra = {}, reason = 'launch', defaultModel = USING, automatic = false } = {}) {
  const dataDir = temp(t), tui = terminal({ input, escWorks, menuFrame, reply });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ model: defaultModel }));
  const session = { id: 's2913', kind: 'codeagent-resume', status: 'idle', fixedModel: WANT, codeagentModelPick: true, ...extra }, notices = [];
  const file = path.join(ROOT, 'main', 'ipc', 'session-handlers.js'), real = createRequire(file);
  const stubs = {
    '../../core/data-dir': { getHubDataDir: () => dataDir },
    '../../core/hub-config': { getConfig: () => ({ sessionModelUnavailablePolicy: policy }) },
    '../../core/group-chat-watcher': { sendToPty: tui.sendToPty },
    '../../core/codeagent-auto-pick': { record: () => null },
    '../../core/codeagent-default-model-guard': { sessionConfigDir: () => dataDir, accountOf: () => ({ alias: '个人' }), noteHubWrite() {}, recordChange() {}, permittedModels: () => known },
  };
  const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('  async function runCodeAgentPick('), end = source.indexOf('\n  }\n', start) + 4;
  const manager = { getSession: () => session, updateSessionMeta: (_id, patch) => Object.assign(session, patch), writeToSession: tui.write, getGroupChatReady: () => tui.ready === true, setGroupChatReady: (_id, v) => { tui.ready = v; } };
  const watch = require('../core/codeagent-pick-unrecognized').createFallbackNoticeWatch({ getSession: () => session, dismiss: (sessionId, dismissKey) => notices.push({ sessionId, dismissKey }) });
  const context = vm.createContext({ pickFallbackNotices: watch, console, process, Date, setTimeout, clearTimeout, sessionManager: manager, codeagentPicker: tui.picker,
    codeagentModels: real('../../core/codeagent-models'), sendToRenderer: (name, value) => { if (name === 'session-notice') notices.push(value); },
    isAutomaticCodeAgent: () => automatic, recordCodeAgentUsage() {}, require: name => stubs[name] || real(name) });
  vm.runInContext(source.slice(start, end), context);
  const started = tui.state.clock;
  const pick = () => tui.picker.schedulePick('s2913', async () => { before?.(tui, session); return context.runCodeAgentPick('s2913', WANT, reason, selection); });
  const result = await pick();
  tui.waitedMs = tui.state.clock - started;
  return { result, session, notices, tui, watch, pick };
}

test('#2913 菜单和输入框文案都变了：Esc 后画面回到原样，首条消息放行，提示写明选的和当前选中的', async t => {
  const { result, session, notices, tui } = await launch(t);
  assert.equal(tui.state.mode, 'input');
  assert.equal(result.ok, true, result.message);
  assert.equal(session.codeagentPickFallback, true, '发送前不再核对模型、不再开菜单');
  assert.notEqual(session.modelConfirmationRequired, true);
  assert.equal(session.fixedModel, WANT, '用户选的模型不改');
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, new RegExp(`你选的是 ${WANT}`));
  assert.match(notices[0].message, new RegExp(`可能是账号默认的 ${USING}（推断，没能从终端画面核实）`));
  assert.equal(notices[0].action, 'open-backstage');
});
test('#2913 只有菜单文案变了、底栏还认得：提示用终端底栏读到的当前选中项，不说成实际作答的模型', async t => {
  const { result, notices } = await launch(t, { input: KNOWN_INPUT });
  assert.equal(result.ok, true, result.message);
  assert.match(notices[0].message, new RegExp(`当前选中的是 ${USING}：`));
  assert.doesNotMatch(notices[0].message, /实际用的/);
});
test('不认识的菜单关不掉：不放行，正文不会打进菜单', async t => {
  const { result, session, tui } = await launch(t, { escWorks: false });
  assert.equal(tui.state.mode, 'menu');
  assert.equal(result.ok, false);
  assert.notEqual(session.codeagentPickFallback, true);
});
test('该停下来问的仍然停：用户设了「停下询问」、模型已不在账号清单、会话中途切换', async t => {
  assert.equal((await launch(t, { policy: 'stop-and-ask' })).result.ok, false);
  assert.equal((await launch(t, { known: { models: [USING], authoritative: true } })).result.ok, false);
  assert.equal((await launch(t, { reason: 'switch' })).result.ok, false);
});
test('底部画面比较：用时和转圈变化不算变，菜单内容算变，空白屏不算恢复', () => {
  const { sameScreenBottom } = require('../core/codeagent-pick-unrecognized');
  assert.equal(sameScreenBottom(['> 输入', '⠋ 用时 3 秒'], ['> 输入', '⠙ 用时 15 秒']), true);
  assert.equal(sameScreenBottom(NEW_INPUT, NEW_MENU), false);
  assert.equal(sameScreenBottom(['> '], ['> /model']), false);
  assert.equal(sameScreenBottom(['', ''], ['', '']), false);
});

test('反馈带 CodeAgent 版本号：新旧两种安装目录都读得到，没实测过的版本有标注，不起进程', t => {
  const { installedCodeAgentVersion } = require('../core/codeagent-version-probe');
  const { versionLabel } = require('../core/codeagent-version-check');
  const { slimFeedback } = require('../core/hub-feedback-slim');
  const { buildPublicIssue } = require('../core/hub-feedback-issue');
  const dir = temp(t), bat = path.join(dir, 'codeagentcli.bat');
  fs.mkdirSync(path.join(dir, 'bin')); fs.writeFileSync(bat, '@echo off');
  assert.equal(installedCodeAgentVersion({ command: bat }), '');
  fs.writeFileSync(path.join(dir, 'bin', 'state.json'), JSON.stringify({ version: '1.2615.02.05' }));
  assert.equal(installedCodeAgentVersion({ command: 'codeagentcli', env: { PATH: dir } }), '1.2615.02.05');
  fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));
  assert.equal(installedCodeAgentVersion({ command: path.join(dir, 'versions', '1.2616.02', 'bin', 'codeagentcli.exe') }), '1.2616.02');
  assert.equal(versionLabel('1.2616.01'), '1.2616.01');
  const info = { productName: 'AI HUB', version: '5.6.399', codeagentVersion: versionLabel('1.2616.02') };
  assert.ok(slimFeedback({ info, description: '公司模型用不了' }).text.includes('- CodeAgent：1.2616.02（Hub 未实测过这一版）'));
  const issue = buildPublicIssue({ info, title: '公司模型用不了', description: '公司模型用不了', ctx: {} });
  assert.ok(issue.body.includes('CodeAgent：1.2616.02（Hub 未实测过这一版）'), issue.body);
  assert.equal(issue.fingerprint, buildPublicIssue({ info: { ...info, codeagentVersion: '' }, title: '公司模型用不了', description: '公司模型用不了', ctx: {} }).fingerprint);
});

test('菜单画在输入框上方、底部几行一点没变，Esc 又关不掉：仍判为菜单开着，不放行', async t => {
  const menuFrame = ['上次的回答在这里', '挑一个模型', '» GLM 系列', '  MiniMax 系列', ...NEW_INPUT.slice(1)];
  const { sameScreenBottom, menuGone } = require('../core/codeagent-pick-unrecognized');
  assert.equal(sameScreenBottom(NEW_INPUT.slice(1), menuFrame, 4), true, '只看底部会误判');
  assert.equal(menuGone(NEW_INPUT, menuFrame, menuFrame), false);
  const stuck = await launch(t, { menuFrame: ['更早的一行', ...menuFrame], input: ['更早的一行', ...NEW_INPUT], escWorks: false });
  assert.equal(stuck.result.ok, false);
  assert.equal((await launch(t, { menuFrame })).result.ok, true, 'Esc 关掉后照常放行');
});
test('「现在就发」：等输入框时点了，不敲 /model、不再等，立刻用当前模型放行；没点时确认菜单关掉后也不干等后面几轮', async t => {
  const skipped = await launch(t, { before: tui => assert.equal(tui.picker.requestSendNow('s2913'), true) });
  assert.equal(skipped.result.ok, true, skipped.result.message);
  assert.equal(skipped.tui.state.mode, 'input');
  assert.ok(skipped.tui.waitedMs < 4000, `等了 ${skipped.tui.waitedMs} ms`);
  assert.equal(skipped.tui.picker.requestSendNow('s2913'), false, '选完之后再点无效，不会影响下一次');
  const normal = await launch(t);
  assert.ok(normal.tui.waitedMs < 60000, `等了 ${normal.tui.waitedMs} ms`);
});
test('进度条按钮：满 2 秒才出现；没有消息在等时只给「打开后台」；重画不换按钮', () => {
  const { wantedActions, syncLaunchPhaseActions } = require('../renderer/launch-phase-actions');
  const phase = { label: '等 CodeAgent 就绪', picking: true, since: 1000 };
  const sendable = { ...phase, canSendNow: true };
  assert.deepEqual(wantedActions(sendable, { now: 2900 }), []);
  assert.deepEqual(wantedActions(sendable, { now: 3000 }), ['send-now', 'open-backstage']);
  assert.deepEqual(wantedActions(phase, { now: 3000 }), ['open-backstage']);
  assert.deepEqual(wantedActions({ ...sendable, picking: false }, { now: 9000 }), []);
  const el = () => ({ dataset: {}, children: [], listeners: {}, addEventListener(n, f) { this.listeners[n] = f; }, appendChild(c) { this.children.push(c); }, querySelector() { return this.children[0] || null; }, set textContent(v) { this.text = v; this.children = []; }, get textContent() { return this.text; } });
  const doc = { createElement: el }, bar = el();
  syncLaunchPhaseActions(doc, bar, ['send-now', 'open-backstage'], {});
  const first = bar.children[0].children[0];
  syncLaunchPhaseActions(doc, bar, ['send-now', 'open-backstage'], {});
  assert.equal(bar.children[0].children[0], first);
  assert.equal(first.textContent, '现在就发');
});

test('重新选好模型、codeagentPickFallback 清空后，常驻提示收起；没清空或已收起时不重复发', async t => {
  const { session, notices, watch } = await launch(t);
  watch.sessionUpdated('s2913');
  assert.equal(notices.length, 1, '标记还在，提示不收');
  session.codeagentPickFallback = undefined;
  watch.sessionUpdated('s2913'); watch.sessionUpdated('s2913');
  assert.equal(notices.length, 2);
  assert.equal(notices[1].dismissKey, notices[0].noticeKey, '收的正是那一条');
});

// ---- 以下按 12-24 首轮审查意见补 ----
test('/model 根本没发出去（CLI 没就绪、有选择框、输入残留）：画面没变也不算「菜单已关」，不放行', async t => {
  const { result, session } = await launch(t, { reply: () => ({ ok: false, notSent: true, sendStatus: 'rejected', message: '会话还没就绪' }) });
  assert.equal(result.ok, false);
  assert.notEqual(result.screenRestored, true);
  assert.notEqual(session.codeagentPickFallback, true);
});
test('敲了 /model 画面一点没变：证明不了终端收到了输入，不放行', async t => {
  const { result } = await launch(t, { reply: () => ({ ok: true, sendStatus: 'stuck', message: '模型命令尚未确认' }) });
  assert.equal(result.ok, false);
});
test('菜单画得慢、Esc 后换成子菜单、菜单编号或版本号和旧正文只差数字：都不算关掉', () => {
  const { menuGone } = require('../core/codeagent-pick-unrecognized');
  const before = ['1. GLM-5.2 已完成', ...NEW_INPUT.slice(1)], loading = ['读取中', ...before];
  assert.equal(menuGone(before, loading, before), true);
  assert.equal(menuGone(before, loading, ['挑一个模型', ...before]), false, '后来才画出来的菜单');
  assert.equal(menuGone(before, loading, ['1. GLM-5.3 已完成', ...before]), false, '只差版本号');
  assert.equal(menuGone(before, loading, [before[0], ...before]), false, '重复行按次数算');
  assert.equal(menuGone(before, loading, ['» /model', ...before]), true, '命令回显不算');
  const residue = [...before.slice(0, 2), '» /model', ...before.slice(3)];
  assert.equal(menuGone(residue, loading, residue), false, '输入框里本来就停着 /model');
});
test('信任、权限框开着时点「现在就发」：不抢着放行，也不敲 /model', async t => {
  const { blockingDialog } = require('../core/codeagent-pick-unrecognized');
  for (const box of [['Accessing workspace: D:/x', '1. Yes, I trust this folder', '2. No, exit'], ['Bash: rm x', 'Do you want to proceed? [y/N]'], ['Quick safety check'], ['是否允许执行']]) {
    assert.equal(blockingDialog(box), true, box[0]);
  }
  assert.equal(blockingDialog(NEW_INPUT), false);
  assert.equal(blockingDialog(KNOWN_INPUT), false);
  const { result, tui } = await launch(t, { input: ['Bash: rm x', 'Do you want to proceed? [y/N]'], before: tui => tui.picker.requestSendNow('s2913') });
  assert.equal(result.ok, false);
  assert.ok(tui.waitedMs >= 45000, '一直等用户处理那个框');
});
test('菜单认出来了但选不上（没有这个模型、分不清、回显选错）：不当成「没认出菜单」放行', () => {
  const { menuNotRecognized } = require('../core/codeagent-pick-unrecognized');
  for (const pickFailure of ['mismatch', 'unconfirmed', 'absent']) assert.equal(menuNotRecognized({ ok: false, pickFailure, inputReady: true, screenRestored: true, inputUsable: true }), false);
  assert.equal(menuNotRecognized({ ok: false, pickFailure: 'mismatch', menuUnrecognized: true, inputReady: true }), true);
});
test('将要用的默认模型也已不在账号清单、又读不到底栏：停下来问', async t => {
  assert.equal((await launch(t, { known: { models: [WANT], authoritative: true } })).result.ok, false);
});
test('选了线路时提示写明线路；点「现在就发」的提示不怪菜单没认出', async t => {
  const line = await launch(t, { selection: { provider: 'volc', providerLabel: '火山' } });
  assert.match(line.notices[0].message, new RegExp(`你选的是 ${WANT}（火山）`));
  const skipped = await launch(t, { before: tui => tui.picker.requestSendNow('s2913') });
  assert.match(skipped.notices[0].message, /你点了「现在就发」/);
  assert.equal(skipped.tui.state.models, undefined, '没敲 /model');
});
test('放行后终端记为已就绪，首条不再重复等 60 秒；没放行的恢复原状', async t => {
  assert.equal((await launch(t)).tui.ready, true);
  assert.equal((await launch(t, { escWorks: false })).tui.ready, false);
});
test('会话重拉又排了一次选模型时，「现在就发」只作用于正在跑的那次；有消息在等时才报告', async () => {
  const picker = require('../core/codeagent-model-picker');
  const seen = [], events = []; let release;
  picker.setPickWaitingListener(sid => events.push([sid, picker.hasPickWaiters(sid)]));
  const first = picker.schedulePick('twice', () => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const second = picker.schedulePick('twice', async () => { seen.push('second'); return { ok: true }; });
  const waiting = picker.waitForPick('twice');
  assert.deepEqual(events, [['twice', true]]);
  assert.equal(picker.requestSendNow('twice'), true);
  release({ ok: true });
  await first; await second; await waiting;
  assert.deepEqual(seen, ['second']);
  assert.deepEqual(events.at(-1), ['twice', false]);
  assert.equal(picker.requestSendNow('twice'), false);
  picker.setPickWaitingListener(null);
});

// ---- 以下按 12-24 两家第二轮审查意见补 ----
test('CLI 还没起来（只有 PowerShell 回显）就点「现在就发」：不放行、不标成已就绪，等满也不当成画好了', async t => {
  const { cliScreenDrawn } = require('../core/codeagent-pick-unrecognized');
  const echo = ['Windows PowerShell', '版权所有 (C) Microsoft Corporation。', 'PS D:\\work> codeagentcli --resume abc'];
  assert.equal(cliScreenDrawn(echo), false);
  assert.equal(cliScreenDrawn([...NEW_INPUT, ...echo]), false, '重拉时上面留着旧界面');
  assert.equal(cliScreenDrawn([...echo, ...NEW_INPUT]), true);
  const { result, tui } = await launch(t, { input: echo, before: tui => tui.picker.requestSendNow('s2913'), reply: () => ({ ok: false, notSent: true, sendStatus: 'rejected', message: '会话还没就绪' }) });
  assert.equal(result.ok, false);
  assert.equal(tui.ready, false);
  for (const extra of [{ defaultModel: 'GLM-5.2-WX-Auto', known: { models: [WANT, 'GLM-5.2-WX-Auto'], authoritative: true } }, { session: { fixedModel: '' } }]) {
    const slow = await launch(t, { input: echo, reply: () => ({ ok: false, notSent: true, sendStatus: 'rejected', message: '会话还没就绪' }), ...extra });
    assert.equal(slow.result.ok, false, '默认模型同家族、没固定模型也不放行');
    assert.notEqual(slow.session.modelConfirmationRequired, true, '不误报原模型不可用');
  }
  assert.ok(tui.waitedMs >= 45000, `只等了 ${tui.waitedMs} ms`);
});
test('只凭画面判为就绪的首条，只认 CLI 回报的开工；确认过回显的不用', async t => {
  const skipped = await launch(t, { before: tui => tui.picker.requestSendNow('s2913') });
  assert.equal(skipped.tui.picker.takeReadyByLook('s2913'), true);
  assert.equal(skipped.tui.picker.takeReadyByLook('s2913'), false, '只管一条');
  assert.equal((await launch(t)).tui.picker.takeReadyByLook('s2913'), false);
});
test('用户照提示手动点掉信任框：等输入框出来后首条照发，不因按过键就退回', async t => {
  let pressed = false, tui;
  const input = state => {
    if (state.clock > 5000 && !pressed) { pressed = true; tui.picker.noteUserInput('s2913', '\r'); }
    return state.clock > 7000 ? KNOWN_INPUT : ['Accessing workspace: D:/x', '1. Yes, I trust this folder', '2. No, exit'];
  };
  // 默认模型是别的家族、选了线路：按键只是答信任框，Hub 照常去选模型，首条不退回。
  for (const extra of [{}, { defaultModel: WANT }, { selection: { provider: 'volc', providerLabel: '火山' } }]) {
    pressed = false;
    const { result } = await launch(t, { input, before: value => { tui = value; }, ...extra });
    assert.equal(pressed, true);
    assert.equal(result.ok, true, result.message);
    assert.equal(tui.state.models, 1, '照常敲 /model');
  }
});
test('用户在输入框里自己打字（不是答框）：仍算接手，不替他敲 /model', async t => {
  let pressed = false, tui;
  const input = state => { if (state.clock > 5000 && !pressed) { pressed = true; tui.picker.noteUserInput('s2913', 'h'); } return state.clock > 7000 ? KNOWN_INPUT : ['', '']; };
  await launch(t, { input, before: value => { tui = value; } });
  assert.equal(tui.state.models, undefined);
});
test('陌生菜单画在认得出的输入框上方、关不掉：不放行；关得掉就照发', async t => {
  const menuFrame = [...NEW_MENU, ...KNOWN_INPUT];
  for (const extra of [{}, { defaultModel: WANT }, { selection: { provider: 'volc', providerLabel: '火山' } }]) {
    const open = await launch(t, { input: KNOWN_INPUT, menuFrame, escWorks: false, ...extra });
    assert.equal(open.result.ok, false, JSON.stringify(extra));
    assert.notEqual(open.session.codeagentPickFallback, true);
    assert.equal(open.result.inputReady, false, '不能报输入框已恢复，否则会劝用户再发一次');
    const closed = await launch(t, { input: KNOWN_INPUT, menuFrame, ...extra });
    assert.equal(closed.result.ok, true, closed.result.message);
    assert.equal(closed.tui.state.mode, 'input');
  }
});
test('认得出输入框、/model 没有任何反应：没有菜单，照旧放行', async t => {
  const { result } = await launch(t, { input: KNOWN_INPUT, reply: () => ({ ok: true, sendStatus: 'stuck', message: '模型命令尚未确认' }) });
  assert.equal(result.ok, true, result.message);
});
test('输入框认不出时只有第一个会话等满 45 秒，后面的不再各等一遍', async t => {
  const { tui, session, pick } = await launch(t);
  assert.ok(tui.waitedMs >= 45000);
  Object.assign(session, { codeagentPickFallback: undefined, codeagentModelPick: true });
  const from = tui.state.clock;
  assert.equal((await pick()).ok, true);
  assert.ok(tui.state.clock - from < 25000, `第二次等了 ${tui.state.clock - from} ms`);
});
test('关菜单后的回执行不算菜单；底栏读到的就是默认模型、又已不在清单时停下来问', () => {
  const { menuGone, mayUseCurrentModel } = require('../core/codeagent-pick-unrecognized');
  assert.equal(menuGone(NEW_INPUT, NEW_MENU, ['⎿ Kept model as X', ...NEW_INPUT]), true);
  const base = { startup: true, fixedModel: WANT, currentModel: USING, known: { authoritative: true, models: [WANT] } };
  const result = { ok: false, menuUnrecognized: true, inputReady: true };
  assert.equal(mayUseCurrentModel({ ...base, result: { ...result, cliModel: USING } }), false);
  assert.equal(mayUseCurrentModel({ ...base, result: { ...result, cliModel: '显示名写法不同' } }), true);
});
test('选模型期间，发送前两处输入检查都不去按 Esc', () => {
  const source = fs.readFileSync(path.join(ROOT, 'main/ipc/prompt-submit-handlers.js'), 'utf8').replace(/\r\n/g, '\n');
  const checks = source.split("codeAgentInputAction(").slice(0, -1).filter((_, i, all) => source.split("codeAgentInputAction(")[i + 1].includes("'check'") && source.split("codeAgentInputAction(")[i + 1].indexOf("'check'") < 40);
  assert.equal(checks.length, 2);
  for (const before of checks) assert.match(before.slice(-260), /isPicking\(/);
});

test('1.2615 真实录屏：公告滚动、/model 历史行、统计栏和 MCP 计数变化都不算菜单；录屏里的菜单算', () => {
  const { extraRows, menuAboveInput } = require('../core/codeagent-pick-unrecognized');
  const real = fs.readFileSync(path.join(__dirname, 'fixtures/codeagent-model-picker-search-cleared.txt'), 'utf8').split(/\r?\n/);
  const at = real.findIndex(line => /Select model/.test(line)), input = [' ❯ ', '  Bypass (Cycle shift+tab) | GLM-5.2      @  ✲  ↵  ▷'];
  const banner = text => ` ★ 公告 ｜ 📢📢 ${text}  Close(Alt+X)`;
  const before = [banner('预告同步：CodeAgent 桌面版'), real[0].replace('2 mcp', '0 mcp'), real[1], ...input];
  const after = [banner('桌面版正在最后打磨中'), ...real.slice(0, at), ...input];
  assert.equal(extraRows(before, after), 0);
  assert.equal(menuAboveInput(before, [banner('打磨中'), ...real, ...input]), true);
});
test('1.2615 公告在滚、/model 留了历史行、菜单没等到：输入框认得出就照旧发出', async t => {
  const real = fs.readFileSync(path.join(__dirname, 'fixtures/codeagent-model-picker-search-cleared.txt'), 'utf8').split(/\r?\n/);
  const at = real.findIndex(line => /Select model/.test(line));
  const input = state => [` ★ 公告 ｜ 📢📢 第 ${state.ticks} 帧  Close(Alt+X)`, ...(state.models ? real.slice(0, at) : real.slice(0, 2)), ...KNOWN_INPUT];
  for (const extra of [{ defaultModel: WANT }, {}]) {
    const { result } = await launch(t, { input, reply: state => { state.mode = 'input'; return { ok: true, sendStatus: 'stuck', message: '模型命令尚未确认' }; }, ...extra });
    assert.equal(result.ok, true, result.message);
  }
});
test('没认出的菜单还开着时用户点重发：仍不发；用户在终端里处理过、或菜单已不在，就照发', async t => {
  const menuFrame = [...NEW_MENU, ...KNOWN_INPUT];
  const open = await launch(t, { input: KNOWN_INPUT, menuFrame, escWorks: false });
  const { picker, state } = open.tui, manager = { getSession: () => open.session, getSessionBufferSnapshot: () => '', emit() {} };
  await assert.rejects(picker.waitForPick('s2913').then(() => picker.beforePrompt(manager, 's2913')), error => error.notSent === true);
  state.mode = 'input';
  await picker.beforePrompt(manager, 's2913');
});

// ---- 以下按 12-24 第四轮核对补 ----
test('1.2615 录屏：新会话从欢迎页切到对话页，多出的顶栏、侧栏、快捷键和更新提示不算菜单，首条照发', async t => {
  const { menuAboveInput } = require('../core/codeagent-pick-unrecognized');
  const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/codeagent-commands-opentui.json'), 'utf8'));
  const rows = value => Array.isArray(value) ? value : String(value).split('\n');
  const talk = rows(real.firstUnrecognized), welcome = rows(real.welcomeFinal).slice(6).map(line => line.replace(/> \/ /, '>   '));
  assert.equal(menuAboveInput(welcome, talk), false);
  assert.equal(menuAboveInput(welcome, [...NEW_MENU, ...talk]), true);
  const input = state => [...(state.models ? talk : welcome), ...KNOWN_INPUT];
  const { result } = await launch(t, { input, reply: state => { state.mode = 'input'; return { ok: true, sendStatus: 'stuck', message: '模型命令尚未确认' }; } });
  assert.equal(result.ok, true, result.message);
});
test('CLI 没起来的几种画面：只有横幅、启动命令折成很多行，都不当成能打字', () => {
  const { shellEchoOnly } = require('../core/codeagent-pick-unrecognized');
  const { inputUsableAfterPick } = require('../core/codeagent-model-picker');
  const banner = ['Windows PowerShell', '版权所有 (C) Microsoft Corporation。', '尝试新的跨平台 PowerShell https://aka.ms/pscore6'];
  const long = ['PS D:\\work> & C:\\CodeAgent\\bin\\codeagentcli.exe', ...Array.from({ length: 6 }, (_, i) => `--add-dir D:\\lib${i} --settings D:\\s${i}.json`)];
  for (const lines of [banner, long, [...banner, ...long]]) { assert.equal(shellEchoOnly(lines), true); assert.equal(inputUsableAfterPick(lines), false); }
  assert.equal(shellEchoOnly(NEW_INPUT), false);
});
test('过了 45 秒才点掉信任框：照常选模型、首条照发；一直不点就不放行、不敲 /model', async t => {
  const box = ['Accessing workspace: D:/x', '1. Yes, I trust this folder', '2. No, exit'];
  let pressed = false, tui;
  const input = state => { if (state.clock > 56000 && !pressed) { pressed = true; tui.picker.noteUserInput('s2913', '\r'); } return state.clock > 58000 ? KNOWN_INPUT : box; };
  const late = await launch(t, { input, before: value => { tui = value; } });
  assert.equal(late.result.ok, true, late.result.message);
  assert.equal(late.tui.state.models, 1);
  for (const extra of [{}, { defaultModel: WANT }]) {
    const never = await launch(t, { input: box, ...extra });
    assert.equal(never.result.ok, false);
    assert.equal(never.tui.state.models, undefined);
    assert.notEqual(never.session.modelConfirmationRequired, true);
    assert.ok(never.tui.waitedMs < 110000);
  }
});
test('上次回答里有「是否继续」、下面是输入框：不当成确认框，新界面照样能放行', async t => {
  const { result } = await launch(t, { input: ['改好了，是否继续？Do you want to go on?', ...NEW_INPUT] });
  assert.equal(result.ok, true, result.message);
});
test('重发时没认出的菜单还开着：在核对模型之前就停下，不会再敲 /model；输入框认不出、菜单只有一两行也停', async t => {
  const source = fs.readFileSync(path.join(ROOT, 'core/group-chat-watcher.js'), 'utf8');
  assert.ok(source.indexOf('picker.assertMenuClosed(') > 0 && source.indexOf('picker.assertMenuClosed(') < source.indexOf('awaitCodeAgentSubmission(ensureModelBeforeSubmission('));
  for (const [input, menuFrame] of [[KNOWN_INPUT, [...NEW_MENU, ...KNOWN_INPUT]], [NEW_INPUT, ['挑一个模型', '» GLM-5.3  MiniMax-M3']]]) {
    const { tui, session } = await launch(t, { input, menuFrame, escWorks: false });
    const manager = { getSession: () => session, getSessionBufferSnapshot: () => '', emit() {} };
    assert.equal(tui.picker.hasSuspectMenu('s2913'), true);
    await assert.rejects(tui.picker.assertMenuClosed(manager, 's2913'), error => error.notSent === true);
    await assert.rejects(tui.picker.beforePrompt(manager, 's2913'), error => error.notSent === true);
    tui.state.mode = 'input';
    await tui.picker.assertMenuClosed(manager, 's2913');
  }
});

test('自动会话（助理、分身）：看得到菜单选项还开着就不发；画面认不出、没有菜单证据的照旧发', async t => {
  const open = await launch(t, { automatic: true, input: KNOWN_INPUT, menuFrame: [...NEW_MENU, ...KNOWN_INPUT], escWorks: false });
  assert.equal(open.result.ok, false);
  assert.equal(open.result.inputReady, false);
  const odd = await launch(t, { automatic: true, input: state => state.models ? ['新版多出的一行说明', ...KNOWN_INPUT] : KNOWN_INPUT, reply: () => ({ ok: true, sendStatus: 'stuck', message: '模型命令尚未确认' }) });
  assert.equal(odd.result.ok, true, odd.result.message);
});
test('没认出的菜单还开着时，用户在界面上重新选模型：不再敲 /model，下一条也不会打进菜单；关掉后照常', async t => {
  const { tui, session, pick, result } = await launch(t, { input: KNOWN_INPUT, menuFrame: [...NEW_MENU, ...KNOWN_INPUT], escWorks: false });
  assert.equal(result.ok, false);
  const typed = tui.state.models, again = await pick();
  assert.equal(again.ok, false);
  assert.equal(tui.state.models, typed, '没有再敲 /model');
  assert.equal(tui.picker.hasSuspectMenu('s2913'), true, '记录没被抹掉');
  tui.state.mode = 'input';
  await pick();
  assert.equal(tui.state.models, typed + 1, '菜单关掉后照常选');
});

// 恢复旧会话时 CLI 报上来新对话号，或用户自己在终端里操作。输入框晚 5 秒画出来。
async function resumed(t, { change, prev, ...options }) {
  let tui, session, once = false;
  return launch(t, { ...options, session: { ccSessionId: 'old-id', ...(prev ? { codeagentActualModel: prev } : {}), ...options.session },
    before: (a, b) => { tui = a; session = b; },
    input: state => { if (state.clock > 1500 && !once) { once = true; change({ tui, session }); } return state.clock >= 6000 ? options.frame || KNOWN_INPUT : []; } });
}
const newId = ({ session }) => { session.ccSessionId = 'new-id'; };
const typing = ({ tui }) => tui.picker.noteUserInput('s2913', 'h');
const PREV = [undefined, WANT, 'maas-glm-5-3-260814'];
test('恢复时只换了对话号：和没换号一模一样——照常敲 /model，放行、提示、会话记录都相同', async t => {
  for (const options of [{}, { session: { codeagentModelProvider: 'p1' } }, { policy: 'stop-and-ask' }, { frame: NEW_INPUT }, { escWorks: false }]) for (const prev of PREV) {
    const view = r => ({ ok: r.result.ok, took: !!r.result.tookOver, models: r.tui.state.models, fixed: r.session.fixedModel, fallback: r.session.codeagentPickFallback, ask: r.session.modelConfirmationRequired, notices: r.notices.map(n => n.message) });
    const changed = view(await resumed(t, { ...options, change: newId, prev }));
    assert.deepEqual(changed, view(await resumed(t, { ...options, change() {}, prev })), JSON.stringify(options));
    assert.deepEqual([changed.models, changed.took, changed.fixed], [1, false, WANT]);
  }
});
