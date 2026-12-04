'use strict';
// 会议室「登录」不闪退（2026-12-04）：Hub RoomBooking -> 签名组件（真实 Python 进程）-> 真实无头 Edge -> 本机假站点。
// 不连公司网络、不弹窗（夹具强制无头）。需要装了 PyQt5 和 playwright 的 Python：ROOM_LOGIN_PYTHON=<python.exe>。
// 场景：A 打开出错（模拟免密不可用、跳转被中断）后窗口保持打开 -> 模拟手动登录 -> 自动收窗回到 Hub；
//      B 免密可用（已登录）照旧几秒内自动收窗；C（对照）旧组件 2.1.8 在场景 A 下一开就关。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http'), assert = require('node:assert/strict');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { killTree } = require('../core/company-assistant/room-component');
const REPO = path.resolve(__dirname, '..');
const PY = process.env.ROOM_LOGIN_PYTHON;
const OUT = path.resolve(process.env.ROOM_LOGIN_OUT || path.join(os.tmpdir(), 'room-login-manual-e2e'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(250); } throw Error('timeout: ' + label); };
const FORM = '<html><body><h1>会议室预定</h1><input class="ev_textField_input" style="width:200px"></body></html>';
// 登录页：用户提交账号密码后（测试里由 /__login 代替），页面跳回会议室。
const LOGIN = '<html><body><h1>统一登录</h1><input name="u"><input type="password"><script>setInterval(()=>fetch("/__state").then(r=>r.json()).then(s=>{if(s.loggedIn)location.href="/meetingroom/#/"}),500)</script></body></html>';

function site() {
  const state = { loggedIn: false };
  const server = http.createServer((req, res) => {
    const send = body => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(body); };
    if (req.url.startsWith('/meetingroom')) return send(state.loggedIn ? FORM : '<html><head><script>location.replace("/login")</script></head></html>');
    if (req.url.startsWith('/login')) return send(LOGIN);
    if (req.url === '/__login') { state.loggedIn = true; return send('ok'); }
    if (req.url === '/__state') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(state)); }
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}

async function scenario(name, { version, mode, loggedIn }, web, result) {
  const root = fs.mkdtempSync(path.join(OUT, name + '-')), home = path.join(root, 'meeting-room');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ 高级: { 网址: web.url + '/meetingroom/#/', 浏览器: 'Edge' } }), 'utf8');
  web.state.loggedIn = !!loggedIn;
  const bundle = path.join(REPO, `core/company-assistant/room-component/msz-code-${version}.zip`);
  const a = new CompanyAssistant({ dataDir: path.join(root, 'data'), roomHome: home, noTimer: true, noTools: true, powerSaveBlocker: {},
    roomCommand: [PY, path.join(__dirname, 'fixtures/company-room-login-control.py'), bundle, mode],
    roomEnv: { PYTHONIOENCODING: 'utf-8', MSZ_HUB_TEST_INSTANCE: 'room-login-' + name + '-' + process.pid } });
  const out = { name, version, mode, loggedIn: !!loggedIn, steps: [] };
  const s = () => a.rooms.status();
  const helper = () => a.rooms.helper() || {};
  const mark = (step, extra = {}) => { const st = s(); out.steps.push({ step, t: Date.now(), loginBusy: st.loginBusy, loginSince: st.loginSince, loginIssue: st.loginIssue, loginState: helper().loginState, ...extra }); };
  try {
    await a.rooms.ensure({ user: true });
    await until(() => s().connected, 'component connected');
    const clicked = Date.now();
    await a.rooms.command('login', {}, { user: true });
    mark('clicked login');
    await until(() => s().loginBusy || /已打开浏览器|打开登录浏览器失败/.test(helper().logs || ''), 'login window opened', 60000);
    await sleep(6000);   // 旧版在这段时间里早就关窗了
    // 「已打开浏览器」是组件把窗口交给用户的那一句；旧版打开出错时直接收窗（浏览器退出要几秒，失败那句和 loginBusy 都晚一点才出现）。
    const logs = helper().logs || '';
    const windowOpen = s().loginBusy && /已打开浏览器/.test(logs.slice(logs.lastIndexOf('打开浏览器供你登录'))) && !/打开登录浏览器失败|登录窗口被关闭|等待登录超时/.test(logs);
    mark('6s after open', { windowOpen });
    if (windowOpen) {
      const manual = Date.now();
      await fetch(web.url + '/__login');   // 模拟用户在窗口里输完账号密码
      await until(() => /登录成功，/.test(helper().logs || ''), 'login detected', 30000);
      const detectMs = Date.now() - manual;
      // 认出登录成功后组件关浏览器：本机 Edge 退出要 8 秒上下（和抢订收尾同一段，旧版就如此），之后 Hub 横幅才换。
      await until(() => !s().loginBusy && !s().loginWatching, 'login settled', 60000);
      mark('after manual login', { detectMs, closedAfterMs: Date.now() - manual });
    } else {
      await until(() => !s().loginBusy && !s().loginWatching, 'watch settled', 60000);
      mark('window already closed');
    }
    out.logTail = String(helper().logs || '').split(/\r?\n/).filter(l => /登录|浏览器|会议室页面/.test(l)).slice(-8);
    out.totalMs = Date.now() - clicked;
    result.scenarios.push(out);
    return out;
  } finally {
    a.close();
    if (a.rooms.child?.exitCode == null && a.rooms.child?.pid) await killTree(a.rooms.child).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

(async () => {
  assert.ok(PY, 'ROOM_LOGIN_PYTHON required');
  fs.mkdirSync(OUT, { recursive: true });
  const web = await site(), result = { localMockOnly: true, headless: true, scenarios: [] };
  try {
    const signed = JSON.parse(fs.readFileSync(path.join(REPO, 'core/company-assistant/room-component/control.json'), 'utf8')).version;
    const A = await scenario('A-manual', { version: signed, mode: 'nav-error' }, web, result);
    assert.equal(A.steps[1].windowOpen, true, 'A: 打开出错后窗口保持打开');
    assert.match(A.logTail.join('\n'), /会议室页面没能直接打开/);
    const last = A.steps.at(-1);
    assert.equal(last.loginBusy, false); assert.equal(last.loginState, true); assert.equal(last.loginIssue, null);
    assert.ok(last.detectMs < 5000, 'A: 手动登录后 5 秒内认出');
    assert.ok(last.closedAfterMs < 30000, 'A: 手动登录后 30 秒内回到 Hub');
    const B = await scenario('B-free', { version: signed, mode: 'plain', loggedIn: true }, web, result);
    assert.equal(B.steps.at(-1).loginState, true); assert.equal(B.steps.at(-1).loginIssue, null);
    const C = await scenario('C-old', { version: '2.1.8', mode: 'nav-error' }, web, result);
    assert.equal(C.steps[1].windowOpen, false, 'C: 旧组件一开就关（复现闪退）');
    assert.match(C.steps.at(-1).loginIssue?.reason || '', /没能打开：.*ERR_ABORTED/);
    result.ok = true;
  } catch (e) { result.ok = false; result.error = e.stack; process.exitCode = 1; }
  finally {
    web.server.close();
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 1));
  }
})();
