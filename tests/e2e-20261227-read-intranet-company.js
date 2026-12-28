'use strict';
// 仅在指定的公司 Windows 环境手动运行。只读门户、3MS 和帮助资料。
// Edge 用空白 InPrivate 资料经管道启动，不接管个人浏览器，不注入任何登录资料。
// 输出有限状态与计数。正文、标题、网址、异常对象、搜索结果均留在当前进程。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const assert = require('node:assert/strict');
const quiet = { log() {}, warn() {}, error() {} };
const stats = { steps: [] };
const report = step => fs.writeSync(1, JSON.stringify({ step, ...stats }) + '\n');
// 登录中心清理时只剩非保活计时器的短暂窗口，仍须等到完整回执与清理结果。
const deadline = setTimeout(() => { process.exitCode = 2; report('deadline'); }, 460000);
const token = v => typeof v === 'string' && /^[a-z0-9-]{1,40}$/.test(v) ? v : '';
const flags = process.argv.slice(2);
const withAssistant = flags.includes('--with-assistant');

function transport(url) {
  return new Promise(resolve => {
    // 不加载个人配置、不带认证、不跟随跳转、不输出正文和响应头。
    const curl = path.join(process.env.SystemRoot, 'System32', 'curl.exe');
    const t = Date.now();
    execFile(curl, ['-q', '--silent', '--max-time', '10', '--proto', '=https', '--output', 'NUL',
      '--write-out', '%{http_code}', '--', url],
    { windowsHide: true, shell: false, timeout: 12500, maxBuffer: 4096 }, (error, out) => {
      resolve({ http: /^\d{3}$/.test(out) ? Number(out) : 0, exit: error ? Number(error.code) || -1 : 0, ms: Date.now() - t });
    });
  });
}

async function run() {
  assert(process.platform === 'win32' && flags.includes('--company-read-only'));
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'w3-read-site-'));
  const dataDir = process.env.CLAUDE_HUB_DATA_DIR = path.join(root, 'session');
  let center;
  try {
    fs.mkdirSync(dataDir);
    const { W3Reader } = require('../core/w3-reader/service');
    const { createToolInvoker } = require('../core/hub-tools-mcp/on-demand');
    const { createW3LoginCenter } = require('../main/w3-login-center');
    const { launchPipeEdge } = require('../main/w3-edge-pipe');
    const { runInEdge } = require('../main/company-edge-capture');
    const { checkUrl } = require('../core/w3-reader/policy');
    const domain = require('../core/company-domain').knownDomain(dataDir).domain;
    const portal = require('../core/company-w3/service').portalUrl(domain);
    const ms3 = 'https://3ms.' + domain + '/';
    assert(checkUrl(portal, domain).ok && checkUrl(ms3, domain).ok);
    stats.transport = [await transport(portal), await transport(ms3)];
    report('transport');
    let launches = 0;
    center = createW3LoginCenter({ dataDir, logger: quiet, portalUrl: () => portal, useAccount: false,
      keepaliveMs: 0, launchBrowser: opts => {
        assert(!opts.visible && path.resolve(opts.userDataDir).startsWith(root + path.sep));
        launches++;
        return launchPipeEdge({ ...opts, visible: false, extraArgs: ['--inprivate'], logger: quiet });
      } });
    const make = (weclaw = null) => {
      const service = new W3Reader({ dataDir, center, weclaw, weclawCli: false,
        domain: () => domain, logger: quiet, runInEdge: async opts => {
          if (!opts.page) return { ok: false, error: '本项只验证登录中心' };
          const r = await runInEdge({ ...opts, logger: quiet, copyLoginState: false });
          // 仅核对站点分类与可见状态。既不返回 DOM，也不读取输入值。
          if (opts.url === ms3 && !r.ok) {
            const same = r.finalHost === new URL(ms3).hostname;
            stats.landing = { same, auth: /^(?:login|sso|uniportal)\./i.test(r.finalHost || ''), login: !!r.needsLogin };
            if (same) {
              const peek = await opts.page.send('Runtime.evaluate', { returnByValue: true, expression:
                '(() => { if(location.origin !== ' + JSON.stringify(new URL(ms3).origin) + ') return null;' +
                'const fields = [...document.querySelectorAll("input[type=password]")];' +
                'return { fields: fields.length, shown: fields.filter(el => el.getClientRects().length && getComputedStyle(el).visibility === "visible").length,' +
                ' chars: document.body?.innerText.length || 0, ready: document.readyState === "complete" }; })()' }, 3000);
              const data = peek?.result?.result?.value;
              if (data && [data.fields, data.shown, data.chars].every(Number.isSafeInteger))
                Object.assign(stats.landing, { fields: data.fields, shown: data.shown, chars: data.chars, ready: !!data.ready });
            }
          }
          return r;
        } });
      return createToolInvoker({ w3: () => service });
    };
    const invoke = make();
    const read = async (fn, site, url, offset = 0) => {
      const r = await fn('check-web', 'w3_read_page', { url, max_chars: 600, offset });
      stats.steps.push({ site, ok: !!r.ok, via: token(r.via), code: token(r.code),
        size: r.totalChars || 0, returned: r.text?.length || 0, links: r.links?.length || 0,
        offset: r.offset || 0, ms: r.tookMs || 0 });
      return r;
    };
    const t = Date.now();
    const s = await center.check({ reason: 'user' });
    stats.signIn = { state: token(s.state), reason: token(s.reason), xgate: token(s.xgate), ms: Date.now() - t };
    report('silent');
    if (s.state === 'ok') {
      const first = await read(invoke, 'portal', portal);
      if (first.ok && first.nextOffset) await read(invoke, 'next', portal, first.nextOffset);
      const home = await read(invoke, '3ms', ms3);
      if (flags.includes('--observe-root') && home.code === 'need-login') {
        await read(invoke, '3ms-docs', require('../core/w3-reader/search').buildTargets(domain).ms3SearchPage);
      }
      report('portal');
      const hits = await invoke('check-web', 'w3_search', { query: '免密登录', scope: '3ms', limit: 5 });
      stats.search = { ok: !!hits.ok, via: token(hits.via), code: token(hits.code), ms: hits.tookMs || 0,
        count: hits.items?.length || 0, partial: !!hits.partial };
      const item = hits.items?.find(i => i.url && checkUrl(i.url, domain).ok && new URL(i.url).hostname === '3ms.' + domain);
      if (item) {
        const content = await read(invoke, 'result', item.url);
        stats.search.opened = !!content.ok && content.totalChars > 100;
        stats.search.topic = /免密|单点登录|xgate/i.test([content.title, content.text].join(' '));
        stats.search.titleMatch = !!(item.title && content.title &&
          (item.title.includes(content.title) || content.title.includes(item.title)));
      }
    }
    stats.launches = launches;
    if (withAssistant) {
      const client = require('../core/weclaw-fetch').sharedWeclawFetch();
      stats.assistant = await client.online() === true;
      if (stats.assistant) {
        const visit = make(client);
        await read(visit, 'assistant-portal', portal);
        await read(visit, 'assistant-3ms', ms3);
      }
    }
    const deny = await invoke('check-web', 'w3_read_page', { url: 'https://outside.invalid/' });
    stats.outside = !deny.ok && deny.code === 'not-company' && !deny.text;
    stats.passed = !!(stats.outside && stats.search?.opened && stats.search.topic &&
      ['portal', '3ms'].every(site => stats.steps.some(x => x.site === site && x.ok && x.via === 'center' && x.size > 100)) &&
      stats.steps.every(x => x.ok && x.returned > 0));
    if (!stats.passed) process.exitCode = 1;
  } finally {
    report('read');
    try { await center?.stop(); }
    finally {
      if (path.dirname(root) === tmp && path.basename(root).startsWith('w3-read-site-') && fs.realpathSync(root) === root)
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 220 });
      stats.cleared = !fs.existsSync(root);
      if (!stats.cleared) process.exitCode = 2;
    }
  }
}

run().catch(e => {
  stats.problem = e?.code === 'ERR_ASSERTION' ? 'safety' : 'runtime';
  process.exitCode = 2;
}).finally(() => { clearTimeout(deadline); report('finished'); });
