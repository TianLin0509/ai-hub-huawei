'use strict';
// 5.6.403 两项修复隔离真窗口端到端验收（零真实凭据、后台无头窗口、零抢焦点）：
// 1. #3183/#3176：真桌宠窗口（pet.html）入会弹出云会议录制提示卡后，真实鼠标事件走遍 ×、「这次不用」、会议结束自动收起、「以后不再问」并重启 Electron 验证持久化；
// 2. #3184：主窗口「问问 Hub」面对 settings.json 里的 "default" 占位模型名自动换用本机可用模型作答；真没有可用模型时在报错原处点「选模型」直接弹出模型选择器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;

const j = JSON.stringify;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function until(fn, label, ms = 30000, every = 200) {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(every)) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`超时：${label}${last ? '（' + last.message + '）' : ''}`);
}

function makeFakeCodeAgent(dir) {
  const jsFile = path.join(dir, 'fake-codeagent-3184.js');
  const cmdFile = path.join(dir, 'codeagent.cmd');
  const logFile = path.join(dir, 'fake-codeagent-calls.jsonl');
  fs.writeFileSync(jsFile, [
    "'use strict';",
    "const fs = require('fs');",
    "const args = process.argv.slice(2);",
    "if (args.includes('--help')) {",
    "  process.stdout.write('-p, --print --model --output-format --effort --tools --permission-mode --strict-mcp-config --no-session-persistence --disable-update --skip-safe-check --settings --bare');",
    "  process.exit(0);",
    "}",
    "if (args.includes('--version') || args.includes('-v')) {",
    "  process.stdout.write('codeagent 3.5.0\\n');",
    "  process.exit(0);",
    "}",
    "if (!args.includes('-p') && !args.includes('--print')) {",
    "  process.stdout.write('{}');",
    "  process.exit(0);",
    "}",
    "let model = '';",
    "const mIdx = args.indexOf('--model');",
    "if (mIdx >= 0) model = args[mIdx + 1] || '';",
    "const sIdx = args.indexOf('--settings');",
    "if (!model && sIdx >= 0 && args[sIdx + 1] && fs.existsSync(args[sIdx + 1])) {",
    "  try { model = JSON.parse(fs.readFileSync(args[sIdx + 1], 'utf8')).model || ''; } catch {}",
    "}",
    "if (!model) model = 'default';",
    `fs.appendFileSync(${j(logFile)}, JSON.stringify({ model, args }) + '\\n', 'utf8');`,
    "if (/^default$/i.test(model)) {",
    "  process.stderr.write('400 模型 default 不存在或配置有误\\n');",
    "  process.exit(1);",
    "}",
    "process.stdout.write(JSON.stringify({ type: 'result', result: '在设置 → 会话与文件 → 回车键修改（模型：' + model + '）' }));",
  ].join('\n'), 'utf8');
  fs.writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
  return { cmdFile, logFile };
}

(async () => {
  const base = path.join(os.homedir(), '.hub-e2e-tmp');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'e2e-403-fixes-'));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  const cacDir = path.join(home, '.cac');
  for (const d of [dataDir, cacDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'ws'), path.join(root, 'empty')]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const fakeCli = makeFakeCodeAgent(root);
  const welink = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welink, 'process.stdout.write(JSON.stringify({authenticated:false,loggedIn:false}));', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'hub-pet.json'), j({
    enabled: true, introduced: true, clickHinted: true, mode: 'gentle', showGrowth: false, meetAsk: true, optInV: 1, calmV: 1,
  }), 'utf8');
  // 问问 Hub 走一问一答 CLI 路径，直接覆盖内源 #3184 的 CLI default 模型与选模型入口
  require('../core/codeagent-assistant-route').setFeatureMode(dataDir, 'help', 'print');

  fs.writeFileSync(path.join(cacDir, 'settings.json'), j({ model: 'default' }), 'utf8');
  fs.writeFileSync(path.join(home, '.cac.json'), j({
    enterpriseModelOptionsCacheV3_5: [{ value: 'GLM-5.3-Auto', label: 'GLM-5.3 Auto' }],
  }), 'utf8');

  const nodePath = process.env.NODE_PATH || path.resolve(__dirname, '..', 'node_modules');
  const extraEnv = {
    NODE_PATH: nodePath,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home,
    CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CODEX_HOME: path.join(root, 'codex'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CLAUDE_HUB_COMPANY_ASSISTANT: '1',
    CLAUDE_HUB_ASSISTANT_TIMER: '0',
    CLAUDE_HUB_FORUM_TIMER: '0',
    CLAUDE_HUB_ATTENDANCE_TIMER: '0',
    CLAUDE_HUB_WELINK_CLI: welink,
    AI_HUB_TEST_FREE_CLAIM_GATEWAY: 'http://127.0.0.1:9/',
    CLAUDE_HUB_E2E: '1',
    AI_HUB_CODEAGENT_CONFIG_DIR: cacDir,
    CODEAGENT3_CONFIG_DIR: cacDir,
    AI_HUB_CODEAGENT_CLI: fakeCli.cmdFile,
    PATH: `${root};${process.env.PATH || ''}`,
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'ws'),
    DEEPSEEK_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
    OPENAI_API_KEY: '',
    AI_HUB_API_GATEWAY_KEY: '',
    AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000),
    HUB_SESSION_SEARCH_PREWARM: '0',
  };
  for (const n of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${n}_ROOTS`] = path.join(root, 'empty');

  let hub = null, main = null, pet = null;
  const checks = [];
  const record = (name, ok, detail) => {
    checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' ' + j(detail) : ''}`);
    assert.ok(ok, `${name} failed: ${j(detail)}`);
  };

  async function bootHub(label) {
    const instance = await launchIsolatedHub({ dataDir, port: await freePort(), label, windowMode: 'background', extraEnv });
    const mainPage = await until(() => connectFirstPage(instance, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 15000 }), '主窗口', 60000, 500);
    await mainPage.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const dbg = req => mainPage.eval(`ipcRenderer.invoke('hub-pet:debug', ${j(req)})`);
    await until(async () => (await dbg({ op: 'state' }))?.bounds, '桌宠窗口就绪', 40000);
    const noon = new Date(); noon.setHours(14, 0, 0, 0);
    const baseShift = noon - Date.now();
    await dbg({ op: 'override', nowShift: baseShift, idleSec: 0, sessions: [], waiting: [], fullscreen: false, sysLocked: false, mic: [] });
    const target = await until(async () => (await (await fetch(instance.cdpHttpBase + '/json/list')).json()).find(t => /hub-pet\/pet\.html/.test(t.url)), '桌宠页面', 30000);
    const petPage = await connectCDP(target.webSocketDebuggerUrl);
    await until(async () => (await petPage.eval('window.__hubPetDebug().pose')), '桌宠渲染就绪', 30000);
    return { instance, mainPage, petPage, dbg, baseShift };
  }

  async function pressPet(petPage, selector) {
    // 等待弹卡入场动画（bubble-in 280ms）结束且按钮位置收稳，避免 20x20 关闭钮在移动中落空
    let pt = null, prev = null;
    for (let i = 0; i < 14; i++) {
      pt = await petPage.eval(`(() => {
        const el = [...document.querySelectorAll(${j(selector)})].find(x => !x.hidden && x.offsetWidth > 0);
        if (!el) throw new Error('找不到可见按钮 ' + ${j(selector)});
        const r = el.getBoundingClientRect();
        const card = el.closest('#mcard');
        const tf = card ? getComputedStyle(card).transform : 'none';
        const settled = !card || tf === 'none' || tf === 'matrix(1, 0, 0, 1, 0, 0)';
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, settled };
      })()`);
      if (pt.settled && prev && Math.abs(pt.x - prev.x) < 0.5 && Math.abs(pt.y - prev.y) < 0.5) break;
      prev = pt;
      await sleep(50);
    }
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await petPage.send('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    }
  }

  try {
    let shiftOffset = 0;
    let booted = await bootHub('e2e-403-run1');
    hub = booted.instance; main = booted.mainPage; pet = booted.petPage;
    const petCardState = () => pet.eval(`(() => {
      const c = document.getElementById('mcard'), p = document.getElementById('meet-pill');
      return { cardHidden: !!c.hidden, pillHidden: !!p.hidden, title: document.getElementById('mcard-title').textContent, pillText: document.getElementById('meet-pill-text').textContent, dbg: window.__hubPetDebug().meet };
    })()`);

    // 1. 入会并点右上角 ×
    await booted.dbg({ op: 'override', mic: ['welinkmeeting'] });
    await until(async () => !(await petCardState()).cardHidden, '第 1 次入会弹卡', 15000);
    await pressPet(pet, '#mcard-close');
    await sleep(80);
    let st = await petCardState();
    record('桌宠会议卡点右上角 × 立刻消失', st.cardHidden === true && st.pillHidden === false, st);

    // 2. 点脚边「录这场会」胶囊重开卡片，验证会议结束后自动收起
    await pressPet(pet, '#meet-pill');
    await until(async () => !(await petCardState()).cardHidden, '点胶囊重开询问卡', 8000);
    await booted.dbg({ op: 'override', mic: [] });
    await until(async () => (await petCardState()).cardHidden, '会议结束自动收起卡片', 12000);
    st = await petCardState();
    record('会议结束后桌宠提示卡与胶囊自动收起', st.cardHidden === true && st.pillHidden === true, st);

    // 3. 重新入会重开询问卡，再点「这次不用」立刻消失且不残留胶囊
    await booted.dbg({ op: 'override', mic: ['welinkmeeting'] });
    await until(async () => !(await petCardState()).pillHidden, '重新入会恢复脚边胶囊', 12000);
    await pressPet(pet, '#meet-pill');
    await until(async () => !(await petCardState()).cardHidden, '点胶囊再次打开询问卡', 8000);
    await pressPet(pet, '#mcard button[data-act="decline"]');
    await sleep(80);
    st = await petCardState();
    record('桌宠会议卡点「这次不用」立刻消失且不残留胶囊', st.cardHidden === true && st.pillHidden === true && !st.dbg.card && !st.dbg.pill, st);

    // 4. 重置桌宠进入新一场会议，点「以后不再问」立刻消失，并重启整个 Electron 进程核验持久化
    await pet.close(); pet = null;
    await booted.dbg({ op: 'override', mic: [] });
    await main.eval("ipcRenderer.invoke('hub-pet:set-settings', { enabled: false })");
    await sleep(300);
    await main.eval("ipcRenderer.invoke('hub-pet:set-settings', { enabled: true })");
    await until(async () => (await booted.dbg({ op: 'state' }))?.bounds, '重开桌宠窗口就绪', 30000);
    const nextPetTarget = await until(async () => (await (await fetch(hub.cdpHttpBase + '/json/list')).json()).find(t => /hub-pet\/pet\.html/.test(t.url)), '重开桌宠页面', 30000);
    pet = await connectCDP(nextPetTarget.webSocketDebuggerUrl);
    await until(async () => (await pet.eval('window.__hubPetDebug().pose')), '重开桌宠渲染就绪', 30000);
    await booted.dbg({ op: 'override', mic: ['welinkmeeting'] });
    await until(async () => !(await petCardState()).cardHidden, '新一场会议入会弹卡', 15000);
    await pressPet(pet, '#mcard button[data-act="never"]');
    await sleep(80);
    st = await petCardState();
    const diskPet1 = JSON.parse(fs.readFileSync(path.join(dataDir, 'hub-pet.json'), 'utf8'));
    record('桌宠会议卡点「以后不再问」立刻消失且写入 hub-pet.json', st.cardHidden === true && st.pillHidden === true && diskPet1.meetAsk === false, { st, meetAsk: diskPet1.meetAsk });

    await main.close(); await pet.close(); main = null; pet = null;
    await gracefulQuit(hub, { timeoutMs: 30000 }); hub = null;

    booted = await bootHub('e2e-403-run2');
    hub = booted.instance; main = booted.mainPage; pet = booted.petPage;
    await booted.dbg({ op: 'override', mic: ['welinkmeeting'] });
    await sleep(8500);
    const petAfterRestart = await pet.eval('({ cardHidden: document.getElementById("mcard").hidden, pillHidden: document.getElementById("meet-pill").hidden })');
    const flowAfterRestart = await booted.dbg({ op: 'meet' });
    record('重启 Hub 后「以后不再问」持续生效，再次入会不再弹窗', petAfterRestart.cardHidden === true && petAfterRestart.pillHidden === true && flowAfterRestart.state === null, { petAfterRestart, state: flowAfterRestart.state });

    // 5. #3184 问问 Hub：settings.json 为 "default" 时自动换用 .cac.json 里的 GLM-5.3-Auto 作答
    await until(() => main.eval("!!document.getElementById('btn-help-ask')"), '底栏问问 Hub 按钮', 30000);
    await main.eval("document.getElementById('btn-help-ask').click()");
    await until(() => main.eval("(() => { const p = document.getElementById('help-ask-panel'); return p && !p.hidden && !p.querySelector('[data-ha=\"send\"]').disabled; })()"), '问问 Hub 面板打开', 15000);
    await main.eval(`(() => {
      const p = document.getElementById('help-ask-panel');
      const ta = p.querySelector('textarea');
      ta.value = '回车想换行在哪改？';
      p.querySelector('[data-ha="send"]').click();
    })()`);
    const ansText = await until(() => main.eval("document.querySelector('#help-ask-panel .ask-a')?.textContent || ''"), '问问 Hub 返回答案', 30000);
    const calls1 = fs.readFileSync(fakeCli.logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    record('问问 Hub 忽略 default 占位符并自动换用本机 GLM-5.3-Auto 成功作答', /GLM-5\.3-Auto/.test(ansText) && calls1.every(c => c.model === 'GLM-5.3-Auto'), { ansText, models: calls1.map(c => c.model) });

    // 6. #3184 这台电脑真没有可用模型时，报错原处给「选模型」入口且点击可打开模型选择弹窗
    fs.rmSync(path.join(home, '.cac.json'), { force: true });
    await main.eval(`(() => {
      const p = document.getElementById('help-ask-panel');
      const ta = p.querySelector('textarea');
      ta.value = '怎么升级到最新版？';
      p.querySelector('[data-ha="send"]').click();
    })()`);
    const errInfo = await until(() => main.eval(`(() => {
      const err = document.querySelector('#help-ask-panel .ask-err');
      if (!err) return null;
      const btn = err.querySelector('[data-feature-agent="help"]');
      return { text: err.textContent, hasChooseBtn: !!btn, btnText: btn?.textContent || '' };
    })()`), '无可用模型报错卡', 30000);
    record('真无可用模型时在报错原处显示「选模型」按钮', errInfo.hasChooseBtn && errInfo.btnText === '选模型' && /选模型/.test(errInfo.text), errInfo);

    await main.eval("document.querySelector('#help-ask-panel .ask-err [data-feature-agent=\"help\"]').click()");
    const popupInfo = await until(() => main.eval(`(() => {
      const pop = document.querySelector('.fa-popup[aria-label="功能使用的 Agent"]');
      const row = pop?.querySelector('[data-fa-row="help"]');
      if (!pop || !row || !(pop.offsetWidth > 0)) return null;
      const panelZ = Number(getComputedStyle(document.getElementById('help-ask-panel')).zIndex) || 0;
      const popZ = Number(getComputedStyle(pop).zIndex) || 0;
      return { width: pop.offsetWidth, height: pop.offsetHeight, popZ, panelZ, hasBackendSelect: !!row.querySelector('[data-fa-backend]') };
    })()`), '点选模型弹出选择器', 15000);
    record('点报错处「选模型」就地弹出功能 Agent 选择器且层级高于问问 Hub 面板', popupInfo.hasBackendSelect && popupInfo.popZ > popupInfo.panelZ, popupInfo);

    // 6b. 恢复 .cac.json 后在真实「选模型」弹窗下拉里选中补全模型并保存，下次提问按所选模型作答（P1-1 端到端闭环）
    fs.writeFileSync(path.join(home, '.cac.json'), j({
      enterpriseModelOptionsCacheV3_5: [
        { value: 'GLM-5.3-Auto', label: 'GLM-5.3 Auto' },
        { value: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash' },
      ],
    }), 'utf8');
    await main.eval(`(() => {
      const sel = document.querySelector('.fa-popup [data-fa-row="help"] [data-fa-backend]');
      sel.value = 'codeagent';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await until(() => main.eval(`(() => {
      const mSel = document.querySelector('.fa-popup [data-fa-row="help"] [data-fa-model]');
      return mSel && !mSel.disabled && [...mSel.options].some(o => o.value === 'deepseek-v4.1-flash-1017');
    })()`), '选模型下拉刷出补全模型列表', 15000);
    await main.eval(`(() => {
      const mSel = document.querySelector('.fa-popup [data-fa-row="help"] [data-fa-model]');
      mSel.value = 'deepseek-v4.1-flash-1017';
      mSel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const savedMsg = await until(() => main.eval(`(() => {
      const msg = document.querySelector('.fa-popup [data-fa-message]')?.textContent || '';
      return /已保存/.test(msg) ? msg : '';
    })()`), '选模型下拉保存成功回执', 15000);
    record('从「选模型」真实下拉保存补全的 CodeAgent 模型不报错并显示已保存', /已保存/.test(savedMsg), { savedMsg });
    await main.eval(`(() => {
      const p = document.getElementById('help-ask-panel');
      const ta = p.querySelector('textarea');
      ta.value = '快捷键列表在哪看？';
      p.querySelector('[data-ha="send"]').click();
    })()`);
    const ansText2 = await until(() => main.eval(`(() => {
      const nodes = [...document.querySelectorAll('#help-ask-panel .ask-a')];
      const hit = nodes.map(n => n.textContent || '').find(t => /deepseek-v4\\.1-flash-1017/.test(t));
      return hit || '';
    })()`), '选模型后重新提问返回新模型答案', 30000);
    record('选好模型后再次提问按用户所选模型成功作答', /deepseek-v4\.1-flash-1017/.test(ansText2), { ansText2 });

    await main.close(); await pet.close(); main = null; pet = null;
    await gracefulQuit(hub, { timeoutMs: 30000 }); hub = null;

    // 7. 零真实凭据审计
    const walkFiles = dir => {
      const out = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walkFiles(full));
        else out.push(full);
      }
      return out;
    };
    const credFiles = walkFiles(root).filter(p => /credentials\.json$|free-?key.*\.json$/i.test(p));
    record('隔离测试全程零真实凭据落盘', credFiles.length === 0, { credFiles });

    console.log('ALL_PASSED ' + j({ total: checks.length, checks: checks.map(c => c.name) }));
  } finally {
    try { await main?.close(); } catch {}
    try { await pet?.close(); } catch {}
    try { if (hub) await gracefulQuit(hub, { timeoutMs: 20000 }); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); } catch {}
  }
})().catch(err => {
  console.error('E2E_FAILED', err && err.stack || err);
  if (err && err.logTail) console.error('LOG_TAIL:\n' + err.logTail);
  process.exit(1);
});
