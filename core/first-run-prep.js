'use strict';
// 首次启动准备（2026-11-09 用户定）：第一次打开 Hub 时把该查的都查掉、该取的都取好，结果存下来；以后打开不用等。
// 判断要不要重做靠「文件指纹」：CodeAgent 主程序的路径、大小、修改时间，不启动程序、不联网，不到 1 毫秒。
//   full    没做过（或准备项有大改，SCHEMA 加一）：全屏准备页
//   changed CodeAgent 换了版本或新装了：不弹全屏，右下角只重做受影响的几项
//   remind  上次有没处理好的项：只给一条可关的小提示
//   none    什么都不做
// 每一步都各自限时、各自兜底，一步出错只影响它自己。这里不碰界面，也不读密钥以外的账号内容。
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const SCHEMA = 1;
const STATE_FILE = 'first-run-prep.json';
const ST = Object.freeze({ wait: 'wait', run: 'run', ok: 'ok', warn: 'warn', bad: 'bad', off: 'off', hold: 'hold' });
const ENV_ROWS = Object.freeze(['codeagent', 'claude', 'codex', 'dsh', 'git-bash', 'node', 'welink', 'ppt-doctor', 'app-update', 'disk', 'data-dir']);
const CHANGED_ROWS = new Set(['codeagent', 'login', 'models', 'proxy', 'sign', 'hello']);
const RECHECK = Object.freeze({ label: '重新检查', act: 'recheck' });
// 用到才需要的工具：没装不算问题，准备页不标红、不催装（安装入口在环境体检页）。
const OPTIONAL_ROWS = new Set(['claude', 'codex', 'dsh', 'welink', 'ppt-doctor']);
// 只是推广提醒的行：标黄给人看，但不算「准备未完成」，不触发首页提醒。
const NUDGE_ROWS = new Set(['w3']);

function layout({ isCompany }) {
  const company = isCompany ? [
    ['账号与区域', [['login', 'CodeAgent 登录'], ['w3', 'w3 免密登录（xGate）'], ['zone', '所在区域'], ['pool', '可选账号（不添加也能用个人账号）']]],
    ['模型', [['models', '可用模型清单'], ['proxy', '公司模型通道'], ['sign', '公司模型连接凭证'], ['hello', '验证模型能否回答']]],
  ] : [];
  return [
    ['工具', [['codeagent', 'CodeAgent'], ['claude', 'Claude'], ['codex', 'Codex'], ['dsh', 'DSH'], ['git-bash', 'Git Bash'], ['node', 'Node.js'], ['welink', 'WeLink'], ['ppt-doctor', 'PPT Doctor']]],
    ...company,
    ['网络与更新', [['app-update', '一键更新（公司内源）'], ['sys-proxy', '系统代理']]],
    ['本机条件', [['disk', '磁盘空间'], ['data-dir', '数据目录可写'], ['clock', '系统时间']]],
  ].map(([name, rows]) => ({ name, rows: rows.map(([id, label]) => ({ id, label })) }));
}

function readState(dataDir) {
  try { const s = JSON.parse(fs.readFileSync(path.join(dataDir, STATE_FILE), 'utf8')); return s && typeof s === 'object' ? s : null; }
  catch { return null; }
}
function writeState(dataDir, state) {
  try { require('./atomic-write').writeFileAtomic(fs, path.join(dataDir, STATE_FILE), JSON.stringify(state, null, 2)); return true; }
  catch { return false; }
}
function fingerprint(file) {
  if (!file) return null;
  try { const s = fs.statSync(file); return s.isFile() ? { path: file, size: s.size, mtimeMs: Math.round(s.mtimeMs) } : null; }
  catch { return null; }
}
const sameFingerprint = (a, b) => !!a && !!b && String(a.path).toLowerCase() === String(b.path).toLowerCase() && a.size === b.size && a.mtimeMs === b.mtimeMs;

function pendingCount(state) {
  if (!state || !state.at) return null;
  // w3 免密是推广提醒，不算没准备好（审查 m6 P1-4）。
  if (state.rows && typeof state.rows === 'object') return new Set([...Object.entries(state.rows).filter(([id, r]) => ['bad', 'warn', 'hold'].includes(r?.status) && !NUDGE_ROWS.has(id)).map(([id]) => id), ...(state.problems || [])]).size;
  return Array.isArray(state.problems) ? new Set(state.problems).size : null;
}

function decide(state, current) {
  if (!state || state.schema !== SCHEMA) return 'full';
  // CodeAgent 没了不算「变了」：等用户用到时由原有提示接住，不在打开时打扰。
  if (current && !sameFingerprint(state.fingerprint, current)) return 'changed';
  return Array.isArray(state.problems) && state.problems.length ? 'remind' : 'none';
}

function limited(promise, ms, fallback) {
  let timer;
  return Promise.race([Promise.resolve(promise).finally(() => clearTimeout(timer)), new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); })]);
}

// 经本机反代真实问一句：默认模型不行就换下一个（有的账号只有 DeepSeek 权限）。key 只进请求头。
function askOnce({ port, key, model, timeoutMs = 20000 }) {
  return new Promise(resolve => {
    const body = JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the word OK only.' }] });
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', timeout: timeoutMs,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { if (text.length < 4000) text += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* 非 JSON 按失败算 */ }
        const answer = Array.isArray(parsed?.content) ? parsed.content.map(c => c?.text || '').join('').trim() : '';
        resolve(res.statusCode === 200 && answer ? { ok: true, model, answer }
          : { ok: false, model, error: String(parsed?.error?.message || parsed?.message || `HTTP ${res.statusCode}`).slice(0, 200) });
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`${Math.round(timeoutMs / 1000)} 秒内没有回答`)); });
    req.on('error', error => resolve({ ok: false, model, error: error.message }));
    req.end(body);
  });
}
async function helloAny({ port, key, models, ask = askOnce }) {
  let last = { ok: false, error: '没有可试的模型' };
  for (const model of models) { last = await ask({ port, key, model }); if (last.ok) return last; }
  return last;
}

// 体检的一项 → 准备页的一行（首启准备和事后合并写回共用，口径一致）。
function envRow(id, item) {
  if (OPTIONAL_ROWS.has(id) && item.status !== 'ok') return { id, status: ST.off, detail: item.installed === false ? '没装，用到时再装' : [item.detail, item.cause].filter(Boolean).join('：'), fixes: [] };
  return { id, status: item.status, detail: item.status === 'ok' || item.status === 'off' ? item.detail : [item.detail, item.cause].filter(Boolean).join('：'),
    fixes: (item.fixes || []).map(fix => (fix.act === 'open-codeagent' ? { ...fix, label: '已装，手动选择' } : fix)) };
}

// 体检结束后把工具这几行合并写回准备结果（2026-12-02）：在组件中心或报错卡里修好的项，
// 首页「体检发现 N 项准备未完成」、「查看准备结果」、启动时的提醒都跟着变，不再停在首启那一次。
// 只改准备结果里已有的行；没做过首启准备（state 为空）时返回 null，不凭空造一份。
function mergeEnvCheck(state, items, { now = Date.now() } = {}) {
  if (!state || !state.at || !state.rows || typeof state.rows !== 'object' || !Array.isArray(items)) return null;
  const byId = new Map(items.map(i => [i.id, i]));
  const rows = { ...state.rows };
  const touched = new Set();
  for (const id of ENV_ROWS) {
    const item = byId.get(id);
    if (!item || !rows[id] || !item.status || item.status === 'pending') continue;
    rows[id] = envRow(id, item);
    touched.add(id);
  }
  if (!touched.size) return null;
  const problems = [...new Set([...(state.problems || []).filter(id => !touched.has(id)), ...[...touched].filter(id => rows[id].status === ST.bad)])];
  return { ...state, rows, problems, envMergedAt: now };
}

// w3 免密一行：r = { xgate: 登录中心的免密结论, port: 'running' | 'absent' | 'unknown' }；登录中心没启用时 r 为空。
function w3Row(r) {
  if (!r) return { status: ST.off, detail: '这台电脑没启用 w3 登录中心' };
  if (r.xgate === 'on') return { status: ST.ok, detail: '已开启，Hub 自动保持 w3 登录' };
  // 先看实时端口（审查 m6 P1-4）：不通就是 xGate 没在运行；通了再看上次结论；探不出来又没有结论就不下判断。
  if (r.port === 'running' && r.xgate !== 'off') return { status: ST.ok, detail: `xGate 在运行；第一次登录 w3 时自动识别免密。还没开免密的话：打开右下角托盘的 xGate → 安全服务 → W3 免密登录 → 点「环境验证」输一次 w3 密码` };
  if (r.port === 'unknown' && r.xgate !== 'off') return { status: ST.off, detail: '没能确认 xGate 状态，第一次登录 w3 时自动识别' };
  const why = r.port === 'absent' ? '没检测到 xGate 在运行' : 'xGate 在运行，但没打开 W3 免密登录';
  return { status: ST.warn, detail: `开启 xGate 免密：以后不用再输密码，Hub 自动保持登录。${why}：打开右下角托盘的 xGate → 安全服务 → W3 免密登录 → 点「环境验证」输一次 w3 密码`, fixes: [RECHECK] };
}

// deps 见 main/ipc/first-run-handlers.js；全部可替换，单测不启动任何真实程序。
function createPrep({ isCompany, deps, emit = () => {} }) {
  async function run(mode = 'full') {
    const only = mode === 'changed' ? CHANGED_ROWS : null;
    const groups = layout({ isCompany }).map(g => ({ name: g.name, rows: g.rows.filter(r => !only || only.has(r.id)) })).filter(g => g.rows.length);
    const ids = new Set(groups.flatMap(g => g.rows.map(r => r.id)));
    const rows = {};
    const set = (id, status, detail = '', fixes = []) => {
      if (!ids.has(id)) return;
      rows[id] = { id, status, detail, fixes };
      try { emit({ type: 'row', row: rows[id] }); } catch { /* 界面没开 */ }
    };
    const step = async (id, ms, fn) => {
      set(id, ST.run, '检查中…');
      try { const r = await limited(fn(), ms, { status: ST.warn, detail: `${Math.round(ms / 1000)} 秒内未能确认结果。可以先进入 Hub；使用这项功能前，请点『重新检查』。`, fixes: [RECHECK] }); set(id, r.status, r.detail, r.fixes || []); return r; }
      catch (error) { const r = { status: ST.warn, detail: `这一项没查成：${String(error.message || error).slice(0, 160)}`, fixes: [RECHECK] }; set(id, r.status, r.detail, r.fixes); return r; }
    };
    const hold = (list, why) => list.forEach(id => set(id, ST.hold, why));
    const off = (list, why) => list.forEach(id => set(id, ST.off, why));
    try { emit({ type: 'start', mode, groups }); } catch { /* 界面没开 */ }

    // 先找 CodeAgent，后面各步共用这一份结果。
    try { await limited(deps.discover(), 12000, null); } catch { /* 找不到时由体检那一行说明 */ }
    const hasCli = !!deps.codeagentFile();

    const env = (async () => {
      ENV_ROWS.forEach(id => set(id, ST.run, '检查中…'));
      let result = null;
      try { result = await deps.envCheck(); } catch (error) { result = { ok: false, error: error.message }; }
      const items = new Map((result?.items || []).map(i => [i.id, i]));
      for (const id of ENV_ROWS) {
        const item = items.get(id);
        if (!item) set(id, result?.ok === false ? ST.warn : ST.off, result?.ok === false ? '体检没跑成，稍后可重新检查' : '不适用', result?.ok === false ? [RECHECK] : []);
        else { const r = envRow(id, item); set(id, r.status, r.detail, r.fixes); }
      }
    })();

    const account = !isCompany ? Promise.resolve() : (async () => {
      if (!hasCli) { hold(['login', 'models'], '等 CodeAgent 装好'); return; }
      const login = await step('login', 6000, async () => {
        const state = await deps.loginState();
        return state === 'ready' ? { status: ST.ok, detail: '已登录' }
          : { status: ST.bad, detail: '还没登录：点「一键登录」完成登录，回到 Hub 后自动重新检查', fixes: [{ label: '一键登录', act: 'codeagent-login' }, RECHECK] };
      });
      if (login.status !== ST.ok) { hold(['models'], '等登录好'); return; }
      // 读模型清单要启动一次 CodeAgent，可能比较慢：到时间就让它后台继续，不拖住用户。
      await step('models', 14000, async () => {
        const r = await limited(deps.readModels(), 14000, { pending: true });
        if (r.pending) return { status: ST.off, detail: '读得比较慢，已转到后台继续' };
        if (r.skipped === true) return { status: ST.off, detail: '第一次建会话时读取' };
        return r.ok ? { status: ST.ok, detail: r.models.slice(0, 4).join('、') } : { status: ST.warn, detail: `这次没读到：${String(r.error || '').slice(0, 120)}，建会话时会再读`, fixes: [RECHECK] };
      });
    })();

    const proxy = !isCompany ? Promise.resolve() : (async () => {
      const chain = ['proxy', 'zone', 'pool', 'sign', 'hello'];
      if (!hasCli) { hold(chain, '等 CodeAgent 装好'); return; }
      if (!deps.proxyEnabled()) { off(chain, '还没开公司模型，开启时会自动准备'); return; }
      chain.forEach(id => set(id, ST.run, '检查中…'));
      let status = await limited(deps.proxyReady().catch(error => ({ state: 'failed', message: error.message })), 40000, { state: 'not-ready', message: '等了 40 秒还没准备好' });
      if (status.state !== 'running' && deps.proxyReload) status = await limited(deps.proxyReload().catch(error => ({ state: 'failed', message: error.message })), 40000, status);
      if (status.state !== 'running') {
        set('proxy', ST.bad, String(status.message || '没能启动').slice(0, 300), [{ label: '重新启动通道', act: 'proxy-restart' }, RECHECK]);
        if (status.code === 'ZONE_UNKNOWN') set('zone', ST.bad, '没识别出区域：到 Token 页「部门 API」点任一工具的「设置」，在「公司模型」里选择「所在区域」', [RECHECK]);
        hold(chain.slice(1).filter(id => !(id === 'zone' && status.code === 'ZONE_UNKNOWN')), '等公司模型通道好');
        return;
      }
      set('proxy', ST.ok, '已启动');
      set('zone', status.zone?.zone ? ST.ok : ST.off, status.zone?.text || '接口地址已配置，不按区域区分');
      const accounts = Array.isArray(status.accounts) ? status.accounts.length : 0;
      set('pool', accounts ? ST.ok : ST.off, accounts ? `${accounts} 个账号` : '只用个人账号');
      set('sign', ST.ok, status.firstInit?.ran ? '已取得并存好，以后不用再取' : '已有缓存，直接用');
      await step('hello', 45000, async () => {
        const r = await deps.hello();
        return r.ok ? { status: ST.ok, detail: `${r.model} 回答了「${r.answer.slice(0, 20)}」，这条路真的通` }
          : { status: ST.bad, detail: `模型没有回答：${r.error}`, fixes: [{ label: '重新启动通道', act: 'proxy-restart' }, RECHECK] };
      });
    })();

    const network = only ? Promise.resolve() : Promise.all([
      step('sys-proxy', 5000, async () => { const r = await deps.systemProxy(); return { status: ST.ok, detail: r === 'DIRECT' || !r ? '直连' : '使用系统代理，本机模型通道不经过它' }; }),
      step('clock', 8000, async () => {
        const skew = await deps.clockSkew();
        if (skew == null) return { status: ST.off, detail: '没有可对照的时间，已跳过' };
        return Math.abs(skew) > 300000 ? { status: ST.warn, detail: `电脑时间差了约 ${Math.round(Math.abs(skew) / 60000)} 分钟，证书和签名可能失败，请校准系统时间`, fixes: [RECHECK] } : { status: ST.ok, detail: '正常' };
      }),
    ]);

    // w3 免密（2026-12-08 定：首次准备页推同事开 xGate 免密）：只看登录中心已有结论和本机 xGate 端口，不起浏览器。
    const w3 = !isCompany || !ids.has('w3') ? Promise.resolve() : step('w3', 5000, async () => {
      const r = await (deps.w3Xgate ? deps.w3Xgate() : null);
      return w3Row(r);
    });
    await Promise.all([env, account, proxy, network, w3].map(p => Promise.resolve(p).catch(() => {})));
    const list = Object.values(rows);
    const problems = list.filter(r => r.status === ST.bad).map(r => r.id);
    const summary = { problems, held: list.filter(r => r.status === ST.hold).map(r => r.id) };
    const previous = deps.readState?.() || null;
    const savedRows = mode === 'changed' ? { ...previous?.rows, ...rows } : rows;
    deps.saveState?.({ schema: SCHEMA, at: deps.now ? deps.now() : Date.now(), fingerprint: deps.fingerprint?.() || previous?.fingerprint || null,
      rows: savedRows, problems: mode === 'changed' ? [...new Set([...(previous?.problems || []).filter(id => !ids.has(id)), ...problems])] : problems });
    try { emit({ type: 'done', mode, ...summary }); } catch { /* 界面没开 */ }
    return { mode, rows, ...summary };
  }
  return { run };
}

module.exports = { SCHEMA, STATE_FILE, ST, w3Row, layout, readState, writeState, envRow, mergeEnvCheck, fingerprint, sameFingerprint, pendingCount, decide, askOnce, helloAny, createPrep };
