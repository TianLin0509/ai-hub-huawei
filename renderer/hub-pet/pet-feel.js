'use strict';
// 桌宠「手感」的纯函数（渲染端与单测共用，2026-12-05）：
// - 点在哪：身体可见轮廓上 1/3 算头（摸头），下 2/3 算肚子（戳一下）；轮廓用当前帧的透明度几何（frameGeometry）。
// - Ctrl+滚轮调大小：每格 ±10%，夹在设置页同样的 60%–160%，对齐到整十。
(function (root) {
  const SCALE_MIN = 0.6, SCALE_MAX = 1.6, SCALE_STEP = 0.1;

  // fy：点击点在身体方框里的纵向比例（0 顶、1 底）；geom：{ top, height }（同为比例）。拿不到轮廓时按整个方框算。
  function zoneAt(fy, geom) {
    const top = geom && Number.isFinite(geom.top) ? geom.top : 0;
    const height = geom && Number.isFinite(geom.height) && geom.height > 0 ? geom.height : 1;
    return fy < top + height / 3 ? 'head' : 'belly';
  }

  // 滚一格：往上（deltaY < 0）放大、往下缩小；结果对齐到 10% 一档。
  function wheelScale(cur, deltaY) {
    const base = Number.isFinite(Number(cur)) && Number(cur) > 0 ? Number(cur) : 1;
    if (!deltaY) return Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, base)) * 100) / 100;
    const next = Math.round((base + (deltaY < 0 ? SCALE_STEP : -SCALE_STEP)) * 10) / 10;
    return Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, next)) * 100) / 100;
  }

  // 一次滚轮事件算几格：鼠标一格（|deltaY| ≥ 50，常见 100/120）就是一格，不管数值多大；
  // 触控板一次发很多小数值：攒够 100 才算一格。返回 { acc, steps }，steps 为正＝往上滚（放大）。
  function wheelNotches(acc, deltaY, unit = 100) {
    const d = Number(deltaY) || 0;
    if (Math.abs(d) >= unit / 2) return { acc: 0, steps: d < 0 ? 1 : -1 };
    let a = (Number(acc) || 0) + d, steps = 0;
    if (a <= -unit) { a = 0; steps = 1; } else if (a >= unit) { a = 0; steps = -1; }
    return { acc: a, steps };
  }

  const percent = s => Math.round((Number(s) || 1) * 100) + '%';

  const api = { SCALE_MIN, SCALE_MAX, SCALE_STEP, zoneAt, wheelScale, wheelNotches, percent };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HubPetFeel = api;
})(typeof window !== 'undefined' ? window : globalThis);
