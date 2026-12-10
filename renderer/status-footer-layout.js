'use strict';

// Fit the actual readings, including long reset/status text, instead of assuming a viewport width.
function installStatusFooterLayout(doc = globalThis.document) {
  const footer = doc?.getElementById('hub-system-footer');
  if (!footer || footer.dataset.fitInstalled) return;
  footer.dataset.fitInstalled = 'true';
  const win = doc.defaultView;
  // 公司版（2026-11-29）不要最右边的「⋯」：读数都在底栏上，悬停各项看详情；窄窗只降档不收进弹层。
  const company = (() => { try { return require('../core/distribution').target === 'company'; } catch { return false; } })();
  if (company) {
    let pending = false;
    const fit = () => {
      pending = false;
      const width = footer.getBoundingClientRect().width;
      footer.dataset.density = width && width < 900 ? 'minimal' : width && width < 1180 ? 'compact' : 'full';
    };
    const later = () => { if (!pending) { pending = true; win.requestAnimationFrame(fit); } };
    new win.ResizeObserver(later).observe(footer);
    later();
    return;
  }
  const more = doc.createElement('button');
  more.type = 'button'; more.id = 'footer-status-details'; more.textContent = '⋯';
  more.setAttribute('aria-label', '查看全部硬件、余量和网络状态');
  more.setAttribute('aria-expanded', 'false'); more.setAttribute('aria-controls', 'footer-status-popover');
  more.setAttribute('aria-haspopup', 'dialog');
  footer.append(more);
  const popover = doc.createElement('section');
  popover.id = 'footer-status-popover'; popover.hidden = true;
  popover.setAttribute('role', 'dialog'); popover.setAttribute('aria-label', '全部底栏状态');
  doc.body.append(popover);
  let scheduled = false;
  const refreshDetails = () => {
    if (popover.hidden) return;
    const activeProvider = doc.activeElement?.dataset?.refreshProvider;
    const activeProfile = doc.activeElement?.dataset?.refreshProfile || '';
    popover.replaceChildren();
    const heading = doc.createElement('strong'); heading.textContent = '全部状态'; popover.append(heading);
    for (const node of footer.querySelectorAll('.strip-resource')) {
      const line = doc.createElement('p'); line.textContent = (node.classList.contains('strip-disk') ? '硬盘 ' : '')
        + (node.getAttribute('aria-label')?.split('，')[0] || node.textContent);
      if (node.classList.contains('strip-resource-critical')) line.dataset.level = 'danger';
      else if (node.classList.contains('strip-resource-high')) line.dataset.level = 'warn';
      popover.append(line);
    }
    for (const node of footer.querySelectorAll('.sidebar-quota-provider')) {
      const button = doc.createElement('button'); button.type = 'button';
      button.dataset.refreshProvider = node.dataset.provider;
      button.dataset.refreshProfile = node.dataset.profileId || '';
      button.textContent = node.getAttribute('aria-label');
      button.title = node.title;
      const levels = [...node.querySelectorAll('.sidebar-quota-metric')].map(el => el.dataset.level);
      button.dataset.level = levels.includes('danger') ? 'danger' : levels.includes('warn') ? 'warn' : 'normal';
      button.addEventListener('click', () => node.click()); popover.append(button);
    }
    // 会话胶囊、网络状态在窄窗下只剩数字或圆点，这里给全称；「VPN 流量」入口常驻在这里（2026-11-27 底栏 B 版）。
    const ses = footer.querySelector('.strip-sessions [data-ses="total"]');
    if (ses) { const line = doc.createElement('p'); line.textContent = ses.title.split('\n').slice(0, 2).join(' · '); popover.append(line); }
    const net = footer.querySelector('.strip-net-status');
    if (net) {
      const line = doc.createElement('p'); line.textContent = net.title.split('\n').slice(0, 3).join(' · ');
      if (net.dataset.state === 'alert') line.dataset.level = 'danger';
      popover.append(line);
    }
    const vpn = doc.createElement('button'); vpn.type = 'button'; vpn.dataset.footerAction = 'vpn';
    vpn.textContent = 'VPN 流量'; vpn.title = '哪个程序、哪个网站用得最多';
    vpn.addEventListener('click', () => { setOpen(false); win.__hubVpnTraffic?.open?.(); });
    popover.append(vpn);
    // 最小档把新版提示、「新手指引」「问问 Hub」「用户群」收进这里。
    if (footer.dataset.density === 'minimal') {
      for (const node of footer.querySelectorAll('.strip-network :is(.strip-update,.strip-guide,.strip-help-ask,.strip-user-groups,.strip-hub-share)')) {
        const button = doc.createElement('button'); button.type = 'button';
        button.textContent = node.classList.contains('strip-update') ? node.getAttribute('aria-label') : node.textContent.trim();
        button.addEventListener('click', () => { setOpen(false); node.click(); });
        popover.append(button);
      }
    }
    if (activeProvider) [...popover.querySelectorAll('[data-refresh-provider]')].find(node => node.dataset.refreshProvider === activeProvider && node.dataset.refreshProfile === activeProfile)?.focus({ preventScroll:true });
  };
  const setOpen = open => {
    popover.hidden = !open;
    more.setAttribute('aria-expanded', String(open));
    refreshDetails();
  };
  more.addEventListener('click', () => setOpen(popover.hidden));
  doc.addEventListener('pointerdown', event => {
    if (!popover.contains(event.target) && !more.contains(event.target)) setOpen(false);
  });
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !popover.hidden) { event.preventDefault(); setOpen(false); more.focus({ preventScroll:true }); }
  });
  const sync = () => {
    scheduled = false;
    const quota = footer.querySelector('#rail-usage');
    if (quota) { quota.tabIndex = 0; quota.setAttribute('aria-label', '各账号余量与刷新时间；空间不足时可横向滑动'); }
    // Keep every account and both windows. Only secondary labels fold: full → compact（按钮只留图标、胶囊去字）→ minimal（去环、问问 Hub / 用户群收进「⋯」）。
    // 起始档按底栏宽度定（≥1180 完整、900–1179 紧凑、<900 最小），再实测放不下就继续降档。
    const width = footer.getBoundingClientRect().width;
    const modes = ['full','compact','minimal'].slice(width && width < 900 ? 2 : width && width < 1180 ? 1 : 0);
    for (const mode of modes) {
      footer.dataset.density = mode;
      const right = footer.getBoundingClientRect().right - 4;
      if ((!quota || quota.scrollWidth <= quota.clientWidth + 1) && [...footer.querySelectorAll('.strip-resource,.strip-sessions,.strip-network > *,#footer-status-details')]
        .every(el => !el.getBoundingClientRect().width || el.getBoundingClientRect().right <= right + .5)) break;
    }
    refreshDetails();
  };
  const schedule = () => { if (!scheduled) { scheduled = true; win.requestAnimationFrame(sync); } };
  // Never watch our own density writes; quota and telemetry keep their current owners.
  const observer = new win.MutationObserver(records => {
    if (records.some(r => r.target !== footer && r.target !== footer.querySelector('#rail-usage'))) schedule();
  });
  observer.observe(footer, { subtree:true, childList:true, characterData:true, attributes:true, attributeFilter:['data-level','aria-label'] });
  new win.ResizeObserver(schedule).observe(footer);
  new win.MutationObserver(schedule).observe(doc.documentElement, { attributes:true, attributeFilter:['data-theme','data-display-mode'] });
  schedule();
}

module.exports = { installStatusFooterLayout };
