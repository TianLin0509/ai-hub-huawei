'use strict';

// Move existing secondary controls rather than copying their event handlers.
// 会话输入框工具条只留一个「工具」入口（2026-12-06 用户要求）：附件、引用会话、分支、公司拉取都收在菜单里。
// 附件按钮挪进菜单后换成文字样式；拖拽文件和粘贴图片挂在整个输入框上，不受影响。
function mountComposerToolsMenu({ composer, tuningControls, bridgeToolbar, attach = null }) {
  const doc=composer.ownerDocument;
  if(attach){attach.className='composer-attach';attach.textContent='添加附件';attach.hidden=false;}
  const actions=[attach,...['.fi-bridge-reference','.fi-bridge-fork','.fi-bridge-pull'].flatMap(s=>[...bridgeToolbar.querySelectorAll(s)])].filter(Boolean);
  if(!actions.length)return {dispose(){}};
  const toggle=doc.createElement('button'); toggle.type='button';
  toggle.className='composer-chip composer-tools-toggle'; toggle.textContent='工具';
  toggle.setAttribute('aria-expanded','false'); toggle.title='会话工具：添加附件、引用会话、分支';
  const menu=doc.createElement('div');menu.className='composer-tools-popover';menu.hidden=true;
  menu.setAttribute('role','group');menu.setAttribute('aria-label','会话工具');menu.append(...actions);
  composer.append(menu);tuningControls.prepend(toggle);
  const close=()=>{menu.hidden=true;toggle.setAttribute('aria-expanded','false');};
  toggle.addEventListener('click',()=>{const open=menu.hidden;menu.hidden=!open;toggle.setAttribute('aria-expanded',String(open));});
  // 点了菜单里的动作（附件 / 引用 / 拉取 / 分支）就收起，免得弹层盖住刚写进输入框的文字开头。
  // 用捕获阶段：这些按钮自己的 click 处理会 stopPropagation，冒泡阶段收不到。
  menu.addEventListener('click',e=>{if(e.target.closest('button:not(:disabled)'))close();},true);
  const outside=e=>{if(!menu.hidden&&!menu.contains(e.target)&&!toggle.contains(e.target))close();};
  const key=e=>{if(!menu.hidden&&e.key==='Escape'){e.preventDefault();e.stopPropagation();close();toggle.focus();}};
  doc.addEventListener('pointerdown',outside,true);composer.addEventListener('keydown',key);
  return {dispose(){doc.removeEventListener('pointerdown',outside,true);composer.removeEventListener('keydown',key);}};
}
module.exports={mountComposerToolsMenu};
