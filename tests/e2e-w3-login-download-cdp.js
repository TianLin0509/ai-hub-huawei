'use strict';
// w3 登录中心临时页面上的下载控制（2026-12-06）：下载记账靠「看到下载开始 → 立刻取消，不落大文件」。
// 真无头 Edge + 本机假下载站：经 pageAsEdge 设置下载行为（作用于临时上下文）、收到 Browser.downloadWillBegin、cancelDownload 后目录里没有完整文件。
// 用法：node tests/e2e-w3-login-download-cdp.js
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { createW3LoginCenter } = require('../main/w3-login-center');
const { pageAsEdge } = require('../main/w3-login-route');

const BIG = 30 * 1024 * 1024;
const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/file')) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="big.bin"', 'content-length': String(BIG) });
    let sent = 0;
    const pump = () => { while (sent < BIG) { const n = Math.min(65536, BIG - sent); sent += n; if (!res.write(Buffer.alloc(n))) { res.once('drain', () => setTimeout(pump, 5)); return; } } res.end(); };
    pump();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><body>${'门户 '.repeat(40)}<a id="d" href="/file">下载</a></body>`);
});

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-dl-'));
  const ev = {};
  const c = createW3LoginCenter({ dataDir, portalUrl: () => base + '/', useAccount: false, logger: { info() {}, warn() {} } });
  try {
    const r = await c.withPage({ feature: 'dl-e2e' }, async page => {
      const pe = pageAsEdge(page);
      const edge = await pe.launch();
      const events = [];
      const cdp = await pe.connect('x', { onEvent: m => { if (/download/i.test(m.method || '')) events.push(m); } });
      const beh = await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: path.join(edge.tmp, 'dl'), eventsEnabled: true });
      ev.behaviorOk = !beh?.error;
      await cdp.send('Page.enable');
      await cdp.send('Page.navigate', { url: base + '/' });
      await new Promise(res => setTimeout(res, 1500));
      await cdp.send('Runtime.evaluate', { expression: `document.getElementById('d').click()` });
      for (let i = 0; i < 40 && !events.some(e => e.method === 'Browser.downloadWillBegin'); i += 1) await new Promise(res => setTimeout(res, 100));
      const begin = events.find(e => e.method === 'Browser.downloadWillBegin');
      ev.sawBegin = !!begin;
      if (begin) { const x = await cdp.send('Browser.cancelDownload', { guid: begin.params.guid }); ev.cancelOk = !x?.error; }
      await new Promise(res => setTimeout(res, 1000));
      ev.canceledEvent = events.some(e => e.method === 'Browser.downloadProgress' && e.params?.state === 'canceled');
      let biggest = 0;
      try { for (const f of fs.readdirSync(path.join(edge.tmp, 'dl'))) biggest = Math.max(biggest, fs.statSync(path.join(edge.tmp, 'dl', f)).size); } catch { /* 没有目录 = 没落文件 */ }
      ev.noFullFile = biggest < BIG;
      cdp.close();
      await edge.close();
      ev.tmpRemoved = !fs.existsSync(edge.tmp);
      return { ok: true };
    });
    ev.runOk = r.ok;
    await c.stop();
    ev.pass = ev.runOk && ev.behaviorOk && ev.sawBegin && ev.cancelOk && ev.noFullFile && ev.tmpRemoved;
  } catch (e) { ev.error = e.message; ev.pass = false; }
  finally { srv.close(); try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* */ } }
  console.log(JSON.stringify(ev));
  process.exit(ev.pass ? 0 : 1);
})();
