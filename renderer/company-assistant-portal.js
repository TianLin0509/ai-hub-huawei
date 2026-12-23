'use strict';
// 助理页「待办」Tab 的「门户待办」组里那一行读取状态（2026-12-10，门户页删除后搬过来）。
// 读不到门户时说清原因和下一步，就地给按钮：重试、重试免密登录、登录 w3、在浏览器打开门户、一键反馈；缺域名就地填。
// 原因分类沿用后台 core/company-w3/service.js 的 failureKind；文案沿用原门户页（renderer/company-w3-page.js，已删）。
const { normalizeDomain } = require('../core/company-forum/sites');
const { PUBLIC_MAIL, PARTNER_W3_DOMAIN } = require('../core/company-domain');
const FAILURES = {
  domain: { title: '没找到公司域名', why: () => '门户地址要用公司域名拼出来，这台电脑的助理、帖子设置里都没找到。', next: '在下面填公司邮箱或域名，点「保存并继续」。', acts: ['domain'] },
  'no-edge': { title: '这台电脑没找到 Edge 浏览器', why: () => '门户是在后台用无头 Edge 读的（不弹窗），没有 Edge 就读不了。', next: '安装或修复 Microsoft Edge 后点「重试」。', acts: ['retry', 'feedback'] },
  edge: { title: '后台浏览器没起来', why: r => '这次后台的无头 Edge 没能启动或中途断开（' + (r.error || '') + '）。', next: '点「重试」；连着几次都这样，点「一键反馈」，会带上门户日志。', acts: ['retry', 'feedback'] },
  login: { title: '门户停在登录页，没能免密登录', why: r => (r.loginHint?.text || '后台 Edge 借用你本机 Edge 的登录状态和公司 xGate 免密登录；这次等了 45 秒仍停在' + (r.finalHost ? ' ' + r.finalHost : '登录页') + '。'), next: '在 xGate 里打开「w3 免密登录」，再点「重试免密登录」。', acts: ['relogin', 'portal', 'feedback'] },
  // #1092：合作方 w3 站点和主域名门户都没打开（已自动换着试过），就地填本人能打开的 w3 地址。
  'w3-url': { title: 'w3 门户地址打不开', why: r => '已自动试过 ' + ((r.triedHosts || []).join(' 和 ') || '默认门户地址') + '，都没打开。' + (netWhy(r) ? netWhy(r) : ''), next: '在下面填你平时登录 w3 用的地址（w3. 开头的地址或公司域名），点「保存并继续」；或检查网络、VPN 后点「重试」。', acts: ['w3url', 'retry', 'feedback'] },
  unreachable: { title: '门户页面没打开', why: r => netWhy(r) || '后台浏览器停在' + (r.finalHost && !/^chromewebdata$/.test(r.finalHost) ? ' ' + r.finalHost : '空白页') + '，多半是公司网络、VPN 或代理这会儿连不上门户。', next: '点「在浏览器打开门户」看能不能打开：能打开就回来点「重试」，打不开先检查网络。', acts: ['retry', 'portal', 'feedback'] },
  timeout: { title: '门户打开了，但读待办超时', why: () => '门户这会儿响应慢，查询没在 2 分钟内返回。', next: '过一两分钟点「重试」；连着几次都这样，点「一键反馈」。', acts: ['retry', 'feedback'] },
  query: { title: '门户的查询出错了', why: r => r.error || '', next: '点「重试」；连着几次都这样，点「一键反馈」，门户可能改版了。', acts: ['retry', 'feedback'] },
  other: { title: '门户这次没读到', why: r => r.error || '', next: '点「重试」；连着几次都这样，点「一键反馈」，会带上门户日志。', acts: ['retry', 'feedback'] },
};
// w3 登录中心开着时，「没登录」引导右上角同一个 w3 登录（登一次门户、会议室、考勤、内源共用）。
const W3_CENTER_LOGIN = { title: '门户需要先登录 w3', why: r => (r.loginHint?.text ? r.loginHint.text + ' ' : '') + 'w3 登录一次，门户、会议室、考勤、内源共用。', next: '点「登录 w3」，在弹出的公司官方登录页完成，登好后这里自动重读。', acts: ['w3login', 'w3manual', 'retry', 'feedback'] };

function netWhy(r = {}) {
  const c = String(r.netError || '');
  if (!c && r.finalHost !== 'chromewebdata') return '';
  const tail = c ? '（错误码 ' + c + '）' : '';
  if (/^(DNS_PROBE|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED)/.test(c)) return '这台电脑解析不了门户的地址' + tail + '，多半是没连上公司内网或 VPN。';
  if (/^ERR_(PROXY|TUNNEL_CONNECTION_FAILED|MANDATORY_PROXY)/.test(c)) return '经代理连门户失败' + tail + '，多半是系统代理或公司安全客户端这会儿没生效。';
  if (/^ERR_(CERT|SSL|BAD_SSL)/.test(c)) return '门户的证书校验没通过' + tail + '，多半是公司安全客户端的证书没装好或系统时间不对。';
  if (/^ERR_INTERNET_DISCONNECTED/.test(c)) return '这台电脑现在没有网络' + tail + '。';
  return '后台浏览器打不开门户，停在 Edge 的「无法访问此页面」' + tail + '，多半是公司网络、VPN 或代理这会儿连不上门户。';
}
// 卡在哪一步（#194）：主进程给的步骤码翻成一句人话（步骤码本身不含账号、路径）。
function stepText(r = {}) {
  const code = String(r.step || '');
  if (!code) return '';
  const bits = [];
  if (/(?:^|-)W3(?:-|$)/.test(code)) bits.push('已使用 w3 登录中心的共享资料');
  const copy = /(?:^|-)C0(?::([A-Z_]+))?/.exec(code);
  if (copy) bits.push(copy[1] === 'EBUSY' ? '没复制到本机 Edge 的登录状态（Edge 开着，Cookie 文件被占用）' : '没复制到本机 Edge 的登录状态');
  else if (/(?:^|-)C1/.test(code)) bits.push('已借到本机 Edge 的登录状态');
  if (/(?:^|-)L1(?:-|$)/.test(code)) bits.push('门户停在登录页');
  if (/(?:^|-)L1P(?:-|$)/.test(code)) bits.push('到了门户首页，但没查到登录账号');
  if (/(?:^|-)L2/.test(code)) bits.push('进了门户，但账号接口没返回账号');
  const blank = /(?:^|-)B0(?::([A-Z]\d[A-Z]?))?/.exec(code);
  if (blank) bits.push('换空白配置（只靠 xGate 免密）再试也没成' + ({ L1: '，仍停在登录页', L1P: '，到了门户首页但没查到登录账号', L2: '，进了门户但没拿到账号', N1: '，门户页面没打开', T1: '，查询超时', E1: '，后台 Edge 没起来' }[blank[1]] || ''));
  if (/(?:^|-)B1/.test(code)) bits.push('换空白配置后免密成功');
  return bits.length ? '卡在：' + bits.join(' → ') + '（步骤码 ' + code + '）' : '步骤码 ' + code;
}
function failureOf(r = {}, w3 = null) {
  const f = FAILURES[r.kind] || (r.needsDomain ? FAILURES.domain : r.needsLogin ? FAILURES.login : FAILURES.other);
  return f === FAILURES.login && w3?.enabled ? W3_CENTER_LOGIN : f;
}

const two = n => String(n).padStart(2, '0');
const when = at => { if (!at) return ''; const d = new Date(at), t = new Date(); const c = `${two(d.getHours())}:${two(d.getMinutes())}`; return d.toDateString() === t.toDateString() ? '今天 ' + c : `${d.getMonth() + 1}/${d.getDate()} ${c}`; };

// ui = { st: company-w3:status 结果, w3: w3-login:status 结果, busy: 0 | { kind: 'sync'|'relogin', at } }
// 返回 { head: 组标题右侧的按钮, line: 组内第一行状态 }；功能没开（st 为空）时两者都空。
function portalStatus(ui, esc) {
  const st = ui?.st;
  if (!st) return { head: '', line: '' };
  const busy = ui.busy || (st.syncing ? { kind: 'sync', at: 0 } : null);
  const sec = busy?.at ? Math.round((Date.now() - busy.at) / 1000) : 0;
  if (busy) {
    // 按阶段显示当前这一步（第三轮复审 P2）：后台读取可能串行多次、还要排队，不承诺总上限，只说每一步最长多久。
    const STEP = { fallback: '合作方站点打不开，正在改用主域名门户再读…（这一步最长约 2 分钟）', blank: '还停在登录页，正在不带登录状态再试…（只靠 xGate 免密，这一步最长约 2 分钟）' };
    const what = STEP[st.syncStep] || (busy.kind === 'relogin' ? '正在用 Edge 免密登录门户…（停在登录页会换空白配置再试一次，每一步最长约 2 分钟）'
      : st.settings?.domain === PARTNER_W3_DOMAIN ? '正在读取门户…（一般 10 秒左右；合作方站点打不开会改用主域名再读，每一步最长约 2 分钟）' : '正在读取门户…（一般 10 秒左右，最长约 2 分钟）');
    return { head: '', line: `<div class="ca-w3-line run" data-w3-state="busy" role="status"><span class="ca-w3-spin" aria-hidden="true"></span><span>${what}</span>${busy.at ? `<em data-w3-elapsed="${busy.at}">已用 ${sec} 秒</em>` : ''}</div>` };
  }
  const r = st.lastResult;
  const refresh = `<button type="button" class="ca-link quiet ca-d5-hact" data-ca="w3p:sync" title="现在打开门户首页读一次">刷新</button>`;
  if (!r || r.ok) {
    const at = when(st.lastSuccessAt);
    return { head: refresh, line: at ? '' : '<div class="ca-w3-line" data-w3-state="never">门户还没读取过，点右上角「刷新」现在读一次。</div>' };
  }
  const f = failureOf(r, ui.w3);
  const w3Busy = ui.w3?.state === 'logging-in';
  const btn = {
    retry: `<button type="button" class="ca-w3-btn pri" data-ca="w3p:sync">重试</button>`,
    relogin: `<button type="button" class="ca-w3-btn pri" data-ca="w3p:relogin">重试免密登录</button>`,
    w3login: `<button type="button" class="ca-w3-btn pri" data-ca="w3p:w3login"${w3Busy ? ' disabled aria-busy="true"' : ''}>${w3Busy ? '正在登录 w3…' : '登录 w3'}</button>`,
    // 「手动登录」：默认浏览器打开 w3 登录页（正在登录就先停掉重开），不置灰、可反复点。
    w3manual: `<button type="button" class="ca-w3-btn" data-ca="w3p:w3manual">手动登录</button>`,
    portal: st.url ? `<button type="button" class="ca-w3-btn" data-ca="w3p:open">在浏览器打开门户</button>` : '',
    feedback: `<button type="button" class="ca-w3-btn" data-ca="w3p:feedback">一键反馈</button>`,
    w3url: `<span class="ca-w3-domain"><input type="text" data-w3-domain="w3" placeholder="w3. 开头的地址或公司域名，如 https://w3.corp.com/" aria-label="w3. 开头的地址或公司域名"${ui.domainErr ? ' aria-invalid="true"' : ''}><button type="button" class="ca-w3-btn pri" data-ca="w3p:save-domain">保存并继续</button></span>${ui.domainErr ? `<em class="ca-w3-err" data-w3-domain-err role="alert">${esc(ui.domainErr)}</em>` : ''}`,
    domain: `<span class="ca-w3-domain"><input type="text" data-w3-domain placeholder="公司邮箱或域名" aria-label="公司邮箱或域名"${ui.domainErr ? ' aria-invalid="true"' : ''}><button type="button" class="ca-w3-btn pri" data-ca="w3p:save-domain">保存并继续</button></span>${ui.domainErr ? `<em class="ca-w3-err" data-w3-domain-err role="alert">${esc(ui.domainErr)}</em>` : ''}`,
  };
  const step = stepText(r);
  const stale = st.lastSuccessAt ? `（下面是 ${when(st.lastSuccessAt)} 读到的）` : '';
  const why = f.why(r);
  return { head: f.acts.includes('retry') || f.acts.includes('domain') ? '' : refresh,
    line: `<div class="ca-w3-line bad" data-w3-state="fail" data-fail-kind="${esc(r.kind || '')}" role="alert">
      <b>${esc(f.title)}</b><span class="ca-w3-at">${esc(when(r.at))}${esc(stale)}</span>
      <p title="${esc(why + (step ? '\n' + step : ''))}">${esc(why)}</p>
      <p class="ca-w3-next" title="${esc(f.next)}">下一步：${esc(f.next)}</p>
      <div class="ca-w3-acts">${f.acts.map(a => btn[a] || '').join('')}</div></div>` };
}
// 一键反馈：描述里点名两份门户日志（取数 company-w3.log、免密登录 w3-login.log），反馈按点名把它们排在最前、一定带上；
// 打开时另传 view: FEEDBACK_VIEW，按门户场景补带相关日志（门户页删除后，助理页的反馈默认不归到门户，审查 P1-5）。
const FEEDBACK_VIEW = '门户';
function feedbackText(r = {}) {
  return `门户读取不到：${failureOf(r).title}（${r.error || '无详细原因'}${r.finalHost && !String(r.error || '').includes(r.finalHost) ? '，停在 ' + r.finalHost : ''}，${when(r.at)}）${r.step ? '\n' + stepText(r) : ''}\n日志附在下面的 company-w3.log 和 w3-login.log 里。`;
}
// 缺域名时就地填的值：先在界面上校验，不合法就就地提示、不发起读取、草稿保留（后台会把不合法的值静默存成空，审查 P1）。
// 接受公司邮箱或域名；拦住格式不对的、公共邮箱的域名、多带了 w3. 前缀的。返回 { domain } 或 { error }。
const DOMAIN_EXAMPLE = '例如 corp.com';
// w3: true 时（w3 地址打不开那张卡）还接受整段 w3 地址或带 w3. 的主机名，去掉 w3. 存成域名。
function checkDomain(raw, { w3 = false } = {}) {
  let v = String(raw || '').trim().toLowerCase();
  if (!v) return { error: w3 ? '先填 w3 地址，例如 https://w3.corp.com/' : `先填公司邮箱或域名，${DOMAIN_EXAMPLE}` };
  if (v.includes('@')) v = v.split('@').pop();
  let d = normalizeDomain(v);
  if (w3 && /^w3\./.test(d)) d = normalizeDomain(d.slice(3)); // 去掉 w3. 后至少还要两段（https://w3.com/ 不算）
  // 不是 w3. 开头的完整网址（https://portal.…）：门户固定拼 w3.<域名>，照填会拼成 w3.portal.…，直接拦住说清楚；
  // 合法的多级裸域名（a.b.com）照常放行（第三轮复审 P2）。
  else if (w3 && d && /:\/\//.test(v)) return { error: '要填 w3. 开头的地址（如 https://w3.corp.com/）或公司域名（如 corp.com）' };
  if (!d) return { error: `格式不对，${DOMAIN_EXAMPLE}` };
  if (/^w3\./.test(d)) return { error: `不用带「w3.」，只填后面的公司域名，${DOMAIN_EXAMPLE}` };
  const pub = d.split('.').map((_, i, a) => a.slice(i).join('.')).find(x => PUBLIC_MAIL.test(x));
  if (pub) return { error: `${pub} 是公共邮箱，填公司邮箱或公司域名，${DOMAIN_EXAMPLE}` };
  return { domain: d };
}

const CSS = `
.ca-w3-line{margin:2px 0 6px;padding:8px 10px;border-radius:8px;background:var(--hw-surface-2,#f4f6fa);font-size:12.5px;line-height:1.5;color:var(--hw-text-2,#4a5060)}
.ca-w3-line.bad{background:var(--hw-red-soft,#fdf1f0);color:var(--hw-text-1,#1f2329)}
.ca-w3-line.bad b{color:var(--hw-red,#c0392b);margin-right:6px}
.ca-w3-line p{margin:2px 0 0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.ca-w3-line .ca-w3-next{color:var(--hw-text-2,#4a5060)}
.ca-w3-line .ca-w3-at{font-size:11.5px;color:var(--hw-text-3,#8a8f99)}
.ca-w3-line.run{display:flex;align-items:center;gap:8px}
.ca-w3-line.run em{font-style:normal;margin-left:auto;color:var(--hw-text-3,#8a8f99);white-space:nowrap}
.ca-w3-spin{flex:none;width:12px;height:12px;border-radius:50%;border:2px solid var(--hw-brand,#3478f6);border-right-color:transparent;animation:ca-w3-spin .8s linear infinite}
@keyframes ca-w3-spin{to{transform:rotate(360deg)}}
.ca-w3-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;align-items:center}
.ca-w3-btn{height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--hw-line,#d9dce3);background:var(--hw-surface,#fff);color:var(--hw-text-1,#1f2329);font-size:12px;cursor:pointer}
.ca-w3-btn.pri{background:var(--hw-brand,#3478f6);border-color:var(--hw-brand,#3478f6);color:var(--hw-text-on,#fff)}
.ca-w3-btn[disabled]{opacity:.6;cursor:default}
.ca-w3-domain{display:flex;gap:6px;flex:1;min-width:0}
.ca-w3-err{flex-basis:100%;font-style:normal;font-size:12px;color:var(--hw-red,#c0392b)}
.ca-w3-domain input[aria-invalid="true"]{border-color:var(--hw-red,#c0392b)}
.ca-w3-domain input{flex:1;min-width:0;height:26px;padding:0 8px;border:1px solid var(--hw-line,#d9dce3);border-radius:6px;font-size:12px;background:var(--hw-surface,#fff);color:var(--hw-text-1,#1f2329)}
`;
function injectCss(document) {
  if (document.getElementById('ca-w3-style')) return;
  const s = document.createElement('style'); s.id = 'ca-w3-style'; s.textContent = CSS; document.head.appendChild(s);
}

module.exports = { FAILURES, W3_CENTER_LOGIN, FEEDBACK_VIEW, netWhy, stepText, failureOf, portalStatus, feedbackText, checkDomain, injectCss };
