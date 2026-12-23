'use strict';
// 真实会议 IPC、整理队列、卡片会话和会后页面。只替换外部 CLI，用重点事件代替录屏。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { fakeCompanyHome } = require('./helpers/company-fake-home');

const freePort = () => new Promise((resolve, reject) => {
  const s = require('node:net').createServer().on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function until(read, label) {
  for (const end = Date.now() + 100000; Date.now() < end; await sleep(400)) {
    const result = await read();
    if (result) return result;
  }
  throw Error('等待超时 ' + label);
}

async function main() {
  const out = path.resolve(__dirname, '../artifacts/meeting-empty');
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(out, 'run-')), dataDir = path.join(root, 'data');
  const fake = fakeCompanyHome(root), reply = path.join(root, 'answer.txt');
  const rounds = () => fake.prompts().filter(p => p.text.includes('更新纪要'));
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  fs.writeFileSync(reply, '本轮无更新');
  process.env.HUB_E2E_ROOT = out;
  const hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'meeting-empty',
    extraEnv: { ...fake.env, CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', SERVE_FAKE_MEETING_FILE: reply, AI_HUB_UPDATE_STARTUP_DELAY_MS: '86400000' } });
  console.log('Hub PID', hub.child.pid);
  let status;
  try {
    const c = await connectFirstPage(hub, page => /index\.html/.test(page.url), { waitMainMs: 100000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const ipc = async (action, data) => {
      const r = await c.eval("require('electron').ipcRenderer.invoke('company-assistant:" + action + "', " + JSON.stringify(data) + ")");
      assert.ok(r?.ok, action + ' ' + (r?.error || ''));
      return r;
    };
    await until(() => c.eval('!!document.querySelector("#btn-company-meeting")'), '会议入口');
    const { id } = (await ipc('meeting-start', { title: '上行测量评审', audio: [] })).meeting;
    status = async () => (await ipc('meeting-status', { id })).meeting;
    await ipc('meeting-capture', { id, kind: 'mark', at: 1200, text: '下周三前完成外场测试报告' });
    await ipc('meeting-control', { id, op: 'stop' });
    await c.eval('document.querySelector("#btn-company-meeting").click()');
    const history = 'document.querySelector(\'[data-m="history"]\')';
    await until(() => c.eval(history + '?.querySelector(\'option[value="' + id + '"]\') != null'), '历史会议');
    await c.eval('(()=>{const s=' + history + ';s.value="' + id + '";s.dispatchEvent(new Event("change",{bubbles:true}))})()');
    const hero = 'document.querySelector(\'[data-m="review-hero"]\')';
    const read = () => c.eval(hero + '?.innerText');
    const done = await until(async () => {
      const m = await status();
      return (m.job?.state === 'error' || (!m.job && !m.finalRequested && !m.requested)) && m;
    }, '整理结束');
    await until(async () => (await read())?.includes('第 ' + done.revision + ' 版'), '会后版本');
    await sleep(2200);
    const text = await read();
    console.log('整理次数', rounds().length, '版本', done.revision, '游标', done.cursor, text);
    const shot = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, done.revision ? 'baseline.png' : 'retry.png'), Buffer.from(shot.data, 'base64'));
    assert.doesNotMatch(text, /纪要整理中/);
    assert.match(text, /模型没给出内容/);
    assert.equal(rounds().length, 2);
    assert.match(rounds()[1].text, /纪要目前为空，请按格式给出完整纪要/);
    assert.equal(done.revision, 0);
    assert.equal(done.cursor, 0);
    fs.writeFileSync(reply, '- [A1] 下周三前完成外场测试报告 [事件 1]');
    await c.eval(hero + '.querySelector(\'[data-und-op="understand"]\').click()');
    await until(async () => (await read())?.includes('纪要已生成'), '重新整理后生成纪要');
    assert.match((await status()).summary, /外场测试报告/);
    assert.equal(rounds().length, 3);
    console.log('PASS 重新整理生成纪要');
  } catch (err) {
    if (status) {
      const m = await status().catch(() => null);
      console.error('提示数', fake.prompts().length, '状态', m?.job?.kind, m?.job?.state, m?.error);
    }
    throw err;
  } finally {
    await gracefulQuit(hub);
    console.log('Hub 已退出', hub.child.pid);
    if (path.dirname(root) === out && path.basename(root).startsWith('run-')) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
