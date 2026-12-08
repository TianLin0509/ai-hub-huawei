'use strict';
// 用法：node tests/e2e-w3-reader-weclaw.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-wc-m2-'));
const { W3Reader } = require('../core/w3-reader/service');
const domain = require('../core/company-domain').knownDomain(ROOT).domain;
const portalUrl = require('../core/company-w3/service').portalUrl(domain);
const weclaw = require('../core/weclaw-fetch').sharedWeclawFetch();

const results = [];
const record = (name, pass, ms, evidence) => { const r = { case: name, pass: !!pass, ms, ...evidence }; results.push(r); console.log(JSON.stringify(r)); };
const brief = r => ({ ok: !!r.ok, via: r.via || '', code: r.code || '', chars: r.totalChars || 0, links: (r.links || []).length, next: r.nextOffset || 0 });

(async () => {
  const hard = setTimeout(() => { console.log(JSON.stringify({ summary: 'TIMEOUT' })); process.exit(2); }, 120000);
  // center 为空：员工助手读不出来时直接回 unavailable，绝不起 Edge
  const reader = new W3Reader({ dataDir: '', center: () => null, weclaw, domain: () => domain, logger: { log() {} } });
  try {
    let t = Date.now();
    const online = await weclaw.online().catch(() => false);
    record('W0 employee assistant online', online, Date.now() - t, { reason: weclaw.status().reason || '', hasDomain: !!domain });
    if (online) {
      let r = await reader.read({ url: portalUrl, maxChars: 3000, callerSessionId: 'e2e' });
      record('W1 w3 portal via employee assistant', r.ok && r.via === 'weclaw' && r.totalChars > 200, r.tookMs, brief(r));
      if (r.ok && r.nextOffset) {
        const p2 = await reader.read({ url: portalUrl, maxChars: 3000, offset: r.nextOffset, callerSessionId: 'e2e' });
        record('W2 second page via offset', p2.ok && p2.offset === r.nextOffset, p2.tookMs, brief(p2));
      }
      r = await reader.read({ url: `https://xinsheng.${domain}/`, maxChars: 3000, callerSessionId: 'e2e' });
      record('W3 another company site (xinsheng)', r.ok && r.via === 'weclaw', r.tookMs, brief(r));
    }
    for (const [name, url, code] of [
      ['X1 public site', 'https://www.example.org/', 'not-company'],
      ['X2 plain http', `http://w3.${domain}/`, 'bad-scheme'],
      ['X3 IP literal', 'https://10.0.0.1/', 'not-company'],
      ['X4 loopback', 'https://localhost:3008/v1/health', 'not-company'],
      ['X5 auth callback path', `https://w3.${domain}/oauth2/authorize?client_id=x`, 'auth-path'],
      ['X6 action link', `https://w3.${domain}/logout`, 'action-link'],
      ['X7 look-alike host', `https://w3.${domain}.example.org/`, 'not-company'],
    ]) {
      t = Date.now();
      const r = await reader.read({ url, callerSessionId: 'e2e-x' });
      record(name + ' refused', !r.ok && r.code === code, Date.now() - t, { code: r.code });
    }
  } catch (error) {
    record('fatal', false, 0, { error: String(error?.message || error).slice(0, 160) });
  } finally {
    clearTimeout(hard);
    const pass = results.every(r => r.pass);
    console.log(JSON.stringify({ summary: pass ? 'PASS' : 'FAIL', passed: results.filter(r => r.pass).length, total: results.length }));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 空目录 */ }
    process.exit(pass ? 0 : 1);
  }
})();
