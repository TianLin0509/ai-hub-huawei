'use strict';
// DSH 卡片隐藏窗口；renderer 内只读状态与 DOM，操作走 CDP 鼠标键盘。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { setTimeout: sleep } = require('node:timers/promises');
const APP = path.resolve(__dirname, '../..');
const MODEL = 'deepseek-v4.1-flash';
const KEY = 'sk-' + 'e2esteer4dsh'.repeat(3);
for (const key of Object.keys(process.env)) {
  if (!/^(PATH|PATHEXT|SystemRoot|windir|SystemDrive|ComSpec|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|NUMBER_OF_PROCESSORS|PROGRAMFILES)$/i.test(key)) delete process.env[key];
}
const { launchIsolatedHub, gracefulQuit } = require(path.join(APP, 'tests/helpers/hub-launcher'));
const { connectFirstPage } = require(path.join(APP, 'tests/helpers/cdp-client'));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

module.exports = async function open({ model, item, entry, until, must }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-steer4-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  const real = fs.mkdtempSync(path.join(os.homedir(), 'hub-steer4-e2e-')); // DSH 沙箱要求工作目录和 TEMP 在用户目录下
  let hub, cdp, registration, id;
  const close = async () => {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) await gracefulQuit(hub).catch(() => { item.cleanupError = 'quit'; });
    cdp = hub = null;
    if (registration) {
      try { fs.unlinkSync(registration); registration = null; } catch { item.cleanupError = 'junction'; }
    }
    // 联接没删掉时不递归删 root，避免顺着联接删到被测工作区。
    for (const d of registration ? [real] : [root, real]) {
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { item.cleanupError = 'remove'; }
    }
  };
  const ev = x => cdp.eval(x);
  const q = JSON.stringify;
  const sel = s => `document.querySelector(${q(s)})`;
  const composer = sel('#terminal-panel .floating-input-box');
  const wait = (expr, label, ms) => must(() => ev(expr), label, ms);
  // 真鼠标事件；按下前确认该坐标命中的就是目标控件。
  async function click(find, label) {
    let p;
    await must(async () => {
      p = await ev(`(()=>{const e=${find};if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();
        if(!r.width||!r.height)return null;const x=r.left+r.width/2,y=r.top+r.height/2;
        return e.contains(document.elementFromPoint(x,y))?{x,y}:null})()`);
      return !!p;
    }, label, 15000);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, ...p, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    }
  }
  async function key(name, code, vk, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode: vk, modifiers });
  }
  const idle = (ms = 90000) => wait(`(()=>{const s=sessions.get(${q(id)}),r=s?.nativeRuntime;
    return !!s&&!!s.acpSid&&r?.connection==='connected'&&['idle','completed','interrupted'].includes(r?.state||'idle')})()`, 'idle', ms);

  async function start() {
    const checkout = /^(.*)[\\/]apps[\\/]cli[\\/]lib[\\/]bin\.js$/i.exec(entry)?.[1];
    for (const d of [path.join(real, 'tmp'), data, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(home, '.continue'), path.join(home, '.dsh'), path.join(data, 'api-gateway')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(data, 'api-gateway/gateway.json'), JSON.stringify({ baseURL: model.origin + '/v1' }));
    fs.writeFileSync(path.join(home, '.continue/config.json'), JSON.stringify({ models: [{ title: '部门网关', provider: 'openai', apiBase: model.origin + '/v1', apiKey: KEY, model: MODEL }] }));
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: entry, model: MODEL } }, companyApi: { baseURL: model.origin + '/v1', apiKey: KEY, model: MODEL } } }));
    const sys = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
    const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
      CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      DSH_HOME: path.join(home, '.dsh'), DSH_AGENTS_HOME: path.join(home, '.agents'),
      TEMP: path.join(real, 'tmp'), TMP: path.join(real, 'tmp'), AI_HUB_WORKSPACE_ROOT: path.join(real, 'workspaces'),
      CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
      AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_DSH_START_TIMEOUT_MS: '300000', ...(checkout ? { AI_HUB_E2E_REAL_DSH: '1' } : {}),
      PATH: [path.resolve(path.dirname(entry), '..', '..', '..', '.bin'), path.dirname(process.execPath), sys, path.join(sys, 'WindowsPowerShell/v1.0')].join(';'),
      ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '',
      HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '' };
    if (checkout) {
      const projects = path.join(home, 'AppData/Local/pnpm/store/v11/projects');
      fs.mkdirSync(projects, { recursive: true });
      const link = path.join(projects, 'e2e-checkout');
      fs.symlinkSync(checkout, link, 'junction');
      registration = link;
    }
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'steer4', extraEnv: env, windowMode: 'hidden' });
    cdp = await connectFirstPage(hub);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof sessions !== "undefined"', 'renderer', 90000);
    await ev(`window.WorkspaceController?.openNewSessionModal?.({kind:'deepseek-acp'})`);
    await wait(`${sel('#new-session-submit')}?.getBoundingClientRect().width > 0`, 'launcher');
    const kind = '.new-session-option[data-kind="deepseek"]';
    for (let i = 0; i < 5; i++) {
      await click(sel(kind), 'kind').catch(() => {});
      if (await ev(`${sel(kind)}?.getAttribute('aria-pressed')==='true'`)) break;
      await sleep(400);
    }
    if (checkout) {
      await must(async () => {
        const chosen = await ev(`require('electron').ipcRenderer.invoke('harness:peek-all').then(r=>{const d=(r?.value||r)?.dsh;return d?.verdict==='ok'&&d.chosen?.path})`);
        return chosen && fs.existsSync(chosen) && fs.realpathSync(chosen).toLowerCase() === entry.toLowerCase();
      }, 'workspace', 90000);
      await wait(`!${sel('#new-session-submit')}.disabled`, 'submit', 60000);
    }
    await sleep(600);
    const known = await ev('JSON.stringify([...sessions.keys()])');
    await click(sel('#new-session-submit'), 'submit');
    await wait(`[...sessions.values()].some(x=>!${known}.includes(x.id))`, 'session', 90000);
    id = await ev(`[...sessions.values()].find(x=>!${known}.includes(x.id)).id`);
    await idle(300000);
    item.out.card = await ev(`!!sessions.get(${q(id)})?.nativeRuntime`);
  }
  try { await start(); } catch (error) { await close(); throw error; }

  const visible = s => `[...document.querySelectorAll(${q(s)})].filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&!e.disabled)`;
  const ROWS = '.acp-queued-prompt,.channel-queued-chip';
  const steer = `${visible('.acp-queued-prompt button,.channel-queued-action')}.filter(b=>!/打断|停止/.test(b.innerText)&&/插话|引导|steer/i.test(
    [b.title,b.getAttribute('aria-label'),b.classList.contains('acp-queued-main')?'':b.innerText].join(' ')))`;
  const withdraw = `${visible('.acp-queued-prompt button,.channel-queued-action')}.filter(b=>b.matches('.acp-queued-x,.channel-queued-withdraw')||/^撤回/.test(b.innerText.trim()))`;
  const resume = visible('.acp-queued-resume');
  const allow = `${visible('button')}.find(b=>/^(允许|允许一次|允许本次)$/.test(b.innerText.trim()))`;
  async function send() { await click(sel('#terminal-panel .floating-input-send'), 'send-button'); await sleep(700); }
  return {
    close, idle, send,
    async type(text) {
      await wait(`${composer}?.offsetParent!=null`, 'composer');
      await click(composer, 'composer');
      await key('a', 'KeyA', 65, 2);
      await key('Delete', 'Delete', 46);
      await cdp.send('Input.insertText', { text });
      await sleep(300);
      await send();
    },
    async approve() { if (!await ev(`!!${allow}`)) return false; await click(allow, 'allow'); return true; },
    stop: () => click(sel('#terminal-panel .floating-input-stop'), 'stop-button'),
    queue: () => ev(`(()=>{const rows=${visible(ROWS)};const text=rows.map(r=>r.closest(".turn-card")?.innerText||r.innerText);
      return {marked:rows.some(r=>r.innerText.trim()==="插话"),rows:rows.length,order:text.map(t=>(t.match(/MK_[A-Z0-9_]+?(?=_END)/)||[''])[0]),
        hint:text.some(t=>/排队中|待发送|已排队/.test(t)),held:text.some(t=>t.includes('已暂停')),
        steer:(${steer}).length>0,withdraw:(${withdraw}).length>0}})()`),
    steer: () => click(`(${steer})[0]`, 'queued-steer'),
    withdraw: () => click(`(${withdraw})[0]`, 'queued-withdraw'),
    composer: () => ev(`${composer}?.innerText||''`),
    // 只数可见用户气泡，不把隐藏的消息副本、工具入参和输入框当重复送达。
    shownTimes: text => ev(`[...document.querySelectorAll('#terminal-panel .turn-card.user .turn-body')].filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&e.innerText.includes(${q(text)})).length`),
    async recover(marker) {
      if ((await this.composer()).includes(marker)) { await send(); return 'input'; }
      if (await ev(`(${resume}).length>0`)) { await click(`(${resume})[0]`, 'queued-resume'); return 'confirm'; }
      return 'none';
    },
  };
};
