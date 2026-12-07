'use strict';
// 三字段正确、内部 info 不改；交回结构化后恢复；followChannelMeta 只对结构化家族（Claude / CodeAgent / DSH）造后端；
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chmeta-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
// 本测试只在 Claude 开关打开的前提下检查重启计划（开关关时另有 switch-off 用例覆盖）。
fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ runtime: { structuredPrimaryByKind: { claude: true } } }));

const hubConfig = require('../core/hub-config');
hubConfig.clearConfigCache();
const { SessionManager } = require('../core/session-manager');
const { createChannelHost, followChannelMeta } = require('../core/session-channel-host');
const sessionStore = require('../core/session-store');

function structuredInfo(id, kind, backend) {
  return { id, kind, title: 't', cwd: TEMP, status: 'idle', channel: 'structured', channelPrimary: 'structured',
    runtimeBackend: backend, agentRuntime: null, ccSessionId: '11111111-2222-4333-8444-555555555555',
    nativeRuntime: { connection: 'connected', state: 'idle' } };
}

test('Claude：交接到终端后 _toPublic 是终端会话；交回结构化恢复后端；每次都广播', () => {
  const sm = new SessionManager();
  const info = structuredInfo('m1', 'claude', 'claude-stream-json');
  sm.sessions.set('m1', { info, pty: null });
  const updates = [];
  sm.on('session-updated', pub => updates.push(pub));
  const host = createChannelHost(sm);

  host.setChannel('m1', { channel: 'pty', channelPrimary: 'structured', manual: true });
  let pub = sm._toPublic(info);
  assert.deepEqual([pub.agentRuntime, pub.runtimeBackend, pub.channel], ['pty', null, 'pty']);
  // 对外呈现由 channelMetaView 给出：不再有已连接的结构化运行态。
  assert.ok(!pub.nativeRuntime || pub.nativeRuntime.connection === 'disconnected', JSON.stringify(pub.nativeRuntime));
  assert.equal(info.runtimeBackend, 'claude-stream-json', '内部 info 不改（交接重开、换号读原始信息）');
  assert.equal(info.nativeRuntime.connection, 'connected', '内部运行态不改');
  assert.equal(updates.at(-1).agentRuntime, 'pty');
  assert.equal(updates.at(-1).runtimeBackend, null);

  host.setChannel('m1', { channel: 'structured', channelPrimary: 'structured' });
  pub = sm._toPublic(info);
  assert.equal(pub.runtimeBackend, 'claude-stream-json');
  assert.notEqual(pub.agentRuntime, 'pty');
  assert.equal(pub.channel, 'structured');
  assert.equal(updates.at(-1).runtimeBackend, 'claude-stream-json');
});

test('followChannelMeta：挂接终端（pty-attached）同样按终端；CodeAgent 交回恢复 acp，Claude 交回恢复 claude-stream-json', () => {
  const ca = structuredInfo('c', 'codeagent', 'acp');
  assert.equal(followChannelMeta(ca, 'pty-attached'), true);
  assert.deepEqual([ca.agentRuntime, ca.runtimeBackend], ['pty', null]);
  assert.equal(ca.nativeRuntime.connection, 'disconnected');
  assert.equal(followChannelMeta(ca, 'structured'), true);
  assert.deepEqual([ca.agentRuntime, ca.runtimeBackend], [null, 'acp']);
  const cl = { ...structuredInfo('k', 'claude', null), agentRuntime: 'pty' };
  assert.equal(followChannelMeta(cl, 'structured'), true);
  assert.equal(cl.runtimeBackend, 'claude-stream-json');
  const resumed = { ...structuredInfo('r', 'claude-resume', null), agentRuntime: 'pty' };
  assert.equal(followChannelMeta(resumed, 'structured'), true, '-resume 变体按同一家族');
  assert.equal(resumed.runtimeBackend, 'claude-stream-json');
});

test('不受管的旧会话不动：主通道不是结构化时交回不造后端；已经是终端的不重复改；不支持结构化的 kind 不造后端', () => {
  const legacy = { id: 'l', kind: 'claude', agentRuntime: 'pty', runtimeBackend: null };
  assert.equal(followChannelMeta(legacy, 'structured'), false);
  assert.equal(legacy.runtimeBackend, null);
  const pty = { id: 'p', kind: 'claude', agentRuntime: 'pty', runtimeBackend: null };
  assert.equal(followChannelMeta(pty, 'pty'), false);
  const plain = { id: 'x', kind: 'powershell', channelPrimary: 'structured', agentRuntime: 'pty', runtimeBackend: null };
  assert.equal(followChannelMeta(plain, 'structured'), false, '不支持结构化的 kind 不造后端');
  const gemini = { id: 'gm', kind: 'gemini', channelPrimary: 'structured', agentRuntime: 'pty', runtimeBackend: null };
  assert.equal(followChannelMeta(gemini, 'structured'), false, '没有结构化通道的家族不造后端');
  assert.equal(gemini.runtimeBackend, null);
  const codex = { id: 'cx', kind: 'codex', channelPrimary: 'structured', agentRuntime: 'pty', runtimeBackend: null };
  assert.equal(followChannelMeta(codex, 'structured'), true, 'R3 起 Codex 交回结构化时用 app-server 后端');
  assert.equal(codex.runtimeBackend, 'codex-app-server');
});

test('持久化：写盘的是内部原始信息加通道字段，重启按记录里的 channel 回终端；交回后仍是结构化后端', () => {
  const sm = new SessionManager();
  const info = structuredInfo('m2', 'claude', 'claude-stream-json');
  sm.sessions.set('m2', { info, pty: null });
  const host = createChannelHost(sm);
  host.setChannel('m2', { channel: 'pty', channelPrimary: 'structured', manual: true });
  let saved = sessionStore.loadSessionFile('m2');
  assert.deepEqual([saved.channel, saved.runtimeBackend, saved.channelManual], ['pty', 'claude-stream-json', true]);
  // 重启：用户接管到终端的回终端（_channelPlan 按持久化 channel）
  const plan = sm._channelPlan('claude', { channelPrimary: saved.channelPrimary, channel: saved.channel, channelManual: saved.channelManual }, false);
  assert.deepEqual([plan.primary, plan.runtime, plan.manual], ['structured', 'pty', true]);
  host.setChannel('m2', { channel: 'structured', channelPrimary: 'structured' });
  saved = sessionStore.loadSessionFile('m2');
  assert.deepEqual([saved.channel, saved.runtimeBackend], ['structured', 'claude-stream-json']);
  assert.notEqual(saved.channelManual, true, '交回后不再算用户接管');
  assert.equal(sm._channelPlan('claude', { channelPrimary: saved.channelPrimary, channel: saved.channel, channelManual: saved.channelManual }, false).runtime,
    'structured');
});
