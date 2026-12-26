'use strict';
// CLI 组件一键更新 E2E（tests/e2e-cli-component-update-cdp.js）的主进程钩子：经 NODE_OPTIONS=--require 装进隔离 Hub，只在 E2E_CLI_UPDATE_DIR 设了时生效。
// 真实 main.js、安装器、定位中心照常跑，只换三样：验签公钥用测试的；随包快照换成「上一次发版时」的旧目录；
// 内源域名的请求转到本机假内源并记数，其余外网请求一律拒绝——顺便验「没点检查就不连内源」。
if (process.env.E2E_CLI_UPDATE_DIR && process.versions.electron && process.type === 'browser') {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const Module = require('node:module');
  const dir = process.env.E2E_CLI_UPDATE_DIR, local = process.env.E2E_CLI_UPDATE_BASE;
  const log = line => fs.appendFileSync(path.join(dir, 'net.log'), line + '\n');
  const openxHost = new URL(require('../../core/app-update/openx-config').fileSite).hostname;
  // 预加载阶段 Electron 内置模块还没接管（这时 require('electron') 拿到的是 npm 包给的 exe 路径），等 Hub 自己的第一个模块加载时再取。
  const wrap = () => {
    const { net } = require('electron');
    const orig = net.fetch.bind(net);
    net.fetch = (url, opts) => {
      const u = new URL(String(url && url.url || url));
      if (!/^(https?|wss?):$/.test(u.protocol)) return orig(url, opts); // 界面页面本身也经 net.fetch 读（file:）
      if (u.hostname === '127.0.0.1') { if (u.href.startsWith(local)) log(`openx ${u.pathname}`); return orig(url, opts); }
      if (u.hostname === openxHost && u.pathname.startsWith('/files/')) { log(`openx ${u.pathname}`); return orig(local + u.pathname, opts); }
      log(`blocked ${u.origin}`);
      return Promise.reject(new Error('E2E：不允许访问外网'));
    };
  };
  const origLoad = Module._load;
  let patched = false, wrapped = false;
  Module._load = function hooked(request) {
    if (!wrapped && /^\.\/(core|main)[\\/.]/.test(String(request))) { wrapped = true; try { wrap(); log('hook ready'); } catch (error) { log(`hook error ${error.message}`); throw error; } }
    const exp = origLoad.apply(this, arguments);
    if (!patched && /cli-tools[\\/]installer$/.test(String(request)) && exp.createCliInstaller) {
      patched = true;
      const orig = exp.createCliInstaller;
      const key = crypto.createPublicKey({ key: Buffer.from(fs.readFileSync(path.join(dir, 'public.hex'), 'utf8'), 'hex'), format: 'der', type: 'spki' });
      exp.createCliInstaller = opts => orig({ ...opts, key, bundled: validate => validate(JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8'))) });
    }
    return exp;
  };
}
