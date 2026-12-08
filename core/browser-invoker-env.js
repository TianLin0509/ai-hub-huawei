'use strict';
// 起浏览器（Edge / Chrome）时的子进程环境（2026-12-08 一线报障）：用户把 Edge 设成「以管理员身份运行」
// （兼容性标记 AppCompatFlags\Layers 里的 RUNASADMIN）后，普通权限的 HUB-H 起它会直接失败
// （Windows 错误 740 ERROR_ELEVATION_REQUIRED，Node 报 EACCES），不弹 UAC，登录小窗一闪就没。
// 浏览器自己的清单是 asInvoker，带 __COMPAT_LAYER=RunAsInvoker 就按普通权限起来：不提权、不弹窗、不改用户设置。

const INVOKER = 'RunAsInvoker';

// 返回新的环境对象（不改传入的）；已有别的兼容层时追加，不覆盖。
function invokerEnv(env = process.env) {
  const cur = String(env.__COMPAT_LAYER || '').trim();
  if (/(^|\s)RunAsInvoker(\s|$)/i.test(cur)) return { ...env };
  return { ...env, __COMPAT_LAYER: cur ? `${cur} ${INVOKER}` : INVOKER };
}

// 起浏览器报的错是不是「要管理员权限」（被设成以管理员身份运行，且兼容层没能压住）。
function isElevationError(e) {
  if (!e) return false;
  return e.code === 'EACCES' || e.errno === 740 || e.errno === -4092 || /\b740\b|ELEVATION_REQUIRED/i.test(String(e.message || ''));
}

module.exports = { invokerEnv, isElevationError };
