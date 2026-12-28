'use strict';
// #2990 群聊成员思考强度：真机界面检查与 1440×900 截图驱动（只读 UI 验证，不发模型请求）。
// 参照 tests/e2e-member-detail-cdp.js：隔离 Hub、全新数据目录、空用户目录、夹具 CLI。
// 预置公司版部门 API 网关配置：
//   - Claude 模型 1（claude-sonnet-4-6）：catalog.json 声明 endpoints 含 anthropic -> claudeRouteOf 返回 route=native -> 能选；
//   - Claude 模型 2（deepseek-v4.1-flash）：claudeChatOnly 标为转 chat -> claudeRouteOf 返回 chat-manual -> 不支持；
//   - Codex 模型（deepseek-v4.1-flash）：走部门 API 网关 -> 不支持。
// 检查两处界面：
//   1. 建群面板成员卡的「更多设置」（#group-member-dialog）；
//   2. 建好群后成员的「详细配置」（#member-detail-modal）。
// 运行：node tests/e2e-20261223-group-member-effort-2990-cdp.js
// 产物目录：HUB_E2E_ARTIFACT_DIR（默认 artifacts/20261223-group-member-effort-2990）
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const MODEL_NATIVE = 'claude-sonnet-4-6';
const MODEL_CHAT = 'deepseek-v4.1-flash';
const GW_NATIVE = 'gw:' + MODEL_NATIVE;
const GW_CHAT = 'gw:' + MODEL_CHAT;
const UNSUPPORTED_TEXT = '这条线路不支持调思考强度';
const EXPECTED_CLAUDE_EFFORTS = Object.freeze(['max', 'xhigh', 'high', 'medium', 'low']);
const FAKE_ENCRYPTED_KEY = Buffer.from('fake-gateway-key-e2e-2990').toString('base64');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// 隔离测试环境与部门 API 网关预置（脚本 1 与脚本 2 共用）。
// 网关 baseURL 指向 127.0.0.1 未监听的死端口，Key 为假值，环境变量清空全部真实令牌，不发出任何模型请求。
async function prepareIsolatedEffortEnv({ prefix = 'hub-2990-effort-' } = {}) {
  const deadPort = await freePort();
  const origin = `http://127.0.0.1:${deadPort}`;
  const baseURL = `${origin}/v1`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const fakeBin = path.join(home, 'fixture-bin');
  const traces = path.join(root, 'launch-traces');
  const claudeDir = path.join(root, 'claude');
  const codexDir = path.join(root, 'codex');
  const codeagentDir = path.join(root, 'codeagent');
  const apiGwDir = path.join(data, 'api-gateway');
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');

  for (const dir of [
    home, data, fakeBin, traces, claudeDir, codexDir, codeagentDir, apiGwDir,
    path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Claude 配置目录初始化（避免首次引导干扰，不含任何账号凭据）。
  fs.writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    theme: 'light',
    bypassPermissionsModeAccepted: true,
    numStartups: 5,
  }, null, 2));

  // 1) <dataDir>/config.json（core/company-api-config.js）：Claude 与 Codex 均走部门 API 网关（backend=proxy, upstream=gateway）。
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    providers: {
      claude: { backend: 'proxy', upstream: 'gateway', model: MODEL_NATIVE },
      codex: { backend: 'proxy', upstream: 'gateway', model: MODEL_CHAT },
    },
  }, null, 2));

  // 2) <dataDir>/api-gateway/gateway.json（core/api-gateway.js）：
  //    两个模型都在 enabledModels；MODEL_CHAT 放进 claudeChatOnly，确保 claudeRouteOf 返回 chat-manual（转 chat，不支持思考强度）。
  fs.writeFileSync(path.join(apiGwDir, 'gateway.json'), JSON.stringify({
    baseURL,
    encryptedKey: FAKE_ENCRYPTED_KEY,
    model: MODEL_NATIVE,
    models: [MODEL_NATIVE, MODEL_CHAT],
    enabledModels: [MODEL_NATIVE, MODEL_CHAT],
    claudeChatOnly: [MODEL_CHAT],
  }, null, 2));

  // 3) <dataDir>/api-gateway/catalog.json（core/api-gateway-catalog.js + core/api-gateway.js nativeMessages / claudeRouteOf）：
  //    origin 与 baseURL 一致；MODEL_NATIVE 声明 endpoints 含 anthropic -> nativeMessages 包含它 -> claudeRouteOf 返回 { route: 'native' }。
  fs.writeFileSync(path.join(apiGwDir, 'catalog.json'), JSON.stringify({
    schema: 1,
    at: Date.now(),
    origin,
    groups: {},
    models: [
      { id: MODEL_NATIVE, groups: [], endpoints: ['anthropic', 'openai'], tags: [], description: '', context: 200000, chat: true },
      { id: MODEL_CHAT, groups: [], endpoints: ['openai'], tags: [], description: '', context: 128000, chat: true },
    ],
  }, null, 2));

  // 夹具 CLI（纯 ASCII，兼容 Windows PowerShell 5.1）：
  // - --version / -v：直接返回版本，不写 trace；
  // - --help / -h：输出完整参数表（含 --effort 五档与 --settings 等，供 core/cli-capabilities.js 探测），不写 trace；
  // - 真正会话启动：把完整参数（args 字符串 + argv 数组）追加写进 HUB_MEMBER_TRACE_OUT/<kind>.jsonl，不连任何模型。
  fs.writeFileSync(path.join(fakeBin, 'member-cli.ps1'), [
    'param([string]$Kind, [Parameter(ValueFromRemainingArguments=$true)][string[]]$Rest)',
    "if ($Rest -contains '--version' -or $Rest -contains '-v') {",
    "  if ($Kind -eq 'codex') { Write-Output 'codex-cli 0.164.0' } else { Write-Output '2.1.322 (Claude Code)' }",
    '  exit 0',
    '}',
    "if ($Rest -contains '--help' -or $Rest -contains '-h') {",
    "  if ($Kind -eq 'codex') {",
    "    Write-Output 'Usage: codex [OPTIONS] [PROMPT]'",
    '  } else {',
    "    Write-Output @'",
    'Usage: claude [options] [command] [prompt]',
    '  --model <model>',
    '  --effort <level>  (choices: "low", "medium", "high", "xhigh", "max")',
    '  --permission-mode <mode>  (choices: "acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan")',
    '  --settings <file-or-json>',
    '  --mcp-config <configs...>',
    '  --strict-mcp-config',
    '  --add-dir <directories...>',
    '  --append-system-prompt-file <file>',
    '  --system-prompt-file <file>',
    '  --session-id <uuid>',
    '  -r, --resume [value]',
    '  --continue',
    '  --fork-session',
    '  --setting-sources <sources>',
    '  --no-chrome',
    '  --disable-slash-commands',
    '  --tools <tools>',
    "'@",
    '  }',
    '  exit 0',
    '}',
    '$utf8 = New-Object Text.UTF8Encoding($false)',
    '$argvList = New-Object System.Collections.ArrayList',
    'foreach ($item in $Rest) { [void]$argvList.Add([string]$item) }',
    '$record = @{ args = ($Rest -join \' \'); argv = $argvList; at = (Get-Date).ToUniversalTime().ToString(\'o\') }',
    '$line = ($record | ConvertTo-Json -Compress -Depth 4) + [Environment]::NewLine',
    "[IO.File]::AppendAllText((Join-Path $env:HUB_MEMBER_TRACE_OUT ($Kind + '.jsonl')), $line, $utf8)",
    "Write-Host 'member fixture ready'",
    'while ($true) {',
    '  $inputLine = [Console]::In.ReadLine()',
    '  if ($null -eq $inputLine) { break }',
    "  if ($inputLine.Trim() -eq '/exit') { break }",
    '}',
  ].join('\r\n'));

  for (const kind of ['claude', 'codex']) {
    fs.writeFileSync(
      path.join(fakeBin, kind + '.cmd'),
      `@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0member-cli.ps1" -Kind ${kind} %*\r\n`
    );
  }

  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const env = {
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'),
    HUB_MEMBER_TRACE_OUT: traces,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData/Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home,
    CLAUDE_HUB_E2E_FAKE_HOME: '1',
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    CODEX_HOME: codexDir,
    CLAUDE_CONFIG_DIR: claudeDir,
    AI_HUB_CODEAGENT_CONFIG_DIR: codeagentDir,
    AI_HUB_CODEAGENT_SERVE: '0',
    // 隔离环境里开启反代 mock，避免反代启动时去找本机真实 CodeAgent / 上游签名初始化。
    AI_HUB_COMPANY_PROXY_MOCK: '1',
    CLAUDE_HUB_ASSISTANT_TIMER: '0',
    CLAUDE_HUB_COMPANY_ASSISTANT: '0',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    OPENAI_API_KEY: '',
    OPENAI_BASE_URL: '',
    HUB_CODEX_API_KEY: '',
    HUB_CLAUDE_API_KEY: '',
    AI_HUB_TOKEN_PLAN_KEY: '',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
  };

  return { root, home, data, fakeBin, traces, deadPort, origin, baseURL, env };
}

function readTraces(tracesDir, kind) {
  try {
    return fs.readFileSync(path.join(tracesDir, kind + '.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .filter(entry => !/(^|\s)(--help|-h|--version|-v)(\s|$)/.test(entry.args || ''));
  } catch {
    return [];
  }
}

function tokenizeArgs(entry) {
  if (Array.isArray(entry?.argv) && entry.argv.length) return entry.argv.map(String);
  const raw = String(entry?.args || '').trim();
  if (!raw) return [];
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw))) tokens.push(m[1] ?? m[2] ?? m[3]);
  return tokens;
}

function extractFlagValue(entry, flag) {
  const tokens = tokenizeArgs(entry);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === flag && i + 1 < tokens.length) return tokens[i + 1];
    if (tokens[i].startsWith(flag + '=')) return tokens[i].slice(flag.length + 1);
  }
  return null;
}

function createCdpHelpers(cdp, { out = null, screenshots = null } = {}) {
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await cdp.eval(expression).catch(() => false)) return;
      await sleep(120);
    }
    throw new Error('Timeout: ' + label);
  }

  async function click(selector) {
    const point = await cdp.eval(`(() => {
      const e = document.querySelector(${JSON.stringify(selector)});
      if (!e) throw Error('Missing control: ' + ${JSON.stringify(selector)});
      e.scrollIntoView({ block: 'center' });
      const r = e.getBoundingClientRect();
      if (!r.width || !r.height) throw Error('Hidden control: ' + ${JSON.stringify(selector)});
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }

  async function choose(selector, value) {
    return cdp.eval(`(() => {
      const e = document.querySelector(${JSON.stringify(selector)});
      if (!e) throw Error('Missing select: ' + ${JSON.stringify(selector)});
      const ok = [...e.options].some(o => o.value === ${JSON.stringify(value)} && !o.disabled);
      if (!ok) throw Error('No such option ' + ${JSON.stringify(value)} + ' in ' + [...e.options].map(o => o.value).join(','));
      e.focus();
      e.value = ${JSON.stringify(value)};
      e.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }

  async function escKey() {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  }

  async function shot(name) {
    if (!out) return null;
    await sleep(250);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const fileName = name + '.png';
    fs.writeFileSync(path.join(out, fileName), Buffer.from(image.data, 'base64'));
    if (Array.isArray(screenshots)) screenshots.push(fileName);
    return fileName;
  }

  const slotSel = i => `#meeting-create-modal .mcm-slot[data-slot="${i}"]`;
  const dlgOpen = `(() => { const d = document.getElementById('group-member-dialog'); return !!d && !d.hidden; })()`;
  const dlgClosed = `(() => { const d = document.getElementById('group-member-dialog'); return !d || d.hidden; })()`;

  async function openGroupPanel() {
    await cdp.eval(`document.querySelectorAll('dialog[open]').forEach(d => { try { d.close(); } catch {} }); true`).catch(() => {});
    const menuOpen = await cdp.eval(`(() => { const m = document.getElementById('new-session-menu'); return !!m && getComputedStyle(m).display !== 'none'; })()`).catch(() => false);
    if (!menuOpen) {
      await click('#btn-new');
      await until(`getComputedStyle(document.getElementById('new-session-menu')).display !== 'none'`, 'launch center open', 30000);
    }
    // 等 Claude / Codex 检测落定，避免切到群聊页时被标为未安装。
    await until(`document.querySelector('.new-session-option[data-kind="claude"]')?.dataset.installed === '1'`, 'claude detected', 30000).catch(() => {});
    await until(`document.querySelector('.new-session-option[data-kind="codex"]')?.dataset.installed === '1'`, 'codex detected', 30000).catch(() => {});
    // 启动中心 F1 首次打开会重排一次：稍等再点「群聊」页签。
    await sleep(1000);
    const groupVisible = await cdp.eval(`(() => { const m = document.getElementById('meeting-create-modal'); return !!m && getComputedStyle(m).display !== 'none'; })()`).catch(() => false);
    if (!groupVisible) {
      await click('.lc-f1-tabs [data-launch-intent="group"], [data-launch-intent="group"]');
    }
    await until(`(() => { const m = document.getElementById('meeting-create-modal'); return !!m && getComputedStyle(m).display !== 'none' && m.querySelectorAll('.mcm-slot').length >= 1; })()`, 'group panel ready', 40000);
    await cdp.eval(`window.WorkspaceController.loadSessionDefaults().then(() => true, () => true)`).catch(() => {});
    await sleep(1200);
  }

  async function ensureSlotCount(targetCount, addKind = 'claude') {
    for (let guard = 0; guard < 12; guard++) {
      const count = await cdp.eval(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length`);
      if (count === targetCount) return;
      if (count < targetCount) {
        const hasKindBtn = await cdp.eval(`!!document.querySelector('#meeting-create-modal [data-mcm-add-kind="${addKind}"]:not([aria-disabled="true"])')`);
        if (hasKindBtn) await click(`#meeting-create-modal [data-mcm-add-kind="${addKind}"]`);
        else await click('#mcm-add-member');
        await until(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length === ${count + 1}`, `slot added (${count + 1})`, 10000);
      } else {
        await click(`#meeting-create-modal .mcm-slot[data-slot="${count - 1}"] [data-remove-member]`);
        await until(`document.querySelectorAll('#meeting-create-modal .mcm-slot').length === ${count - 1}`, `slot removed (${count - 1})`, 10000);
      }
      await sleep(150);
    }
    throw new Error(`Failed to reach slot count ${targetCount}`);
  }

  async function openMemberDialog(index) {
    await click(`${slotSel(index)} .mcm-f2-card`);
    await until(dlgOpen, `group-member-dialog open (slot ${index})`, 8000);
    await until(`!document.querySelector('#group-member-dialog .gmd-loading')`, `models loaded (slot ${index})`, 30000).catch(() => {});
    await sleep(150);
  }

  async function closeMemberDialog() {
    if (await cdp.eval(dlgClosed).catch(() => true)) return;
    await escKey();
    try {
      await until(dlgClosed, 'group-member-dialog closed by Esc', 4000);
    } catch {
      await click('#group-member-dialog .gmd-done');
      await until(dlgClosed, 'group-member-dialog closed by done', 5000);
    }
    await sleep(120);
  }

  async function ensureMoreExpanded() {
    const needClick = await cdp.eval(`(() => {
      const more = document.querySelector('#group-member-dialog .gmd-more');
      const btn = document.querySelector('#group-member-dialog .gmd-more-btn');
      return !!more && more.hidden && !!btn && !btn.hidden;
    })()`);
    if (needClick) {
      await click('#group-member-dialog .gmd-more-btn');
      await until(`!document.querySelector('#group-member-dialog .gmd-more')?.hidden`, 'gmd-more expanded', 5000);
    }
    await sleep(150);
  }

  // 在已打开或未打开的 group-member-dialog 里，把指定槽位设成目标 AI 种类与模型。
  async function configureSlot(index, { kind, modelValue, keepOpen = true } = {}) {
    if (await cdp.eval(dlgClosed)) await openMemberDialog(index);
    const curKind = await cdp.eval(`document.querySelector('#group-member-dialog .gmd-left .new-session-option.selected')?.dataset.gmdKind || ''`);
    if (kind && curKind !== kind) {
      await until(`!!document.querySelector('#group-member-dialog .gmd-left [data-gmd-kind="${kind}"]')`, `kind button ${kind}`, 10000);
      await click(`#group-member-dialog .gmd-left [data-gmd-kind="${kind}"]`);
      await until(`document.querySelector('#group-member-dialog .gmd-left .new-session-option.selected')?.dataset.gmdKind === ${JSON.stringify(kind)}`, `kind selected ${kind}`, 10000);
      await until(`!document.querySelector('#group-member-dialog .gmd-loading')`, `models loaded for ${kind}`, 30000).catch(() => {});
      await sleep(150);
    }
    if (modelValue !== undefined) {
      await until(`(() => { const s = document.querySelector('#group-member-dialog .gmd-model'); return !!s && [...s.options].some(o => o.value === ${JSON.stringify(modelValue)}); })()`, `model option ${modelValue}`, 20000);
      const curModel = await cdp.eval(`document.querySelector('#group-member-dialog .gmd-model')?.value || ''`);
      if (curModel !== modelValue) {
        await choose('#group-member-dialog .gmd-model', modelValue);
        await until(`document.querySelector('#group-member-dialog .gmd-model')?.value === ${JSON.stringify(modelValue)}`, `model chosen ${modelValue}`, 8000);
        await sleep(150);
      }
    }
    if (!keepOpen) await closeMemberDialog();
  }

  return {
    until, click, choose, escKey, shot, slotSel, dlgOpen, dlgClosed,
    openGroupPanel, ensureSlotCount, openMemberDialog, closeMemberDialog, ensureMoreExpanded, configureSlot,
  };
}

// 读取 group-member-dialog 当前页面的滚动、思考强度控件 / 说明文字与截断信息。
async function inspectGmdEffort(cdp, { kind, modelId }) {
  return cdp.eval(`(() => {
    const dialog = document.querySelector('#group-member-dialog .gmd-dialog');
    const right = dialog?.querySelector('.gmd-right');
    const scrollBox = dialog?.querySelector('.gmd-scroll');
    const row = dialog?.querySelector('[data-gmd-row="effort"]');
    const label = row?.querySelector('.lc-f1-lbl')?.textContent?.trim() || '';
    const cell = row?.querySelector('.lc-f1-cell') || null;
    const ctrl = row?.querySelector('[data-gmd-key="effort"]') || null;
    const note = row?.querySelector('[data-gmd-note="effort"]') || null;
    const forbidden = row ? [...row.querySelectorAll('select, button, input, [disabled], [aria-disabled="true"]')] : [];
    const schemaField = (() => {
      try {
        return window.WorkspaceController.memberLaunchFields(${JSON.stringify(kind)}, { kind: ${JSON.stringify(kind)}, model: ${JSON.stringify(modelId)}, companyGatewayId: 'default' })
          .fields.find(f => f.key === 'effort') || null;
      } catch { return null; }
    })();

    let options = [];
    let controlKind = null;
    let enabledOptionCount = 0;
    let selectedValue = null;
    if (ctrl) {
      if (ctrl.tagName === 'SELECT') {
        controlKind = 'select';
        options = [...ctrl.options].map(o => ({ value: o.value, disabled: o.disabled }));
        enabledOptionCount = options.filter(o => !o.disabled).length;
        selectedValue = ctrl.value;
      } else if (ctrl.getAttribute('role') === 'radiogroup') {
        controlKind = 'radiogroup';
        const btns = [...ctrl.querySelectorAll('button[role="radio"][data-gmd-value]')];
        options = btns.map(b => ({ value: b.dataset.gmdValue, disabled: b.disabled, checked: b.getAttribute('aria-checked') === 'true' }));
        enabledOptionCount = options.filter(o => !o.disabled).length;
        selectedValue = (options.find(o => o.checked) || {}).value ?? null;
      }
    }

    let noteMetrics = null;
    if (note) {
      const cs = getComputedStyle(note);
      const cellCs = cell ? getComputedStyle(cell) : null;
      const range = document.createRange();
      range.selectNodeContents(note);
      const rangeRect = range.getBoundingClientRect();
      const noteRect = note.getBoundingClientRect();
      const dialogRect = dialog.getBoundingClientRect();
      noteMetrics = {
        text: note.textContent.trim(),
        scrollWidth: note.scrollWidth,
        clientWidth: note.clientWidth,
        cellScrollWidth: cell ? cell.scrollWidth : 0,
        cellClientWidth: cell ? cell.clientWidth : 0,
        textOverflow: cs.textOverflow,
        cellTextOverflow: cellCs ? cellCs.textOverflow : '',
        rangeWidth: Math.round(rangeRect.width * 10) / 10,
        elWidth: Math.round(noteRect.width * 10) / 10,
        lineCount: range.getClientRects().length,
        rightEdgeOk: noteRect.right <= dialogRect.right + 1,
      };
    }

    const dialogRect = dialog ? dialog.getBoundingClientRect() : { height: 0 };
    return {
      surface: 'group-member-dialog',
      modelValue: dialog?.querySelector('.gmd-model')?.value || '',
      scroll: {
        dialogScroll: dialog ? dialog.scrollHeight : -1,
        dialogClient: dialog ? dialog.clientHeight : -1,
        rightScroll: right ? right.scrollHeight : -1,
        rightClient: right ? right.clientHeight : -1,
        scrollBoxScroll: scrollBox ? scrollBox.scrollHeight : -1,
        scrollBoxClient: scrollBox ? scrollBox.clientHeight : -1,
        dialogHeight: Math.round(dialogRect.height),
        viewportHeight: window.innerHeight,
      },
      rowExists: !!row,
      rowVisible: !!row && row.offsetParent !== null && row.getBoundingClientRect().height > 0,
      label,
      schemaType: schemaField ? schemaField.type : null,
      controlKind,
      controlDisabled: ctrl ? !!ctrl.disabled : null,
      enabledOptionCount,
      optionValues: options.map(o => o.value),
      selectedValue,
      forbiddenCount: forbidden.length,
      forbiddenTags: forbidden.map(e => e.tagName.toLowerCase()),
      note: noteMetrics,
    };
  })()`);
}

// 读取 member-detail-modal 当前页面的滚动、思考强度控件 / 说明文字与截断信息。
async function inspectMdmEffort(cdp) {
  return cdp.eval(`(() => {
    const overlay = document.getElementById('member-detail-modal');
    const dialog = overlay?.querySelector('.mdm-dialog');
    const body = dialog?.querySelector('.mdm-body');
    const panel = dialog?.querySelector('.mdm-panel:not([hidden])');
    const row = panel?.querySelector('[data-field="effort"]') || null;
    const label = row?.querySelector('.mdm-label')?.textContent?.trim() || '';
    const controlWrap = row?.querySelector('.mdm-control') || null;
    const select = row?.querySelector('select[data-key="effort"]') || null;
    const note = row?.querySelector('[data-note="effort"]') || null;
    const forbidden = row ? [...row.querySelectorAll('select, button, input, [disabled], [aria-disabled="true"]')] : [];

    let noteMetrics = null;
    if (note) {
      const cs = getComputedStyle(note);
      const wrapCs = controlWrap ? getComputedStyle(controlWrap) : null;
      const range = document.createRange();
      range.selectNodeContents(note);
      const rangeRect = range.getBoundingClientRect();
      const noteRect = note.getBoundingClientRect();
      const dialogRect = dialog.getBoundingClientRect();
      noteMetrics = {
        text: note.textContent.trim(),
        scrollWidth: note.scrollWidth,
        clientWidth: note.clientWidth,
        cellScrollWidth: controlWrap ? controlWrap.scrollWidth : 0,
        cellClientWidth: controlWrap ? controlWrap.clientWidth : 0,
        textOverflow: cs.textOverflow,
        cellTextOverflow: wrapCs ? wrapCs.textOverflow : '',
        rangeWidth: Math.round(rangeRect.width * 10) / 10,
        elWidth: Math.round(noteRect.width * 10) / 10,
        lineCount: range.getClientRects().length,
        rightEdgeOk: noteRect.right <= dialogRect.right + 1,
      };
    }

    const dialogRect = dialog ? dialog.getBoundingClientRect() : { height: 0 };
    return {
      surface: 'member-detail-modal',
      modelValue: panel?.querySelector('select[data-key="model"]')?.value || '',
      scroll: {
        dialogScroll: dialog ? dialog.scrollHeight : -1,
        dialogClient: dialog ? dialog.clientHeight : -1,
        bodyScroll: body ? body.scrollHeight : -1,
        bodyClient: body ? body.clientHeight : -1,
        dialogHeight: Math.round(dialogRect.height),
        viewportHeight: window.innerHeight,
      },
      rowExists: !!row,
      rowVisible: !!row && row.offsetParent !== null && row.getBoundingClientRect().height > 0,
      label,
      controlKind: select ? 'select' : null,
      controlDisabled: select ? !!select.disabled : null,
      enabledOptionCount: select ? [...select.options].filter(o => !o.disabled).length : 0,
      optionValues: select ? [...select.options].map(o => o.value) : [],
      selectedValue: select ? select.value : null,
      forbiddenCount: forbidden.length,
      forbiddenTags: forbidden.map(e => e.tagName.toLowerCase()),
      note: noteMetrics,
    };
  })()`);
}

function recordSurfaceChecks(check, prefix, info, { supported }) {
  // 1. 弹窗没有纵向滚动
  const s = info.scroll || {};
  const noScroll = info.surface === 'group-member-dialog'
    ? (s.dialogScroll <= s.dialogClient + 1
      && s.rightScroll <= s.rightClient + 1
      && s.scrollBoxScroll <= s.scrollBoxClient + 1
      && s.dialogHeight <= s.viewportHeight)
    : (s.dialogScroll <= s.dialogClient + 1
      && s.bodyScroll <= s.bodyClient + 1
      && s.dialogHeight <= s.viewportHeight);
  check(`${prefix}：弹窗无纵向滚动`, noScroll, s);

  // 2. 「思考强度」这一项存在且可见
  check(`${prefix}：「思考强度」项存在且可见`, info.rowExists && info.rowVisible && info.label === '思考强度', {
    rowExists: info.rowExists, rowVisible: info.rowVisible, label: info.label, modelValue: info.modelValue,
  });

  if (supported) {
    // 3a. 能选状态：
    //   - member-detail-modal 固定渲染 <select data-key="effort">；
    //   - group-member-dialog 对 memberLaunchFields 返回的 type='select' 字段，在选项 ≤ 6 且短标签时按 controlHtml 渲染成分段单选按钮（role="radiogroup"），否则渲染 <select>。
    const isSelectable = info.surface === 'member-detail-modal'
      ? (info.controlKind === 'select' && info.controlDisabled === false && info.enabledOptionCount === EXPECTED_CLAUDE_EFFORTS.length)
      : (info.schemaType === 'select'
        && (info.controlKind === 'select' || info.controlKind === 'radiogroup')
        && info.controlDisabled === false
        && info.enabledOptionCount === EXPECTED_CLAUDE_EFFORTS.length);
    const hasAllLevels = EXPECTED_CLAUDE_EFFORTS.every(v => (info.optionValues || []).includes(v));
    check(`${prefix}：能选状态提供思考强度选择器（5 档齐全且未禁用）`, isSelectable && hasAllLevels, {
      schemaType: info.schemaType ?? 'select',
      controlKind: info.controlKind,
      controlDisabled: info.controlDisabled,
      optionValues: info.optionValues,
      selectedValue: info.selectedValue,
    });
  } else {
    // 3b. 不支持状态：一行说明文字，且没有任何 select / button / input / disabled 控件
    const n = info.note;
    check(
      `${prefix}：不支持状态显示「${UNSUPPORTED_TEXT}」且无 select/button/disabled 控件`,
      !!n && n.text === UNSUPPORTED_TEXT && info.forbiddenCount === 0,
      { noteText: n?.text ?? null, forbiddenCount: info.forbiddenCount, forbiddenTags: info.forbiddenTags }
    );
    // 4. 说明文字没有被截断
    const notTruncated = !!n
      && n.clientWidth > 0
      && n.scrollWidth <= n.clientWidth + 1
      && n.cellScrollWidth <= n.cellClientWidth + 1
      && n.textOverflow !== 'ellipsis'
      && n.cellTextOverflow !== 'ellipsis'
      && n.rangeWidth <= n.elWidth + 1
      && n.rightEdgeOk === true;
    check(`${prefix}：说明文字完整未被截断`, notTruncated, n);
  }
}

async function main() {
  const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/20261223-group-member-effort-2990');
  fs.mkdirSync(out, { recursive: true });
  const report = {
    ok: false,
    out,
    checks: [],
    screenshots: [],
    failed: [],
    inspections: {},
  };
  const check = (name, ok, detail) => {
    const entry = { name, ok: !!ok, ...(detail === undefined ? {} : { detail }) };
    report.checks.push(entry);
    if (!entry.ok) report.failed.push(name);
  };

  // 先核对当前工作树确实是公司版（launchEffort=false）。
  const edition = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'community-edition.json'), 'utf8'));
  check('仓库 community-edition.json 为公司版且 launchEffort=false', edition.target === 'company' && edition.features?.launchEffort === false, {
    target: edition.target, launchEffort: edition.features?.launchEffort,
  });

  const fixture = await prepareIsolatedEffortEnv({ prefix: 'hub-2990-ui-' });
  report.deadGateway = fixture.baseURL;

  let hub, cdp;
  try {
    hub = await launchIsolatedHub({
      dataDir: fixture.data,
      port: await freePort(),
      label: '2990-effort-ui',
      extraEnv: fixture.env,
    });
    cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
    const ui = createCdpHelpers(cdp, { out, screenshots: report.screenshots });

    await ui.until('!!window.WorkspaceController && !!window.openMeetingCreateModal && !!window.MemberDetailModal && !!window.WorkspaceController.memberLaunchFields', 'renderer ready', 45000);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // 1. 建群面板：配 3 位成员（slot 0 = Claude 直通能选、slot 1 = Claude 转 chat 不支持、slot 2 = Codex 走网关不支持）。
    await ui.openGroupPanel();
    await ui.ensureSlotCount(3, 'claude');

    const gmdCases = [
      { slot: 0, id: 'gmd-claude-supported', label: '建群更多设置-Claude直通(能选)', kind: 'claude', modelId: MODEL_NATIVE, modelValue: GW_NATIVE, supported: true },
      { slot: 1, id: 'gmd-claude-unsupported', label: '建群更多设置-Claude转chat(不支持)', kind: 'claude', modelId: MODEL_CHAT, modelValue: GW_CHAT, supported: false },
      { slot: 2, id: 'gmd-codex-unsupported', label: '建群更多设置-Codex网关(不支持)', kind: 'codex', modelId: MODEL_CHAT, modelValue: GW_CHAT, supported: false },
    ];

    for (const c of gmdCases) {
      await ui.configureSlot(c.slot, { kind: c.kind, modelValue: c.modelValue, keepOpen: true });
      await ui.ensureMoreExpanded();
      const info = await inspectGmdEffort(cdp, { kind: c.kind, modelId: c.modelId });
      report.inspections[c.id] = info;
      recordSurfaceChecks(check, c.label, info, { supported: c.supported });
      await ui.shot(`20261223-2990-${c.id}-1440`);
      await ui.closeMemberDialog();
    }

    // 2. 建好群后，逐一打开 3 位成员的「详细配置」（#member-detail-modal）检查并截图。
    // 1440 × 900：开群按钮中心曾被右下角的通知操作栏截走。用真实通知组件固化位置，
    // 同时验证不是删掉通知、提前代点或把开群操作改成脚本调用才通过。
    const notice = '[data-notice-key="group-launch-overlap"]';
    const hit = await cdp.eval(`(() => {
      const { showHubNotice } = require('../renderer/ui-feedback');
      showHubNotice({ key: 'group-launch-overlap', title: '会话提醒', text: '有一个会话需要处理',
        actions: [{ label: '查看' }], timeoutMs: 0 });
      const button = document.querySelector('#meeting-create-modal .mcm-create');
      button.scrollIntoView({ block: 'center' });
      const r = button.getBoundingClientRect();
      const target = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { ok: !!target && button.contains(target), target: target?.className,
        menu: getComputedStyle(document.querySelector('#new-session-menu')).zIndex,
        expanded: document.querySelector('#btn-new')?.getAttribute('aria-expanded') };
    })()`);
    check('有通知时点击开群按钮中心仍命中按钮', hit.ok, hit);
    if (!hit.ok) throw new Error('开群被其他区域遮挡 ' + JSON.stringify(hit));
    await ui.click('#meeting-create-modal .mcm-create');
    await ui.until(`!!document.getElementById('mr-btn-add-sub')`, 'meeting room open', 60000);
    await ui.until(`!!document.querySelector(${JSON.stringify(notice)})`, 'notice retained', 5000);
    await ui.until(`document.querySelector(${JSON.stringify(notice)})?.getBoundingClientRect().bottom <=
      document.getElementById('mr-input-row').getBoundingClientRect().top`, 'notice clears group composer', 5000);
    check('开群后通知不遮住群聊输入区', true);

    const meeting = await cdp.eval(`require('electron').ipcRenderer.invoke('get-meetings').then(list => list.at(-1))`);
    const sids = Array.isArray(meeting?.subSessions) ? meeting.subSessions : [];
    check('建群成功并生成 3 位成员会话', sids.length === 3, {
      meetingId: meeting?.id || null,
      subCount: sids.length,
      slotSpecs: (meeting?.slotSpecs || []).map(s => ({ kind: s?.kind, model: s?.model, companyGatewayId: s?.companyGatewayId })),
    });

    const mdmCases = [
      { index: 0, id: 'mdm-claude-supported', label: '群内详细配置-Claude直通(能选)', supported: true },
      { index: 1, id: 'mdm-claude-unsupported', label: '群内详细配置-Claude转chat(不支持)', supported: false },
      { index: 2, id: 'mdm-codex-unsupported', label: '群内详细配置-Codex网关(不支持)', supported: false },
    ];

    for (const c of mdmCases) {
      const sid = sids[c.index];
      if (!sid) {
        check(`${c.label}：存在成员会话`, false, { index: c.index, sids });
        continue;
      }
      await ui.until(`!!document.querySelector('.composer-member-detail[data-member-detail="${sid}"]')`, `member gear ${sid}`, 25000);
      // 成员齿轮按钮收在「AI 设置」气泡里，先展开。
      const needMembersMenu = await cdp.eval(`!!document.querySelector('[data-group-menu="members"]') && document.querySelector('#mr-composer-menu-members')?.hidden !== false`);
      if (needMembersMenu) {
        await ui.click('[data-group-menu="members"]');
        await ui.until(`document.querySelector('#mr-composer-menu-members')?.hidden === false`, 'members popover open', 5000);
      }
      await ui.click(`.composer-member-detail[data-member-detail="${sid}"]`);
      await ui.until(`(() => { const o = document.getElementById('member-detail-modal'); return !!o && !o.hidden && !o.querySelector('.mdm-empty') && !!o.querySelector('[data-field="effort"]'); })()`, `member-detail-modal ready (${c.id})`, 20000);
      // 确保停在「模型与思考」页签。
      const onModelTab = await cdp.eval(`document.querySelector('#member-detail-modal .mdm-tab[data-tab="model"]')?.classList.contains('selected') !== false`);
      if (!onModelTab) {
        await ui.click('#member-detail-modal .mdm-tab[data-tab="model"]');
        await sleep(150);
      }
      const info = await inspectMdmEffort(cdp);
      report.inspections[c.id] = info;
      recordSurfaceChecks(check, c.label, info, { supported: c.supported });
      await ui.shot(`20261223-2990-${c.id}-1440`);
      await ui.click('#member-detail-modal .mdm-cancel');
      await ui.until(`document.getElementById('member-detail-modal')?.hidden === true`, `member-detail-modal closed (${c.id})`, 8000);
      await sleep(150);
    }
    // #3240：群聊的 AI 设置和问题目录都贴在右侧。先在有通知时检查收起输入框，再只留下菜单和目录。
    await ui.click('#mr-input-row .composer-collapse');
    await ui.until(`document.querySelector('#mr-input-row.composer-is-collapsed .composer-expand')?.getClientRects().length`, 'collapsed');
    await sleep(350);
    const collapsed = await cdp.eval(`(() => {
      const b = document.querySelector('#mr-input-row .composer-expand'), r = b.getBoundingClientRect();
      const n = document.querySelector('.hub-notice-stack').getBoundingClientRect();
      const under = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { hit: b.contains(under), gap: r.top - n.bottom, target: under?.className };
    })()`);
    check('收起群聊输入框后展开键能点，通知避开展开键', collapsed.hit && collapsed.gap >= 0, collapsed);

    await ui.click(notice + ' .hub-notice-close');
    await ui.until(`!document.querySelector(${JSON.stringify(notice)})`, 'notice can be closed', 5000);
    check('开群后原通知仍可关闭', true);
    await ui.click('#mr-input-row .composer-expand');
    await ui.until(`document.getElementById('mr-input-box')?.clientHeight > 0`, '群聊输入框展开', 6000);
    await ui.click('#mr-input-box');
    await cdp.send('Input.insertText', { text: '各自说一句当前的工作进展' });
    await ui.click('#mr-send-btn');
    await ui.until(`!!document.querySelector('#mr-question-nav:not([hidden]) .question-directory-toggle')`, '群聊问题目录出现');
    // 窄窗口时「AI 设置」与固定展开的问题目录重叠。照用户路径先悬停再固定。
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 960, height: 800, deviceScaleFactor: 1, mobile: false });
    await ui.until(`document.getElementById('mr-question-nav')?.clientHeight > 0`, '目录已显示');
    await sleep(600);
    if (await cdp.eval(`document.getElementById('mr-question-nav').classList.contains('directory-folded')`)) {
      await ui.click('#mr-question-nav .question-directory-unfold');
    }
    const hover = await cdp.eval(`(() => { const r = document.getElementById('mr-question-nav').getBoundingClientRect();
      return { x: r.right - 14, y: r.top + 80 }; })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...hover });
    await sleep(450);
    await ui.until(`document.querySelector('#mr-question-nav .question-directory-toggle')?.clientHeight > 0`, '固定按钮可见', 5000);
    if (!await cdp.eval(`document.getElementById('mr-question-nav').classList.contains('directory-pinned')`)) {
      await ui.click('#mr-question-nav .question-directory-toggle');
    }
    await ui.until(`document.getElementById('mr-question-nav').classList.contains('directory-pinned')`, '目录固定展开', 5000);
    await ui.click('[data-group-menu="members"]');
    await sleep(400);
    const overlap = await cdp.eval(`(() => {
      const menu = document.getElementById('mr-composer-menu-members'), path = document.getElementById('mr-question-nav');
      const m = menu.getBoundingClientRect(), d = path.getBoundingClientRect();
      const left = Math.max(m.left, d.left), top = Math.max(m.top, d.top);
      const width = Math.min(m.right, d.right) - left, height = Math.min(m.bottom, d.bottom) - top;
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return { width, height, onMenu: menu.contains(hit), actual: hit?.className, rows: path.hidden ? 0 : path.childElementCount };
    })()`);
    check('展开问题目录后重叠处能点 AI 设置', overlap.width > 0 && overlap.height > 0 && overlap.onMenu && overlap.rows > 0, overlap);

    if (overlap.onMenu) {
      await ui.click('#mr-composer-menu-members header button');
      await ui.until(`document.getElementById('mr-composer-menu-members').hidden`, '点击菜单右上角关闭');
      await ui.click('[data-group-menu="members"]');
    }
    const closed = await cdp.eval(`(() => {
      MeetingRoom.closeMeetingPanel();
      return { hidden: document.getElementById('mr-composer-menu-members')?.hidden,
        expanded: document.querySelector('[data-group-menu="members"]')?.getAttribute('aria-expanded') };
    })()`);
    check('离开群聊后 AI 设置菜单随面板一起关闭', closed.hidden && closed.expanded === 'false', closed);
    const separate = await cdp.eval(`(() => {
      // 与上一项的残留菜单独立，检查从首页进入的建群弹窗。
      const z = Number(getComputedStyle(document.querySelector('.hub-notice-stack')).zIndex);
      window.openMeetingCreateModal('group');
      require('../renderer/ui-feedback').showHubNotice({ key: 'standalone-overlap', title: '会话提醒', text: '有一个会话需要处理', timeoutMs: 0 });
      const modal = document.getElementById('meeting-create-modal'), stack = document.querySelector('.hub-notice-stack');
      return { z, visible: modal.clientWidth > 0 && !modal.classList.contains('mcm-embedded'),
        dialog: Number(getComputedStyle(modal).zIndex), notice: Number(getComputedStyle(stack).zIndex) };
    })()`);
    check('独立开群时通知在弹窗后方', separate.visible && separate.z === 100001 && separate.dialog > separate.notice, separate);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.eval('window.closeMeetingCreateModal()');
  } catch (error) {
    report.error = error && error.stack ? error.stack : String(error);
    if (cdp) {
      const ui = createCdpHelpers(cdp, { out, screenshots: report.screenshots });
      await ui.shot('20261223-2990-failure-1440').catch(() => {});
    }
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) {
      try { report.exit = await gracefulQuit(hub); }
      catch (error) { report.teardownError = error && error.stack ? error.stack : String(error); }
    }
    report.ok = !report.error && !report.teardownError && report.failed.length === 0 && report.checks.length > 0;
    try { fs.writeFileSync(path.join(out, '20261223-2990-ui-report.json'), JSON.stringify(report, null, 2)); } catch {}
    const summary = {
      ok: report.ok,
      checks: report.checks.map(c => ({ name: c.name, ok: c.ok })),
      screenshots: report.screenshots,
      failed: report.failed,
      ...(report.error ? { error: String(report.error).split('\n')[0] } : {}),
      ...(report.teardownError ? { teardownError: String(report.teardownError).split('\n')[0] } : {}),
    };
    console.log(JSON.stringify(summary));
    if (!report.ok) process.exitCode = 1;
  }
}

module.exports = {
  MODEL_NATIVE,
  MODEL_CHAT,
  GW_NATIVE,
  GW_CHAT,
  UNSUPPORTED_TEXT,
  EXPECTED_CLAUDE_EFFORTS,
  FAKE_ENCRYPTED_KEY,
  sleep,
  freePort,
  prepareIsolatedEffortEnv,
  readTraces,
  tokenizeArgs,
  extractFlagValue,
  createCdpHelpers,
};

if (require.main === module) {
  main();
}
