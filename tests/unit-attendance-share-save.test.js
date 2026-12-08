'use strict';
// 考勤分享卡「保存 PNG」IPC（2026-12-08）：默认「图片」文件夹 + 「YYYY-MM 考勤.png」；取消不报错；写盘失败给人话原因。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { saveSharePng, picturesDir } = require('../main/ipc/attendance-share-handlers');

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const memFs = () => { const files = new Map(); return { files, writeFileSync: (f, d) => files.set(f, Buffer.from(d)) }; };

test('默认目录是「图片」，文件名带月份；写出的就是传入的 PNG', async () => {
  const fsm = memFs(); let asked;
  const res = await saveSharePng({ png: PNG, ym: '2026-12' }, { env: {}, fsModule: fsm, pictures: 'P:\\Pics',
    showSaveDialog: async o => { asked = o; return { canceled: false, filePath: o.defaultPath }; } });
  assert.equal(asked.defaultPath, path.join('P:\\Pics', '2026-12 考勤.png'));
  assert.deepEqual(asked.filters[0].extensions, ['png']);
  assert.equal(res.ok, true);
  assert.deepEqual([...fsm.files.get(res.filePath)], [...PNG]);
});

test('用户取消：ok:false + canceled，不写文件、不带错误', async () => {
  const fsm = memFs();
  const res = await saveSharePng({ png: PNG, ym: '2026-12' }, { env: {}, fsModule: fsm, pictures: 'P:', showSaveDialog: async () => ({ canceled: true }) });
  assert.deepEqual(res, { ok: false, canceled: true });
  assert.equal(fsm.files.size, 0);
});

test('写盘失败给一句人话原因', async () => {
  const fsm = { writeFileSync: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } };
  const res = await saveSharePng({ png: PNG, ym: '2026-12' }, { env: {}, fsModule: fsm, pictures: 'P:', showSaveDialog: async () => ({ filePath: 'C:\\Windows\\a.png' }) });
  assert.equal(res.ok, false);
  assert.match(res.error, /没有权限写入 .*换个位置再试/);
});

test('不是 PNG 不写；没写扩展名自动补 .png；乱给的文件名不采用', async () => {
  const fsm = memFs();
  assert.equal((await saveSharePng({ png: [1, 2, 3] }, { env: {}, fsModule: fsm, pictures: 'P:', showSaveDialog: async () => ({ filePath: 'a.png' }) })).ok, false);
  let asked;
  const res = await saveSharePng({ png: PNG, ym: '2026-11', suggestedName: '..\\..\\evil.exe' }, { env: {}, fsModule: fsm, pictures: 'P:',
    showSaveDialog: async o => { asked = o; return { filePath: 'D:/x/card' }; } });
  assert.equal(path.basename(asked.defaultPath), '2026-11 考勤.png');
  assert.equal(res.filePath, 'D:/x/card.png');
});

test('「图片」文件夹拿不到时逐级退到文档、下载、用户目录', () => {
  assert.equal(picturesDir(n => { if (n === 'pictures') throw new Error('no'); return n === 'documents' ? 'D:\\Docs' : ''; }), 'D:\\Docs');
});

test('入参防呆：null、字符串、普通数组、只有 4 字节头的数据都不写，也不抛异常', async () => {
  const fsm = memFs();
  const deps = { env: {}, fsModule: fsm, pictures: 'P:', showSaveDialog: async () => ({ filePath: 'D:/x/a.png' }) };
  for (const payload of [null, undefined, 'x', 42, {}, { png: 'iVBORw0KGgo=' }, { png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1] },
    { png: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 1]) }, { png: Uint8Array.from(PNG.slice(0, 8)) }]) {
    const res = await saveSharePng(payload, deps);
    assert.equal(res.ok, false, JSON.stringify(payload));
    assert.match(res.error, /没有生成成功/);
  }
  assert.equal(fsm.files.size, 0);
  assert.equal((await saveSharePng({ png: PNG.buffer.slice(0) }, deps)).ok, true, 'ArrayBuffer 也收');
});

test('体积上限：超过 40 MB 不写', async () => {
  const big = Buffer.alloc(40 * 1024 * 1024 + 1); Buffer.from(PNG.slice(0, 8)).copy(big);
  const fsm = memFs();
  const res = await saveSharePng({ png: big }, { env: {}, fsModule: fsm, pictures: 'P:', showSaveDialog: async () => ({ filePath: 'D:/x/a.png' }) });
  assert.equal(res.ok, false); assert.match(res.error, /太大/); assert.equal(fsm.files.size, 0);
});
