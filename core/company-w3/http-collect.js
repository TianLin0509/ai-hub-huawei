'use strict';
//   当 w3 登录中心已持有有效门户单点 Cookie 时，直接在主进程用 HTTPS（含 Windows 系统根证书）发出与门户首页完全一致的 5 项只读查询，
//   耗时 < 1 秒、0 BrowserWindow、0 msedge.exe 子进程；Cookie 过期或未登录时立即返回 needsLogin，无缝回落内置分区或兜底链路。
const { nodeRequest, ACCOUNT_PATH } = require('../w3-login/http');

async function collectPortalViaHttp({
  portalUrl,
  cookieHeader,
  listMax = 30,
  timeoutMs = 8000,
  signal = null,
  request = nodeRequest,
} = {}) {
  const started = Date.now();
  let origin = '';
  let host = '';
  try {
    const u = new URL(String(portalUrl || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('invalid protocol');
    origin = u.origin;
    host = u.host;
  } catch {
    return { ok: false, error: '门户地址无效', tookMs: 0 };
  }
  const cookie = String(cookieHeader || '').trim();
  if (!cookie) {
    return { ok: false, needsLogin: true, error: '暂无可用的门户登录态', finalHost: host, tookMs: 0 };
  }

  const n = Math.max(1, Math.min(100, Number(listMax) || 30));
  const R = { calls: {} };
  const setCookies = [];

  let activeCookie = cookie;
  const cookiePairs = new Map();
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) cookiePairs.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const absorbSetCookies = list => {
    let changed = false;
    for (const sc of list) {
      if (!sc) continue;
      setCookies.push(sc);
      const first = String(sc).split(';')[0] || '';
      const eq = first.indexOf('=');
      if (eq > 0) {
        const k = first.slice(0, eq).trim();
        const v = first.slice(eq + 1).trim();
        if (k && v) { cookiePairs.set(k, v); changed = true; }
      }
    }
    if (changed) activeCookie = [...cookiePairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  };

  const get = async (key, relPath) => {
    const t0 = Date.now();
    try {
      const res = await request({
        url: origin + relPath,
        method: 'GET',
        headers: {
          Cookie: activeCookie,
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json',
        },
        timeoutMs,
        signal,
      });
      if (Array.isArray(res?.setCookie) && res.setCookie.length) {
        absorbSetCookies(res.setCookie);
      }
      const status = Number(res?.status) || 0;
      R.calls[key] = { status, ms: Date.now() - t0 };
      if (status < 200 || status >= 300) return null;
      try { return JSON.parse(String(res?.text || '')); } catch { return null; }
    } catch (e) {
      if (signal?.aborted || e?.code === 'ABORT_ERR') throw e;
      R.calls[key] = { status: 0, error: String(e?.code || e?.message || e).slice(0, 80) };
      return null;
    }
  };

  try {
    const acc = await get('account', ACCOUNT_PATH);
    if (!acc || !acc.uid) {
      R.login = false;
      const accCall = R.calls.account || {};
      if (accCall.status === 0) {
        return {
          ok: false,
          netError: accCall.error || 'NETWORK_ERROR',
          error: `门户页面没有打开（${accCall.error || '网络异常'}）`,
          finalHost: host,
          tookMs: Date.now() - started,
        };
      }
      return {
        ok: false,
        needsLogin: true,
        onTarget: true,
        value: R,
        setCookies,
        error: '门户没有返回账号信息',
        finalHost: host,
        tookMs: Date.now() - started,
      };
    }

    R.login = true;
    const p = acc.profile || {};
    R.me = {
      uid: acc.uid,
      email: acc.email || '',
      name: p.lname || '',
      nameEn: p.userName || '',
      employeeNumber: acc.employeeNumber || '',
      deptCode: p.departmentCode || '',
      area: p.areaCode || '',
      isManager: p.isManager ? 1 : 0,
    };

    const ts = () => Date.now();
    const enc = s => encodeURIComponent(encodeURIComponent(s));
    const [todo, apply, task, docs] = await Promise.all([
      get('todoCount', '/service/rest/task/getappinfocount?lan=cn&type=2&timestamp=' + ts()),
      get('applyApps', '/service/rest/task/appinfo?lan=cn&type=2&timestamp=' + ts()),
      get('taskCount', '/next/proxyw3/p/plinkunitask/w3/tasks/find/count'),
      get('docs', '/service/rest/info/common/docs?lan=cn&version=1&user=' + encodeURIComponent(acc.uid)),
    ]);

    const lists = async (kind, apps) => {
      const out = [];
      for (const a of apps) {
        const num = Math.min(100, Math.max(n, Number(a.appNum) || 0));
        const d = await get(
          kind + ':' + a.appName,
          '/service/rest/task/' + (kind === 'todo' ? 'tasklists' : 'applists') + '/' + enc(a.appName)
            + '?type=2&curpage=1&num=' + num + '&lan=cn&timestamp=' + ts(),
        );
        out.push({
          app: a.appName,
          count: Number(a.appNum) || 0,
          listed: d ? Number(d.count) || 0 : null,
          items: (d && Array.isArray(d.data) ? d.data : []),
        });
      }
      return out;
    };

    R.serverTime = (todo && todo.serverTime) || '';
    R.todo = todo ? { count: Number(todo.todoCount) || 0, apps: await lists('todo', Array.isArray(todo.todoData) ? todo.todoData : []) } : null;
    R.apply = Array.isArray(apply) ? { apps: await lists('apply', apply) } : null;
    R.task = task && task.data ? { count: Number(task.data.count) || 0 } : null;
    R.docs = docs && typeof docs === 'object' ? docs : null;

    return {
      ok: true,
      value: R,
      setCookies,
      loginCopy: { shared: true },
      finalHost: host,
      tookMs: Date.now() - started,
    };
  } catch (e) {
    return {
      ok: false,
      aborted: !!(signal?.aborted || e?.code === 'ABORT_ERR'),
      error: signal?.aborted || e?.code === 'ABORT_ERR' ? '已取消' : String(e?.message || e).slice(0, 120),
      finalHost: host,
      tookMs: Date.now() - started,
    };
  }
}

module.exports = { collectPortalViaHttp };
