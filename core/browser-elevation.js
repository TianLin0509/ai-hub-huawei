'use strict';
// Edge 被设了兼容性选项（最常见是「以管理员身份运行」）的识别与一键清除（2026-12-08）。
// 背景：Edge 属性 → 兼容性里的勾选写在注册表 AppCompatFlags\Layers（该 exe 的一项，如「~ RUNASADMIN HIGHDPIAWARE」）。
// 真 Edge 实测（Edge 147，复制出的副本上打标记）：
//   - 带 RUNASADMIN：普通权限的 HUB-H 起 Edge 被 Windows 拒绝（740 / EACCES），登录小窗一闪就失败；
//   - 带任何兼容层（包括只剩 HIGHDPIAWARE、或进程环境里的 __COMPAT_LAYER=RunAsInvoker）：Edge 会去掉兼容层重启自己，
//     w3 登录中心用的 --remote-debugging-pipe 管道随之断开（v5.6.273 全员事故即由 RunAsInvoker 引起）。
// 所以不用兼容层去绕，只做：准确识别 → 说清原因 → 一键清掉当前用户下 Edge 的兼容性设置（只影响 Edge，Edge 本不需要这些设置）。
// 设置在 HKLM（整台电脑）时需要管理员，只给手动步骤。

const { execFileSync } = require('child_process');
const path = require('path');

const SUB = 'Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers';
const HKCU = `HKCU\\${SUB}`, HKLM = `HKLM\\${SUB}`;
const CACHE_MS = 60000;
const cache = new Map();
const run = args => execFileSync('reg.exe', args, { windowsHide: true, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
let reg = {
  query: (key, name) => { try { return run(['query', key, '/v', name]); } catch { return ''; } }, // 没有这一项时 reg 返回非 0
  del: (key, name) => run(['delete', key, '/v', name, '/f']),
};

const norm = exe => path.win32.normalize(String(exe || ''));
// reg query 输出里取这一项的值（REG_SZ 之后的部分）。
function valueOf(out) { const m = /REG_SZ\s+(.*)$/m.exec(String(out || '')); return m ? m[1].trim() : ''; }
// 去掉 ~ $ * 这类前缀后还有实际兼容层，就算设了。
const layersOf = data => String(data || '').split(/\s+/).filter(t => t && !/^[~$*]$/.test(t));

// 兼容性设置在哪：'hkcu' | 'hklm' | ''（两处都有时报 hkcu，能先一键清掉它）；layers 为具体层名（只用于日志）。缓存 60 秒，查不到当没有。
function compatOf(exe, { fresh = false } = {}) {
  if (process.platform !== 'win32' || !exe) return { where: '', layers: [] };
  const name = norm(exe), k = name.toLowerCase();
  const hit = cache.get(k);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.v;
  const cu = layersOf(valueOf(reg.query(HKCU, name)));
  const lm = cu.length ? [] : layersOf(valueOf(reg.query(HKLM, name)));
  const v = cu.length ? { where: 'hkcu', layers: cu } : lm.length ? { where: 'hklm', layers: lm } : { where: '', layers: [] };
  cache.set(k, { at: Date.now(), v });
  return v;
}
const hasCompat = (exe, opts) => compatOf(exe, opts).where !== '';

// 一键清除：删掉 HKCU 下这个 exe 的兼容性设置项。返回 { ok, changed, needsAdmin }：只在 HKLM 时 needsAdmin=true，什么也不改。
function clearCompat(exe) {
  if (process.platform !== 'win32') return { ok: false, changed: false, error: '只支持 Windows' };
  if (!exe) return { ok: false, changed: false, error: '本机没有找到 Edge' };
  const name = norm(exe);
  cache.delete(name.toLowerCase());
  const before = compatOf(name, { fresh: true });
  if (before.where === 'hklm') return { ok: false, changed: false, needsAdmin: true };
  if (!before.where) return { ok: true, changed: false };
  try { reg.del(HKCU, name); } catch (e) { return { ok: false, changed: false, error: String(e.message || e).slice(0, 120) }; }
  const after = compatOf(name, { fresh: true });
  return after.where ? { ok: false, changed: true, needsAdmin: after.where === 'hklm' } : { ok: true, changed: true };
}

// 起浏览器报的错是不是「要管理员权限」。
function isElevationError(e) {
  if (!e) return false;
  return e.code === 'EACCES' || e.errno === 740 || e.errno === -4092 || /\b740\b|ELEVATION_REQUIRED/i.test(String(e.message || ''));
}

// 测试用：替换注册表读写、清缓存。
function _setReg(r) { reg = { ...reg, ...r }; cache.clear(); }

module.exports = { compatOf, hasCompat, clearCompat, isElevationError, _setReg };
