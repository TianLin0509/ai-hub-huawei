'use strict';
// Community edition first-run panel on the home page: shows which AI CLIs are
// installed and routes to the account center for official sign-in.
(() => {
  if (!require('../core/distribution').community) return;
  const { ipcRenderer, shell } = require('electron');
  const codeagentSetup = require('./codeagent-setup').createCodeAgentSetup({ document, ipcRenderer });
  const GUIDE = require('../core/app-update/openx-config').projectPage;
  function init() {
    // Own stylesheet goes before the controls layer, which must stay last.
    if (!document.getElementById('community-style')) {
      const link = Object.assign(document.createElement('link'), { id: 'community-style', rel: 'stylesheet', href: 'community.css' });
      const controls = document.getElementById('controls-layer');
      if (controls) controls.before(link); else document.head.append(link);
    }
    // 2026-11-27 主页工作台：这块不再摆在主页上。平时停在主页的隐藏停放区（#home-setup-park），
    // 打开「账号」页时由账号页挪进去显示（window.__hubSetupDock）；没有账号页的发行版就留在主页。
    // tests/unit-community-export.test.js checks the .home-welcome-body anchor exists in the exported page.
    const park = document.getElementById('home-setup-park');
    const host = park || document.querySelector('.home-welcome-body');
    if (!host || document.getElementById('community-setup')) return;
    const section = document.createElement('section');
    section.id = 'community-setup';
    section.setAttribute('aria-label', '快速开始');
    section.innerHTML = '<div class="community-setup-text"><h2>连接你的 AI</h2>'
      + (require('../core/distribution').target === 'company'
        ? '<p>CodeAgent 使用本机登录；Claude Code、Codex 和 DSH 直接用下面的部门 API key，也可以在 Token 页「部门 API」换成自己的接口。</p></div>'
        : '<p>使用这台电脑上你自己的账号，已有的 CLI 登录可直接复用。</p></div>')
      + '<div id="community-providers" role="status">正在检查安装情况…</div>'
      + '<div class="community-setup-actions"><button id="community-accounts" type="button">登录 / 检查账号</button>'
      + '<button id="community-refresh" type="button">重新检测</button>'
      + '<button id="community-guide" type="button">安装说明</button></div>'
      // 「问问 Hub」底栏常驻，这里不再重复；5.6 致谢挪到「更新日志」（renderer/whats-new.js）。
      + '<div id="community-advisory" class="community-setup-note" hidden></div>';
    host.append(section);
    // 公司版的账号页（CodeAgent 号池）总在；其余发行版看 accounts 开关（和 edition-trim.js 一致）。
    const accountsPage = require('../core/distribution').featureEnabled('accounts') || require('../core/distribution').target === 'company';
    if (park && !accountsPage) park.hidden = false;
    // 账号页每次重画前先 park()，画完 attach(容器, 插在谁前面)：挪动的是同一个节点，按钮、输入中的内容都保留。
    window.__hubSetupDock = {
      attach(container, before = null) {
        if (!container) return false;
        if (before && before.parentNode === container) { if (section.nextSibling !== before || section.parentNode !== container) container.insertBefore(section, before); }
        else if (section.parentNode !== container) container.append(section);
        return true;
      },
      park() { if (park && section.parentNode !== park) park.append(section); },
      element: section,
    };
    if (typeof window.dispatchEvent === 'function' && typeof Event === 'function') window.dispatchEvent(new Event('hub-setup-dock-ready'));
    section.querySelector('#community-accounts').onclick = () => document.getElementById('btn-rail-accounts')?.click();
    // 没有账号页的发行版（公司纯净版）不显示这个按钮。
    if (!require('../core/distribution').featureEnabled('accounts')) section.querySelector('#community-accounts').remove();
    section.querySelector('#community-guide').onclick = () => require('../core/distribution').target === 'company' ? codeagentSetup.showGuide() : shell.openExternal(GUIDE);
    // 正在装的组件（2026-12-02）：装的途中点「刷新」或 CodeAgent 状态变化会重建这一行，重建后仍是「安装中…」并重新挂进度条，不会冒出一个能再点的「安装」。
    const installingIds = new Set();
    const showInstalling = (item, install, provider) => {
      install.disabled = true; install.textContent = '安装中…';
      const host = document.createElement('div'); item.append(host);
      const unmount = require('./download-progress-view').mount(host, 'cli:' + provider.id, { title: '安装 ' + provider.name, ipcRenderer });
      const last = require('./download-progress-view').lastOf('cli:' + provider.id);
      if (last && require('./download-progress-view').isBusy(last)) host.innerHTML = require('./download-progress-view').html(last, { title: '安装 ' + provider.name });
      return () => { unmount(); host.remove(); };
    };
    async function refresh() {
      const target = section.querySelector('#community-providers');
      const advisory = section.querySelector('#community-advisory');
      const button = section.querySelector('#community-refresh');
      button.disabled = true;
      try {
        const result = await ipcRenderer.invoke('community:setup');
        codeagentSetup.accept(result);
        target.replaceChildren();
        for (const provider of result.providers) {
          const item = document.createElement('span');
          item.className = 'community-provider';
          item.dataset.provider = provider.id;
          item.dataset.installed = provider.installed ? '1' : '0';
          item.textContent = provider.name + (provider.installed ? ' · 已安装' : ' · 未安装');
          if (!provider.installed) {
            const install = document.createElement('button');
            install.type = 'button';
            install.textContent = '安装';
            install.setAttribute('aria-label', '安装 ' + provider.name);
            install.onclick = async () => {
              if (provider.id === 'codeagent') return codeagentSetup.showGuide();
              if (require('../core/distribution').target !== 'company' || !['claude', 'codex', 'dsh'].includes(provider.id)) return shell.openExternal(provider.docs);
              if (installingIds.has(provider.id)) return;
              installingIds.add(provider.id);
              // r59：统一进度条挂在这一行下面。
              const cleanup = showInstalling(item, install, provider);
              try {
                const state = await ipcRenderer.invoke('cli-tools:state');
                if (!state?.available) return shell.openExternal(provider.docs);
                const result = await ipcRenderer.invoke('cli-tools:install', { id: provider.id });
                if (!result?.ok) throw new Error(result?.error || '安装没完成，请重试');
                await refresh();
              } catch (error) { advisory.textContent = `安装没完成：${error.message}。可点「安装」重试，或查看安装说明。`; advisory.hidden = false; }
              finally { installingIds.delete(provider.id); if (install.isConnected !== false) { install.disabled = false; install.textContent = '安装'; } setTimeout(cleanup, 6500); }
            };
            item.append(' ', install);
            if (installingIds.has(provider.id)) { const cleanup = showInstalling(item, install, provider); const off = setInterval(() => { if (!installingIds.has(provider.id) || !item.isConnected) { clearInterval(off); setTimeout(cleanup, item.isConnected ? 6500 : 0); } }, 1000); }
          }
          target.append(item);
        }
        const notes = Array.isArray(result.advisories) ? result.advisories : [];
        const details = Array.isArray(result.advisoryDetails) ? result.advisoryDetails : [];
        advisory.textContent = notes.join(' ');
        if (notes.length && details.length) {
          // 脚本名、策略值、INSTALL.md 这类字眼收进「详情」，正文只讲人话。
          const more = document.createElement('details');
          const summary = document.createElement('summary');
          summary.textContent = '详情';
          const body = document.createElement('p');
          body.textContent = details.join(' ');
          more.append(summary, body);
          advisory.append(' ', more);
        }
        advisory.hidden = !notes.length;
      } catch (error) { target.textContent = '检测失败：' + error.message; }
      finally { button.disabled = false; }
    }
    section.querySelector('#community-refresh').onclick = refresh;
    codeagentSetup.subscribe(status => {
      const item = section.querySelector('[data-provider="codeagent"]');
      if (item && item.dataset.installed !== (status.installed ? '1' : '0')) void refresh();
    });
    void refresh();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
