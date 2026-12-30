'use strict';
// 决策 6-A（2026-12-21）：助理、分身、会议三页缺组件/缺登录/缺模型就地处理，不再关页踢走；
// 会议「⋯ 更多」补「会议设置」入口（会议默认值保存已由 27084e13d 在 381 车上负责，本包去重不冲突）；
// 包含 Codex R1 P1-2/P1-3/P1-4 回归验证；严守红线：分身免确认自动回复默认关、风险确认弹层不动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { meetingTemplate } = require('../renderer/company-meeting-template');
const { runMeetingInstallCodeAgent } = require('../renderer/company-meeting-page');
const useFreeModel = require('../renderer/use-free-model');
const errorCard = require('../renderer/hub-error-card');

const ROOT = path.join(__dirname, '..');

test('6-A 会议页（Codex P1-3 R2 行为回归）：仅明确 installed===false 且无报错才安装；检测失败/抛异常/已装均绝不误触发安装或升级', async () => {
  const mainHtml = meetingTemplate();
  assert.match(mainHtml, /data-act-local="meeting-settings">会议设置<\/button>/);

  const pageSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(pageSrc, /data-act-local="meeting-settings".*pickEngine\(\)/);
  const pickIdx = pageSrc.indexOf('function pickEngine()');
  assert.ok(pickIdx > 0);
  assert.match(pageSrc.slice(pickIdx, pickIdx + 420), /openMeetingSettings/);

  // 逐一行为回放 5 种真实检测分支
  const runCase = async ({ avail, pool = null, throwAvail = false }) => {
    const calls = [];
    const notes = [];
    let openedPicker = 0;
    const btn = { textContent: '去安装 CodeAgent', disabled: false, isConnected: true };
    const ipcRenderer = {
      on() {},
      invoke: async ch => {
        calls.push(ch);
        if (ch === 'codeagent:available') {
          if (throwAvail) throw new Error('ipc timeout');
          return avail;
        }
        if (ch === 'codeagent-pool:list') return pool;
        if (ch === 'codeagent-pool:personal-login') return { ok: true };
        if (ch === 'codeagent-install:start') return { phase: 'done', message: 'ok' };
        return { ok: true };
      },
    };
    const outcome = await runMeetingInstallCodeAgent({
      btn,
      event: { stopPropagation() {} },
      ipcRenderer,
      document: {},
      window: { __featureAgents: { open: () => { openedPicker += 1; } } },
      settingsNote: (msg, tone) => notes.push({ msg, tone }),
      showRetry: () => {},
      modelSync: { retry: async () => {} },
      refresh: async () => {},
      setInstallRun: () => {},
      setLoginFocus: () => {},
    });
    return { outcome, calls, notes, openedPicker, btn };
  };

  // 1) 已装 + 已登录无模型权限 → 打开模型选择，绝不安装
  const c1 = await runCase({ avail: { installed: true }, pool: { personal: { state: 'ready' } } });
  assert.equal(c1.outcome, 'pick-model');
  assert.equal(c1.openedPicker, 1);
  assert.equal(c1.calls.includes('codeagent-install:start'), false);
  assert.equal(c1.btn.disabled, false);

  // 2) 已装 + 未登录 → 调个人登录，绝不安装
  const c2 = await runCase({ avail: { installed: true }, pool: { personal: { state: 'missing' } } });
  assert.equal(c2.outcome, 'login');
  assert.equal(c2.calls.includes('codeagent-pool:personal-login'), true);
  assert.equal(c2.calls.includes('codeagent-install:start'), false);
  assert.equal(c2.btn.disabled, false);

  // 3) 检测返回 error → 就地提示重试，恢复按钮，绝不安装或升级
  const c3 = await runCase({ avail: { installed: false, error: 'probe failed' } });
  assert.equal(c3.outcome, 'check-error');
  assert.equal(c3.calls.includes('codeagent-install:start'), false);
  assert.equal(c3.btn.disabled, false);
  assert.equal(c3.notes[0].tone, 'error');

  // 4) 检测抛异常 → 就地提示重试，恢复按钮，绝不安装或升级
  const c4 = await runCase({ throwAvail: true });
  assert.equal(c4.outcome, 'check-error');
  assert.equal(c4.calls.includes('codeagent-install:start'), false);
  assert.equal(c4.btn.disabled, false);
  assert.equal(c4.notes[0].tone, 'error');

  // 5) 明确 installed === false 且无错误 → 允许走一键安装
  const c5 = await runCase({ avail: { installed: false } });
  assert.equal(c5.outcome, 'install');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(c5.calls.includes('codeagent-install:start'), true);
});

test('6-A 免费模型安装 Claude Code 失败：优先提供就地「重试安装 Claude Code」且真实走 cli-tools:install', async () => {
  const acts = useFreeModel.failureActions('install');
  assert.equal(acts[0].act, 'known:install-claude');
  assert.equal(acts[0].label, '重试安装 Claude Code');
  assert.ok(acts.some(a => a.act === 'known:open-accounts'), '兼容保留既有入口');

  const calls = [];
  let closed = 0;
  const btn = { textContent: '重试安装 Claude Code', disabled: false, isConnected: true, dataset: {} };
  const ipc = {
    async invoke(ch, arg) {
      calls.push([ch, arg]);
      return { ok: true };
    },
  };
  await errorCard.runKnownAction('known:install-claude', btn, {
    doc: {},
    win: {},
    ipcRenderer: ipc,
    closeOverlay: () => { closed += 1; },
  });
  assert.deepEqual(calls, [['cli-tools:install', { id: 'claude' }]]);
  assert.equal(closed, 0, '就地重试安装不关闭当前页面');
  assert.match(btn.textContent, /已装好/);
});

test('6-A（Codex P1-4）：codeagentPref.refresh(ipcRenderer, { force: true }) 真正重测并将缓存从 false 翻为 true', async () => {
  // 清缓存重载独立模块实例，验证传参签名（旧错传 { scan: true } 会吞掉 ipcRenderer 且不重测）
  delete require.cache[require.resolve('../renderer/codeagent-preference')];
  const pref = require('../renderer/codeagent-preference');
  let probes = 0;
  let installed = false;
  const ipc = {
    invoke: async ch => {
      if (ch === 'codeagent:available') { probes += 1; return { installed }; }
      return {};
    },
  };
  await pref.refresh(ipc);
  assert.equal(pref.detectedInstalled(), false);
  assert.equal(probes, 1);
  installed = true;
  // 强制重测必须发起第 2 次探测并更新为 true
  await pref.refresh(ipc, { force: true });
  assert.equal(pref.detectedInstalled(), true);
  assert.equal(probes, 2);
});

test('6-A 分身页（含 Codex P1-2）：就地选模型阻断冒泡防误关、就地登录不关页且 destroy 清理监听；严守免确认自动回复红线', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'avatar-page.js'), 'utf8');
  assert.match(src, /function openModelPickerInPlace\(anchor, event\)/);
  assert.match(src, /event\?\.stopPropagation\?\.\(\)/);
  assert.match(src, /if \(kind === 'open_model_settings'\) \{ openModelPickerInPlace\(b, event\); return; \}/);
  assert.match(src, /if \(op === 'provider-settings'\) \{ openModelPickerInPlace\(b, event\); return; \}/);
  assert.match(src, /if \(kind === 'open_account_page'\) \{ await loginCodeAgentInPlace\(b\); return; \}/);
  assert.doesNotMatch(src, /if \(kind === 'open_model_settings'\) \{ close\(\)/);
  assert.doesNotMatch(src, /if \(kind === 'open_account_page'\) \{ close\(\)/);
  assert.doesNotMatch(src, /if \(op === 'provider-settings'\) \{ close\(\)/);
  assert.match(src, /clearLoginFocus\(\);/);
  assert.match(src, /ipcRenderer\.on\?\.\('company-api:changed', onChanged\)/);
  assert.match(src, /ipcRenderer\.removeListener\?\.\('company-api:changed', onChanged\)/);
  // 红线守护：免确认自动回复确认框与勾选仍在，未静默跳过（兼容个人号与机器人分身双标题）
  assert.match(src, /<h2>\$\{isBot \? `确认开启机器人「\$\{esc\(b\.botName\)\}」自动回群？` : '开启免确认自动回复？'\}<\/h2>/);
  assert.match(src, /auto-ack/);
});

test('6-A 助理页（含 Codex P1-4）：就地安装走 runOneClick、正确强制刷新缓存，并监听 codeagent-install:state done 同步 known:codeagent-oneclick', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'company-assistant-page.js'), 'utf8');
  const idx = src.indexOf("if (verb === 'install-codeagent')");
  assert.ok(idx > 0);
  const block = src.slice(idx, idx + 1800);
  assert.doesNotMatch(block, /\bclose\(\)/);
  assert.doesNotMatch(block, /LaunchCenter/);
  assert.match(block, /caMod\.runOneClick\(client,/);
  assert.match(block, /codeagentPref\.refresh\(ipcRenderer, \{ force: true \}\)/);
  assert.match(block, /await load\(\)/);
  assert.match(src, /ipcRenderer\.on\('codeagent-install:state'/);
  const errSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'hub-error-card.js'), 'utf8');
  assert.match(errSrc, /if \(act === 'known:codeagent-upgrade' \|\| act === 'known:codeagent-oneclick'\)[\s\S]{0,1200}runOneClick/);
  assert.match(errSrc, /codeagent-preference'\)\.refresh\(ipcRenderer, \{ force: true \}\)/);
});
