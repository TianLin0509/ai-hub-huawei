'use strict';

const Art = require('./annual-badges-art');
const VISIBLE_MODELS = 6;
const CHOICES_TIMEOUT = 15000;

function sameChoice(a, b) {
  return a && b && a.mode === b.mode && a.source === b.source && a.model === b.model
    && (a.gatewayId || 'default') === (b.gatewayId || 'default');
}

function preferredChoice(groups, lastChoice, preferred) {
  const available = groups.flatMap(g => g.choices).filter(c => c.available === true);
  return available.find(c => sameChoice(c, lastChoice)) || available.find(c => sameChoice(c, preferred)) || available[0] || null;
}

// 折叠时保留当前选择，每个来源先露出一个，其余位置优先给还能用的模型。
function shortlist(groups, selected) {
  const rows = groups.flatMap(g => g.choices);
  const first = groups.map(g => g.choices.find(c => c.available === true) || g.choices[0]);
  const shown = new Set();
  for (const choice of [selected, ...first, ...rows.filter(c => c.available === true), ...rows]) {
    if (choice) shown.add(choice);
    if (shown.size === VISIBLE_MODELS) break;
  }
  return shown;
}

function requestChoice({ mode, source, model, gatewayId }) {
  return { mode, source, model, ...(gatewayId ? { gatewayId } : {}) };
}

function createBadgeModal({ document }) {
  let dismiss;
  const close = () => dismiss?.();

  function open(picking, { title, description, opener, action, loadChoices, lastChoice, onSettings, reading, localHint, allowLocal = true }) {
    close();
    const trigger = opener || document.activeElement;
    const page = trigger?.closest('#annual-badges-page');
    const previous = (trigger?.closest('[data-ab-menu]') && page?.querySelector('[data-ab="menu"]')) || trigger;
    const dialog = document.createElement('dialog');
    dialog.className = 'ab-model-dialog';
    dialog.dataset.abModal = picking ? 'pick' : 'confirm';
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'ab-modal-title');
    dialog.setAttribute('aria-describedby', 'ab-modal-desc');
    dialog.innerHTML = `<header class="ab-md-head"><span class="ab-md-mark" aria-hidden="true">${Art.resolveColors(Art.medalSvg(0, { blank: true }))}</span>
      <h2 id="ab-modal-title"></h2><button type="button" class="ab-md-close" data-ab="modal-close" aria-label="关闭">×</button></header>
      <div class="ab-md-scroll">${picking && allowLocal !== false ? `<section class="ab-md-local">
        <div><strong>本机 CPU · 非 Agent 模式</strong><p class="ab-md-hint"></p></div>
        <button type="button" data-ab="modal-local" aria-describedby="ab-local-note">古法撰写</button>
      </section><h3 class="ab-md-online">使用 Agent</h3>` : ''}<p id="ab-modal-desc"></p><section class="ab-md-picker" aria-label="分析模型">
        <h3>分析模型</h3><p class="ab-md-notice" role="status" aria-live="polite"></p>
        <div id="ab-modal-choices"></div><button type="button" class="ab-md-more" data-ab="modal-more" aria-controls="ab-modal-choices" aria-expanded="false" hidden></button></section></div>
      <footer class="ab-md-foot"><span class="ab-md-recipient" aria-live="polite" hidden></span><button type="button" class="ab-md-cancel" data-ab="modal-cancel">取消</button>
        <button type="button" class="ab-md-primary" data-ab="modal-settings" hidden>去 Token 页配置 Agent</button>
        <button type="button" class="ab-md-primary" data-ab="modal-confirm"></button></footer>`;
    const find = s => dialog.querySelector(s);
    const primary = find('[data-ab="modal-confirm"]'), settings = find('[data-ab="modal-settings"]');
    const cancel = find('[data-ab="modal-cancel"]'), more = find('[data-ab="modal-more"]');
    const notice = find('.ab-md-notice'), list = find('#ab-modal-choices'), recipient = find('.ab-md-recipient');
    find('h2').textContent = title;
    find('#ab-modal-desc').textContent = description;
    if (reading) {
      const label = document.createElement('label'), toggle = document.createElement('input');
      toggle.type = 'checkbox'; toggle.checked = true; toggle.dataset.abReading = '';
      label.className = 'ab-reading'; label.append(toggle, ' 让 AI 挑选片段');
      find('#ab-modal-desc').after(label);
      toggle.addEventListener('change', () => {
        reading.change(toggle.checked);
        find('#ab-modal-desc').textContent = toggle.checked ? description : reading.quick;
      });
    }
    find('.ab-md-picker').hidden = !picking;
    primary.disabled = picking;
    primary.textContent = picking ? '开始' : action;
    if (picking) {
      const hint = find('.ab-md-hint');
      if (hint) {
        hint.id = 'ab-local-note';
        hint.textContent = (localHint || '按本机记录整理') + '。不发送聊天记录，不消耗 Token。';
      }
      notice.textContent = '正在读取可用模型…';
    }

    return new Promise(resolve => {
      let finished = false, selected = null, expanded = false;
      let groups = [], preferred = null, catalogTimer;
      const cancelValue = picking ? null : false;

      function finish(value) {
        if (finished) return;
        finished = true;
        clearTimeout(catalogTimer);
        dismiss = null;
        if (dialog.open) dialog.close();
        dialog.remove();
        if (previous?.isConnected) previous.focus({ preventScroll: true });
        // 写信/统计的进度刷新可能已经换掉触发按钮，键盘仍回到同一页。
        if (page?.isConnected && !page.hidden && document.activeElement === document.body) {
          const replacement = [...page.querySelectorAll('button[data-ab]')].find(b =>
            b.dataset.ab === previous?.dataset.ab && !b.disabled && b.getClientRects().length);
          (replacement || page.querySelector('[role="tab"][aria-selected="true"]'))?.focus({ preventScroll: true });
        }
        resolve(value);
      }

      function setPrimary() {
        primary.hidden = !selected;
        primary.disabled = !selected;
        settings.hidden = !!selected;
        recipient.hidden = !selected;
        if (selected) {
          const group = groups.find(g => g.choices.includes(selected));
          const destination = selected.source === 'company' ? '本人 CodeAgent 账号' : group.label.replace(/ · 接口直连$/, '');
          recipient.textContent = '接收方 · ' + destination;
          primary.textContent = `用 ${selected.model || selected.label} 开始`;
        }
      }

      function card(choice) {
        const label = document.createElement('label');
        label.className = 'ab-md-card';
        label.innerHTML = '<input type="radio" name="ab-modal-model"><span class="ab-md-name"></span><span class="ab-md-meta"><span class="ab-md-state"></span></span>';
        const input = label.querySelector('input');
        const meta = label.querySelector('.ab-md-meta');
        const name = choice.label || choice.model;
        const reason = choice.available === true ? '可用' : choice.reason || '当前不可用';
        label.title = name + ' · ' + reason;
        label.querySelector('.ab-md-name').textContent = name;
        label.querySelector('.ab-md-state').textContent = reason;
        input.disabled = choice.available !== true;
        input.checked = choice === selected;
        input.dataset.abModel = choice.model;
        input.dataset.mode = choice.mode;
        input.dataset.source = choice.source;
        if (choice.gatewayId) input.dataset.gatewayId = choice.gatewayId;
        const recommended = sameChoice(choice, preferred);
        if (choice.available && (recommended || choice.fast)) {
          const tag = document.createElement('span');
          tag.className = 'ab-md-tag';
          tag.textContent = [recommended && '推荐', choice.fast && '快速'].filter(Boolean).join(' · ');
          meta.append(tag);
        }
        input.addEventListener('change', () => {
          if (input.checked && !input.disabled) { selected = choice; setPrimary(); }
        });
        return label;
      }

      function draw() {
        const shown = expanded ? null : shortlist(groups, selected);
        const frag = document.createDocumentFragment();
        let total = 0;
        for (const group of groups) {
          total += group.choices.length;
          const choices = group.choices.filter(c => !shown || shown.has(c));
          if (!choices.length && !(group.reason && !group.choices.length)) continue;
          const section = document.createElement('section');
          section.className = 'ab-md-group';
          const heading = document.createElement('h4');
          heading.textContent = group.label;
          section.append(heading);
          if (choices.length) {
            const grid = document.createElement('div');
            grid.className = 'ab-md-grid';
            grid.append(...choices.map(card));
            section.append(grid);
          } else {
            const message = document.createElement('p');
            message.className = 'ab-md-unavailable';
            message.textContent = group.reason;
            section.append(message);
          }
          frag.append(section);
        }
        list.replaceChildren(frag);
        more.hidden = total <= VISIBLE_MODELS;
        more.textContent = expanded ? '收起模型' : `更多模型（${Math.max(0, total - VISIBLE_MODELS)}）`;
        more.setAttribute('aria-expanded', String(expanded));
        setPrimary();
      }

      dismiss = () => finish(cancelValue);
      cancel.onclick = dismiss;
      if (picking) find('[data-ab="modal-local"]').onclick = () => finish({ mode: 'local' });
      find('[data-ab="modal-close"]').onclick = dismiss;
      dialog.addEventListener('cancel', e => { e.preventDefault(); finish(cancelValue); });
      dialog.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.isComposing && e.repeat) { e.preventDefault(); e.stopPropagation(); return; }
        // 在单选项按回车，先落到写明模型的确认按钮，不在选项上直接发送材料。
        if (e.key === 'Enter' && !e.isComposing && e.target.matches('input[type="radio"]') && selected) {
          e.preventDefault(); e.stopPropagation(); primary.focus(); return;
        }
        if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); finish(cancelValue); }
      });
      dialog.addEventListener('close', () => finish(cancelValue));
      // 原生对话框把遮罩上的点击也交给 dialog；框内留白仍属于内容。
      dialog.addEventListener('click', e => {
        if (e.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) finish(cancelValue);
      });
      primary.onclick = () => {
        if (!picking) finish(true);
        else if (selected?.available) finish(requestChoice(selected));
      };
      more.onclick = () => { expanded = !expanded; draw(); };
      settings.onclick = () => { finish(cancelValue); onSettings?.(); };
      document.body.append(dialog);
      dialog.showModal();
      cancel.focus({ preventScroll: true });
      if (!picking) return;
      const timeout = new Promise((_, reject) => { catalogTimer = setTimeout(reject, CHOICES_TIMEOUT); });
      Promise.race([Promise.resolve().then(loadChoices), timeout]).then(catalog => {
        if (finished) return;
        groups = catalog.groups;
        preferred = catalog.preferred;
        selected = preferredChoice(groups, lastChoice, preferred);
        notice.textContent = !selected ? '还没有可用模型，可直接选「古法撰写」。'
          : lastChoice && !sameChoice(lastChoice, selected) ? '上次用的模型当前不可用，请确认本次选择。' : '';
        notice.hidden = !notice.textContent;
        draw();
      }).catch(() => {
        if (finished) return;
        notice.hidden = false;
        notice.textContent = '暂时读不到模型清单，仍可选「古法撰写」。';
        setPrimary();
      }).finally(() => clearTimeout(catalogTimer));
    });
  }

  return { pick: opts => open(true, opts), confirm: opts => open(false, opts), close };
}

module.exports = { createBadgeModal, preferredChoice };
