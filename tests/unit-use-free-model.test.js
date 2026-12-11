'use strict';
// 「改用免费模型继续」（renderer/use-free-model.js，m34 第 3 项）：CodeAgent 没有模型权限时就地落到免费模型。
// 用假的 ipcRenderer 记下调用顺序，覆盖：已有 key 直接切、没 key 就领、领不到给原因、没装 Claude Code 先装、助理切线路、公开版没有免费模型。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { useFreeModel } = require('../renderer/use-free-model');

function fakeIpc({ keySet = false, claude = true, claim = { ok: true, gateway: { keySet: true, model: 'free-flash' } }, install = { ok: true } } = {}) {
  const calls = [];
  return { calls, on() {}, removeListener() {}, invoke: async (channel, arg) => {
    calls.push([channel, arg]);
    if (channel === 'api-gateway:get') return { ok: true, gateway: { keySet, model: keySet ? 'dept-model' : '' } };
    if (channel === 'company-api:save') return { ok: true };
    if (channel === 'community:setup') return { providers: [{ id: 'claude', installed: claude }] };
    if (channel === 'cli-tools:state') return { available: true, installed: {} };
    if (channel === 'cli-tools:install') return install;
    if (channel === 'feature-agents:set') return { features: [] };
    throw new Error('unexpected ' + channel);
  } };
}
const claimUi = result => ({ calls: 0, runClaim: async function ({ useFor, onTick }) { this.calls += 1; this.useFor = useFor; onTick({ text: '正在领取…', seconds: 3 }); return result; }, busyLine: p => `${p.text}（已用 ${p.seconds} 秒）` });

test('已有 API key：不领取，直接把 Claude Code 切到网关、用已存的默认模型', async () => {
  const ipc = fakeIpc({ keySet: true }), ui = claimUi(null), steps = [];
  const r = await useFreeModel({ ipcRenderer: ipc, claimAvailable: true, claimUi: ui, onStep: s => steps.push(s) });
  assert.deepEqual(r, { ok: true, model: 'dept-model', kind: 'claude' });
  assert.equal(ui.calls, 0);
  assert.deepEqual(ipc.calls.find(c => c[0] === 'company-api:save')[1], { kind: 'claude', backend: 'gateway', model: 'dept-model' });
  assert.ok(!ipc.calls.some(c => c[0] === 'feature-agents:set'), '新建会话不动助理线路');
  assert.ok(steps.length >= 1, '点下去立刻有一句进度');
});

test('没有 key：用 w3 一键领免费模型（三种会话一起切网关），进度写到按钮上', async () => {
  const ipc = fakeIpc(), ui = claimUi({ ok: true, gateway: { keySet: true, model: 'free-flash' } }), steps = [];
  const r = await useFreeModel({ ipcRenderer: ipc, claimAvailable: true, claimUi: ui, onStep: s => steps.push(s) });
  assert.deepEqual(r, { ok: true, model: 'free-flash', kind: 'claude' });
  assert.equal(ui.calls, 1);
  assert.deepEqual(ui.useFor, ['claude', 'codex', 'deepseek-acp']);
  assert.ok(steps.includes('正在领取…（已用 3 秒）'));
  assert.ok(!ipc.calls.some(c => c[0] === 'company-api:save'), '领取时主进程已按 useFor 切好，不重复写');
});

test('领不到：原样回原因和失败码，后面的步骤都不做', async () => {
  const ipc = fakeIpc(), ui = claimUi({ ok: false, code: 'needs_login', error: '这台电脑的 Edge 还没登录 W3。' });
  const r = await useFreeModel({ ipcRenderer: ipc, where: 'assistant', claimAvailable: true, claimUi: ui });
  assert.equal(r.ok, false); assert.equal(r.code, 'needs_login'); assert.match(r.error, /还没登录 W3/);
  assert.ok(!ipc.calls.some(c => ['cli-tools:install', 'feature-agents:set'].includes(c[0])));
});

test('公开版（没有 w3 一键领取）又没 key：返回 no-claim，由调用方打开「自有 API」', async () => {
  const ipc = fakeIpc();
  const r = await useFreeModel({ ipcRenderer: ipc, claimAvailable: false, claimUi: claimUi(null) });
  assert.equal(r.ok, false); assert.equal(r.code, 'no-claim');
});

test('本机没有 Claude Code：领到后顺手装一份；装不上给一句原因', async () => {
  const ipc = fakeIpc({ keySet: true, claude: false });
  assert.equal((await useFreeModel({ ipcRenderer: ipc, claimAvailable: true, claimUi: claimUi(null) })).ok, true);
  assert.deepEqual(ipc.calls.find(c => c[0] === 'cli-tools:install')[1], { id: 'claude' });
  const bad = fakeIpc({ keySet: true, claude: false, install: { ok: false, error: '下载中断' } });
  const r = await useFreeModel({ ipcRenderer: bad, claimAvailable: true, claimUi: claimUi(null) });
  assert.equal(r.ok, false); assert.match(r.error, /Claude Code 没装上：下载中断/);
});

test('助理问答：最后把助理的线路改成网关（带默认模型）', async () => {
  const ipc = fakeIpc({ keySet: true });
  const r = await useFreeModel({ ipcRenderer: ipc, where: 'assistant', claimAvailable: true, claimUi: claimUi(null) });
  assert.equal(r.ok, true);
  assert.deepEqual(ipc.calls.find(c => c[0] === 'feature-agents:set')[1], { feature: 'assistant', choice: { kind: 'api-gateway', model: 'dept-model' } });
});

test('错误卡接上了这个动作：启动中心里自动重新创建，助理里自动重问', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'hub-error-card.js'), 'utf8');
  assert.ok(src.includes("act === 'known:use-free-model'"));
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'use-free-model.js'), 'utf8'), /openNewSessionModal\(\{ kind \}\)/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'use-free-model.js'), 'utf8'), /submitToo = true, kind = 'claude' \}/, '默认仍打开 Claude Code');
  assert.match(src, /free\.retryAssistant/);
});

test('助理输入框：没 CodeAgent、没接任何线路时，能领免费模型的版本主按钮是「用免费模型」，不再先让人装 CodeAgent', () => {
  const { composerState } = require('../renderer/company-assistant-connection');
  const free = composerState({}, { codeagentInstalled: false, freeModel: true });
  assert.equal(free.action, 'use-free-model'); assert.doesNotMatch(free.text, /没找到 CodeAgent/);
  assert.equal(composerState({}, { codeagentInstalled: false }).action, 'install-codeagent', '公开版照旧');
  assert.notEqual(composerState({ answerRoute: { kind: 'api-gateway' } }, { codeagentInstalled: false, freeModel: true }).action, 'use-free-model', '已接上线路就不再提示');
  const page = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');
  assert.match(page, /data-hub-err-act="known:use-free-model"/);
});
