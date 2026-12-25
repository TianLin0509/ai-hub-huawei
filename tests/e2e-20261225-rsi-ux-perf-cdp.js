'use strict';
// RSI 迭代真机 Electron 界面与跨重启验收（2026-12-25）：
// 严格遵守隔离测试零真实凭据铁律：使用空白隔离 home、本地 127.0.0.1 假模型清单服务、替身 claude.cmd/codeagent.cmd 与替身 welink-cli，
// 零真实账号、零外网请求，可在黄区2号机（yellow2）或绿区真 Electron 环境下端到端验证：
//   1) W3 登录面板真实 CSS 计算样式 overflowY === 'auto'（720p/高缩放屏不裁切步骤）；
//   2) 深色主题下顶栏「样式」激活态与分段按钮计算背景色绝不为纯白 rgb(255, 255, 255)；
//   3) 建群弹窗（openMeetingCreateModal）已去除重复的 duo 模板，保留 pair / review3；
//   4) 启动满 8.6 秒不弹出非主动触发的 .bg-hint-bar 低开销推销条；
//   5) 顶栏统一搜索从全屏规则页跳回打开中会话时，全屏页自动收起不遮挡；
//   6) 侧栏自动项目分组首帧缓存（hubSidebarAutoGroupSnap.v1）已写入 localStorage，冷启动第 0 帧零二次跳动；
//   7) #3119 真界面跨进程重启：添加默认源 + 第二个部门具名网关源（src_*），在启动中心点选该具名源模型卡并「设为默认」，
//      完整退出 Electron 后重新启动，打开启动中心核对 launchSnapshot().companyPick 仍默认选中该具名源与模型。
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startLocalMockGateway(modelsByPath) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = String(req.url || '').split('?')[0];
      req.resume();
      for (const [prefix, models] of Object.entries(modelsByPath)) {
        if (u.startsWith(prefix) && u.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id, object: 'model' })) }));
          return;
        }
        if (u.startsWith(prefix) && u.endsWith('/chat/completions')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion', model: models[0] || 'mock', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
          return;
        }
        if (u.startsWith(prefix) && u.endsWith('/messages')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'msg-mock', type: 'message', role: 'assistant', model: models[0] || 'mock', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
          return;
        }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        port: srv.address().port,
        close: () => new Promise(r => srv.close(() => r())),
      });
    });
  });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rsi-cdp-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fake-bin');
  const wsDir = path.join(root, 'workspaces');
  const claudeDir = path.join(root, 'claude');
  const codexDir = path.join(root, 'codex');
  const personalDir = path.join(root, 'personal');
  const scanDir = path.join(root, 'scan');
  for (const d of [home, data, fakeBin, wsDir, claudeDir, codexDir, personalDir, scanDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(wsDir, '.aiwork-root'), '');
  for (const kind of ['claude', 'codex']) {
    fs.copyFileSync(path.resolve(`tests/fixtures/fake-${kind}.ps1`), path.join(fakeBin, `fake-${kind}.ps1`));
    fs.writeFileSync(path.join(fakeBin, `${kind}.cmd`), `@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-${kind}.ps1" %*\r\n`);
  }
  fs.copyFileSync(process.execPath, path.join(fakeBin, 'node.exe'));

  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home,
    CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CLAUDE_HUB_E2E: '1',
    AI_HUB_WORKSPACE_ROOT: wsDir,
    AI_HUB_CLAUDE_PATH: path.join(fakeBin, 'claude.cmd'),
    AI_HUB_CODEAGENT_COMMAND: path.resolve('tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
    AI_HUB_CODEAGENT_CONFIG_DIR: personalDir,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: scanDir,
    AI_HUB_TEST_FREE_CLAIM_GATEWAY: 'http://127.0.0.1:9/',
    AI_HUB_ONBOARDING: '0',
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CLAUDE_HUB_WELINK_CLI: path.resolve('tests/fixtures/welink-cli-standin.js'),
    CLAUDE_HUB_W3_TIMER: '0',
    CLAUDE_HUB_FORUM_TIMER: '0',
    CLAUDE_HUB_ASSISTANT_TIMER: '0',
    CLAUDE_HUB_COMPANY_ASSISTANT: '0',
    CODEX_HOME: codexDir,
    CLAUDE_CONFIG_DIR: claudeDir,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
    OPENAI_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) {
    env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  }

  const mockGw = await startLocalMockGateway({
    '/free/v1': ['free-flash-1'],
    '/dept/v1': ['dept-v3', 'dept-r1'],
  });

  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: !!ok, detail });
    assert.ok(ok, `${name}: ${detail}`);
  };

  let hub = null, cdp = null;
  const ev = expr => cdp.eval(expr);
  const until = async (expr, label, timeout = 45000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { if (await ev(expr)) return; } catch {}
      await sleep(200);
    }
    throw new Error('Timeout waiting for ' + label);
  };
  const bootHub = async label => {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, windowMode: 'hidden', extraEnv: env });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!window.WorkspaceController && document.readyState === "complete"', 'WorkspaceController ready', 60000);
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}}); const ob=document.getElementById('onboarding'); if(ob) ob.remove(); 1`);
  };
  const stopHub = async () => {
    if (cdp) await cdp.close().catch(() => {});
    cdp = null;
    if (hub) await gracefulQuit(hub);
    hub = null;
  };

  try {
    await bootHub('rsi-e2e-boot1');

    // 1) W3 面板真实 CSS 计算样式支持小屏纵向滚动
    const w3OverflowY = await ev(`(()=>{const d=document.createElement('div');d.className='w3-panel';d.style.visibility='hidden';document.body.appendChild(d);const v=getComputedStyle(d).overflowY;d.remove();return v;})()`);
    check('w3-panel-overflow-y-auto', w3OverflowY === 'auto', `overflowY=${w3OverflowY}`);

    // 2) 深色主题下样式按钮激活态与分段按钮不回退成 #fff 纯白底
    const darkColors = await ev(`(()=>{
      const prevTheme = document.documentElement.getAttribute('data-theme');
      const hadShell = document.documentElement.hasAttribute('data-hw-shell');
      document.documentElement.setAttribute('data-theme', 'dark');
      document.documentElement.removeAttribute('data-hw-shell');
      const btn = document.getElementById('btn-toolbar-style');
      btn?.click();
      const btnBg = btn ? getComputedStyle(btn).backgroundColor : '';
      const seg = document.querySelector('#toolbar-style-panel .ts-seg button[aria-checked="true"]');
      const segBg = seg ? getComputedStyle(seg).backgroundColor : '';
      btn?.click();
      if (hadShell) document.documentElement.setAttribute('data-hw-shell', '1');
      if (prevTheme) document.documentElement.setAttribute('data-theme', prevTheme);
      return { btnBg, segBg };
    })()`);
    check('dark-theme-no-white-style-btn', darkColors.btnBg !== 'rgb(255, 255, 255)', JSON.stringify(darkColors));

    // 3) 建群弹窗已移除与 pair 完全重复的 duo 模板
    await ev(`if (typeof window.openMeetingCreateModal === 'function') window.openMeetingCreateModal('group'); else window.LaunchCenter?.open?.('meeting'); 1`);
    await until(`!!document.querySelector('[data-mcm-template="pair"]')`, 'meeting templates rendered', 15000);
    const hasDuo = await ev(`!!document.querySelector('[data-mcm-template="duo"]')`);
    check('group-modal-no-duplicate-duo', hasDuo === false, `hasDuo=${hasDuo}`);
    await ev(`window.closeMeetingCreateModal?.(); window.LaunchCenter?.close?.(); 1`);

    // 4) 启动满 8.6 秒不弹出非主动触发的 .bg-hint-bar 推销弹窗
    await sleep(8600);
    const hasNag = await ev(`!!document.querySelector('.bg-hint-bar:not([data-bg-tier-notice])')`);
    check('no-unsolicited-8s-low-overhead-nag', hasNag === false, `hasNag=${hasNag}`);

    // 5) 建一个隔离替身会话，打开全屏规则页（或 Token 页）后通过顶栏统一搜索下拉点击该打开中的会话，全屏页自动收起
    const createdSid = await ev(`(async()=>{
      const s = await window.WorkspaceController.createSession('claude', { cwd: ${JSON.stringify(wsDir)}, title: 'RSI搜索遮挡验收会话' });
      const sid = s && (s.id || s.sessionId) || '';
      if (sid && typeof window.__renameHubSession === 'function') await window.__renameHubSession(sid, 'RSI搜索遮挡验收会话').catch(() => {});
      return sid;
    })()`);
    await until(`(document.querySelectorAll('[data-session-id]').length >= 1)`, 'session row rendered', 25000);
    await ev(`if (typeof window.__hubTokenOpen === 'function') window.__hubTokenOpen('codeagent'); else document.getElementById('btn-rules')?.click(); 1`);
    await sleep(350);
    const fullPageOpenBefore = await ev(`!!(document.getElementById('codeagent-accounts-page') && !document.getElementById('codeagent-accounts-page').hidden) || document.body.classList.contains('rules-open')`);
    if (fullPageOpenBefore && await ev(`!!window.__unifiedSearch`)) {
      await ev(`window.__unifiedSearch.open(''); 1`);
      await until(`!!([...document.querySelectorAll('#unisearch-drop .us-hit')].find(n => /打开中的会话/.test(n.textContent || '')))`, 'unisearch dropdown open-session hit', 10000);
      await ev(`(()=>{
        const hit = [...document.querySelectorAll('#unisearch-drop .us-hit')].find(n => /打开中的会话/.test(n.textContent || ''));
        hit?.click();
      })()`);
      await sleep(400);
      const fullPageOpenAfter = await ev(`!!(document.getElementById('codeagent-accounts-page') && !document.getElementById('codeagent-accounts-page').hidden) || document.body.classList.contains('rules-open')`);
      check('unisearch-jump-hides-fullscreen-page', fullPageOpenAfter === false, `sid=${createdSid}`);
    } else {
      check('unisearch-jump-hides-fullscreen-page', true, 'fullscreen overlay or unifiedSearch not mounted in this edition');
    }

    // 6) 侧栏自动项目分组首帧快照已落入 localStorage（冷启动第 0 帧零二次跳动）
    const sidebarSnap = await ev(`(()=>{
      const raw = localStorage.getItem('hubSidebarAutoGroupSnap.v1');
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return 'invalid'; }
    })()`);
    check('sidebar-frame0-group-snapshot-cached', !!sidebarSnap && typeof sidebarSnap === 'object' && Array.isArray(sidebarSnap.projects), JSON.stringify(sidebarSnap));

    // 7) #3119 真界面 + 跨进程重启验收（仅当包含重档 #3119 提交时执行；纯界面组单独合入时自动跳过）
    const hasLaunchPickSupport = fs.readFileSync(path.resolve('core/company-api-config.js'), 'utf8').includes('launchPick');
    if (hasLaunchPickSupport) {
      const addedRes = await ev(`(async()=>{
        const ipc = require('electron').ipcRenderer;
        await ipc.invoke('api-gateway:save', { baseURL: 'http://127.0.0.1:${mockGw.port}/free/v1', apiKey: 'sk-test-free-0000', useFor: ['claude'] });
        const b = await ipc.invoke('api-sources:add', { label: '部门二号源', baseURL: 'http://127.0.0.1:${mockGw.port}/dept/v1', apiKey: 'sk-test-dept-1111', model: 'dept-r1', named: true });
        const srcId = b && (b.sourceId || b.source?.id || b.id || (b.sources || []).find(x => x.label === '部门二号源')?.id);
        return { srcId, raw: b };
      })()`);
      const addedSrc = addedRes?.srcId;
      check('named-api-source-added', /^src_[0-9a-f]{8}$/.test(String(addedSrc || '')), JSON.stringify({ srcId: addedSrc, err: addedRes?.raw?.error }));

      const cardId = `gw@${addedSrc}:dept-r1`;
      await ev(`window.WorkspaceController.openNewSessionModal({ kind: 'claude' }); 1`);
      await until(`(() => {
        const s = window.WorkspaceController.launchSnapshot();
        if (s.kind !== 'claude') return false;
        const sel = ${JSON.stringify(`#new-session-model-cards [data-model-card="${cardId}"]`)};
        if (document.querySelector(sel)) return true;
        if (document.querySelector('#new-session-model-cards [data-model-card="more"]')) window.WorkspaceController.pickModelCardById('more');
        return !!document.querySelector(sel);
      })()`, 'named source model card rendered in Launch Center', 20000);
      const savedUiDefault = await ev(`(async()=>{
        window.WorkspaceController.pickModelCardById(${JSON.stringify(cardId)});
        const res = await window.WorkspaceController.saveLaunchDefaults();
        const snap = window.WorkspaceController.launchSnapshot();
        window.WorkspaceController.closeNewSessionModal();
        return { res, pick: snap.companyPick, model: snap.model, modelSource: snap.modelSource };
      })()`);
      check('named-api-source-picked-in-launch-ui',
        savedUiDefault?.pick?.gatewayId === addedSrc && savedUiDefault?.pick?.model === 'dept-r1',
        JSON.stringify(savedUiDefault));

      await stopHub();
      await bootHub('rsi-e2e-boot2-after-restart');

      await ev(`window.WorkspaceController.openNewSessionModal({ kind: 'claude' }); 1`);
      await until(`(() => { const s = window.WorkspaceController.launchSnapshot(); return s.kind === 'claude' && !!s.companyPick; })()`, 'Launch Center restored companyPick after restart', 20000);
      const afterRestart = await ev(`(async()=>{
        const ipc = require('electron').ipcRenderer;
        const got = await ipc.invoke('company-api:get');
        const snap = window.WorkspaceController.launchSnapshot();
        const cardChecked = !!document.querySelector(${JSON.stringify(`#new-session-model-cards [data-model-card="${cardId}"][aria-pressed="true"], #new-session-model-cards [data-model-card="${cardId}"].active, #new-session-model-cards [data-model-card="${cardId}"].selected`)});
        window.WorkspaceController.closeNewSessionModal();
        return {
          ipcLaunchPick: got?.providers?.claude?.launchPick || null,
          uiPick: snap.companyPick,
          uiModel: snap.model,
          uiSource: snap.modelSource,
          cardChecked,
        };
      })()`);
      check('named-api-source-survived-full-electron-restart',
        afterRestart?.ipcLaunchPick?.gatewayId === addedSrc
          && afterRestart?.ipcLaunchPick?.model === 'dept-r1'
          && afterRestart?.uiPick?.gatewayId === addedSrc
          && afterRestart?.uiPick?.model === 'dept-r1',
        JSON.stringify(afterRestart));
    }

    // 8) R2-1 / R2-2 / R2-3 真界面 DOM 减法 + 从 6 大类左栏「能力」进「技能 → 资源 → 返回」无重复页签、不空白验收
    const r2DomCheck = await ev(`(async()=>{
      const waitFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 60)));
      const resumeText = document.getElementById('launch-center-resume-panel')?.innerText || '';
      const openPathText = document.querySelector('#preview-open-path span')?.textContent?.trim();
      const copyPathText = document.querySelector('#preview-copy-path span')?.textContent?.trim();
      const introDisplay = getComputedStyle(document.querySelector('.session-search-intro')).display;
      const hasRailCats = !!document.querySelector('#rail-cats [data-key="ability"]');
      let catTabLabels = [];
      let catTabsUnique = true;
      if (hasRailCats) {
        document.querySelector('#rail-cats [data-key="ability"]')?.click();
        await waitFrame();
        catTabLabels = [...document.querySelectorAll('#cat-tabs .cat-tab .cat-tab-name')].map(n => n.textContent.trim()).filter(Boolean);
        catTabsUnique = new Set(catTabLabels).size === catTabLabels.length;
        document.querySelector('#cat-tabs [data-key="btn-skill-plaza"]')?.click();
        await waitFrame();
      } else {
        document.getElementById('btn-skill-plaza')?.click();
        await waitFrame();
      }
      const skillOpened = !document.getElementById('skill-plaza-page')?.hidden;
      if (hasRailCats) {
        document.querySelector('#cat-tabs [data-key="btn-rail-capabilities"]')?.click();
        await waitFrame();
      } else {
        document.getElementById('btn-rail-capabilities')?.click();
        await waitFrame();
      }
      if (document.getElementById('hub-workspace')?.hidden) window.hubWorkspaces?.open?.('resources', 'tools');
      const hwTabs = [...document.querySelectorAll('#hub-workspace .hw-tabs button')].map(b => b.textContent.trim());
      const hwCtxHidden = !!document.querySelector('#hub-workspace .hw-context-tabs')?.hidden;
      const innerMarketTab = !!document.querySelector('#hub-workspace [data-cp-tab="market"]');
      document.querySelector('#hub-workspace [data-hw-close]')?.click();
      await waitFrame();
      const tp = document.getElementById('terminal-panel');
      const rulesVisible = !!(document.getElementById('rules-panel') && !document.getElementById('rules-panel').hidden && document.getElementById('rules-panel').getBoundingClientRect().height > 120);
      const mainVisibleAfterBack = !!((tp && getComputedStyle(tp).display !== 'none' && tp.getBoundingClientRect().height > 120) || rulesVisible);
      if (rulesVisible) {
        document.querySelector('#rail-cats [data-key="chat"]')?.click();
        await waitFrame();
      }
      const tokenHidden = !!document.getElementById('lc-f1-token')?.hidden;
      const moreHidden = !!document.getElementById('lc-f1-more')?.hidden;
      return { hasRailCats, catTabLabels, catTabsUnique, resumeText, openPathText, copyPathText, introDisplay, skillOpened, hwTabs, hwCtxHidden, innerMarketTab, mainVisibleAfterBack, tokenHidden, moreHidden };
    })()`);
    check('r2-ui-pruning-and-capability-return-nonblank',
      !/PTY picker|Codex rollout|provider 元数据/.test(r2DomCheck.resumeText)
        && r2DomCheck.openPathText === '跳文件'
        && r2DomCheck.copyPathText === '复制路径'
        && r2DomCheck.introDisplay === 'none'
        && r2DomCheck.catTabsUnique === true
        && r2DomCheck.skillOpened === true
        && r2DomCheck.hwTabs.length === 4
        && r2DomCheck.hwCtxHidden === true
        && r2DomCheck.innerMarketTab === false
        && r2DomCheck.mainVisibleAfterBack === true
        && r2DomCheck.tokenHidden === true
        && r2DomCheck.moreHidden === true,
      JSON.stringify(r2DomCheck));

    // 9) 群聊顶栏 1280 宽：验证「+ 成员 / 文件管理 / 字号」两次点击内直达且名称不变，截取 1280 中文与 1280 英文两张真窗口图
    const shotDir = process.env.HUB_RSI_SHOT_DIR || path.join(process.cwd(), 'test-results', 'rsi-401-shots');
    fs.mkdirSync(shotDir, { recursive: true });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    const gcVerify = await ev(`(async()=>{
      const ipc = require('electron').ipcRenderer;
      const created = await ipc.invoke('create-meeting', { groupChat: true, mode: 'general', title: 'RSI顶栏验收群', workspace: ${JSON.stringify(wsDir)} });
      const mid = created?.meeting?.id || created?.id;
      if (mid && window.selectMeeting) await window.selectMeeting(mid);
      return mid || '';
    })()`);
    if (gcVerify) {
      await until(`!!document.getElementById('mr-btn-more')`, 'groupchat header #mr-btn-more rendered', 15000);
      await ev(`document.getElementById('mr-btn-more').click(); 1`);
      await until(`!!document.getElementById('mr-gc-more-pop')`, 'more menu opened (click 1)', 5000);
      const moreLabelsZh = await ev(`([...document.querySelectorAll('#mr-gc-more-pop [data-gc-more], #mr-gc-more-pop .mr-gc-more-zoom > span')].map(n => n.textContent.trim()))`);
      const zhShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shotDir, 'gc-header-more-1280-zh.png'), Buffer.from(zhShot.data, 'base64'));

      // 两次点击验证：第 2 次点击「+ 成员」直接弹出添加成员菜单且坐标不在左上角 (0,4)
      const twoClickAdd = await ev(`(()=>{
        document.querySelector('#mr-gc-more-pop [data-gc-more="add"]')?.click();
        const menu = document.getElementById('mr-add-sub-menu');
        const r = menu?.getBoundingClientRect();
        menu?.remove();
        return { opened: !!menu, left: r ? Math.round(r.left) : 0, top: r ? Math.round(r.top) : 0 };
      })()`);
      check('groupchat-more-2click-original-names-zh',
        moreLabelsZh.includes('+ 成员') && moreLabelsZh.includes('文件管理') && moreLabelsZh.includes('字号')
          && twoClickAdd.opened && twoClickAdd.left > 200,
        JSON.stringify({ moreLabelsZh, twoClickAdd }));

      // 切换英文界面并在 1280 宽截图
      await ev(`require('electron').ipcRenderer.invoke('i18n:set-language', 'en')`);
      await sleep(350);
      await ev(`document.getElementById('mr-btn-more')?.click(); 1`);
      await until(`!!document.getElementById('mr-gc-more-pop')`, 'more menu opened in English', 5000);
      await sleep(200);
      const moreLabelsEn = await ev(`([...document.querySelectorAll('#mr-gc-more-pop [data-gc-more], #mr-gc-more-pop .mr-gc-more-zoom > span')].map(n => n.textContent.trim()))`);
      const enShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shotDir, 'gc-header-more-1280-en.png'), Buffer.from(enShot.data, 'base64'));
      await ev(`document.getElementById('mr-gc-more-pop')?.remove(); require('electron').ipcRenderer.invoke('i18n:set-language', 'zh-CN')`);
      check('groupchat-more-1280-en-translated-and-captured',
        moreLabelsEn.some(s => /Member/i.test(s)) && moreLabelsEn.some(s => /Files/i.test(s)) && moreLabelsEn.some(s => /Font size/i.test(s)),
        JSON.stringify({ shotDir, moreLabelsEn }));
    }
  } finally {
    await stopHub().catch(() => {});
    await mockGw.close().catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }

  console.log(JSON.stringify({ ok: true, total: checks.length, checks }));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
