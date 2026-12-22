'use strict';

// GFM 自动链接只在空白处停：中文回复里网址后面紧跟「，。）」」或汉字时，整串会被当成网址，点开 404。
// 这里只收窄自动链接的边界，显式的 [文字](网址) 与 <网址> 不动：
//   1. 遇到中文 / 全角标点、` " \ 或 ** 断开（\ 多见于模型把 \n 转义写进正文）；
//   2. 域名后直接跟汉字（example.com查看）断开；路径里的汉字保留（/wiki/示例、/核对-gemini.html）。
// 断开后再按 marked 原有规则去掉末尾的 . , : 等标点。

const installed = new WeakSet();
const STOP = /[\u3000-\u303F\uFF00-\uFFEF\u2018\u2019\u201C\u201D\u2014\u2026\x60"\\]|\*\*/;
const CJK = /[\u3400-\u9FFF]/;

function cutIndex(url) {
  let end = url.length;
  const stop = STOP.exec(url);
  if (stop) end = stop.index;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/|^www\./i.exec(url);
  const hostStart = scheme ? scheme[0].length : 0;
  const pathStart = url.indexOf('/', hostStart);
  for (let i = hostStart; i < end; i++) {
    if (!CJK.test(url[i]) || !/[A-Za-z0-9.)]/.test(url[i - 1] || '')) continue;
    // 域名里出现汉字（example.com查看）：断开。
    if (pathStart < 0 || i < pathStart) { end = i; break; }
    // 路径段里：只有段内已带扩展名（report.html然后）才断；/wiki/Foo示例 这类保持原样。
    const segment = url.slice(url.lastIndexOf('/', i - 1) + 1, i);
    if (!CJK.test(segment) && /\.[A-Za-z0-9]{1,8}$/.test(segment)) { end = i; break; }
  }
  return end;
}

function trimAutolink(token, backpedal) {
  if (!token || token.type !== 'link' || /^mailto:/i.test(token.href || '')) return token;
  const text = token.text;
  let end = cutIndex(text);
  if (end >= text.length) return token;
  let cut = text.slice(0, end);
  if (backpedal) {
    let prev;
    do { prev = cut; cut = backpedal.exec(cut)?.[0] ?? ''; } while (prev !== cut);
  }
  if (!/^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^/]*[A-Za-z0-9]/i.test(cut)) return undefined; // 断完不像网址：当普通文字
  const prefix = token.href.slice(0, token.href.length - text.length);
  return { ...token, raw: cut, text: cut, href: prefix + cut, tokens: [{ type: 'text', raw: cut, text: cut }] };
}

function cjkAutolinkExtension(Tokenizer) {
  const original = Tokenizer.prototype.url;
  return {
    tokenizer: {
      url(src) {
        const token = original.call(this, src);
        return token ? trimAutolink(token, this.rules?.inline?._backpedal) : token;
      },
    },
  };
}

function installCjkAutolink(marked) {
  if (typeof marked?.use !== 'function' || installed.has(marked)) return marked;
  const Tokenizer = marked.Tokenizer || require('marked').Tokenizer;
  marked.use(cjkAutolinkExtension(Tokenizer));
  installed.add(marked);
  return marked;
}

module.exports = { installCjkAutolink, cutIndex };
