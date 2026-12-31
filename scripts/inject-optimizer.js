'use strict';

// 注入脚本减负：安全去掉纯代码行的前导缩进与整行 // 注释，保留模板字符串、
// 普通字符串、块注释、正则表达式的原始内容。只做「少送空白」，不重命名、不压缩语句，
// 从而降低每次页面加载经由 CDP 发送与解析的脚本体积。

function compactInjectSource(source) {
  const text = String(source == null ? '' : source).replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const out = [];
  const modes = [{ type: 'code' }];
  let lastToken = '';
  let removedLines = 0;
  let removedIndentChars = 0;

  const tokenizerWords = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'yield', 'await', 'throw']);
  const regexAllowedChars = '([{=,:;!&|?+-*%^~<>';
  const regexAllowed = () => !lastToken || regexAllowedChars.includes(lastToken) || tokenizerWords.has(lastToken);
  const setToken = (token) => { lastToken = token; };

  function feedLine(line) {
    let i = 0;
    while (i < line.length) {
      const mode = modes[modes.length - 1];
      const ch = line[i];
      const next = line[i + 1];
      if (mode.type === 'template') {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '`') { modes.pop(); setToken('`'); i += 1; continue; }
        if (ch === '$' && next === '{') { modes.push({ type: 'code', brace: 0, templateExpr: true }); setToken('{'); i += 2; continue; }
        i += 1;
        continue;
      }
      if (mode.type === 'string') {
        if (ch === '\\') { i += 2; continue; }
        if (ch === mode.quote) { modes.pop(); setToken(mode.quote); i += 1; continue; }
        i += 1;
        continue;
      }
      if (mode.type === 'block') {
        if (ch === '*' && next === '/') { modes.pop(); i += 2; continue; }
        i += 1;
        continue;
      }
      // code 模式
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { modes.push({ type: 'block' }); i += 2; continue; }
      if (ch === '\'' || ch === '"') { modes.push({ type: 'string', quote: ch }); setToken(ch); i += 1; continue; }
      if (ch === '`') { modes.push({ type: 'template' }); setToken('`'); i += 1; continue; }
      if (ch === '/' && regexAllowed()) {
        let j = i + 1;
        let inClass = false;
        while (j < line.length) {
          const c = line[j];
          if (c === '\\') { j += 2; continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { j += 1; while (j < line.length && /[a-z]/i.test(line[j])) j += 1; break; }
          j += 1;
        }
        i = j;
        setToken('regex');
        continue;
      }
      if (mode.templateExpr && ch === '{') { mode.brace += 1; setToken('{'); i += 1; continue; }
      if (mode.templateExpr && ch === '}') {
        if (mode.brace === 0) { modes.pop(); setToken('}'); i += 1; continue; }
        mode.brace -= 1; setToken('}'); i += 1; continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
        setToken(line.slice(i, j));
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < line.length && /[A-Za-z0-9_.]/.test(line[j])) j += 1;
        setToken('number');
        i = j;
        continue;
      }
      if (!/\s/.test(ch)) setToken(ch);
      i += 1;
    }
  }

  for (const line of lines) {
    const startType = modes[modes.length - 1].type;
    if (startType === 'code') {
      const match = line.match(/^[ \t]+/);
      const indent = match ? match[0].length : 0;
      const trimmed = line.slice(indent);
      if (!trimmed) { out.push(''); continue; }
      if (trimmed.startsWith('//')) { removedLines += 1; continue; }
      removedIndentChars += indent;
      out.push(trimmed);
      feedLine(trimmed);
    } else {
      out.push(line);
      feedLine(line);
    }
  }

  return {
    source: out.join('\n'),
    removedLines,
    removedIndentChars,
  };
}

module.exports = { compactInjectSource };
