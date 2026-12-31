'use strict';
// DSH 网页版（无头 Edge）。隔离用户目录，页面只放行自身回环来源。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http'), cp = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

module.exports = async function open({ model, item, entry, playwright, until, must }) {
  const { chromium } = require(playwright);
  const temp = fs.realpathSync(os.tmpdir()), root = fs.mkdtempSync(path.join(temp, 'dsh-steer4-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(SystemRoot|ComSpec|windir|Path|PATHEXT|SystemDrive|ProgramFiles|NUMBER_OF_PROCESSORS)$/i.test(k)));
  for (const k of ['HOME', 'USERPROFILE', 'TEMP', 'TMP']) env[k] = root;
  for (const k of ['APPDATA', 'LOCALAPPDATA', 'DSH_HOME']) { env[k] = path.join(root, k); fs.mkdirSync(env[k]); }
  env.PARITY_TEST_KEY = 'mock';
  const project = path.join(root, 'project'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(env.DSH_HOME, 'cordis.patch.yml'), JSON.stringify([
    ...['desktop-product-telemetry', 'product-analytics', 'session-title-llm'].map(id => ({ id, disabled: true })),
    { id: 'llm-pi-ai', config: { providers: { 'parity-test': { api: 'openai-completions', baseURL: model.origin + '/v1', apiKeyEnv: 'PARITY_TEST_KEY', models: [{ id: 'mock-1', contextWindow: 128000, maxTokens: 4096 }] } } } },
    { id: 'agent-default-model', config: { provider: 'parity-test', model: 'mock-1' } }]));
  let proc, browser, page;
  const close = async () => {
    try { await browser?.close(); } finally {
      if (proc?.pid && proc.exitCode === null) cp.spawnSync('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true });
      await sleep(700);
      if (path.dirname(root) === temp) {
        try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { item.cleanupError = 'remove'; }
      }
    }
  };
  async function start() {
    const port = await new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    let raw = '';
    proc = cp.spawn(process.execPath, [entry, '--profile', 'web', '--no-open', '--port', String(port)], { cwd: project, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [proc.stdout, proc.stderr]) s.on('data', b => raw += b);
    const re = new RegExp('http://(?:127[.]0[.]0[.]1|localhost):' + port + '[^\\s]*');
    await must(() => re.test(raw) || proc.exitCode !== null, 'web-url', 90000);
    const url = raw.match(re)?.[0];
    if (!url) throw Error('timeout:web-url');
    browser = await chromium.launch({ channel: 'msedge', headless: true, env, args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    await page.route('**/*', r => new URL(r.request().url()).origin === new URL(url).origin ? r.continue() : r.abort());
    await page.goto(url, { timeout: 60000 });
    await sleep(2700);
    page.setDefaultTimeout(15000);
    for (const text of ['Continue', 'Default workspace']) { await page.getByText(text, { exact: true }).last().click({ timeout: 60000 }); await sleep(700); }
    await page.keyboard.press('Escape');
  }
  try { await start(); } catch (error) { await close(); throw error; }

  const byName = name => page.getByRole('button', { name, exact: true });
  const box = () => page.locator('[contenteditable=true]').last();
  const stopButton = () => page.getByRole('button', { name: /^(Stop generating|Stop|Stop response)$/i });
  const press = async name => { await byName(name).first().click(); await sleep(500); };
  const usable = async loc => await loc.count() > 0 && await loc.first().isVisible() && await loc.first().isEnabled();
  // 运行中发送键可能让位给停止键：有 Send message 就点，没有就按回车。
  async function send() {
    if (await usable(byName('Send message'))) await byName('Send message').first().click();
    else await box().press('Enter');
    await sleep(700);
  }
  return {
    close, send,
    idle: () => must(async () => !await stopButton().count(), 'idle', 90000),
    async type(text) { await box().click(); await box().fill(text); await send(); },
    async approve() {
      const allow = page.getByRole('button', { name: /^(Allow|Allow once|Approve|允许|允许一次)$/i });
      if (!await usable(allow)) return false;
      await allow.first().click();
      return true;
    },
    stop: async () => { await stopButton().last().click(); },
    async queue() {
      const rows = await byName('Remove queued message').count();
      // 网页版排队条没有稳定类名：按页面文字里标记出现的先后记顺序（此时尚未进会话记录）。
      const body = await page.locator('body').innerText();
      const order = rows ? [...new Set(body.match(/MK_[BCDSW][A-Z0-9_]*?(?=_END)/g) || [])] : [];
      return { rows, order, hint: rows > 0, held: await byName('Resume queue').count() > 0,
        steer: await usable(byName('Steer queued message')), withdraw: await usable(byName('Remove queued message')) };
    },
    steer: () => press('Steer queued message'),
    withdraw: () => press('Remove queued message'),
    composer: () => box().innerText(),
    // 网页版整页计数（含侧栏标题等），只作记录，不进判据。
    shownTimes: async text => (await page.locator('body').innerText()).split(text).length - 1,
    async recover(marker) {
      if ((await box().innerText()).includes(marker)) { await send(); return 'input'; }
      if (await usable(byName('Resume queue'))) { await press('Resume queue'); return 'resume'; }
      if (await usable(byName('Steer queued message'))) { await press('Steer queued message'); return 'steer'; }
      return 'none';
    },
  };
};
