'use strict';
// 崩溃转储目录限量（C28b，2026-12-13）：<userData>/Crashpad/reports 只留最近 3 个 dmp，且总量不超过 100 MB。
// 为什么：Electron 41.2.0 退出时偶发 0x80000003（上游关闭时序竞态：Node 工作线程在平台关闭后投延迟任务，uv_async_send 失败而中止，
// 见 C28），每次留一个约 35 MB 的 dmp；转储只留在本机不上传（main.js crashReporter.start uploadToServer:false），以前只会越积越多。
// 只删 reports/<报告号>.dmp 和配套的 attachments/<报告号>/；Crashpad 的 metadata、settings.dat 等数据库与设置文件不碰。
// （uploadToServer:false 时 Crashpad 不会因文件缺失缩减 metadata，每条约 100 字节，长期累积可忽略。）名字不像报告号的文件一律不动。
// 审查 r1（agy）：
// - 只在真实目录里动手：Crashpad 目录、reports、attachments、attachments/<报告号> 必须是 lstat 下的普通目录，符号链接 / 目录联接一律不进；
//   dmp 必须是普通文件（不跟随链接）；crashpadDir 必须是非空绝对路径。避免联接把删除带到 Crashpad 目录外面。
// - 保留按「从新到旧」一次截断：一旦名额满或再留就超 100 MB，之后更旧的全删，不会删新留旧。
//   最新那一个即使单个超过 100 MB 也保留（刚发生的崩溃现场），保留最新 1 个即使超限（负责人 12-13 定）。
const fs = require('node:fs');
const path = require('node:path');

const KEEP = 3;
const MAX_BYTES = 100 * 1024 * 1024;
const REPORT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function isRealDir(fsp, p) {
  try { const st = await fsp.lstat(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}

async function trimCrashpadReports(crashpadDir, { keep = KEEP, maxBytes = MAX_BYTES, fsp = fs.promises } = {}) {
  const result = { kept: [], removed: [], bytesFreed: 0 };
  if (typeof crashpadDir !== 'string' || !crashpadDir.trim() || !path.isAbsolute(crashpadDir)) return result;
  const reports = path.join(crashpadDir, 'reports');
  if (!await isRealDir(fsp, crashpadDir) || !await isRealDir(fsp, reports)) return result;
  let names;
  try { names = await fsp.readdir(reports); } catch { return result; }
  const dumps = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.dmp')) continue;
    const id = name.slice(0, -4);
    if (!REPORT_ID.test(id)) continue;
    try {
      const st = await fsp.lstat(path.join(reports, name));
      if (st.isFile() && !st.isSymbolicLink()) dumps.push({ id, name, size: st.size, mtime: st.mtimeMs });
    } catch { /* 刚被别处删掉：跳过 */ }
  }
  dumps.sort((a, b) => b.mtime - a.mtime); // 最新在前
  const attachments = path.join(crashpadDir, 'attachments');
  const attachmentsReal = await isRealDir(fsp, attachments);
  let total = 0, keeping = true;
  for (const d of dumps) {
    if (keeping && result.kept.length < keep && (result.kept.length === 0 || total + d.size <= maxBytes)) {
      result.kept.push(d.name); total += d.size; continue;
    }
    keeping = false;
    try { await fsp.unlink(path.join(reports, d.name)); }
    catch { continue; } // EBUSY：Crashpad 正在写，留到下次；ENOENT：已被别的窗口删掉，不计数
    result.removed.push(d.name); result.bytesFreed += d.size;
    const att = path.join(attachments, d.id);
    if (attachmentsReal && await isRealDir(fsp, att)) {
      try { await fsp.rm(att, { recursive: true, force: true }); } catch { /* 配套附件删不掉不影响 */ }
    }
  }
  return result;
}

module.exports = { trimCrashpadReports, KEEP, MAX_BYTES };
