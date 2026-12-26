'use strict';
// 一个组件有没有新版（2026-12-25）。纯函数：主进程体检和界面用同一份判断，不联网、不读文件。
//   locate     定位中心结论（Claude Code / Codex / DSH / pi）；没有定位结论的组件（Kimi、Qwen 等）给 managed
//   managed    Hub 装的那份 { version }（registry.managed 或安装器快照里的 installed[id]）
//   component  组件目录里的条目 { version, bytes }
// 返回 null（不提示）或 { currentVersion, latestVersion, bytes, ready? }；ready：新版已在本机，点更新只切换、不下载。
const { isNewer, compareVersions } = require('./versions');

const LOCATED = Object.freeze(['claude', 'codex', 'dsh', 'pi']);
const UPDATABLE = Object.freeze([...LOCATED, 'opencode', 'hermes', 'kimi', 'qwen', 'zcode']);

// DSH 试跑只报核心版本，界面包版本另记在 dsh.tuiVersion：拼成和组件目录一样的写法才能比全。
function locatedVersion(candidate) {
  if (!candidate || !candidate.version) return '';
  const tui = candidate.dsh && candidate.dsh.tuiVersion;
  return tui && !String(candidate.version).includes('+') ? `${candidate.version}+tui.${tui}` : String(candidate.version);
}
function updateFor(id, { locate = null, managed = null, runtime = null, component = null } = {}) {
  if (!UPDATABLE.includes(id) || !component || !component.version) return null;
  let current = '';
  if (LOCATED.includes(id)) {
    const c = locate && locate.verdict === 'ok' && locate.chosen;
    // 没装好的走原来的安装 / 修复按钮。只能开卡片的 DSH（用户自己的桌面客户端）不是 Hub 的终端运行环境，不说成「更新」它。
    // 环境变量或 Hub 设置里写死了位置的，装了新版也不会换过去，不提示。
    if (!c || c.cardOnly || c.source === 'env-override' || c.source === 'setting') return null;
    current = locatedVersion(c);
  } else {
    const rt = runtime || (managed && managed.runtime) || null;
    if (rt && (rt.source === 'env-override' || rt.source === 'setting' || rt.explicit)) return null;
    if (rt && rt.version) current = rt.version;
    else if (managed) current = managed.version;
  }
  if (!isNewer(component.version, current)) return null;
  const ready = !!managed && compareVersions(managed.version, component.version) >= 0 && compareVersions(managed.version, component.version) !== null;
  return { currentVersion: current, latestVersion: component.version, bytes: ready ? 0 : component.bytes || 0, ...(ready ? { ready: true } : {}) };
}

function isPinnedInfo({ locate = null, managed = null, effective = null } = {}) {
  return effective?.pinned === true
    || effective?.status === 'pinned'
    || effective?.source === 'env-override'
    || effective?.source === 'setting'
    || locate?.chosen?.source === 'env-override'
    || locate?.chosen?.source === 'setting'
    || managed?.runtime?.source === 'env-override'
    || managed?.runtime?.source === 'setting'
    || managed?.runtime?.explicit === true;
}

const isComparableVersion = v => { const s = String(v || '').trim(); return Boolean(s) && compareVersions(s, s) !== null; };

function updateResultMessage({ id = '', update = null, locate = null, managed = null, effective = null, checkOk = true, itemPresent = undefined, itemStatus = '', expectedVersion = '' } = {}) {
  const unconfirmed = (pinned = false) => ({
    status: 'unconfirmed',
    text: 'Hub 副本已更新，当前生效版本待确认，请重新检测或新建会话核对',
    bad: true,
    ...(pinned ? { pinned: true } : {}),
  });
  const pinnedMsg = () => ({ status: 'pinned', text: 'Hub 副本已更新，当前仍使用指定路径', bad: false, pinned: true });
  const userNewerMsg = () => ({ status: 'user-newer', text: 'Hub 副本已更新，当前仍使用你本机更新的版本', bad: false });
  const notSwitchedMsg = () => ({
    status: 'not-switched',
    text: '新版装好了，但这台电脑上没能切换过去，仍用原来的版本。可展开「详情」改用新版，或复制诊断发给维护人',
    bad: true,
  });
  const activeMsg = () => ({ status: 'active', text: '更新好了，新建会话就用新版；想换回旧版，随时可以切回', bad: false });

  const pinned = isPinnedInfo({ locate, managed, effective });
  // 重新体检失败、单项异常或缺失一律优先返回待确认，防止显式 effective 盖过体检故障。
  if (checkOk === false || itemPresent === false || (itemStatus && itemStatus !== 'ok')) return unconfirmed(pinned);

  // 1) 显式核验结果优先（无法读到或不可比较版本时优先报待确认，同时保留 pinned 标记）。
  if (effective && typeof effective === 'object') {
    if (effective.status === 'unconfirmed') return unconfirmed(pinned);
    if (effective.status === 'pinned') {
      if ('version' in effective && !isComparableVersion(effective.version)) return unconfirmed(true);
      return pinnedMsg();
    }
    if (effective.status === 'user-newer') return userNewerMsg();
    if (effective.status === 'not-switched') return notSwitchedMsg();
    if (effective.status === 'active') {
      if ('version' in effective) {
        const ver = String(effective.version || '').trim();
        if (!isComparableVersion(ver)) return unconfirmed(pinned);
        if (expectedVersion) {
          const cmp = compareVersions(ver, expectedVersion);
          if (cmp === null) return unconfirmed(pinned);
          if (cmp < 0) return notSwitchedMsg();
        }
      }
      return activeMsg();
    }
  }

  // 2) 定位中心管理的组件：必须明确定位到可用且版本有效可比的运行时，否则一律待确认或未切换。
  if (LOCATED.includes(id)) {
    if (!locate || locate.verdict !== 'ok' || !locate.chosen) return unconfirmed(pinned);
    const ver = locatedVersion(locate.chosen);
    if (!isComparableVersion(ver)) return unconfirmed(pinned);
    if (pinned) return pinnedMsg();
    if (expectedVersion) {
      const cmp = compareVersions(ver, expectedVersion);
      if (cmp === null) return unconfirmed(false);
      if (cmp < 0) return notSwitchedMsg();
    }
    if (update) return notSwitchedMsg();
    return activeMsg();
  }

  // 3) 非定位中心组件在未带 effective 时的兜底核验。
  const rtVer = String(managed?.runtime?.version || '').trim();
  if (pinned) return isComparableVersion(rtVer) ? pinnedMsg() : unconfirmed(true);
  if (update) return notSwitchedMsg();
  const ver = rtVer || String(managed?.version || '').trim();
  if (!isComparableVersion(ver)) return unconfirmed(false);
  if (expectedVersion) {
    const cmp = compareVersions(ver, expectedVersion);
    if (cmp === null) return unconfirmed(false);
    if (cmp < 0) return notSwitchedMsg();
  }
  return activeMsg();
}

function restoreResultMessage({ id = '', version = '', locate = null, managed = null, effective = null, checkOk = true, itemPresent = undefined, itemStatus = '' } = {}) {
  const unconfirmed = (pinned = false) => ({
    status: 'unconfirmed',
    text: 'Hub 副本已切换，当前生效版本待确认，请重新检测或新建会话核对',
    bad: true,
    ...(pinned ? { pinned: true } : {}),
  });
  const pinnedMsg = () => ({ status: 'pinned', text: 'Hub 副本已切换，当前仍使用指定路径', bad: false, pinned: true });
  const userNewerMsg = () => ({ status: 'user-newer', text: 'Hub 副本已切换，当前仍使用你本机更新的版本', bad: false });
  const notSwitchedMsg = () => ({
    status: 'not-switched',
    text: 'Hub 副本已切换，但这台电脑上当前仍使用另一份程序，请重新检测或展开详情核对',
    bad: true,
  });
  const activeMsg = () => ({ status: 'active', text: `已切换到 v${version}，新建会话生效`, bad: false });

  const pinned = isPinnedInfo({ locate, managed, effective });
  if (checkOk === false || itemPresent === false || (itemStatus && itemStatus !== 'ok')) return unconfirmed(pinned);

  if (effective && typeof effective === 'object') {
    if (effective.status === 'unconfirmed') return unconfirmed(pinned);
    if (effective.status === 'pinned') {
      if ('version' in effective && !isComparableVersion(effective.version)) return unconfirmed(true);
      return pinnedMsg();
    }
    if (effective.status === 'user-newer') return userNewerMsg();
    if (effective.status === 'not-switched') return notSwitchedMsg();
    if (effective.status === 'active') {
      if ('version' in effective) {
        const ver = String(effective.version || '').trim();
        if (!isComparableVersion(ver)) return unconfirmed(pinned);
        if (version && compareVersions(ver, version) === null) return unconfirmed(pinned);
      }
      return activeMsg();
    }
  }

  const rtVer = String(managed?.runtime?.version || '').trim();
  if (pinned) return isComparableVersion(rtVer) ? pinnedMsg() : unconfirmed(true);
  if (LOCATED.includes(id)) {
    if (!locate || locate.verdict !== 'ok' || !locate.chosen || !isComparableVersion(locatedVersion(locate.chosen))) return unconfirmed(false);
  }
  return activeMsg();
}

module.exports = { LOCATED, UPDATABLE, locatedVersion, updateFor, updateResultMessage, restoreResultMessage };
