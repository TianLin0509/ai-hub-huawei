'use strict';
// 真实鼠标回归：唤醒失败时能读全处理办法，恢复后不留下旧提示。
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-error-'));
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer().on('error', reject);
    server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); });
  });
  const failures = [];
  let hub, c;
  try {
    hub = await launchIsolatedHub({ port, dataDir: path.join(root, 'data'), windowMode: 'background',
      label: 'wake-error', extraEnv: { AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'),
        AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0', AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'ca'),
        AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
        CODEX_HOME: path.join(root, 'codex'), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const check = async (name, expr, timeout = 3500) => {
      const end = Date.now() + timeout;
      do {
        if (await c.eval(expr)) { console.log('PASS', name); return; }
        await sleep(100);
      } while (Date.now() < end);
      failures.push(name);
      console.error('FAIL', name);
    };
    const mouse = async (sel, click = true) => {
      const point = await c.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el?.offsetWidth) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      if (!point) throw Error('未显示 ' + sel);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      if (click) for (const type of ['mousePressed', 'mouseReleased']) {
        await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
      }
      await sleep(click ? 350 : 800);
    };
    const snap = async name => {
      if (process.env.HUB_E2E_ARTIFACT_DIR) {
        const data = (await c.send('Page.captureScreenshot', { format: 'png' })).data;
        fs.writeFileSync(path.join(process.env.HUB_E2E_ARTIFACT_DIR, name + '.png'), Buffer.from(data, 'base64'));
      }
    };
    await check('导航就绪', "!!document.querySelector('#scene-rail .rail-navigation')?.dataset.orderInstalled", 30000);

    const cwd = path.join(root, 'work', 'wake');
    fs.mkdirSync(cwd, { recursive: true });
    const { signerInitFailureMessage } = await import('../core/company-proxy/upstream-profile.mjs');
    const message = signerInitFailureMessage('SIGNER_NATIVE_FILES_MISSING', { version: '1.2616.02' });
    const session = await c.eval(`ipcRenderer.invoke('create-session', ${JSON.stringify({ kind: 'powershell', opts: { cwd } })})`);
    if (!session?.id) throw Error('未建好隔离会话');
    const sid = JSON.stringify(session.id);
    await c.eval(`selectSession(${sid})`);
    await sleep(1300);
    // 在真实输入栏重放原报错，只测显示，不触发登录、签名和模型请求。
    await c.eval(`(() => {
      const s = sessions.get(${sid});
      window.beforeReplay = s.status;
      s.status = 'dormant';
      wakeSurface.fail(s.id, new Error(${JSON.stringify(message)}));
    })()`);
    const selector = '.composer[data-wake=failed] .composer-status-text';
    await check('进入唤醒失败状态', `!!document.querySelector('${selector}')?.offsetWidth`);
    console.log('widths', await c.eval(`(() => {const e=document.querySelector('${selector}');return [e.clientWidth,e.scrollWidth]})()`));
    await mouse(selector, false);
    await check('悬停能看到完整处理办法', `(() => {
      const tip = document.querySelector('.hub-tip.is-on');
      return !!tip?.offsetWidth && tip.textContent.includes('重新启动模型通道') && tip.textContent.includes('已放回输入框');
    })()`);
    await check('重试按钮可见', "!!document.querySelector('[data-action-kind=wake-retry]')?.offsetWidth");
    await snap('wake');
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
    await sleep(450);
    await c.eval("window.__hubI18n.i18n.setLanguage('en')");
    await sleep(600);
    await mouse(selector, false);
    await sleep(2200);
    console.log('en', await c.eval("document.querySelector('.composer[data-wake=failed] .composer-status-text').innerText.slice(0,18)"));
    await check('切到英文后仍能停留阅读', "!!document.querySelector('.hub-tip.is-on')?.offsetWidth", 300);
    await snap('wake-en');
    await c.eval(`(() => {sessions.get(${sid}).status=window.beforeReplay;wakeSurface.clear(${sid})})()`);
    await sleep(500);
    await check('恢复后不残留唤醒错误', `![...document.querySelectorAll('.composer-status-text,.hub-tip.is-on')].some(e =>
      [e.title, e.dataset.hubTip, e.textContent].some(s => s?.includes('首次签名初始化')))`);
    if (failures.length) throw Error(failures.join(', '));
  } finally {
    try { await c?.close(); } finally { if (hub) await gracefulQuit(hub); }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
