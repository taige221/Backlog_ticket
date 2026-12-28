import { workbenchError } from './errors.js';
import { conversationLimits as limits, findingPrefix } from '../ai-limits.js';

export const businessTurns = thread => thread.messages.filter(m => m.role === 'user' && m.context !== 'followup');
export const notes = thread => businessTurns(thread).flatMap(m => m.notes || []);

// Old replies might contain paraphrased findings. Ask for an explicit
// clarification instead of silently losing what "the latter" referred to.
export function legacyTurns(thread) {
  const first = thread.messages.findIndex(m => m.kind === 'investigation');
  if (first < 0) return [];
  const turns = thread.messages.slice(Math.max(first + 1, thread.reviewedThrough || 0));
  return turns.filter((m, i) => m.role === 'assistant' && m.kind !== 'investigation' && !m.context ||
    m.role === 'user' && turns[i - 1]?.role === 'assistant' && !turns[i - 1].context && turns[i - 1].kind !== 'investigation');
}

// Only preview filters out source-derived answers and private exchanges.
function ticketMessages(thread) {
  const messages = [], quotes = new Set();
  const statement = text => text.trim().replace(/[。.]+$/u, '');
  for (const row of thread.messages) {
    if (row.kind === 'investigation') {
      for (const line of row.text.split('\n')) {
        quotes.add(statement(line));
        for (const part of line.split(/[。；，;,]/u)) quotes.add(statement(part));
      }
    } else if (row.context === 'followup' || row.context === 'grounded') {
      continue;
    } else if (!quotes.size || row.role === 'user') {
      messages.push(row);
    } else if (row.context === 'business') {
      // Even an independent reply can repeat a finding verbatim. Omit
      // standalone quotes, keeping adjacent questions and user choices.
      const text = row.text.split('\n').filter(line => !line.trim() || !quotes.has(statement(line))).join('\n').trim();
      if (text) messages.push({ ...row, text });
    }
  }
  return messages;
}

export function report(thread) {
  const text = ticketMessages(thread).map(m =>
    (m.role === 'user' ? '用户' : '助手') + '：' + m.text +
      (m.images?.length ? '（附 ' + m.images.length + ' 张截图）' : '')).join('\n');
  const request = '依据以下对话整理业务问题，以用户最后的补充和纠正为准。助手的推测、追问和操作指令不属于事实。不要复述对话。\n' + text;
  if (request.length > limits.draft) tooLong('对话过长，请将总结复制到新对话后继续。');
  return request;
}

// Investigate the question itself. A preceding exchange can explain a
// reference like "the second one", but the reply being checked is not evidence.
export function investigationMessages(thread) {
  const end = thread.messages.findLastIndex(m => m.role === 'user');
  return conversationMessages({ messages: thread.messages.slice(0, end + 1) });
}

function tooLong(message) {
  throw workbenchError('CONTEXT_TOO_LONG', message);
}

export function conversationMessages(thread, sourceEnabled = true) {
  const rows = [], runs = new Set();
  let afterInvestigation = false;
  for (const row of thread.messages) {
    if (row.kind === 'investigation') {
      afterInvestigation = true;
      if (!sourceEnabled || row.warning || !row.runId) continue;
      runs.add(row.runId);
      rows.push({ role: 'assistant', finding: row.text });
    } else if (row.context === 'followup' || row.context === 'grounded') {
      if (runs.has(row.followupFor)) rows.push(row);
    } else if (row.role === 'user' || !afterInvestigation || row.context) {
      rows.push(row);
    }
  }
  if (rows.length > limits.count) tooLong('对话过长，请新建对话后继续。');
  let length = 0;
  return rows.map(({ role, text, notes: images, finding }) => {
    if (finding !== undefined) {
      if (finding.length > limits.finding) tooLong('调查结论超过 40000 字，请缩小调查范围。');
      length += findingPrefix.length + finding.length;
    } else {
      if (text.length > limits.message) tooLong('每条消息最多 12000 字。');
      length += text.length;
    }
    if (length > limits.total) tooLong('本次上下文超过 60000 字，请缩短提问或将总结复制到新对话。');
    return finding !== undefined ? { role, finding } : { role, text, images };
  });
}
