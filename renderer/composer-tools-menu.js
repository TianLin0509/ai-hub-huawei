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
  // #2824：弹层打开时改用 position:fixed，按输入框位置算坐标并夹在所在面板和视口内。
  // 分屏矮窗时不再被面板 overflow:hidden 裁掉顶部；节点仍留在 .composer 里，原有选择器不变。
  // 层级（压过输入框上方的提示带、回到最新按钮）由 editor-workspace.css 里打开态的 :has 规则负责。
  const view=doc.defaultView;let ro=null;
  const place=()=>{
    if(menu.hidden)return;
    const c=composer.getBoundingClientRect(),m=menu.getBoundingClientRect();
    const vw=view?.innerWidth||1024,vh=view?.innerHeight||768;
    const pane=composer.closest('.split-secondary,.terminal-panel')?.getBoundingClientRect();
    const minTop=Math.max(8,pane&&pane.height?pane.top+4:8);
    menu.style.left=Math.round(Math.max(8,Math.min(c.left+10,vw-m.width-8)))+'px';
    menu.style.top=Math.round(Math.max(minTop,Math.min(c.top-m.height-4,vh-m.height-8)))+'px';
  };
  const open=()=>{
    menu.style.position='fixed';menu.style.bottom='auto';menu.hidden=false;toggle.setAttribute('aria-expanded','true');place();
    view?.addEventListener('resize',place);doc.addEventListener('scroll',place,true);
    if(view?.ResizeObserver){ro=new view.ResizeObserver(place);ro.observe(composer);}
  };
  const unwatch=()=>{view?.removeEventListener('resize',place);doc.removeEventListener('scroll',place,true);ro?.disconnect();ro=null;};
  const close=()=>{
    menu.hidden=true;toggle.setAttribute('aria-expanded','false');unwatch();
    for(const k of ['position','bottom','left','top'])menu.style.removeProperty?menu.style.removeProperty(k):(menu.style[k]='');
  };
  toggle.addEventListener('click',()=>{if(menu.hidden)open();else close();});
  // 点了菜单里的动作（附件 / 引用 / 拉取 / 分支）就收起，免得弹层盖住刚写进输入框的文字开头。
  // 用捕获阶段：这些按钮自己的 click 处理会 stopPropagation，冒泡阶段收不到。
  menu.addEventListener('click',e=>{if(e.target.closest('button:not(:disabled)'))close();},true);
  const outside=e=>{if(!menu.hidden&&!menu.contains(e.target)&&!toggle.contains(e.target))close();};
  const key=e=>{if(!menu.hidden&&e.key==='Escape'){e.preventDefault();e.stopPropagation();close();toggle.focus();}};
  doc.addEventListener('pointerdown',outside,true);composer.addEventListener('keydown',key);
  return {dispose(){unwatch();doc.removeEventListener('pointerdown',outside,true);composer.removeEventListener('keydown',key);}};
}
module.exports={mountComposerToolsMenu};
