'use strict';

// Only renderer-owned keyed nodes are reused. Their handlers use stable IDs;
// the sidebar's delegated navigation continues reading current session data.
function syncAttributes(target, source) {
  for (const attr of [...target.attributes]) {
    if (!source.hasAttribute(attr.name)) target.removeAttribute(attr.name);
  }
  for (const attr of [...source.attributes]) {
    if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value);
  }
}
// A new row template can be compared without parsing a second subtree. Keep
// both the source and the browser's serialization (e.g. normalized attributes)
// so a changed live row is still repaired even when its template did not change.
const lastMarkup = new WeakMap();
function paintRow(node, html) {
  const previous = lastMarkup.get(node);
  if (previous?.source === html && previous.actual === node.innerHTML) return;
  node.innerHTML = html;
  lastMarkup.set(node, { source: html, actual: node.innerHTML });
}

function reconcileSidebarDom(parent, fresh, rows) {
  reconcileChildren(parent, fresh, rows);
  // Includes rows under a newly inserted folder, which wasn't walked above.
  if (rows) for (const [node, html] of rows) paintRow(node, html);
}
function reconcileChildren(parent, fresh, rows) {
  if (!parent.children || !parent.insertBefore) {
    parent.replaceChildren(fresh);
    return;
  }
  const previous = new Map([...parent.children]
    .filter(n => n.dataset.sidebarRenderKey)
    .map(n => [n.dataset.sidebarRenderKey, n]));
  const keep = new Set();
  let cursor = parent.firstElementChild;
  for (const next of [...fresh.children]) {
    const old = previous.get(next.dataset.sidebarRenderKey);
    let node = next;
    if (old && old.tagName === next.tagName) {
      node = old;
      syncAttributes(old, next);
      if (next.dataset.sidebarRenderTree === 'true') reconcileChildren(old, next, rows);
      else if (rows?.has(next)) {
        paintRow(old, rows.get(next));
        rows.delete(next);
      } else if (old.innerHTML !== next.innerHTML) old.innerHTML = next.innerHTML;
    }
    keep.add(node);
    if (node !== cursor) parent.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
  }
  for (const node of [...parent.childNodes]) {
    if (!keep.has(node)) node.remove();
  }
}
module.exports = { reconcileSidebarDom };
