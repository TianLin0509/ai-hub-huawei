'use strict';

// 标题栏面包屑第一段（工作目录名）的下拉菜单（2026-12-11，内源 Issue #1008「每个对话需要有个地方显示所在工作区的目录」）。
// 以前：只显示最后一级文件夹名，悬停才有完整路径，点了直接开文件管理；而且 HUB-H 在窗口宽度 <1280（或宽导航 <1440）
// 时整段藏掉——1920 屏 150% 缩放的笔记本正好落在这里，用户根本看不到目录。
// 现在：目录名一直显示（窄窗只截短），悬停给完整路径；点开是一个小菜单：完整路径 + 复制路径 + 在资源管理器中打开 + 文件管理。
// 同一时刻只有一个菜单：标题栏重建（切会话、切页、关会话）前调 closeCrumbWorkspaceMenu()，不留指向旧会话的浮层。
// 同一个会话的标题栏也会被 refreshAppToolbar 频繁重画（状态变化等，半秒内就有），这时菜单不能跟着关：
// 传 keepKey 保留同会话的菜单，新按钮建好后用 adoptCrumbWorkspaceMenu 把菜单挂到新按钮上。

const { createPopover, menuButton, menuSection } = require('./file-manager-popover');

let current = null;
function closeCrumbWorkspaceMenu({ keepKey } = {}) {
  if (current && keepKey != null && current.key === keepKey && current.isOpen()) return;
  const menu = current;
  current = null;
  if (menu && menu.isOpen()) menu.close();
}

// 同会话重画后，把还开着的菜单转挂到新按钮；没有可接的就返回 null，由调用方新建。
function adoptCrumbWorkspaceMenu(key, el) {
  if (!current || key == null || current.key !== key || !current.isOpen()) return null;
  current.rebind(el);
  return current;
}

function workspaceTooltip(cwd) {
  const full = String(cwd || '').trim();
  return full ? `工作目录：${full}\n点击：复制路径 · 在资源管理器中打开 · 文件管理` : '当前会话没有工作目录';
}

// deps：getCwd()、isRemote()（远程会话的目录在别的机器上）、copy(text)、reveal(path) → Promise<错误串或空>、openFiles()、notify(text, level)。
function createCrumbWorkspaceMenu({ document: d, window: w, anchor, key = null, getCwd, isRemote = () => false, copy, reveal, openFiles, notify }) {
  const say = (text, level = 'info') => { try { notify && notify(text, level); } catch {} };
  let revealError = '';
  // 按钮会随标题栏重画换成新的，浮层通过这层转接始终跟着当前那个按钮。
  let anchorEl = anchor;
  const anchorRef = {
    get isConnected() { return !!anchorEl.isConnected; },
    getBoundingClientRect: () => anchorEl.getBoundingClientRect(),
    contains: node => anchorEl.contains(node),
    setAttribute: (name, value) => anchorEl.setAttribute(name, value),
    focus: () => anchorEl.focus && anchorEl.focus(),
  };
  const popover = createPopover({
    document: d, window: w, anchor: anchorRef, className: 'fm-root-menu crumb-workspace-menu', label: '工作目录',
    onClose: () => { revealError = ''; if (current === api) current = null; },
    build(box, { close, render }) {
      const cwd = String(getCwd() || '').trim();
      const remote = !!(cwd && isRemote());
      const head = menuSection(d, box, remote ? '工作目录（远程机器上）' : '工作目录');
      const full = d.createElement('div');
      full.className = 'crumb-workspace-path';
      full.textContent = cwd || '这个会话没有工作目录';
      full.title = cwd;
      head.append(full);
      const actions = menuSection(d, box, '');
      menuButton(d, actions, '复制路径', async () => {
        try { await copy(cwd); say('已复制工作目录路径'); }
        catch (error) { say(`复制失败：${String(error && error.message || error)}`, 'error'); }
        close();
      }, { disabled: !cwd, data: { crumbAction: 'copy' } });
      const revealBtn = menuButton(d, actions, revealError ? '重试：在资源管理器中打开' : '在资源管理器中打开', async () => {
        // 点下立刻有变化：按钮变「正在打开…」，成功关菜单；失败在菜单里留一行原因、按钮变「重试」。
        revealBtn.disabled = true; revealBtn.textContent = '正在打开…';
        let error = '';
        try { error = String(await reveal(cwd) || ''); } catch (e) { error = String(e && e.message || e); }
        if (!popover.isOpen()) return;
        if (error) { revealError = `打不开这个文件夹：${error}`; render(); return; }
        revealError = '';
        close();
      }, { disabled: !cwd || remote, title: remote ? '远程会话的目录不在这台电脑上，可以复制路径' : '', data: { crumbAction: 'reveal' } });
      if (revealError) {
        const err = d.createElement('div');
        err.className = 'crumb-workspace-err';
        err.setAttribute('role', 'status');
        err.textContent = revealError;
        actions.append(err);
      }
      menuButton(d, actions, '文件管理', () => { close(); openFiles(); }, { disabled: !cwd, data: { crumbAction: 'files' } });
    },
  });
  const api = {
    ...popover,
    key,
    rebind(el) {
      anchorEl = el;
      el.setAttribute('aria-haspopup', 'menu');
      el.setAttribute('aria-expanded', popover.isOpen() ? 'true' : 'false');
    },
    open() { if (current && current !== api) closeCrumbWorkspaceMenu(); current = api; popover.open(); },
    toggle() { if (popover.isOpen()) popover.close(); else api.open(); },
  };
  anchor.setAttribute('aria-haspopup', 'menu');
  anchor.setAttribute('aria-expanded', 'false');
  return api;
}

module.exports = { createCrumbWorkspaceMenu, closeCrumbWorkspaceMenu, adoptCrumbWorkspaceMenu, workspaceTooltip };
