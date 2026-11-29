'use strict';
// 探针：CodeAgent（PTY 交互界面）在收到哪种输入时会去读系统剪贴板里的图片、插进「[Image #N]」。
// 用法（公司机，Hub 的 exe 当 node 跑）：
//   set ELECTRON_RUN_AS_NODE=1 && "AI Hub Community.exe" probe-codeagent-clipboard-image.js <探针根目录> <node-pty 目录> [variant,...]
// 每个变体单开一个 CodeAgent（隔离配置目录），等界面就绪后只写输入、不按回车（不发给模型、不花 token），
// 4 秒后数屏幕上的图片占位符，然后结束这个 CodeAgent。
// 剪贴板：开始前把用户剪贴板逐格式备份到磁盘（tests/helpers/clipboard-guard.ps1），放一张 2600×2600 的纯色图，
// 结束时只在剪贴板仍是这张图时才原样恢复（期间用户自己复制了别的就不覆盖），再逐格式核对。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = process.argv[2];
const ptyDir = process.argv[3];
const only = (process.argv[4] || '').split(',').filter(Boolean);
const pty = require(ptyDir);
const guardPs1 = path.join(__dirname, 'helpers', 'clipboard-guard.ps1');
const out = path.join(root, 'probe-result.json');
const result = { started: new Date().toISOString(), variants: [] };
const save = () => fs.writeFileSync(out, JSON.stringify(result, null, 1));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const strip = s => String(s).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b[()][0-9A-Za-z]/g, '');

function ps(script, args = []) {
  return execFileSync('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...(script.endsWith('.ps1') ? ['-File', script, ...args] : ['-Command', script])],
    { windowsHide: true, encoding: 'utf8', timeout: 60000 }).trim();
}
const MARK = 'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; ';
// 3000×3000 随机像素（像真实截图那样大而不好压）；左上角 16 个像素写成标记色，用来认出是不是探针放的图。
const setImage = () => ps(MARK + '$w = 3000; $b = New-Object System.Drawing.Bitmap $w, $w, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb); '
  + '$d = $b.LockBits((New-Object System.Drawing.Rectangle 0, 0, $w, $w), [System.Drawing.Imaging.ImageLockMode]::WriteOnly, $b.PixelFormat); '
  + '$n = $d.Stride * $w; $buf = New-Object byte[] $n; (New-Object System.Random 7).NextBytes($buf); '
  + 'for ($k = 0; $k -lt 48; $k += 3) { $buf[$k] = 51; $buf[$k + 1] = 34; $buf[$k + 2] = 17 }; '
  + '[System.Runtime.InteropServices.Marshal]::Copy($buf, 0, $d.Scan0, $n); $b.UnlockBits($d); [System.Windows.Forms.Clipboard]::SetImage($b); "SET-IMAGE"');
const isOurs = () => ps(MARK + '$i = [System.Windows.Forms.Clipboard]::GetImage(); if ($i -and $i.Width -eq 3000 -and $i.Height -eq 3000 -and $i.GetPixel(3, 0).B -eq 51 -and $i.GetPixel(3, 0).R -eq 17) { "OURS" } else { "OTHER" }') === 'OURS';
const formats = () => ps(MARK + '$d = [System.Windows.Forms.Clipboard]::GetDataObject(); if ($d) { ($d.GetFormats($false)) -join "," } else { "" }');

// 与 core/pty-prompt-submit.js 的 splitInlinePastes 相同（≤800 字、≤1 个换行一段）。
function splitInline(text) {
  const src = text.replace(/\r\n?/g, '\n'); const pieces = []; let cur = 0;
  while (cur < src.length) { let end = cur, nl = 0; while (end < src.length && end - cur < 800) { const ch = src[end++]; if (ch === '\n' && ++nl >= 1) break; } pieces.push(src.slice(cur, end)); cur = end; }
  return pieces;
}
const BS = '\x1b[200~', BE = '\x1b[201~';
const BODY = 'PRB 第一段\n\n第二段（上面 1 个空行）\n\n\n第三段（上面 2 个空行）\n@m1 请只回复 好的';
const NOBLANK = 'PRB 第一行\n第二行\n第三行';
const VARIANTS = {
  hubInlineBlank: async w => { for (const p of splitInline(BODY)) { w(BS + p + BE); await sleep(15); } },   // 群聊现在的投递（多段小粘贴，含只有换行的段）
  hubInlineNoBlank: async w => { for (const p of splitInline(NOBLANK)) { w(BS + p + BE); await sleep(15); } },
  wholePasteBlank: async w => { w(BS + BODY + BE); },                                                            // 整段一次粘贴
  pasteNewlineOnly: async w => { w(BS + '\n' + BE); },
  pasteSpacesOnly: async w => { w(BS + '   ' + BE); },
  pasteEmpty: async w => { w(BS + BE); },
  pasteShort: async w => { w(BS + 'PRB hello' + BE); },
  typedChars: async w => { for (const ch of 'PRB hello') { w(ch); await sleep(20); } },
  ctrlV: async w => { w('\x16'); },
  altV: async w => { w('\x1bv'); },
};
// 带 +enter 的变体：写完再按回车真正提交（花一次低档模型 token），看 CodeAgent 屏幕报错与会话记录里存了什么。
for (const base of ['hubInlineBlank', 'wholePasteBlank']) VARIANTS[base + '+enter'] = async w => { await VARIANTS[base](w); await sleep(1500); w('\r'); };

async function runVariant(name, cacDir, cwd) {
  const cmd = process.env.ComSpec || 'cmd.exe';
  const env = { ...process.env, CODEAGENT3_CONFIG_DIR: cacDir, WT_SESSION: 'ai-hub' };
  delete env.ELECTRON_RUN_AS_NODE;
  const p = pty.spawn(cmd, ['/d', '/s', '/c', 'codeagent'], { name: 'xterm-256color', cols: 140, rows: 40, cwd, env, useConpty: true });
  let buf = ''; p.onData(d => { buf += d; if (buf.length > 400000) buf = buf.slice(-200000); });
  const row = { name, pid: p.pid };
  const t0 = Date.now(); let last = '', stableSince = Date.now(), trusted = false;
  while (Date.now() - t0 < 90000) {
    await sleep(500);
    const s = strip(buf).slice(-4000);
    if (!trusted && /trust|信任/i.test(s) && /\b(yes|是)\b/i.test(s)) { p.write('\r'); trusted = true; row.trustPrompt = true; stableSince = Date.now(); continue; }
    if (s !== last) { last = s; stableSince = Date.now(); }
    if (Date.now() - t0 > 8000 && Date.now() - stableSince > 4000) break;
  }
  row.readyMs = Date.now() - t0;
  const before = strip(buf).slice(-3000);
  row.imagesBefore = (before.match(/\[Image\s*#?\d+\]/gi) || []).length;
  const mark = buf.length;
  await VARIANTS[name](d => p.write(d));
  await sleep(name.endsWith('+enter') ? 30000 : 4000);
  const after = strip(buf.slice(mark));
  const nums = new Set((after.match(/\[Image\s*#?(\d+)\]/gi) || []).map(x => x.replace(/\D/g, '')));
  row.imagePlaceholders = nums.size;
  row.tail = after.replace(/\s+/g, ' ').slice(-500);
  row.apiError = (after.match(/[^\n]{0,40}API\s?Error[^\n]{0,200}/i) || [''])[0].replace(/\s+/g, ' ');
  if (name.endsWith('+enter')) {
    // 会话记录最后几条：类型、内容块类型、文字开头（看图片块与报错怎么存）。
    const files = []; const walk = d => { for (const e of (() => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } })()) { const q = path.join(d, e.name); if (e.isDirectory()) walk(q); else if (e.name.endsWith('.jsonl')) files.push(q); } };
    walk(path.join(cacDir, 'projects'));
    const newest = files.map(f => ({ f, t: fs.statSync(f).mtimeMs })).sort((x, y) => y.t - x.t)[0];
    row.transcript = newest ? fs.readFileSync(newest.f, 'utf8').split('\n').filter(Boolean).slice(-6).map(l => { try { const r = JSON.parse(l); const ct = r.message?.content;
      const parts = typeof ct === 'string' ? [{ type: 'text', text: ct }] : Array.isArray(ct) ? ct : [];
      return { type: r.type, apiErr: !!r.isApiErrorMessage, parts: parts.map(x => x?.type).join(','), head: parts.map(x => x?.text || '').join('|').replace(/\s+/g, ' ').slice(0, 100) }; } catch { return { bad: l.slice(0, 60) }; } }) : null;
  }
  try { p.kill(); } catch {}
  await sleep(1500);
  return row;
}

(async () => {
  const backup = path.join(root, 'clip-backup');
  try {
    const cacDir = path.join(root, 'cac-home', '.cac'), cwd = path.join(root, 'work');
    fs.mkdirSync(cacDir, { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
    const real = path.join(os.homedir(), '.cac');
    for (const name of fs.readdirSync(real)) {
      const src = path.join(real, name);
      if (!fs.statSync(src).isFile() || /^history\.jsonl$|\.log$|\.bak|hub-backup|\.(cjs|html)$|^build-asar/i.test(name) || fs.statSync(src).size > 2 * 1024 * 1024) continue;
      fs.copyFileSync(src, path.join(cacDir, name));
    }
    try { fs.copyFileSync(path.join(os.homedir(), '.cac.json'), path.join(root, 'cac-home', '.cac.json')); } catch {}
    result.backup = ps(guardPs1, ['backup', backup]);
    if (!/^BACKED-UP/.test(result.backup)) throw new Error('剪贴板无法原样备份，放弃：' + result.backup);
    result.formatsBefore = formats();
    for (const name of Object.keys(VARIANTS).filter(n => !only.length || only.includes(n))) {
      // 每个变体前重新放图（CodeAgent 读过后剪贴板不变，但防止上一轮被别的程序改了）。
      result.setImage = setImage();
      const row = await runVariant(name, cacDir, cwd);
      row.clipboardStillOurs = isOurs();
      result.variants.push(row); save();
    }
  } catch (e) { result.error = String(e && e.stack || e); }
  finally {
    try {
      if (fs.existsSync(path.join(backup, 'manifest.json'))) {
        if (isOurs()) { result.restore = ps(guardPs1, ['restore', backup]); result.verify = ps(guardPs1, ['verify', backup]).slice(0, 300); }
        else result.restore = 'SKIPPED 剪贴板已不是探针放的图（用户期间复制了别的），不覆盖';
      }
    } catch (e) { result.restoreError = String(e.message || e).slice(0, 300); }
    result.formatsAfter = (() => { try { return formats(); } catch { return '?'; } })();
    result.ended = new Date().toISOString(); save();
    process.exit(0);
  }
})();
