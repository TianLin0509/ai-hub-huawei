'use strict';
// 真实鼠标回归：一键反馈的提示须在模态框之上，导航分组开合不能退出当前页面。
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-rail-'));
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer().on('error', reject);
    server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); });
  });
  const failures = [];
  let hub, c;
  try {
    hub = await launchIsolatedHub({ port, dataDir: path.join(root, 'data'), windowMode: 'background',
      label: 'feedback-rail', extraEnv: { AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'),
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
    await c.eval("document.querySelector('#options-feedback').click()");
    await check('反馈弹窗', "!!document.querySelector('.hub-feedback-dialog:modal')");
    // 内源和 WeLink 探测结束后弹窗会重新居中，此时再取鼠标坐标。
    await check('反馈入口已确定', `['send','wl-send','wl-copy','issue-submit'].some(id =>
      document.querySelector('.hub-feedback-dialog [data-hf="' + id + '"]')?.offsetWidth)`, 45000);
    const close = '.hub-feedback-dialog [data-hf=close]';
    const onTop = `(() => {
      const tip = document.querySelector('.hub-tip.is-on');
      if (!tip?.offsetWidth || !tip.textContent.trim()) return false;
      const r = tip.getBoundingClientRect();
      return tip.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })()`;
    await mouse(close, false);
    await check('关闭按钮的提示位于最上层', onTop);
    console.log('tooltip', await c.eval(`(() => {
      const tip = document.querySelector('.hub-tip'), r = tip.getBoundingClientRect();
      return { hover: document.querySelector('.hub-feedback-dialog [data-hf=close]').matches(':hover'),
        modal: !!tip.closest('dialog:modal'), width: r.width,
        top: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.className };
    })()`));
    await snap('feedback');
    await mouse(close);
    await check('反馈已关', "!document.querySelector('.hub-feedback-dialog:modal')");
    await mouse('#btn-file-library');
    const library = "document.body.classList.contains('filelib-page-open')";
    await check('文件库已打开', library);
    const group = '#btn-rail-group-rules';
    for (const state of ['true', 'false', 'true']) {
      await mouse(group);
      await check('规则分组 ' + state, "document.querySelector('#btn-rail-group-rules').getAttribute('aria-expanded')==='" + state + "'");
      await check('文件库仍在', library, 300);
    }
    await snap('rail');
    await mouse('#btn-rules');
    await check('子项切至规则页', "document.body.classList.contains('rules-open') && !" + library);
    await mouse('#btn-theme', false);
    await check('普通页面提示仍可用', onTop);
    if (failures.length) throw Error(failures.join(', '));
  } finally {
    try { await c?.close(); } finally { if (hub) await gracefulQuit(hub); }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
