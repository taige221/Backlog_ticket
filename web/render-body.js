// Only feed recognized Backlog lists to the list parser. Other lines use a
// literal inline parser so Markdown definitions, emphasis and fences stay visible.
function renderBacklog(source, wiki, env) {
  const lines = source.split(/\r?\n/), output = [];
  const inline = text => wiki.renderInline(text, env);
  const item = /^(\++|-+)\s+(.+)$/;
  const paragraph = [];
  const flush = () => {
    if (paragraph.length) output.push('<p>' + inline(paragraph.splice(0).join('\n')) + '</p>');
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = /^(\*{1,6})\s*(\S.*)$/.exec(line);
    if (!line.trim()) { flush(); continue; }
    if (/^\{code(?::[^}]*)?\}\s*$/.test(line)) {
      flush();
      const code = [];
      while (++i < lines.length && !/^\{\/code\}\s*$/.test(lines[i])) code.push(lines[i]);
      output.push('<pre><code>' + wiki.utils.escapeHtml(code.join('\n')) + '</code></pre>');
    } else if (heading) {
      flush();
      const tag = 'h' + heading[1].length;
      output.push('<' + tag + '>' + inline(heading[2]) + '</' + tag + '>');
    } else if (item.test(line)) {
      flush();
      const list = [];
      while (i < lines.length && item.test(lines[i])) {
        const [, marker, content] = item.exec(lines[i++]);
        list.push('   '.repeat(marker.length - 1) + (marker[0] === '+' ? '1. ' : '- ') + content);
      }
      i--;
      output.push(wiki.render(list.join('\n'), env));
    } else if (/^\|.*\|h\s*$/.test(line)) {
      flush();
      const row = (text, cell) => '<tr>' + text.slice(1, -1).split('|')
        .map(value => '<' + cell + '>' + inline(value.trim()) + '</' + cell + '>').join('') + '</tr>';
      output.push('<table><thead>' + row(line.trimEnd().slice(0, -1), 'th') + '</thead><tbody>');
      while (/^\|.*\|\s*$/.test(lines[i + 1])) output.push(row(lines[++i].trimEnd(), 'td'));
      output.push('</tbody></table>');
    } else paragraph.push(line);
  }
  flush();
  return output.join('\n');
}

function configureRenderer(md) {
  const escape = md.utils.escapeHtml;
  md.validateLink = href => /^https?:\/\//i.test(href);
  md.renderer.rules.link_open = (tokens, i, options, env, self) => {
    tokens[i].attrSet('target', '_blank');
    tokens[i].attrSet('rel', 'noopener noreferrer');
    return self.renderToken(tokens, i, options);
  };
  // Remote images remain labelled links; only the authenticated local API supplies image bytes.
  md.renderer.rules.image = (tokens, i) => {
    const token = tokens[i], href = token.attrGet('src');
    return `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${escape(token.content || href)}</a>`;
  };
  md.inline.ruler.before('image', 'ticket_attachment', (state, silent) => {
    const first = state.src[state.pos];
    if (first !== '!' && first !== '#') return false;
    const match = /^(?:!\[([^\]\n]*)\]\[([^\]\n]+)\]|#image\(([^)\n]+)\))/.exec(state.src.slice(state.pos));
    if (!match) return false;
    const name = match[2] ?? match[3], index = state.env.files.get(name);
    if (index === undefined) return false;
    if (!silent) {
      const token = state.push('ticket_attachment', '', 0);
      token.content = name;
      token.meta = { index, alt: match[1] };
    }
    state.pos += match[0].length;
    return true;
  });
  md.renderer.rules.ticket_attachment = (tokens, i) => {
    const { content: name, meta: { index, alt } } = tokens[i];
    const caption = alt && alt !== 'image' && alt !== name ? `<span class="ticket-caption">${escape(alt)}</span>` : '';
    return `<span class="ticket-image" data-file-index="${index}">${caption}<span>${escape(name)}</span></span>`;
  };
  md.core.ruler.after('inline', 'ticket_checklist', state => {
    for (let i = 2; i < state.tokens.length; i++) {
      if (state.tokens[i - 2].type !== 'list_item_open' || state.tokens[i].type !== 'inline') continue;
      const children = state.tokens[i].children, first = children?.[0];
      const match = first?.type === 'text' && /^\[([ xX])\]\s+/.exec(first.content);
      if (!match) continue;
      first.content = first.content.slice(match[0].length);
      const check = new state.Token('ticket_check', '', 0);
      check.meta = { checked: match[1] !== ' ' };
      children.unshift(check);
    }
  });
  md.renderer.rules.ticket_check = (tokens, i) => `<input type="checkbox" disabled${tokens[i].meta.checked ? ' checked' : ''}> `;
  return md;
}

export function createBodyRenderer(MarkdownIt) {
  const options = { html: false, linkify: true, breaks: true };
  const md = configureRenderer(new MarkdownIt(options));
  const wiki = configureRenderer(new MarkdownIt('zero', options).enable(['list', 'linkify', 'newline']));
  return (description, format, attachments = [], ambiguous = []) => {
    const files = new Map(attachments.map(({ name }, index) => [name, index]));
    for (const { name } of ambiguous) files.delete(name);
    if (format === 'backlog') return renderBacklog(description, wiki, { files });
    if (format === 'plain') return '<pre>' + md.utils.escapeHtml(description) + '</pre>';
    return md.render(description, { files });
  };
}
