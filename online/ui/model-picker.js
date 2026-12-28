import { effortLabels } from '../../src/core/reasoning.js';
import { languageModel, providerGroups } from './model-groups.js';

export function modelPicker({ capabilities, store, on, updateScope }) {
  const el = id => document.getElementById(id);
  const trigger = el('find-model'), effort = el('model-effort'), hint = el('model-hint');
  const dialog = el('model-search'), query = el('model-query'), matches = el('model-matches');
  const models = (capabilities.models || []).filter(languageModel);
  const groups = providerGroups(models);
  const byId = new Map(models.map(m => [m.id, m]));
  const saved = store.pref('model', '');
  // Never silently substitute another provider if an existing preference disappears.
  const defaultId = capabilities.requireModel ? '' : capabilities.models?.[0]?.id;
  let selected = byId.get(saved || defaultId);
  let source = false;
  const available = item => item && (!source || item.tools !== false);

  function recent() {
    try {
      const ids = JSON.parse(store.pref('recentModels', '[]'));
      return Array.isArray(ids) ? [...new Set(ids)].filter(id => byId.has(id)).slice(0, 5) : [];
    } catch { return []; }
  }
  function used(id) {
    if (!byId.has(id)) return;
    const ids = [id, ...recent().filter(previous => previous !== id)].slice(0, 5);
    store.setPref('recentModels', JSON.stringify(ids));
  }
  function levels() {
    trigger.title = selected?.id || '选择模型';
    el('model-label').textContent = selected?.name || '请选择模型';
    const choices = ['auto', ...(selected?.efforts || [])];
    effort.replaceChildren(...choices.map(level => new Option(effortLabels[level], level)));
    const last = store.pref('effort.' + selected?.id, 'auto');
    effort.value = choices.includes(last) ? last : 'auto';
    effort.disabled = choices.length === 1;
    effort.parentElement.title = effort.disabled ? '此模型仅支持默认思考强度' : '思考强度越高，通常耗时越长、用量越多';
  }
  function scope(investigating) {
    source = investigating;
    const issue = !models.some(available) ? (source ? '暂无支持源码调查的语言模型。' : '暂无可用的语言模型。') :
      !selected ? (saved ? '原模型已不可用，请重新选择。' : '请先选择模型。') :
      !available(selected) ? '该模型不支持源码调查，请换用支持工具调用的模型。' : '';
    hint.textContent = issue || (capabilities.catalogUnavailable ? '模型列表暂不可用，当前仅支持预设模型。' : '');
    hint.hidden = !hint.textContent;
    el('generate').disabled = !!issue;
  }
  on(effort, 'change', () => store.setPref('effort.' + selected.id, effort.value));

  function row(item) {
    const button = document.createElement('button');
    button.type = 'button';
    button.value = item.id;
    button.setAttribute('aria-current', String(selected === item));
    const detail = document.createElement('small');
    detail.textContent = item.id + (item.tools === false ? ' · 不支持源码调查' : '');
    button.append(item.name, detail);
    return button;
  }
  function search() {
    const term = query.value.trim().toLowerCase();
    const rows = [];
    const last = recent().map(id => byId.get(id)).filter(available);
    if (!term && last.length) {
      const heading = document.createElement('h2');
      heading.textContent = '最近使用';
      rows.push(heading, ...last.map(row));
    }
    for (const [label, items] of groups) {
      const found = items.filter(item => available(item) &&
        (!term || (label + ' ' + item.name + ' ' + item.id).toLowerCase().includes(term)));
      if (!found.length) continue;
      const group = document.createElement('details'), title = document.createElement('summary');
      const count = document.createElement('span');
      count.textContent = (found.includes(selected) ? '当前 · ' : '') + found.length;
      title.append(label, count);
      group.append(title);
      group.open = !!term;
      // Keep the initial list compact, even with hundreds of models.
      const populate = () => group.append(...found.map(row));
      if (group.open) populate();
      else group.addEventListener('toggle', populate, { once: true });
      rows.push(group);
    }
    matches.replaceChildren(...(rows.length ? rows : ['没有匹配的模型']));
    matches.scrollTop = 0;
  }
  on(trigger, 'click', () => {
    query.value = '';
    search();
    dialog.showModal();
    query.focus();
  });
  on('close-model-search', 'click', () => dialog.close());
  on(query, 'input', search);
  on(query, 'keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      matches.querySelector(':scope > button, details[open] button')?.click();
    }
  });
  on(matches, 'click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    selected = byId.get(button.value);
    dialog.close();
    levels();
    store.setPref('model', selected.id);
    updateScope();
  });
  levels();
  return { scope, used, get value() { return selected?.id || ''; } };
}
