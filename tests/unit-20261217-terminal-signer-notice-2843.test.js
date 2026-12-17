'use strict';
// #2843：点「后台」打开真实终端失败（公司模型签名初始化没完成、账号读不到任何模型）时，
// 说明原文里有「Hub 探测时…」，被提示闸门当成自动探测噪声静音，用户只看到对话卡片里的「稍等再试」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createNoticeGate } = require('../core/notice-gate');
const { CardRelay } = require('../core/card-relay');

async function signerMessage() {
  const mod = await import(pathToFileURL(path.join(__dirname, '../core/company-proxy/upstream-profile.mjs')).href);
  return mod.signerInitFailureMessage('SIGNER_INIT_CLI_FAILED', { detail: 'CLI_MODEL_REJECTED', report: { attempts: [{ model: 'default' }, { model: 'GLM-5.2' }] } });
}

test('签名初始化失败的说明（含「Hub 探测时」）不带 noticeKind 也要显示', async () => {
  const message = `打开真实终端失败：会话重启失败：${await signerMessage()}`;
  assert.match(message, /探测/);
  const verdict = createNoticeGate().decide({ sessionId: 's1', level: 'error', persistent: true, message });
  assert.equal(verdict.show, true, JSON.stringify(verdict));
});

test('打开真实终端失败经 CardRelay 通知时标为用户操作，闸门照常显示；主进程把标记转给渲染进程', async () => {
  const entry = { info: { cardRunMode: 'card', cardTerminal: false, nativeRuntime: { connection: 'connected', state: 'idle' } } };
  const notes = [];
  const reason = `会话重启失败：${await signerMessage()}`;
  const relay = new CardRelay({ sessions: { getRaw: () => entry, updateMeta: (_id, f) => Object.assign(entry.info, f) },
    restart: async () => ({ ok: false, message: reason }), notify: (...a) => notes.push(a), keepMs: 10, pollMs: 5 });
  await relay.attach('s1');
  relay.shutdown();
  const [id, level, message, extra] = notes[0];
  assert.equal(extra && extra.noticeKind, 'user-action');
  const verdict = createNoticeGate().decide({ sessionId: id, level, persistent: true, ...extra, message });
  assert.equal(verdict.show, true);
  const src = fs.readFileSync(path.join(__dirname, '../main/ipc/session-handlers.js'), 'utf8');
  assert.match(src, /notify: \(sessionId, level, message, extra\) => sendToRenderer\('session-notice', \{[^}]*\.\.\.extra/);
});

test('反例：后台探测噪声、自动切回卡片失败照旧按原规则处理', async () => {
  const g = createNoticeGate();
  assert.equal(g.decide({ sessionId: 's1', level: 'warning', message: '后台模型探测失败，稍后自动重试' }).show, false);
  assert.equal(g.decide({ sessionId: 's1', level: 'error', message: '模型探测失败：连接超时' }).show, false);
  assert.equal(g.decide({ sessionId: 's1', level: 'warning', message: '额度探测：A 号暂时不可用，已自动换到 B 号' }).show, false);
  // 保温到期自动切回卡片失败不是用户刚点的操作：不带 user-action，仍受 30 分钟去重约束。
  const entry = { info: { cardRunMode: 'card', cardTerminal: true, nativeRuntime: { connection: 'connected', state: 'idle' } } };
  const notes = [];
  const relay = new CardRelay({ sessions: { getRaw: () => entry, updateMeta: (_id, f) => Object.assign(entry.info, f) },
    restart: async () => ({ ok: false, message: '模拟失败' }), notify: (...a) => notes.push(a), keepMs: 5, pollMs: 5 });
  relay.detach('s1');
  await new Promise(r => setTimeout(r, 40));
  relay.shutdown();
  assert.ok(notes.length >= 1);
  assert.notEqual(notes[0][3] && notes[0][3].noticeKind, 'user-action');
});
