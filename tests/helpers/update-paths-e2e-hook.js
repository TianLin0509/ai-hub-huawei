'use strict';
// 新更新路径 E2E（2026-11-29，任务书 C）的主进程钩子：经 NODE_OPTIONS=--require 装进隔离 Hub 的 Electron 主进程，
// 只在 E2E_UPDATE_HOOK_STATE 设了时生效。真实 main.js、真实更新控制器与界面照常跑，只换掉四样东西：
//      全局凭证模块本身不换，只记录每次 getToken 的调用（counts.getToken）。下载记账走产品自己的路径（真 Edge 已被拦），
//      原样执行产品自己的页面脚本（TOKEN_SCRIPT 等）——等于一个「已登录的 Edge」。
//   2. 真 Edge：edge-headless.launchHeadlessEdge 一律拒绝并记数（任何地方想起真 Edge 都会被看见）；findEdge 报「有 Edge」。
//   3. 验签公钥：清单验签没指定公钥时改用本次生成的测试公钥（E2E_UPDATE_PUBKEY_FILE），不用正式私钥。
//   4. 更新控制器：手动更新包只盯测试的模拟下载目录（E2E_MANUAL_DIR）；apply / applyOnQuit 只记数不真替换。
if (process.env.E2E_UPDATE_HOOK_STATE && process.versions.electron && process.type === 'browser') {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const Module = require('node:module');
  const STATE = process.env.E2E_UPDATE_HOOK_STATE;
  const t0 = Date.now();
  const counts = { cred: {}, credLog: [], getToken: [], realEdge: 0, realEdgeLog: [], fakeEdgeRuns: 0, apply: 0, applyOnQuit: 0, controller: 0, hookErrors: [] };
  const flush = () => { try { fs.writeFileSync(STATE, JSON.stringify({ ...counts, at: Date.now() - t0 })); } catch (_) {} };
  flush();
  const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const TOKEN = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ sub: 'e2e', exp: Math.floor(Date.now() / 1000) + 7200 })}.e2e-signature`;
  const provider = (reason, extra = {}) => {
    counts.cred[reason] = (counts.cred[reason] || 0) + 1;
    counts.credLog.push({ reason, ...extra, atMs: Date.now() - t0 });
    flush();
    return process.env.E2E_CRED_MODE === 'token' ? TOKEN : null;
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let seq = 0;
  async function fakeEdgeEval({ url, script, token, accept = () => true, timeoutMs = 20000 }) {
    const { BrowserWindow } = require('electron');
    counts.fakeEdgeRuns += 1; flush();
    const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { partition: `e2e-fake-edge-${process.pid}-${++seq}`, sandbox: true, contextIsolation: true, backgroundThrottling: false } });
    try {
      await win.loadURL(url);
      await win.webContents.executeJavaScript(`localStorage.setItem('token', ${JSON.stringify(token)}); true`);
      let v = null;
      for (const end = Date.now() + timeoutMs; Date.now() < end;) {
        v = await win.webContents.executeJavaScript(script, true);
        if (accept(v)) return v;
        await sleep(300);
      }
      return v;
    } finally { try { win.destroy(); } catch (_) {} }
  }
  let currentReason = '';
  // 凭证提供者的「用途」：全局凭证（tag hub-edge-openx-token）取最近一次没命中缓存的 getToken 的 reason；老的借登录列表页面为 list。
  const tagReason = tag => (/openx-token/.test(String(tag)) ? (currentReason || 'token') : /openx-list/.test(String(tag)) ? 'list' : String(tag || 'edge'));
  const ROOT = path.resolve(__dirname, '..', '..');
  const is = (filename, rel) => path.resolve(filename).toLowerCase() === path.join(ROOT, rel).toLowerCase();
  const patched = new Set();
  const patchers = {
    'main/edge-headless.js': m => {
      m.findEdge = () => 'C:\\e2e-fake\\msedge.exe';
      m.launchHeadlessEdge = async opts => {
        counts.realEdge += 1; counts.realEdgeLog.push({ tag: opts && opts.tag, purpose: opts && opts.purpose, atMs: Date.now() - t0 }); flush();
        throw new Error('E2E：不允许启动真 Edge');
      };
    },
    'main/company-edge-capture.js': m => {
      m.runInEdge = async ({ url, script, accept = v => !!v, tag, copyLoginState } = {}) => {
        const token = provider(tagReason(tag), { tag, copyLoginState });
        if (!token) { await sleep(200); return { ok: false, error: '无头 Edge 还没登录好（E2E 假凭证拿不到）' }; }
        const value = await fakeEdgeEval({ url, script, token, accept });
        return accept(value) ? { ok: true, value } : { ok: false, error: '还没登录好', value };
      };
    },
    // （单飞、冷却、复用都是被测逻辑），只记录每次 getToken 的调用方与参数，并把「用途」交给上面的假 Edge 计数。
    'main/openx-credential.js': m => {
      const orig = m.sharedCredential;
      let wrapped = null;
      m.sharedCredential = () => {
        const c = orig();
        if (wrapped && wrapped.base === c) return wrapped.api;
        const getToken = c.getToken;
        const api = { ...c, getToken: (opts = {}) => {
          const had = !!c.peek();
          counts.getToken.push({ reason: opts.reason || '', interactive: !!opts.interactive, force: !!opts.force, hadToken: had, atMs: Date.now() - t0 }); flush();
          if (!had) currentReason = opts.reason || '';
          return getToken(opts);
        } };
        wrapped = { base: c, api };
        return api;
      };
    },
    'core/app-update/manifest-signing.js': m => {
      const key = crypto.createPublicKey(fs.readFileSync(process.env.E2E_UPDATE_PUBKEY_FILE));
      const orig = m.verifyManifest;
      m.verifyManifest = (raw, sig, publicKey) => orig(raw, sig, publicKey || key);
    },
    'main/app-update-controller.js': m => {
      const orig = m.createAppUpdateController;
      m.createAppUpdateController = opts => {
        const c = orig({ ...opts, manifestPublicKey: crypto.createPublicKey(fs.readFileSync(process.env.E2E_UPDATE_PUBKEY_FILE)),
          manualPackageDirectories: [process.env.E2E_MANUAL_DIR] });
        counts.controller += 1; flush();
        c.apply = async () => { counts.apply += 1; flush(); return c.getState(); };
        c.applyOnQuit = () => { counts.applyOnQuit += 1; flush(); return false; };
        return c;
      };
    },
  };
  const origLoad = Module._load;
  Module._load = function hookedLoad(request, parent, isMain) {
    const exp = origLoad.apply(this, arguments);
    if (patched.size < Object.keys(patchers).length && /edge-headless|company-edge-capture|openx-credential|manifest-signing|app-update-controller/.test(String(request))) {
      let filename = '';
      try { filename = Module._resolveFilename(request, parent, isMain); } catch (_) {}
      for (const rel of Object.keys(patchers)) {
        if (!patched.has(rel) && filename && is(filename, rel)) {
          patched.add(rel);
          try { patchers[rel](exp); } catch (error) { counts.hookErrors.push(`${rel}: ${error.message}`); flush(); }
        }
      }
    }
    return exp;
  };
}
