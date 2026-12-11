'use strict';
const fs=require('node:fs');
// 存在且不是文件夹才算图片文件（Issue #1104）；stat 读不到时按 existsSync 的结论，不额外拦。
function isRegularFile(file) { if(!fs.existsSync(file))return false; try { return !fs.statSync(file).isDirectory(); } catch { return true; } }
function imagePaths(text) {
  // Hub paste/drop inserts quoted paths when they contain spaces.
  const pattern=/"([A-Za-z]:[\\/][^"\r\n]+\.(?:png|jpe?g|webp|gif))"|([A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n\s]+[\\/])*[^\\/:*?"<>|\r\n\s]+\.(?:png|jpe?g|webp|gif))(?![A-Za-z0-9])/gi;
  return [...new Set([...String(text).matchAll(pattern)].map(m=>m[1] || m[2]))]
    .filter(isRegularFile).map(file=>({type:'localImage',path:file})); // 只收普通文件：以 .png 结尾的文件夹不算图片（Issue #1104）
}
// Hub 粘贴、拖入的图片存在数据目录 images 下（14 位时间-6 位十六进制.png），手打的路径不算。
function isHubPastedImage(file) {
  const p=String(file?.path || '');
  return file?.type==='image' || /[\\/]\.(?:ai-hub-community|claude-session-hub)[\\/]images[\\/]/i.test(p) || /[\\/]images[\\/]\d{14}-[0-9a-f]{6}\.png$/i.test(p);
}
// 旧灰字文案，只留给旧记录比对；2026-12-11 起不再显示（产品口径：图片只做转发，不提示「不能读图」，能不能读是模型的事）。
const NO_VISION_NOTE='当前模型不读图片，已按路径文字发送';
// 发送前决定哪些图片作为附件带上（2026-12-04 改：从不拦消息）。原文始终照常作为文字发出：
// 模型或 Harness 不读图片 -> 一张都不附带，CLI 自己按路径处理（和后台终端一致），不加任何说明（2026-12-11）；
// 超过张数或 10 MB -> 前面的照常附带，超出的只当文字发，给一行灰字说明。
function planImages(files,model,capabilities) {
  files=Array.isArray(files) ? files : [];
  if(!files.length)return {attach:[],note:''};
  if(!capabilities?.promptCapabilities?.image || require('./image-input-support').modelLacksVision(model))
    return {attach:[],note:''};
  const maximum=capabilities?._meta?.imageCapability?.maxImagesPerTurn || 4;
  const attach=[];let bytes=0,overCount=0,overSize=0;
  for(const file of files) {
    if(attach.length>=maximum){overCount++;continue;}
    let size=0;
    try{
      if(file.type==='localImage'){const st=fs.statSync(file.path);if(!st.isFile())continue;size=st.size;} // 文件夹等非普通文件只当文字发（Issue #1104）
      else size=Buffer.byteLength(file.url || '')*0.75;
    }catch{continue;} // 读不到就只当文字发，不算超限、不加说明
    if(bytes+size>10*1024*1024){overSize++;continue;}
    bytes+=size;attach.push(file);
  }
  const notes=[];
  if(overCount)notes.push(`超出一次 ${maximum} 张上限的 ${overCount} 张图片已按路径文字发送`);
  if(overSize)notes.push(`超出合计 10 MB 上限的 ${overSize} 张图片已按路径文字发送`);
  return {attach,note:notes.join('；')};
}
// 旧接口保留给调用方做「会不会被处理成附件」的判断；不再抛错拦消息。
function validateImages(files,model,capabilities) { return planImages(files,model,capabilities); }
module.exports={imagePaths,planImages,validateImages,isHubPastedImage,NO_VISION_NOTE};
