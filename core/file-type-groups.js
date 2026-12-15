'use strict';

// 文件面板「类型」筛选的分类表：界面（视图选项）与主进程（「最近修改」先筛类型再截条数，#2670）共用这一份。
const TYPE_GROUPS = {
  image: /\.(png|jpe?g|gif|webp|bmp|svg)$/i,
  document: /\.(md|txt|pdf|docx?|xlsx?|csv)$/i,
  slide: /\.(pptx?|odp)$/i,
  code: /\.(js|ts|jsx|tsx|py|go|rs|json|html|css|ps1|ya?ml|cpp|h)$/i,
};

module.exports = { TYPE_GROUPS };
