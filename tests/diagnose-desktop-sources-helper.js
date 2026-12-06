'use strict';
// 会议窗口列表小进程的真机时延（2026-12-06 审查要求）：起 N 次 `electron <仓库> --hub-desktop-sources=…`（和 Hub 源码方式运行时同一条命令），
// 量启动到 exit、exit 到 stdout close（Chromium 子进程若继承了管道，close 会被拖住）、输出字节数、窗口数，以及临时目录是否清掉。
//   node tests/diagnose-desktop-sources-helper.js [--n 5]
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { resolveElectronExe } = require('./helpers/hub-launcher');
const ds = require('../core/company-assistant/desktop-sources');

const argv = process.argv.slice(2);
const N = Number(argv[argv.indexOf('--n') + 1] || 5) || 5;
const root = path.resolve(__dirname, '..');
const exe = typeof resolveElectronExe === 'function' ? resolveElectronExe() : path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');

function once() {
  return new Promise(resolve => {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const t0 = Date.now(); let exitAt = null, bytes = 0, out = '';
    const child = spawn(exe, [root, `${ds.HELPER_FLAG}=${ds.encodeOptions(ds.DEFAULT_OPTIONS)}`], { windowsHide: true, env, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => { bytes += Buffer.byteLength(d); out += d; });
    child.on('exit', () => { exitAt = Date.now(); });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 30000);
    child.on('close', code => {
      clearTimeout(timer);
      const closeAt = Date.now();
      let n = null; try { n = JSON.parse(out.trim().split('\n').pop()).sources.length; } catch {}
      const tmp = path.join(os.tmpdir(), `${ds.TEMP_PREFIX}${child.pid}`);
      const tmpLeft = fs.existsSync(tmp);
      try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
      resolve({ code, startToExitMs: exitAt ? exitAt - t0 : null, exitToCloseMs: exitAt ? closeAt - exitAt : null, totalMs: closeAt - t0, bytes, windows: n, tmpLeftBeforeCleanup: tmpLeft });
    });
  });
}

(async () => {
  const runs = [];
  for (let i = 0; i < N; i++) runs.push(await once());
  const max = k => Math.max(...runs.map(r => r[k] ?? 0));
  console.log(JSON.stringify({ n: N, maxExitToCloseMs: max('exitToCloseMs'), maxTotalMs: max('totalMs'), runs }));
})();
