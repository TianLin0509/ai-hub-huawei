'use strict';
// C24（2026-12-12）：卡片会话（共享 serve）里跑 hub，Hub 按发起进程的父进程链认领身份（main/team/serve-claim.js）。
// 黄区真机：CodeAgent 的 Bash 工具把命令包成复合命令，bash 先 fork 子 bash，子 bash 再 exec 带 #!/bin/sh 的 hub 入口——
// MSYS 程序 exec MSYS 程序时原 Windows 进程直接退出，sh.exe 的父进程号指向已消失的进程，链断、认领失败。
// 修法：Windows 上给 Git Bash 用的无扩展名 hub 入口首行写「:」不写 shebang（只写正文 Git Bash 不认可执行、PATH 查找会跳过），由 bash 在自己 fork 出的子进程里执行，再 exec 原生程序（子 bash 作存根留着）。
// 这里用真实 Git Bash + 认领同一套进程表与父链算法核对：单条命令、复合命令两种写法，hub 进程都能沿父链找到发起它的 shell。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const shim = require('../main/team/command-shim');

function gitBash() {
  const candidates = [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin', 'bash.exe'), 'C:/Program Files/Git/bin/bash.exe'];
  return candidates.find(p => fs.existsSync(p)) || null;
}

test('Windows 的 Git Bash 入口 hub 首行是「:」不是 shebang；Linux/macOS 的照旧带 #!/bin/sh', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-shim-c24-'));
  try {
    const opts = { nodeExecutable: 'C:/Hub/AI Hub.exe', runAsNode: true, script: 'C:/Hub/resources/app/scripts/hub.js' };
    shim.writeCommandBin(path.join(d, 'w'), 'hub', { ...opts, platform: 'win32' });
    shim.writeCommandBin(path.join(d, 'l'), 'hub', { ...opts, platform: 'linux' });
    const win = fs.readFileSync(path.join(d, 'w', 'hub'), 'utf8');
    assert.doesNotMatch(win, /^#!/, '无 shebang：由调用它的 bash 自己执行，不再 exec sh.exe');
    assert.match(win, /^:\nexport ELECTRON_RUN_AS_NODE=1\nexec 'C:\/Hub\/AI Hub\.exe' 'C:\/Hub\/resources\/app\/scripts\/hub\.js' "\$@"\n$/);
    assert.match(fs.readFileSync(path.join(d, 'l', 'hub'), 'utf8'), /^#!\/bin\/sh\n/);
    assert.match(shim.commandBody(opts, 'linux'), /^#!\/bin\/sh\n/, 'hub.sh（Linux/macOS 的 CLAUDE_HUB_CLI）照旧');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

// 在真实 Git Bash 里裸敲 hub（PATH 里的 bin 目录），hub 入口指向的脚本用认领的同一套进程表与父链算法，把自己的父链写出来。
function runInBash(bash, bin, command, out) {
  return new Promise(resolve => {
    // PATH 只留本测试的 bin 与系统目录：不能让外面运行中的 Hub 留在 PATH 里的 hub 被找到（那会连到真 Hub）。
    const env = { ...process.env, C24_OUT: out };
    for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH' || /^CLAUDE_HUB_/.test(k)) delete env[k];
    const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    env.PATH = [bin, path.dirname(process.execPath), system].join(path.delimiter);
    const child = spawn(bash, ['-c', command], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolve({ code, err, shellPid: child.pid }));
  });
}

test('真实执行：单条命令与复合命令里的 hub 都能沿父链找到发起它的 shell（认领不断链）', { skip: (process.platform !== 'win32' || !gitBash()) && '只在有 Git Bash 的 Windows 上跑', timeout: 180000 }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-shim-c24-real-'));
  try {
    const probe = path.join(d, 'probe.js');
    const claim = path.join(__dirname, '..', 'main', 'team', 'serve-claim.js');
    fs.writeFileSync(probe, `'use strict';
const claim = require(${JSON.stringify(claim)});
claim.processTable({ exec: (file, args, opts) => new Promise((res, rej) => require('child_process').execFile(file, args, { ...opts, windowsHide: true }, (e, stdout) => e ? rej(e) : res({ stdout }))) })
  .then(table => { require('fs').writeFileSync(process.env.C24_OUT, JSON.stringify({ chain: claim.ancestry(process.pid, table), argv: process.argv.slice(2) })); process.exit(0); },
    e => { require('fs').writeFileSync(process.env.C24_OUT, JSON.stringify({ error: String(e && e.message || e) })); process.exit(1); });
`);
    const bin = path.join(d, 'bin');
    shim.writeCommandBin(bin, 'hub', { nodeExecutable: process.execPath, runAsNode: true, script: probe, platform: 'win32' });
    for (const [label, command] of [['单条命令', 'hub sessions --hub-session sess-1'], ['复合命令', 'hub sessions --hub-session sess-1; true'],
      ['复合命令（&& 与管道后）', 'cd . && hub sessions --hub-session sess-1 | cat']]) {
      const out = path.join(d, label.replace(/\W/g, '_') + '.json');
      const r = await runInBash(gitBash(), bin, command, out);
      assert.equal(r.code, 0, `${label}：${r.err}`);
      const got = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.ok(!got.error, got.error);
      assert.deepEqual(got.argv, ['sessions', '--hub-session', 'sess-1'], label);
      assert.ok(got.chain.includes(r.shellPid), `${label}：hub 的父链 ${JSON.stringify(got.chain)} 里应有发起它的 shell ${r.shellPid}`);
    }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
