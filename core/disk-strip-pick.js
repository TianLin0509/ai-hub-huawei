'use strict';
// 底栏硬盘读数挑哪几块（Issue #122）：本机有 E、F 等更多固定盘时，底栏最多显示 3 块，其余放进悬停提示。
// 顺序：C 盘（系统盘，写满最伤）→ Hub 所在盘（Hub 数据在这里）→ 其余按使用率从高到低（越满越该被看见）。
// 只有 C、D 两块盘时，结果与原来逐块显示完全一样（仍按盘符排序）。

const MAX_STRIP_DISKS = 3;

function driveLetter(root) {
  const match = /^([a-z]):/i.exec(String(root || ''));
  return match ? match[1].toUpperCase() : '';
}

function pickStripVolumes(volumes, primaryRoot = '', max = MAX_STRIP_DISKS) {
  const list = Array.isArray(volumes) ? volumes.filter(Boolean) : [];
  if (list.length <= max) return { shown: list, hidden: [] };
  const primary = driveLetter(primaryRoot);
  const rank = volume => {
    const letter = driveLetter(volume.root);
    if (letter === 'C') return 0;
    if (letter && letter === primary) return 1;
    return 2;
  };
  const usage = volume => (Number.isFinite(volume.usagePct) ? volume.usagePct : -1);
  const ordered = list.slice().sort((a, b) => rank(a) - rank(b) || usage(b) - usage(a)
    || String(a.root).localeCompare(String(b.root)));
  const chosen = new Set(ordered.slice(0, max));
  // 显示时仍按盘符排，和原来一样左到右 C、D、E。
  const byRoot = (a, b) => String(a.root).localeCompare(String(b.root));
  return {
    shown: list.filter(volume => chosen.has(volume)).sort(byRoot),
    hidden: list.filter(volume => !chosen.has(volume)).sort(byRoot),
  };
}

module.exports = { MAX_STRIP_DISKS, pickStripVolumes, driveLetter };
