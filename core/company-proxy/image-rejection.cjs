'use strict';

// 代理和 CodeAgent 卡片使用同一判断。格式、大小、鉴权、限流等错误应交回用户处理。
function rejectsImages(status, text) {
  if (![400, 406, 415, 422].includes(status) || typeof text !== 'string') return false;
  if (/(?:following|supported) (?:image |file )?formats?|\bimage\/[\w.+-]+|\bmime(?:type)?\b|base64/i.test(text)
    || /(?:image|图片|图像).{0,48}(?:formats?|size|dimensions?|resolution|encoding|corrupt|too large|too big|格式|类型|大小|尺寸|分辨率|编码|损坏|过大)/i.test(text)
    || /\bimage[ _-]type\b|(?:invalid|corrupt(?:ed)?|oversized) image\b/i.test(text)) return false;
  return /not (?:a )?multi[- ]?modal|only supports? text/i.test(text)
    || /(?:does not support|doesn't support|cannot accept|unsupported) (?:the |any )?['"]?(?:images?|image_url|vision|multimodal)\b/i.test(text)
    || /\b(?:images?|image_url|vision|multimodal)['"]?(?: (?:inputs?|content))? (?:is |are )?not (?:supported|allowed|enabled)\b/i.test(text)
    || /at most 0 image(?:\(s\)|s)? may be provided|\bimage_url['"]? is only supported by certain models/i.test(text)
    || /(?:不是|非)多模态|不支持\s*(?:输入|接收|识别|上传|传入)?\s*(?:图像|图片|看图|多模态|视觉输入|image_url)|仅支持(?:纯)?文本/i.test(text);
}
module.exports = { rejectsImages };
