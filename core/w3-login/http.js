'use strict';
// w3 登录用的最小 HTTP 传输（2026-12-09）：默认浏览器回传（local-callback.js）核验门户账号接口时用。
// 远端严格校验证书，并叠加 Windows 系统证书库认公司内部根证书（同 welink-bot.js；Node 22+）。单次请求不自动跟随跳转。
// 不打日志、不落盘；返回 { status, headers, text, setCookie[] }。
const http = require('http');
const https = require('https');
const tls = require('tls');

const ACCOUNT_PATH = '/next/service/rest/my/w3account/v1/account/zh?profile=1&version=1&usergroup=1';

let remoteAgentCache = null;
function remoteAgent() {
  if (remoteAgentCache !== null) return remoteAgentCache || undefined;
  try {
    remoteAgentCache = typeof tls.getCACertificates === 'function'
      ? new https.Agent({ ca: [...tls.getCACertificates('default'), ...tls.getCACertificates('system')], keepAlive: false }) : false;
  } catch { remoteAgentCache = false; }
  return remoteAgentCache || undefined;
}

function nodeRequest({ url, method = 'GET', headers = {}, body, timeoutMs = 8000, signal }) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const opts = { method, headers: { ...headers }, timeout: timeoutMs };
    if (u.protocol === 'https:') { const a = remoteAgent(); if (a) opts.agent = a; }
    if (body != null) opts.headers['Content-Length'] = Buffer.byteLength(body);
    const req = mod.request(u, opts, res => {
      const chunks = []; let size = 0;
      res.on('data', d => { size += d.length; if (size <= 2 * 1024 * 1024) chunks.push(d); else res.destroy(Object.assign(new Error('response too large'), { code: 'ETOOBIG' })); });
      res.on('end', () => {
        const sc = res.headers['set-cookie'];
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), setCookie: Array.isArray(sc) ? sc : sc ? [sc] : [] });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (signal) {
      if (signal.aborted) { req.destroy(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })); return; }
      signal.addEventListener('abort', () => req.destroy(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), { once: true });
    }
    if (body != null) req.write(body);
    req.end();
  });
}

module.exports = { nodeRequest, remoteAgent, ACCOUNT_PATH };
