'use strict';
// 真实隔离 Hub：一键续跑候选的主进程接线（2-2 后端）。数据目录里预放「上一个 Hub 留下的会话清单」
// 和一份停在工具调用的记录，Hub 启动 20 秒后的扫描应把它列为候选；经 resume:prepare 认领后不能再认领。不启动 CLI、不发消息。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.HUB_E2E_OUT || path.join(ROOT, 'artifacts', '20261128-resume');
const TEMP = path.join(os.tmpdir(), `hub-resume-${Date.now()}-${process.pid}`);
const DATA = path.join(TEMP, 'data');

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(e => e ? reject(e) : resolve(port)); });
  });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(path.join(DATA, 'auto-resume'), { recursive: true });
  const T = Date.now() - 30 * 60 * 1000;
  const tx = path.join(TEMP, 'stuck.jsonl');
  fs.writeFileSync(tx, [
    { type: 'user', timestamp: new Date(T).toISOString(), message: { content: '跑回归' } },
    { type: 'assistant', timestamp: new Date(T + 1000).toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const deadPid = 999991;
  fs.writeFileSync(path.join(DATA, 'auto-resume', `live-${deadPid}.json`), JSON.stringify({ pid: deadPid, writtenAt: Date.now() - 60000,
    sessions: [{ id: 'old-1', kind: 'codeagent', title: '回归测试', transcriptPath: tx }] }));
  // 本驱动测「手动认领」：关掉 W5 自动续跑（默认开），免得倒计时到点自己认领、和手动步骤抢跑。
  fs.writeFileSync(path.join(DATA, 'optional-features.json'), JSON.stringify({ autoResume: false }));
  const result = { checks: [], ok: false };
  let hub, client;
  try {
    hub = await launchIsolatedHub({ dataDir: DATA, port: await freePort(), label: 'resume', windowMode: 'hidden', extraEnv: { CLAUDE_HUB_E2E: '1' } });
    client = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\/]index\.html/.test(t.url));
    await client.send('Runtime.enable');
    const deadline = Date.now() + 60000;
    let list = null;
    while (Date.now() < deadline) {
      list = await client.eval(`require('electron').ipcRenderer.invoke('resume:list')`, { awaitPromise: true }).catch(() => null);
      if (list && list.cards && list.cards.length) break;
      await _waitMs(1000);
    }
    result.list = list;
    assert.equal(list.cards.length, 1, JSON.stringify(list));
    assert.equal(list.cards[0].interruption, `hub-${deadPid}`);
    assert.ok(!fs.existsSync(path.join(DATA, 'auto-resume', `live-${deadPid}.json`)), '旧清单读完删掉');
    assert.ok(fs.readdirSync(path.join(DATA, 'auto-resume')).some(n => /^live-\d+\.json$/.test(n)), '本 Hub 写了心跳');
    result.checks.push('启动扫描：上一个 Hub 留下的清单里停在工具调用的会话列为候选，清单读完删除，本 Hub 写心跳');
    const key = list.cards[0].key;
    const p1 = await client.eval(`require('electron').ipcRenderer.invoke('resume:prepare', { key: ${JSON.stringify(key)} })`, { awaitPromise: true });
    assert.equal(p1.ok, true, JSON.stringify(p1));
    const p2 = await client.eval(`require('electron').ipcRenderer.invoke('resume:prepare', { key: ${JSON.stringify(key)} })`, { awaitPromise: true });
    assert.equal(p2.code, 'claimed', JSON.stringify(p2));
    const settled = await client.eval(`require('electron').ipcRenderer.invoke('resume:settle', { key: ${JSON.stringify(key)}, token: ${JSON.stringify(p1.token)}, result: { notSent: true } })`, { awaitPromise: true });
    assert.equal(settled.retry, true);
    result.checks.push('经真实 IPC：认领后再点报「已处理」；明确没发出去还回去');
    result.ok = true;
  } finally {
    if (client) try { client.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(OUT, '20261128-resume-backend-e2e-m8.json'), JSON.stringify(result, null, 2), 'utf8');
  }
  console.log(JSON.stringify({ ok: result.ok, checks: result.checks }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
