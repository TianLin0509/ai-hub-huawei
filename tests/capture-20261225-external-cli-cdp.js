'use strict';
// 外部命令行同步真界面验收（隔离数据目录、临时用户目录、隐藏窗口、零真实凭据）：
//   1) 打开「连接管理 · 公司模型」真实窗口，展开「外部命令行接入」核对默认关闭与改动清单文案并截图；
//   2) 点击开启 → 核对 ~/.claude/settings.json、~/.codex/config.toml（及 auth.json 未动）、~/.dsh/settings.yaml；
//      开启期间手改一处（往 config.toml 新增 MCP）→ 点击关闭 → 未手改文件逐字节一致（Buffer.compare === 0），手改文件保留新增项并清干净反代块；
//   3) 重置原文件后再次点击开启 → 直接退出 Hub → 重新启动 Hub → 窗口仍显示已开启 → 点击关闭 → 三份文件全部 100% 逐字节还原。
// 用法：node tests/capture-20261225-external-cli-cdp.js [--out <截图与报告目录>]
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const port = s.address().port;
    s.close(() => resolve(port));
  });
});
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

async function run() {
  const outIdx = process.argv.indexOf('--out');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ext-cli-cdp-'));
  const out = path.resolve(outIdx > 0 ? process.argv[outIdx + 1] : path.join(root, 'shots'));
  const data = path.join(root, 'data');
  const tempHome = path.join(root, 'temp-home');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(path.join(tempHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(tempHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(tempHome, '.dsh'), { recursive: true });

  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false, attendance: false }));
  // Pre-select company model proxy for Claude so CompanyProxyService starts in mock mode immediately.
  fs.writeFileSync(path.join(data, 'company-api.json'), JSON.stringify({
    providers: {
      claude: { backend: 'proxy', model: 'GLM-5' },
      codex: { backend: 'proxy', model: 'GLM-5' },
      'deepseek-acp': { backend: 'proxy', model: 'GLM-5' },
    },
  }, null, 2));

  const claudeFile = path.join(tempHome, '.claude', 'settings.json');
  const codexFile = path.join(tempHome, '.codex', 'config.toml');
  const codexAuthFile = path.join(tempHome, '.codex', 'auth.json');
  const dshFile = path.join(tempHome, '.dsh', 'settings.yaml');

  const origClaudeBytes = Buffer.from(
    '\uFEFF{\r\n    "theme": "solarized",\r\n    "permissions": {\r\n        "allow": [\r\n            "Read"\r\n        ]\r\n    }\r\n}',
    'utf8'
  );
  const origCodexBytes = Buffer.from(
    '# user custom codex config\r\nmodel = "gpt-5.1"\r\napproval_policy = "on-request"\r\n\r\n[mcp_servers.local_docs]\r\ncommand = "node"\r\nargs = ["docs.js"]\r\n',
    'utf8'
  );
  const origAuthBytes = Buffer.from('{"auth_mode":"chatgpt","tokens":{"id_token":"fixture-only"}}\r\n', 'utf8');
  const origDshBytes = Buffer.from(
    '{\r\n    "theme": "dark",\r\n    "llm-pi-ai": {\r\n        "providers": {\r\n            "custom": {\r\n                "api": "openai-completions",\r\n                "baseURL": "http://127.0.0.1:19000/v1"\r\n            }\r\n        }\r\n    }\r\n}',
    'utf8'
  );

  const seedOriginalFiles = () => {
    fs.writeFileSync(claudeFile, origClaudeBytes);
    fs.writeFileSync(codexFile, origCodexBytes);
    fs.writeFileSync(codexAuthFile, origAuthBytes);
    fs.writeFileSync(dshFile, origDshBytes);
  };
  seedOriginalFiles();

  const report = {
    startedAt: new Date().toISOString(),
    outDir: out,
    rendererErrors: [],
    uiCopy: {},
    round1: {},
    round2Restart: {},
    screenshots: [],
  };

  let hub = null;
  let c = null;

  const startHub = async label => {
    const instance = await launchIsolatedHub({
      entryPath: REPO,
      cwd: REPO,
      dataDir: data,
      port: await freePort(),
      windowMode: 'hidden',
      label,
      extraEnv: {
        CLAUDE_HUB_HOME_DIR: tempHome,
        AI_HUB_COMPANY_PROXY_MOCK: '1',
        CLAUDE_HUB_COMPANY_ASSISTANT: '0',
        CLAUDE_HUB_ASSISTANT_TIMER: '0',
        CLAUDE_HUB_FORUM_TIMER: '0',
        CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js'),
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        DEEPSEEK_API_KEY: '',
      },
    });
    const client = await connectFirstPage(instance);
    client.ws.on('message', raw => {
      try {
        const m = JSON.parse(raw);
        if (m.method === 'Runtime.exceptionThrown') {
          report.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
        }
      } catch { /* ignore */ }
    });
    await client.send('Runtime.enable');
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
    return { instance, client };
  };

  const wait = async (expr, label, timeout = 45000) => {
    const end = Date.now() + timeout;
    let lastErr = '';
    while (Date.now() < end) {
      try {
        const v = await c.eval(expr);
        if (v) return v;
      } catch (e) {
        lastErr = e.message;
      }
      await sleep(250);
    }
    throw new Error(`Timeout waiting for ${label}${lastErr ? ' (' + lastErr + ')' : ''}`);
  };

  const shot = async name => {
    await sleep(500);
    const file = path.join(out, `${name}.png`);
    const png = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(png.data, 'base64'));
    report.screenshots.push(file);
    return file;
  };

  try {
    // ================= ROUND 1: Enable -> Inspect 3 files -> Mid-session user edit -> Disable -> Byte-exact check =================
    ({ instance: hub, client: c } = await startHub('ext-cli-round1'));
    await wait('typeof window.__companyApiOpen === "function"', '__companyApiOpen ready');
    await c.eval(`void window.__companyApiOpen('claude', undefined, { mode: 'proxy' })`);
    await wait(`!!document.querySelector('form[data-proxy-form] [type="submit"]')`, 'proxy form rendered');
    // Click real "保存配置" button to persist proxy backend and launch CompanyProxyService
    await c.eval(`document.querySelector('form[data-proxy-form] [type="submit"]').click()`);
    await wait(`!!document.querySelector('[data-external-cli]')`, 'external-cli details rendered');
    await wait(
      `document.querySelector('.company-proxy-state')?.dataset?.proxyState === 'running'`,
      'mock company proxy running'
    );

    // Confirm default OFF and zero file modifications before clicking enable
    assert.equal(Buffer.compare(fs.readFileSync(claudeFile), origClaudeBytes), 0, 'claude untouched before enable');
    assert.equal(Buffer.compare(fs.readFileSync(codexFile), origCodexBytes), 0, 'codex untouched before enable');
    assert.equal(Buffer.compare(fs.readFileSync(codexAuthFile), origAuthBytes), 0, 'auth.json untouched before enable');
    assert.equal(Buffer.compare(fs.readFileSync(dshFile), origDshBytes), 0, 'dsh untouched before enable');

    // Expand <details data-external-cli> to inspect and screenshot pre-enable disclosure text
    await c.eval(`(() => { const d = document.querySelector('[data-external-cli]'); if (d && !d.open) d.querySelector('summary').click(); d?.scrollIntoView({ block: 'nearest' }); return !!d?.open; })()`);
    report.uiCopy.beforeEnable = await c.eval(`(() => {
      const btns = [...document.querySelectorAll('[data-external-cli] .company-external-cli-actions button')];
      const rects = btns.map(b => b.getBoundingClientRect());
      const gaps = [];
      for (let i = 1; i < rects.length; i++) {
        if (Math.abs(rects[i].top - rects[i - 1].top) < 8) gaps.push(Math.round(rects[i].left - rects[i - 1].right));
      }
      const what = document.querySelector('[data-external-cli-what]');
      return {
        summary: document.querySelector('[data-external-cli] > summary')?.textContent?.trim(),
        note: document.querySelector('[data-external-cli-note]')?.textContent?.trim(),
        whatSummary: what?.querySelector('summary')?.textContent?.trim(),
        whatCollapsedByDefault: what ? !what.open : false,
        buttons: btns.map(b => b.textContent.trim()),
        buttonGapsPx: gaps,
      };
    })()`);
    assert.match(report.uiCopy.beforeEnable.summary, /外部命令行接入：未开启/);
    assert.equal(
      report.uiCopy.beforeEnable.note,
      '开启后，命令行里的 Claude Code、Codex、DSH 也能用公司模型。HUB-H 关着时它们会连不上，关闭这个开关就恢复原样。'
    );
    assert.equal(report.uiCopy.beforeEnable.whatSummary, '查看会改什么');
    assert.equal(report.uiCopy.beforeEnable.whatCollapsedByDefault, true);
    assert.ok(report.uiCopy.beforeEnable.buttonGapsPx.every(g => g >= 8), 'buttons must have clear visual gap >= 8px');
    await shot('01-默认关闭与开启前两句提示');

    // Also expand "查看会改什么" to verify and screenshot the detailed file/field list
    await c.eval(`(() => { const w = document.querySelector('[data-external-cli-what]'); if (w && !w.open) w.querySelector('summary').click(); return !!w?.open; })()`);
    report.uiCopy.whatDetails = await c.eval(`document.querySelector('[data-external-cli-what]')?.innerText?.trim() || ''`);
    assert.match(report.uiCopy.whatDetails, /\.claude\/settings\.json[\s\S]*\.codex\/config\.toml[\s\S]*auth\.json[\s\S]*\.dsh\/settings\.yaml[\s\S]*卸载/);
    await shot('01b-展开查看会改什么');
    await c.eval(`(() => { const w = document.querySelector('[data-external-cli-what]'); if (w && w.open) w.querySelector('summary').click(); })()`);

    // Click "开启并同步外部配置"
    await c.eval(`document.querySelector('[data-api-action="external-cli-toggle"]').click()`);
    await wait(
      `document.querySelector('[data-external-cli] > summary')?.textContent?.includes('外部命令行接入：已开启')`,
      'external CLI enabled in UI'
    );
    report.uiCopy.afterEnable = await c.eval(`({
      summary: document.querySelector('[data-external-cli] > summary')?.textContent?.trim(),
      note: document.querySelector('[data-external-cli] .company-api-note')?.textContent?.trim(),
      status: document.querySelector('form[data-proxy-form] [role="status"], dialog [role="status"]')?.textContent?.trim(),
      buttons: [...document.querySelectorAll('[data-external-cli] button')].map(b => b.textContent.trim()),
    })`);
    await shot('02-已开启同步状态与操作按钮');

    // Inspect all 3 files while enabled
    const claudeOn = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    const codexOn = fs.readFileSync(codexFile, 'utf8');
    const dshOn = JSON.parse(fs.readFileSync(dshFile, 'utf8'));
    assert.match(claudeOn.env?.ANTHROPIC_BASE_URL || '', /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(claudeOn.theme, 'solarized');
    assert.match(codexOn, /model_provider = "company-proxy"/);
    assert.match(codexOn, /\[model_providers\.company-proxy\]/);
    assert.match(codexOn, /\[mcp_servers\.local_docs\]/);
    assert.equal(Buffer.compare(fs.readFileSync(codexAuthFile), origAuthBytes), 0, 'auth.json never touched when enabled');
    assert.match(dshOn['llm-pi-ai']?.providers?.['company-proxy']?.baseURL || '', /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(dshOn['llm-pi-ai']?.providers?.custom?.baseURL, 'http://127.0.0.1:19000/v1');

    // Mid-session user edit on config.toml (add a custom MCP server while sync is active)
    fs.appendFileSync(codexFile, '\r\n[mcp_servers.added_during_sync]\r\ncommand = "python"\r\nargs = ["-m", "mcp_demo"]\r\n', 'utf8');

    // Click "关闭并还原原配置"
    await c.eval(`document.querySelector('[data-api-action="external-cli-toggle"]').click()`);
    await wait(
      `document.querySelector('[data-external-cli] > summary')?.textContent?.includes('外部命令行接入：未开启')`,
      'external CLI disabled in UI (round 1)'
    );
    await c.eval(`(() => { const d = document.querySelector('[data-external-cli]'); if (d && !d.open) d.open = true; })()`);
    await shot('03-手改一处后关闭还原完成');

    const r1ClaudeBuf = fs.readFileSync(claudeFile);
    const r1DshBuf = fs.readFileSync(dshFile);
    const r1AuthBuf = fs.readFileSync(codexAuthFile);
    const r1CodexText = fs.readFileSync(codexFile, 'utf8');
    assert.equal(Buffer.compare(r1ClaudeBuf, origClaudeBytes), 0, 'round 1: untouched settings.json byte-for-byte restored');
    assert.equal(Buffer.compare(r1DshBuf, origDshBytes), 0, 'round 1: untouched dsh settings.yaml byte-for-byte restored');
    assert.equal(Buffer.compare(r1AuthBuf, origAuthBytes), 0, 'round 1: auth.json untouched');
    assert.doesNotMatch(r1CodexText, /company-proxy/);
    assert.match(r1CodexText, /# user custom codex config/);
    assert.match(r1CodexText, /model = "gpt-5\.1"/);
    assert.match(r1CodexText, /\[mcp_servers\.local_docs\]/);
    assert.match(r1CodexText, /\[mcp_servers\.added_during_sync\]/);

    report.round1 = {
      claudeByteExact: Buffer.compare(r1ClaudeBuf, origClaudeBytes) === 0,
      dshByteExact: Buffer.compare(r1DshBuf, origDshBytes) === 0,
      authByteExact: Buffer.compare(r1AuthBuf, origAuthBytes) === 0,
      editedCodexPreservedUserMcpAndRemovedProxy: /\[mcp_servers\.added_during_sync\]/.test(r1CodexText) && !/company-proxy/.test(r1CodexText),
    };

    // ================= ROUND 2: Re-seed -> Enable -> Quit Hub directly -> Relaunch Hub -> Disable -> All 3 Byte-exact =================
    seedOriginalFiles();
    await c.eval(`document.querySelector('[data-api-action="external-cli-toggle"]').click()`);
    await wait(
      `document.querySelector('[data-external-cli] > summary')?.textContent?.includes('外部命令行接入：已开启')`,
      'external CLI re-enabled before Hub exit'
    );

    // Quit Hub directly while external CLI sync is ON
    c.close();
    c = null;
    await gracefulQuit(hub);
    assert.equal(hub.isAlive(), false, 'Hub exited cleanly');
    hub = null;

    // Relaunch Hub cold on the same dataDir & tempHome
    ({ instance: hub, client: c } = await startHub('ext-cli-round2-relaunch'));
    await wait('typeof window.__companyApiOpen === "function"', '__companyApiOpen ready after relaunch');
    await c.eval(`void window.__companyApiOpen('claude', undefined, { mode: 'proxy' })`);
    await wait(
      `document.querySelector('[data-external-cli] > summary')?.textContent?.includes('外部命令行接入：已开启')`,
      'relaunched Hub recognizes active external CLI sync'
    );
    await wait(
      `document.querySelector('.company-proxy-state')?.dataset?.proxyState === 'running'`,
      'mock company proxy running after relaunch'
    );
    await shot('04-退出重开Hub后仍识别已开启');

    // Click "关闭并还原原配置" in the relaunched Hub
    await c.eval(`document.querySelector('[data-api-action="external-cli-toggle"]').click()`);
    await wait(
      `document.querySelector('[data-external-cli] > summary')?.textContent?.includes('外部命令行接入：未开启')`,
      'external CLI disabled after relaunch'
    );
    await c.eval(`(() => { const d = document.querySelector('[data-external-cli]'); if (d && !d.open) d.open = true; })()`);
    await shot('05-重开Hub后关闭并逐字节还原');

    // Also verify and screenshot plain-language fallback notice + folded diagnostic code in Settings UI
    report.uiCopy.fallbackPreview = await c.eval(`(() => {
      const { ipcRenderer } = require('electron');
      ipcRenderer.emit('company-proxy:status', {}, {
        state: 'running',
        message: '公司模型反代运行中',
        accounts: [{ id: 'personal', kind: 'personal' }],
        firstInit: {
          fallback: {
            active: true,
            usedVersion: '1.2616.01',
            installedVersion: '1.2699.01',
            reason: 'SIGNER_NATIVE_LOAD_FAILED',
          },
        },
      });
      const note = document.querySelector('[data-proxy-fallback-note]')?.textContent?.trim() || '';
      const detail = document.querySelector('[data-fallback-detail]');
      return {
        note,
        detailCollapsedByDefault: detail ? !detail.open : false,
        detailText: detail?.textContent?.trim() || '',
      };
    })()`);
    assert.match(report.uiCopy.fallbackPreview.note, /已装新版 1\.2699\.01，新版的签名组件没加载成功/);
    assert.doesNotMatch(report.uiCopy.fallbackPreview.note, /SIGNER_NATIVE_LOAD_FAILED/);
    assert.equal(report.uiCopy.fallbackPreview.detailCollapsedByDefault, true);
    assert.match(report.uiCopy.fallbackPreview.detailText, /SIGNER_NATIVE_LOAD_FAILED/);
    await shot('06-签名回退白话提示与折叠详情');

    const r2ClaudeBuf = fs.readFileSync(claudeFile);
    const r2CodexBuf = fs.readFileSync(codexFile);
    const r2DshBuf = fs.readFileSync(dshFile);
    const r2AuthBuf = fs.readFileSync(codexAuthFile);

    assert.equal(Buffer.compare(r2ClaudeBuf, origClaudeBytes), 0, 'round 2: settings.json 100% byte-for-byte restored after quit+relaunch');
    assert.equal(Buffer.compare(r2CodexBuf, origCodexBytes), 0, 'round 2: config.toml 100% byte-for-byte restored after quit+relaunch');
    assert.equal(Buffer.compare(r2DshBuf, origDshBytes), 0, 'round 2: dsh settings.yaml 100% byte-for-byte restored after quit+relaunch');
    assert.equal(Buffer.compare(r2AuthBuf, origAuthBytes), 0, 'round 2: auth.json 100% byte-for-byte untouched');
    assert.equal(report.rendererErrors.length, 0, 'zero renderer exceptions: ' + report.rendererErrors.join('; '));

    report.round2Restart = {
      claudeSha256Before: sha256(origClaudeBytes),
      claudeSha256After: sha256(r2ClaudeBuf),
      claudeByteExact: Buffer.compare(r2ClaudeBuf, origClaudeBytes) === 0,
      codexSha256Before: sha256(origCodexBytes),
      codexSha256After: sha256(r2CodexBuf),
      codexByteExact: Buffer.compare(r2CodexBuf, origCodexBytes) === 0,
      dshSha256Before: sha256(origDshBytes),
      dshSha256After: sha256(r2DshBuf),
      dshByteExact: Buffer.compare(r2DshBuf, origDshBytes) === 0,
      authByteExact: Buffer.compare(r2AuthBuf, origAuthBytes) === 0,
    };
    report.ok = true;
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    try { c?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    if (outIdx > 0) {
      // Keep requested --out dir, clean temporary root
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
