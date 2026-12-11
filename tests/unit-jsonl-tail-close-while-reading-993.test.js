'use strict';
// Issue #993：读取恰好挂在 fh.read 上时关闭尾随读取器，读取恢复后对已置空的扫描器 push，
// onError 收到「Cannot read properties of null (reading 'push')」，千问会话会弹假的读取失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonlTail } = require('../core/jsonl-tail.js');

function withSlowRead(file, run) {
  const realOpen = fs.promises.open;
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const reached = new Promise(resolve => { entered = resolve; });
  let gated = false;
  fs.promises.open = async (p, flags) => {
    const fh = await realOpen.call(fs.promises, p, flags);
    if (path.resolve(String(p)) !== path.resolve(file)) return fh;
    const realRead = fh.read.bind(fh);
    // Only the body read (offset 0, full length) is held; head-signature reads pass.
    fh.read = async (buf, off, len, pos) => {
      if (!gated && len > 64) { gated = true; entered(); await gate; }
      return realRead(buf, off, len, pos);
    };
    return fh;
  };
  return run({ release, reached }).finally(() => { fs.promises.open = realOpen; });
}

test('#993 closing while a read is in flight reports no error and delivers no lines', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-tail-993-'));
  const file = path.join(dir, 'a.jsonl');
  fs.writeFileSync(file, Array.from({ length: 50 }, (_, i) => JSON.stringify({ i, pad: 'x'.repeat(20) })).join('\n') + '\n');
  const errors = [], lines = [];
  const tail = new JsonlTail(file, obj => lines.push(obj), { onError: e => errors.push(e) });
  try {
    await withSlowRead(file, async ({ release, reached }) => {
      tail._resetScanner();
      const draining = tail._drain();
      await reached;
      tail.close();
      release();
      await draining;
    });
    assert.deepEqual(errors.map(e => e.message), []);
    assert.equal(tail.getStats().lastReadError, null);
    assert.equal(lines.length, 0);
  } finally {
    tail.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#993 an open tail still reads every line (no regression)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-tail-993b-'));
  const file = path.join(dir, 'a.jsonl');
  fs.writeFileSync(file, Array.from({ length: 50 }, (_, i) => JSON.stringify({ i })).join('\n') + '\n');
  const errors = [], lines = [];
  const tail = new JsonlTail(file, obj => lines.push(obj.i), { onError: e => errors.push(e) });
  try {
    tail._resetScanner();
    await tail._drain();
    assert.deepEqual(errors, []);
    assert.deepEqual(lines, Array.from({ length: 50 }, (_, i) => i));
  } finally {
    tail.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
