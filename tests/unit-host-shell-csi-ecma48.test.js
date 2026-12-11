'use strict';
// host-shell-detector 的 stripAnsi 与 core/ansi-utils 同病（Issue #1040 同源，分诊表包 C）：
// CSI 只认 [0-9;?]*字母，CLI 退出时发的 ESC[<u（键盘增强协议出栈）、ESC[>4;0m、ESC[2 q（光标形状）只去掉 ESC，
// 残渣「[<u」粘在提示符前面，提示符不在行首就认不出 CLI 已退回 PowerShell。
// 只改 CSI；OSC 规则与 cleanPromptTitles（认 ST 标题残渣）绑定，不动。快路径 cleanTail 必须与整段清洗一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const { stripAnsi, cleanTail, detectHostShellTakeover, hostShellExitTail } = require('../core/host-shell-detector');

const EXIT_SEQS = ['\x1b[<u', '\x1b[>4;0m', '\x1b[2 q', '\x1b[<1u', '\x1b[15~', '\x1b[4:3m'];

test('CLI exit sequences right before the PowerShell prompt do not hide it', () => {
  for (const seq of EXIT_SEQS) {
    const raw = 'thinking…\r\n\x1b[?1049l' + seq + '\x1b[?25h\rPS C:\\Users\\me> ';
    assert.equal(detectHostShellTakeover(raw), true, JSON.stringify(seq));
  }
});

test('ECMA-48 CSI forms leave no residue; ordinary text and old rules unchanged', () => {
  assert.equal(stripAnsi('\x1b[>1u\x1b[2 q\x1b[?25lok\x1b[15~\x1b[4:3m\x1b[<u'), 'ok');
  assert.equal(stripAnsi('a\x1b[3Cb\x1b[5Gc\x1b(Bd'), 'a   b c' + 'd');
  assert.equal(stripAnsi('PS C:\\x> 1 + 2 = 3 [ok] (y)'), 'PS C:\\x> 1 + 2 = 3 [ok] (y)');
  // ST title residue is still left for cleanPromptTitles to turn into a line break.
  const raw = '\x1b]0;C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\x1b\\PS C:\\Users\\me> ';
  assert.equal(detectHostShellTakeover(raw), true);
});

test('hostShellExitTail shows the last CLI line without escape residue', () => {
  const raw = 'Error: model overloaded\r\n\x1b[<u\x1b[2 q\r\nPS C:\\Users\\me> ';
  assert.deepEqual(hostShellExitTail(raw), ['Error: model overloaded']);
});

test('fast tail equals whole-buffer clean when the 32K cut falls anywhere inside the new CSI forms', () => {
  const body = 'answer 2026;10?(x) <a=b> '.repeat(4000);
  const window = 32 * 1024;
  for (const seq of [...EXIT_SEQS, '\x1b[1;2 q', '\x1b[=5u']) {
    for (let offset = 0; offset <= seq.length; offset++) {
      const end = '\nPS C:\\real> ';
      const filler = window - (seq.length - offset) - end.length;
      const raw = body + seq + 'x'.repeat(filler) + end;
      assert.equal(raw.length - window, body.length + offset);
      for (const chars of [500, 1200]) assert.equal(cleanTail(raw, chars), stripAnsi(raw).slice(-chars), `${JSON.stringify(seq)} offset ${offset}`);
      // Dense variant: after the sequence only ~500 visible characters remain (the rest are NULs
      // that cleaning drops), so a stray leftover at the very start of the fast tail would show.
      const visible = 'y'.repeat(499 - end.length) + end;
      const dense = body + seq + '\0'.repeat(window - (seq.length - offset) - visible.length) + visible;
      assert.equal(dense.length - window, body.length + offset);
      assert.equal(cleanTail(dense, 500), stripAnsi(dense).slice(-500), `dense ${JSON.stringify(seq)} offset ${offset}`);
    }
  }
});

test('fast tail stays identical on a noisy 1 MB ring with the new forms mixed in', () => {
  let x = 5;
  const rnd = n => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x % n; };
  const pieces = ['\x1b[<u', '\x1b[2 q', '\x1b[>4;0m', '\x1b[15~', '\x1b[0m', 'text ', '中文 ', '\r\n', '   ', '=<>: ', '\x1b(B', '\x1b]0;t\x07'];
  for (let round = 0; round < 20; round++) {
    let raw = '';
    while (raw.length < 1024 * 1024 + round * 13) raw += pieces[rnd(pieces.length)];
    for (const chars of [500, 1200]) assert.equal(cleanTail(raw, chars), stripAnsi(raw).slice(-chars), `round ${round}`);
  }
});
