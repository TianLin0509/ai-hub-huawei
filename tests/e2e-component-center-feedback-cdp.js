'use strict';
// 组件中心「绝不没有响应」（2026-12-02 第二轮）真实界面：
// 1. 行内进度条说清当前步骤（Git 在全盘找、welink-cli 先全盘找），「已用 X 秒」每秒走，且只刷新进度那一小块（行节点不被整页重画替换）；
// 2. 首启准备结果里记着「Git Bash / 磁盘有问题」，体检跑完后合并写回，首页那条「N 项准备未完成」跟着更新或收起。
// 安装进度是在页面里按主进程的推送格式注入的（不真去下载安装）；体检、写回、首页提示都是隔离数据目录里的真实 Hub。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'component-center-feedback-shots'));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-feedback-')), data = path.join(base, 'data'), home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(data, { recursive: true });
  // 首启准备做过，记着 Git Bash 和磁盘有问题（体检会把它们改成本机真实结果）。
  const prepFile = path.join(data, 'first-run-prep.json');
  fs.writeFileSync(prepFile, JSON.stringify({ schema: 1, at: Date.now() - 86400000, fingerprint: null, problems: ['git-bash', 'disk'],
    rows: { 'git-bash': { id: 'git-bash', status: 'bad', detail: '没找到 Git Bash' }, disk: { id: 'disk', status: 'bad', detail: '空间不到 1 GB' } } }));
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'cc-feedback', extraEnv: { HOME: home, USERPROFILE: home } });
  try {
    const cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
    const until = async (expr, what, ms = 90000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cdp.eval(expr).catch(() => false)) return; await sleep(200); } throw new Error('等待超时：' + what); };
    const shot = async name => { const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, name), Buffer.from((r.result || r).data, 'base64')); };
    await until('!!window.__componentCenter && !!document.getElementById("env-check-hint")', '首页出现「准备未完成」提示');
    const hint0 = await cdp.eval('document.getElementById("env-check-hint").textContent');
    console.log('首页提示（体检前）', hint0);
    assert.match(hint0, /体检发现 2 项准备未完成/);
    await shot('20261202-r2-1-home-hint-before.png');

    // 打开组件中心，等体检跑完。
    await cdp.eval('document.getElementById("first-run-prep")?.remove(), window.__componentCenter.open(), true');
    await until('!!document.querySelector("#env-check-dialog [data-ec-id=\\"git-bash\\"]") && !document.querySelector("#env-check-dialog [data-ec=\\"rerun\\"]").disabled', '组件中心体检完成');
    await sleep(500);
    const saved = JSON.parse(fs.readFileSync(prepFile, 'utf8'));
    const gitNow = await cdp.eval('window.__envCheck.result().items.find(i => i.id === "git-bash").status');
    const diskNow = await cdp.eval('window.__envCheck.result().items.find(i => i.id === "disk").status');
    console.log('体检结果 git-bash/disk =', gitNow, diskNow, '写回后', JSON.stringify({ problems: saved.problems, git: saved.rows['git-bash'].status, disk: saved.rows.disk.status, envMergedAt: !!saved.envMergedAt }));
    assert.equal(saved.rows['git-bash'].status, gitNow); assert.equal(saved.rows.disk.status, diskNow);
    assert.ok(saved.envMergedAt, '体检结果已写回准备结果');
    const pending = saved.problems.length;
    const hint1 = await cdp.eval('document.getElementById("env-check-hint")?.textContent || ""');
    console.log('首页提示（体检后）', JSON.stringify(hint1));
    if (pending) assert.match(hint1, new RegExp(`体检发现 ${pending} 项`)); else assert.equal(hint1, '', '全好了提示收起');

    // 注入 Git 一键安装的「全盘查找」阶段（主进程推 cli-tools:state 的格式）。
    const startedAt = Date.now() - 3000;
    await cdp.eval(`(() => { const ipc = require('electron').ipcRenderer;
      ipc.emit('cli-tools:state', {}, { available: true, busy: 'git', tools: { git: { phase: 'checking', startedAt: ${startedAt}, message: '正在全盘查找本机已有的 Git（注册表、各硬盘），找不到再下载安装…' } } });
      ipc.emit('download-progress:update', {}, { point: 'welink', phase: 'checking', startedAt: ${startedAt}, message: '正在全盘查找本机是否已装 welink-cli（最多约 2 分钟），没有再从内部软件源安装…' });
      document.querySelector('[data-ec-id="git-bash"]').dataset.e2eMark = '1';
      document.querySelector('[data-ec-id="git-bash"]').scrollIntoView({ block: 'center' });
      return true; })()`);
    const read = () => cdp.eval(`JSON.stringify({ git: document.querySelector('[data-ec-prog="git-bash"]')?.textContent || '', welink: document.querySelector('[data-ec-prog="welink"]')?.textContent || '(没有 welink 行)', mark: document.querySelector('[data-ec-id="git-bash"]')?.dataset.e2eMark || '' })`).then(JSON.parse);
    const a = await read();
    await sleep(2200);
    const b = await read();
    console.log('进行中', JSON.stringify(a), '→', JSON.stringify(b));
    assert.match(a.git, /正在全盘查找本机已有的 Git/);
    const sec = t => Number((/已用 (\d+) 秒/.exec(t) || [])[1]);
    assert.ok(sec(b.git) >= sec(a.git) + 2, '已用时间每秒走');
    assert.equal(b.mark, '1', '只刷新进度那一块，行节点没被整页重画替换');
    if (!/没有 welink 行/.test(b.welink)) assert.match(b.welink, /全盘查找本机是否已装 welink-cli/);
    await shot('20261202-r2-2-component-center-searching.png');

    // 收尾：Git 找到了 → 完成态；ticker 停。
    await cdp.eval(`require('electron').ipcRenderer.emit('cli-tools:state', {}, { available: true, busy: null, tools: { git: { phase: 'done', found: 'C:/Program Files/Git/bin/bash.exe' } } }), true`);
    await cdp.eval(`require('electron').ipcRenderer.emit('download-progress:update', {}, { point: 'welink', phase: 'done', message: '这台电脑已经装了 welink-cli，不用重复安装' }), true`);
    await sleep(400);
    const c = await read();
    console.log('完成', JSON.stringify(c));
    assert.doesNotMatch(c.git, /已用/);
    assert.match(c.git, /已经有 Git Bash/, "找到已有的 Git 不说「安装完成」");
    await shot('20261202-r2-3-component-center-done.png');
    console.log('PASS 截图目录', out);
  } finally {
    await gracefulQuit(hub).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
}
main().catch(error => { console.error('FAIL', error && error.stack || error, error && error.logTail || ''); process.exitCode = 1; });
