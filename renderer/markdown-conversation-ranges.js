'use strict';

// 回复中的单个 ~ 可以是区间、短路径或主目录的一部分。保留明确的 ~~删除~~ 和独立的 ~删除~。
// marked 已把行内代码等替成等长的 [...]，两段代码或两段加粗之间的 ~ 也按区间处理。
const literalTilde = /(?<=[\p{L}\p{N}%％‰℃℉°)）】」』”])~(?=[+-]?[\p{L}\p{N}「『“])|(?<!~)~(?=[/\\])|(?<=\]|\*\*)~(?=\[|\*\*)/gu;
const installed = new WeakSet();

function installConversationRanges(marked) {
  if (typeof marked?.use !== 'function' || installed.has(marked)) return;
  const Tokenizer = marked.Tokenizer || require('marked').Tokenizer;
  const del = Tokenizer.prototype.del;
  // 单例还用于文件预览。只在本次会话解析中计算边界，不给共用解析器安装全局掩码。
  const masks = new WeakMap();
  marked.use({
    tokenizer: {
      del(src, masked, prevChar) {
        if (src[0] !== '~' || src[1] === '~' || !this.options.conversationRanges) return false;
        // 同一段里的所有 ~ 共享一次扫描结果。只修改查找右边界的等长副本，原文不变。
        let line = masks.get(this.lexer);
        if (line?.source !== masked) {
          line = { source: masked, delimiters: masked.replace(literalTilde, '!') };
          masks.set(this.lexer, line);
        }
        if (line.delimiters[masked.length - src.length] !== '~') {
          // 紧跟代码时只消费 ~，避免默认文本规则吃掉起始反引号。
          return src[1] === '`' ? { type: 'text', raw: '~', text: '~' } : undefined;
        }
        return del.call(this, src, line.delimiters, prevChar);
      },
    },
  });
  installed.add(marked);
}

module.exports = { installConversationRanges };
