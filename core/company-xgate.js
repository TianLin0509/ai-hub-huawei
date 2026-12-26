'use strict';
// 公司网页「免密登录」体检与提醒（2026-12-02）。
// 公司电脑上的免密登录靠安全客户端 xGate：登录页显示「正在尝试xGate免密登录...」，页面去问本机 https://localhost:18080，
// 问到就自动跳回目标站（公司真机实测：无头 Edge 复制登录状态 8 秒、全新空白资料 7 秒登上考勤）。
// Hub 自己的浏览器窗口里这一步不生效，所以帖子、考勤、门户待办的「登录」一律改成：用无头 Edge 再免密读一次；
// 还停在登录页时，用这里的体检判断是 xGate 没在运行，还是在运行但没打开 w3 免密登录，提醒用户去 xGate 里打开后重试。
const net = require('net');

const XGATE_PORT = 18080;
const XGATE_PORTS = [18080, 63735];

// 本机 xGate / SPES5 端口能不能连上：running / absent。默认同时探测 18080 与 63735，只做 TCP 连接，不发任何数据。
function probeXgate({ port, ports, timeoutMs = 1500, hosts = ['127.0.0.1', '::1'], connect = net.connect } = {}) {
  const targets = port != null ? [port] : (Array.isArray(ports) && ports.length ? ports : XGATE_PORTS);
  const one = (host, p) => new Promise(resolve => {
    let done = false;
    const finish = ok => { if (done) return; done = true; try { sock.destroy(); } catch { /* 已关 */ } resolve(ok); };
    const sock = connect({ host, port: p });
    sock.setTimeout?.(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
  const probes = [];
  for (const p of targets) for (const h of hosts) probes.push(one(h, p));
  return Promise.all(probes).then(list => (list.some(Boolean) ? 'running' : 'absent'), () => 'unknown');
}

// 停在登录页时给用户的一句提醒（只写原因和下一步，按钮在页面上）。
function loginHint(xgate) {
  if (xgate === 'absent') return {
    xgate, title: '没检测到 xGate 在运行',
    text: '后台 Edge 停在公司登录页：没检测到 xGate（公司安全客户端）在运行，免密登录用不了。先启动 xGate 并登录，在 xGate 里打开「w3 免密登录」，再点「重试免密登录」。',
  };
  return {
    xgate: xgate || 'unknown', title: '没能免密登录',
    text: '后台 Edge 停在公司登录页，没能免密登录：多半是 xGate 里没打开「w3 免密登录」。打开 xGate → 打开「w3 免密登录」→ 回来点「重试免密登录」。已经打开了仍不行，用 Edge 打开一次公司网页确认不用输密码，再点「重试免密登录」。',
  };
}

async function diagnoseLogin(opts = {}) {
  let xgate = 'unknown';
  try { xgate = await (opts.probe || probeXgate)(opts); } catch { /* 体检失败按未知处理 */ }
  return loginHint(xgate);
}

// 后台 Edge 偶发起不来（排队等名额超时、内存紧张、被取消）：过一会儿再试多半就好，不急着退回 Hub 登录窗口（复审 P2）。
const TRANSIENT_EDGE = /排队超过|可用内存只剩|已取消/;
function transientEdgeError(text) { return TRANSIENT_EDGE.test(String(text || '')); }

module.exports = { XGATE_PORT, XGATE_PORTS, probeXgate, loginHint, diagnoseLogin, transientEdgeError };
