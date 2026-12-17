#!/usr/bin/env node
'use strict';
// 2026-12-17 真 qwen 验收：Qwen Code 卡片会话里点下拉项（id 是「hub-own/<模型>」）切模型。
// 旧码把带前缀的 id 原样下发，qwen 只认裸名 → 「Harness 未提供配置值 / 未声明可确认的配置」；新码去前缀下发，qwen 确认，下一轮照常回答。
// 用公司线路（同线路两个模型）走 A→B→A，每轮核对上游实际收到的模型和回答终态；跨线路（hub-own/...）要明确报「另一条线路…新建会话」。本机模拟上游（OpenAI 兼容，自有接口线路），不碰真钥匙。
//   node tests/e2e-20261217-qwen-card-prefixed-switch-real.js --qwen <qwen 包目录或 cli.js> --out <摘要.json>
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : undefined; };
const { startMock, runTurn } = require('./e2e-qwen-acp-real');

(async () => {
  const out = path.resolve(arg('out') || 'artifacts/20261217-qwen-card-prefixed-switch.json');
  const summary = { ok: false, checks: [] };
  const check = (name, ok, detail = '') => { summary.checks.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sw-work-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sw-data-'));
  process.env.QWEN_E2E_WORK = work;
  let mock = null, session = null;
  try {
    mock = await startMock();
    // 公司线路（hub-company/<模型>，一条线路多个模型）：隔离数据目录里写一份反代端点，指向本机中转；
    // 中转把会话钥匙换成模拟上游认的 mock-key 再转发（模拟上游只认这一个钥匙）。
    const http = require('node:http');
    const relay = http.createServer((req, res) => {
      const up = http.request({ host: '127.0.0.1', port: mock.server.address().port, path: req.url, method: req.method,
        headers: { ...req.headers, authorization: 'Bearer mock-key', host: '127.0.0.1' } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
      up.on('error', e => { res.writeHead(502); res.end(String(e.message)); });
      req.pipe(up);
    });
    await new Promise(r => relay.listen(0, '127.0.0.1', r));
    summary.relayPort = relay.address().port;
    process.env.CLAUDE_HUB_DATA_DIR = data;
    fs.mkdirSync(path.join(data, 'company-model-proxy'), { recursive: true });
    fs.writeFileSync(path.join(data, 'company-model-proxy', 'endpoint.json'), JSON.stringify({ port: relay.address().port, key: 'a'.repeat(48) }));
    const proxy = require('../core/company-model-proxy');
    const ids = proxy.companyModelIds(data);
    if (ids.length < 2) throw new Error('公司线路模型不足 2 个：' + ids.join(','));
    const [A, B] = ids;
    const config = { companyCli: true, dshBackend: 'proxy' };
    const env = { ...process.env, AI_HUB_QWEN_PATH: path.resolve(arg('qwen')) };
    const profile = require('../core/qwen-acp-profile');
    const options = { ...profile.buildQwenAcpOptions('qwen', { id: 'qwen-sw-1', cwd: work, model: 'hub-company/' + A, permissionMode: 'default' }, config, data, env), storeDir: path.join(data, 'acp-history') };
    const menu = profile.qwenModelOptions(config, env, { dataDir: data }).map(o => o.id);
    summary.menu = menu; summary.version = options.runtime.version; summary.models = [A, B];
    check('下拉项带线路前缀、同线路至少两个模型（前提）', menu.includes('hub-company/' + A) && menu.includes('hub-company/' + B), menu.join(','));
    const { AcpSession } = require('../core/acp-session');
    session = new AcpSession(options);
    await session.start();
    summary.wire = { configModel: session.configOptions?.find(o => o.category === 'model') || null };
    check('真 qwen 已连上', !!session.threadId);
    const ask = async (label, want) => {
      const before = mock.seen.requests;
      const turn = await runTurn(session, '请回答：一加一等于几', { timeoutMs: 120000 }).catch(e => ({ status: 'error', error: e.message, reply: '' }));
      const used = mock.seen.models.slice(before);
      check(label, turn.status === 'completed' && !!turn.reply && used.length > 0 && used.every(m => m === want), `status=${turn.status} reply=${JSON.stringify(turn.reply || '').slice(0, 40)} upstream=${used.join(',')} ${turn.error || ''}`);
    };
    await ask(`切换前：回答由 ${A} 给出`, A);
    for (const [to, from] of [[B, A], [A, B]]) {
      const r = await session.configure({ model: 'hub-company/' + to }).then(x => ({ ok: true, x }), e => ({ ok: false, error: e.message }));
      check(`下拉切 ${from} → ${to}：qwen 确认、会话记带前缀 id`, r.ok && r.x.modelId === 'hub-company/' + to, r.error || r.x.modelId);
      await ask(`切换后下一轮回答由 ${to} 给出`, to);
    }
    // 审查 P1-1：切到 B 后换权限档（收紧到只读规划会重启 qwen 进程），下一轮仍是 B。
    await session.configure({ model: 'hub-company/' + B });
    const mode = await session.setPermissionMode('plan').then(() => ({ ok: true }), e => ({ ok: false, error: e.message }));
    check('切到 B 后换权限档（重启进程）成功', mode.ok, mode.error || '');
    await ask(`换权限档重启后回答仍由 ${B} 给出`, B);
    const cross = await session.configure({ model: 'hub-own/ma-1' }).then(() => ({ ok: true }), e => ({ ok: false, error: e.message }));
    check('跨线路项明确提示新建会话', !cross.ok && /另一条线路/.test(cross.error || ''), cross.error || 'ok?');
    relay.close();
    summary.ok = summary.checks.every(c => c.ok);
  } catch (error) {
    summary.error = error.stack || String(error);
    console.log('ERROR ' + summary.error);
  } finally {
    try { session?.kill(); } catch (_) {}
    try { mock?.server.close(); } catch (_) {}
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(summary, null, 2));
    console.log(`${summary.checks.filter(c => c.ok).length}/${summary.checks.length} ok=${summary.ok}`);
    setTimeout(() => process.exit(summary.ok ? 0 : 1), 500);
  }
})();
