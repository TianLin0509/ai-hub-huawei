'use strict';
// Token 页后端真机实测（只在有公司内网与本机 W3 登录态的电脑上跑，如绿区）：
//   node tests/live-token-channels.js [--steps ascend] [--out 结果.json]
// key、cookie、令牌一律不打印、不落盘（结果文件里只有打码后的末 4 位）。
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; };
const steps = String(opt('steps', 'ascend')).split(',').map(s => s.trim()).filter(Boolean);
const out = opt('out', '');
const tail = k => (typeof k === 'string' && k.length > 8 ? '…' + k.slice(-4) : '');
const quiet = { info() {}, warn() {}, error() {}, log() {} };

async function chatOnce({ baseURL, apiKey, model, headers = {} }) {
  const started = Date.now();
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 60_000);
  try {
    const r = await fetch(baseURL.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST', signal: c.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey, ...headers },
      body: JSON.stringify({ model, stream: false, max_tokens: 16, messages: [{ role: 'user', content: '只回复两个字：收到' }] }),
    });
    const text = await r.text();
    let reply = '';
    try { const j = JSON.parse(text); reply = String(j.choices?.[0]?.message?.content || '').slice(0, 20); } catch { reply = ''; }
    return { http: r.status, ms: Date.now() - started, model, reply, err: r.ok ? '' : text.replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***').slice(0, 160) };
  } catch (e) { return { http: 0, ms: Date.now() - started, model, err: String(e.message || e).slice(0, 120) }; }
  finally { clearTimeout(t); }
}
async function listModels(baseURL, apiKey) {
  try {
    const r = await fetch(baseURL.replace(/\/+$/, '') + '/models', { headers: { Authorization: 'Bearer ' + apiKey } });
    const j = await r.json();
    return (j.data || []).map(x => x.id).filter(Boolean);
  } catch { return []; }
}
const pick = (list, prefs) => prefs.find(p => list.includes(p)) || list[0] || prefs[0];

async function ascend() {
  const free = require('../main/ascend-free-key');
  const baseURL = require('../core/api-gateway').DEFAULT_BASE_URL;
  const res = { step: 'ascend' };
  const acc = await free.accountCheckin({ checkin: true, logger: quiet });
  res.checkin = { ok: acc.ok, code: acc.code || '', tookMs: acc.tookMs, checkin: acc.checkin || null,
    balanceUsd: acc.account ? free.quotaToUsd(acc.account.quota) : null, usedUsd: acc.account ? free.quotaToUsd(acc.account.usedQuota) : null, group: acc.account?.group || '' };
  for (const group of ['free', 'default']) {
    const c = await free.claimFreeKey({ group, logger: quiet });
    const row = { ok: c.ok, code: c.code || '', tookMs: c.tookMs, created: !!c.created, keyTail: tail(c.key) };
    if (c.ok) {
      const models = await listModels(baseURL, c.key);
      row.models = models.slice(0, 30);
      const model = group === 'free' ? pick(models, ['glm-5.3-flash', 'deepseek-v4.1-flash', 'qwen3.8-flash-next']) : pick(models, ['qwen3.8-flash-next', 'minimax-h3']);
      row.chat = await chatOnce({ baseURL, apiKey: c.key, model });
      // 再领一次验证幂等（同一把令牌）
      const again = await free.claimFreeKey({ group, logger: quiet });
      row.idempotent = again.ok && again.key === c.key && !again.created;
    }
    res[group] = row;
  }
  return res;
}

async function main() {
  const results = [];
  for (const s of steps) {
    const started = Date.now();
    try {
      if (s === 'ascend') results.push(await ascend());
      else results.push({ step: s, skipped: 'unknown' });
    } catch (e) { results.push({ step: s, crashed: String(e && e.stack || e).replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***').slice(0, 400) }); }
    results[results.length - 1].stepMs = Date.now() - started;
  }
  const text = JSON.stringify({ at: new Date().toISOString(), results }, null, 1);
  if (/sk-[A-Za-z0-9_-]{12,}/.test(text)) throw new Error('结果里出现了完整 key，拒绝输出');
  if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, text, 'utf8'); }
  console.log(text);
}
main().then(() => process.exit(0), e => { console.error(String(e && e.message || e)); process.exit(1); });
