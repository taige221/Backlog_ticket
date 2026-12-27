// Rebuild the Worker's comparison digests from the exact submission preview,
// including older saved receipts. Never send the edited draft or image bytes.
async function recoveryChecks({ summary, description, attachments }) {
  const files = attachments.map(({ name, size }) => JSON.stringify([name, size])).sort();
  return Promise.all([summary, description, JSON.stringify(files)].map(async value => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return btoa(String.fromCharCode(...new Uint8Array(bytes)))
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }));
}

export async function recoverReceipt({ rootId, record, store, signal, matches, refresh, api }) {
  const { token, content, at } = record;
  const recovery = { at: at ?? 0, checks: content ? await recoveryChecks(content) : null };
  const attempt = { rootId, token };
  // Check after hashing and again after the server issues a restoration
  // grant. A sleeping tab may miss the release broadcast during either wait.
  async function query(restore) {
    const latest = await store.receipt(rootId);
    signal.throwIfAborted();
    if (!matches(latest, attempt)) {
      await refresh();
      throw new Error('提交记录已变化，请重新核对。');
    }
    return api.status({ rootId, token, abandon: true, recovery, restore });
  }
  let response = await query(true);
  if (response.state === 'verify' && response.grant) response = await query(response.grant);
  signal.throwIfAborted();
  return { attempt, response };
}

const labels = { creator: '创建人', time: '创建时间', summary: '标题', description: '正文', attachments: '附件' };

export function comparisonNote(matches) {
  const fields = Object.keys(labels);
  const differences = fields.filter(name => matches[name] === false).map(name => labels[name]);
  const missing = fields.filter(name => matches[name] == null).map(name => labels[name]);
  const notes = [];
  if (differences.length) notes.push('请检查以下差异：' + differences.join('、'));
  if (missing.length) notes.push('缺少原始记录，无法比对：' + missing.join('、'));
  return { text: notes.join('。') || '创建人、时间、标题、正文和附件均匹配。', warning: !!notes.length };
}
