const mentionToken = /@[A-Za-z][A-Za-z0-9_-]*/g;
const mentionPrefix = /[A-Za-z0-9._%+@-]/;
const taskToken = /(?:^|[^A-Za-z0-9_-])(T[0-9]{8}-[0-9]{2,})(?![A-Za-z0-9_-])/i;
const mentionFence = /^\s*(?:>\s*)*(?:[-+*]\s+|\d+[.)]\s+)?(`{3,}|~{3,})(.*)$/;

function pairedTicks(text) {
  const closing = new Map();
  const nearest = new Map();
  const marks = [...text.matchAll(/`+/g)];
  for (let index = marks.length - 1; index >= 0; index--) {
    const mark = marks[index];
    const length = mark[0].length;
    const next = nearest.get(length);
    if (next !== undefined) closing.set(mark.index, next);
    nearest.set(length, mark.index);
  }
  return { marks, closing };
}

export function extractTaskId(value) {
  return String(value).match(taskToken)?.[1].toUpperCase() ?? null;
}

export function findMentions(text, members) {
  const names = new Map(members.map(({ id }) => [id.toLowerCase(), id]));
  names.set('all', 'all');
  const found = new Set();

  function scan(text) {
    const { marks, closing } = pairedTicks(text);
    let start = 0;
    function collect(end) {
      const part = text.slice(start, end);
      for (const match of part.matchAll(mentionToken)) {
        const previous = text[start + match.index - 1];
        if (previous && mentionPrefix.test(previous)) continue;
        const id = names.get(match[0].slice(1).toLowerCase());
        if (id) found.add(id);
      }
    }
    for (const mark of marks) {
      const end = closing.get(mark.index);
      if (mark.index < start || end === undefined) continue;
      collect(mark.index);
      start = end + mark[0].length;
    }
    collect(text.length);
  }

  let fence;
  let pending = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(mentionFence);
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = undefined;
    } else if (match && (match[1][0] === '~' || !match[2].includes('`'))) {
      scan(pending.join('\n'));
      pending = [];
      fence = match[1];
    } else {
      pending.push(line);
    }
  }
  scan(pending.join('\n'));
  return [...found];
}

export function splitTableRow(line) {
  const row = line.trim();
  const cells = [];
  let cell = '';
  let escaped = false;
  for (const char of row) {
    if (escaped) {
      cell += char === '|' ? char : '\\' + char;
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }
  if (escaped) cell += '\\';
  cells.push(cell.trim());
  if (row.startsWith('|')) cells.shift();
  if (row.endsWith('|') && cells.at(-1) === '') cells.pop();
  return cells;
}

export function isTableSeparator(cells) {
  return cells.length > 1 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function backticks(value, minimum) {
  return '`'.repeat([...value.matchAll(/`+/g)].reduce(
    (count, run) => Math.max(count, run[0].length + 1), minimum,
  ));
}

export function markdownCode(value) {
  const line = value.replace(/[\u0000-\u001f\u007f]/g, char => JSON.stringify(char).slice(1, -1));
  const fence = backticks(line, 1);
  const space = /^[` ]|[` ]$/.test(line) ? ' ' : '';
  return fence + space + line + space + fence;
}

export function escapeHTML(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value).replace(/[&<>"']/g, char => entities[char]);
}

function inline(text, members, bold = true) {
  const tokens = /`+|\*\*([^*\r\n]+)\*\*|@[A-Za-z][A-Za-z0-9_-]*/g;
  const { closing } = pairedTicks(text);
  const parts = [];
  let offset = 0;
  let match;
  while ((match = tokens.exec(text))) {
    parts.push(escapeHTML(text.slice(offset, match.index)));
    const token = match[0];
    const close = closing.get(match.index);
    const member = token.startsWith('@') && members.get(token.slice(1).toLowerCase());
    if (close !== undefined) {
      const code = text.slice(match.index + token.length, close).replace(/^ (.*) $/, '$1');
      parts.push('<code>' + escapeHTML(code) + '</code>');
      tokens.lastIndex = close + token.length;
    } else if (match[1] && bold) {
      parts.push('<strong>' + inline(match[1], members, false) + '</strong>');
    } else if (member && !(match.index && mentionPrefix.test(text[match.index - 1]))) {
      parts.push('<span class="mention">' + escapeHTML('@' + member) + '</span>');
    } else {
      parts.push(escapeHTML(token));
    }
    offset = tokens.lastIndex;
  }
  parts.push(escapeHTML(text.slice(offset)));
  return parts.join('');
}

export function renderMarkdown(source, members = []) {
  const names = new Map(members.map(({ id }) => [id.toLowerCase(), id]));
  names.set('all', 'all');
  const lines = String(source).split(/\r?\n/);
  const html = [];
  const fencePattern = /^ {0,3}(`{3,}|~{3,})/;
  const headingPattern = /^ {0,3}(#{1,6})\s+(.*)$/;
  const bulletPattern = /^\s*[-*+]\s+(.*)$/;
  const numberPattern = /^\s*\d+\.\s+(.*)$/;
  const quotePattern = /^\s*>\s?(.*)$/;
  const format = text => inline(text, names);

  function tableAt(index) {
    if (!lines[index]?.includes('|') || !lines[index + 1]?.includes('|')) return null;
    const heading = splitTableRow(lines[index]);
    const separator = splitTableRow(lines[index + 1]);
    return heading.length === separator.length && isTableSeparator(separator) ? heading : null;
  }

  function beginsBlock(index) {
    const line = lines[index];
    return !line.trim() || fencePattern.test(line) || headingPattern.test(line) ||
      bulletPattern.test(line) || numberPattern.test(line) || quotePattern.test(line) || tableAt(index);
  }

  for (let index = 0; index < lines.length;) {
    const line = lines[index++];
    if (!line.trim()) continue;

    const fence = line.match(fencePattern);
    if (fence) {
      const end = new RegExp('^ {0,3}' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      const code = [];
      while (index < lines.length && !end.test(lines[index])) code.push(lines[index++]);
      if (index < lines.length) index++;
      html.push('<pre><code>' + escapeHTML(code.join('\n')) + '</code></pre>');
      continue;
    }

    const table = tableAt(index - 1);
    if (table) {
      index++;
      const rows = [];
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
        const cells = splitTableRow(lines[index]);
        if (cells.length !== table.length) break;
        rows.push('<tr>' + cells.map(cell => '<td>' + format(cell) + '</td>').join('') + '</tr>');
        index++;
      }
      const header = table.map(cell => '<th scope="col">' + format(cell) + '</th>').join('');
      html.push('<div class="table-wrap"><table><thead><tr>' + header +
        '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>');
      continue;
    }

    const heading = line.match(headingPattern);
    if (heading) {
      const level = Math.min(heading[1].length + 2, 6);
      html.push('<h' + level + '>' + format(heading[2]) + '</h' + level + '>');
      continue;
    }

    const listRule = bulletPattern.test(line) ? bulletPattern : numberPattern;
    const item = line.match(listRule);
    if (item) {
      const tag = listRule === bulletPattern ? 'ul' : 'ol';
      const items = [item[1]];
      while (index < lines.length) {
        const next = lines[index].match(listRule);
        if (!next) break;
        items.push(next[1]);
        index++;
      }
      html.push('<' + tag + '>' + items.map(text => '<li>' + format(text) + '</li>').join('') + '</' + tag + '>');
      continue;
    }

    const quote = line.match(quotePattern);
    if (quote) {
      const quotes = [quote[1]];
      while (index < lines.length) {
        const next = lines[index].match(quotePattern);
        if (!next) break;
        quotes.push(next[1]);
        index++;
      }
      html.push('<blockquote>' + quotes.map(format).join('<br>') + '</blockquote>');
      continue;
    }

    const paragraph = [line];
    while (index < lines.length && !beginsBlock(index)) paragraph.push(lines[index++]);
    html.push('<p>' + paragraph.map(format).join('<br>') + '</p>');
  }
  return html.join('\n');
}

function regexLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function filenameFilter(keywords) {
  const terms = [...new Set(keywords.map(word => word.trim()).filter(Boolean))];
  terms.sort((left, right) => right.length - left.length);
  const pattern = new RegExp([...terms.map(regexLiteral), '\\p{Nd}+'].join('|'), 'giu');
  return relativePath => {
    const lastSlash = relativePath.lastIndexOf('/') + 1;
    const name = relativePath.slice(lastSlash);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    return relativePath.slice(0, lastSlash) + stem.replace(pattern, value =>
      /^\p{Nd}+$/u.test(value) ? '〔数字〕' : '〔姓名〕',
    ) + extension;
  };
}

function redactContent(text, paths, mask) {
  // Mask known paths as a unit so spaces in a filename are preserved.
  const known = [...new Set(paths.flatMap(path => [path, path.split('/').at(-1)]))]
    .sort((left, right) => right.length - left.length);
  const associated = known.length ? text.replace(new RegExp(known.map(regexLiteral).join('|'), 'giu'), mask) : text;
  const filename = /^(.+\.[a-z][a-z0-9]{0,11})(\.*)$/iu;
  const bareTokens = /[^\s<>"“”`，。！？、：；|(),;:!\[\]{}]+/gu;
  const tokens = /`[^`\r\n]+`|"[^"\r\n]+"|“[^”\r\n]+”|[^\s<>"“”`，。！？、：；|(),;:!\[\]{}]+/gu;
  function maskToken(token) {
    const file = token.match(filename);
    return file ? mask(file[1]) + file[2] : token;
  }
  return associated.replace(tokens, token => {
    if (!/^[`"“]/.test(token)) return maskToken(token);
    const inner = token.slice(1, -1);
    const masked = filename.test(inner) ? maskToken(inner) : inner.replace(bareTokens, maskToken);
    return token[0] + masked + token.at(-1);
  });
}

export function formatSummary(messages, { redact = false, keywords = [], channels = [], members = [] } = {}) {
  const labels = new Map(channels.map(({ id, name }) => [id, name]));
  const names = new Map(members.map(({ id, name }) => [id, name]));
  const mask = filenameFilter(keywords);
  const content = messages.map(message => {
    const title = [
      message.created_at,
      '#' + (labels.get(message.channel) ?? message.channel),
      names.get(message.sender) ?? message.sender,
      message.task_id,
    ].filter(Boolean).join(' · ');
    const text = redact ? redactContent(message.content, message.files, mask) : message.content;
    const paths = message.files.map(path => '- ' + (redact ? mask(path) : path));
    return [title, text, ...(paths.length ? ['关联文件', ...paths] : [])].join('\n');
  }).join('\n\n');
  const body = content || '当前范围没有消息。';
  const fence = backticks(body, 3);
  return fence + 'text\n' + body + '\n' + fence;
}

// 执行快照来自同一次服务运行（boot 相同）且修订号更小时，属于晚到的旧状态，应忽略。
export function isStaleDispatch(current, next) {
  return Boolean(current && next && current.boot !== undefined && next.boot === current.boot &&
    Number.isInteger(current.revision) && Number.isInteger(next.revision) && next.revision < current.revision);
}
