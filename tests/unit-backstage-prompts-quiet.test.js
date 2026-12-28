'use strict';
// 2026-12-29（用户反馈「交接不成功」提示烦人又看不懂）：会话还能用就不弹窗、不报错；
// 真要去后台才能继续时，只说「需要到后台继续」并给一个能点的「打开后台」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { ChannelController } = require('../core/channel/handoff-controller');
const { createChannelUi } = require('../renderer/channel-ui');
const { createChannelStateStore, deriveChannelStatus, channelStatusAction, sidebarChannelNote, backstageClickAction } = require('../renderer/channel-status');
const S = { id: 's', kind: 'claude', channelPrimary: 'structured' };

function controller({ backFails = false, precheck = null, dead = false, onPty = false } = {}) {
  let alive = !onPty, starts = 0;
  const adapter = { nativeId: () => 'n-1', prelude: () => null,
    stopStructured: async () => { alive = false; }, stopPty: async () => {},
    startPty: async () => { if (onPty) return; throw new Error('终端 8 秒内没有就绪'); }, ...(precheck ? { precheck } : {}),
    startStructured: async () => { starts++; if (backFails || onPty) throw new Error('进程退出'); alive = true; },
    ready: async () => {}, transcriptTail: async () => ({ userEntries: [], complete: true }) };
  const host = { context: () => ({ info: {}, killTree: async () => true }), deliver: async () => ({ ok: true }),
    channelPids: () => ({ killablePids: [], sharedHostPid: null, attachedPid: null }), isChannelDead: () => dead || !alive };
  const c = new ChannelController({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-')), host, registry: { adapterFor: () => adapter },
    logger: { warn() {} }, processTree: { snapshot: async () => [], killFromSnapshot: async () => [] } });
  c.register('s', { kind: 'claude', channel: onPty ? 'pty' : 'structured', key: 'k' });
  return c;
}
async function open(c, to = 'pty-now') {
  const toasts = [];
  const ui = createChannelUi({ document: null, ipcRenderer: { on() {}, invoke: (_ch, p) => c.takeover(p.sessionId, p.to, { immediate: true }) },
    getSession: () => S, showToast: m => toasts.push(m) });
  const result = await ui.takeover('s', to);
  const store = createChannelStateStore(); store.apply(c.getState('s'));
  return { toasts, result, state: store.get('s') };
}
test('终端没打开、已退回卡片：不弹窗，侧栏不报错，状态行一句人话，原因在悬停里', async () => {
  const { toasts, result, state } = await open(controller());
  assert.equal(result.ok, false);
  assert.equal(state.phase, 'active'); assert.equal(state.channel, 'structured');
  assert.deepEqual(toasts, []);
  assert.equal(sidebarChannelNote(S, state), null);
  const status = deriveChannelStatus(S, state);
  assert.doesNotMatch(status.text, /交接|通道|8 秒/);
  assert.match(status.title, /终端 8 秒内没有就绪/);
});
test('两边都没接上：不弹窗，状态行和「后台」按钮都直接打开后台', async () => {
  const { toasts, state } = await open(controller({ backFails: true }));
  assert.equal(state.phase, 'failed');
  assert.deepEqual(toasts, []);
  const status = deriveChannelStatus(S, state);
  assert.equal(status.text, '需要到后台继续');
  assert.deepEqual(channelStatusAction(status), { kind: 'channel-takeover-now', label: '打开后台', to: 'force' });
  assert.equal(backstageClickAction(status).to, 'force');
  assert.equal(sidebarChannelNote(S, state).label, '去后台继续');
  assert.match(status.title, /进程退出/);
});
test('不先处理就打不开的（要登录、权限档不行）：原因原样告诉用户，不藏', async () => {
  const why = '只读档进不了终端，请换一档权限';
  const { toasts, state } = await open(controller({ precheck: () => { throw new Error(why); } }));
  assert.equal(state.phase, 'active');
  assert.equal(toasts.length, 1); assert.match(toasts[0], new RegExp(why));
  assert.match(deriveChannelStatus(S, state).text, /只读档进不了终端/);
});
test('主动收起终端没成功：不弹窗，但状态行要有一句', async () => {
  const { toasts, state } = await open(controller({ onPty: true }), 'structured-now');
  assert.equal(state.channel, 'pty'); assert.deepEqual(toasts, []);
  assert.match(deriveChannelStatus(S, state).text, /这次没能回到卡片，仍在真实终端/);
});
