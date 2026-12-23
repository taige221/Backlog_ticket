const tool = (name, description, properties, required) => ({
  type: 'function', name, description, strict: false,
  parameters: { type: 'object', properties, required, additionalProperties: false },
});

export const sourceTools = sourceReadLimit => [
  tool('list_files', '列出代码相对路径，可用文件名或路径子串筛选，不区分大小写。读取时使用返回的原始路径。', { query: { type: 'string' } }, []),
  tool('search_code', '按字面文本搜索代码，返回路径与行号。', { query: { type: 'string' } }, ['query']),
  tool('read_file', `读取源码片段，一次最多${sourceReadLimit}行／24000字符，超大范围自动分段。返回实际行号、总行数和nextStart；继续阅读时用nextStart，不要猜测或重复读取同一段。先读适用的AGENTS.md等约定。`, { path: { type: 'string', description: 'list_files 返回的代码相对路径' }, start: { type: 'integer', minimum: 1, description: '起始行，从1开始；续读使用上次返回的nextStart' }, end: { type: 'integer', minimum: 1, description: '结束行，包含此行；不填则读取一整段' } }, ['path']),
];

// The request is serializable. The caller supplies authentication, I/O and retry policy.
export function createModelRequest({ name, protocol }, { instructions, request }, { reasoning, images = [], tools } = {}) {
  if (protocol === 'responses') {
    const input = [{ role: 'user', content: [
      { type: 'input_text', text: request },
      ...images.map(image => ({ type: 'input_image', image_url: image.url })),
    ] }];
    return { endpoint: 'responses', body: {
      model: name, ...reasoning, instructions, input, store: false, stream: false, ...(tools && { tools }),
    } };
  }
  if (protocol !== 'chat-completions') throw new Error('model.protocol 应为 responses 或 chat-completions');
  const messages = [{ role: 'system', content: instructions }, { role: 'user', content: [
    { type: 'text', text: request },
    ...images.map(image => ({ type: 'image_url', image_url: { url: image.url } })),
  ] }];
  return { endpoint: 'chat/completions', body: {
    model: name, ...reasoning, messages, stream: false,
    ...(tools && { tools: tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })) }),
  } };
}

export function appendModelResponse({ endpoint, body }, data) {
  if (endpoint === 'responses') {
    if (data.status && data.status !== 'completed') throw new Error(`模型响应未完成：${data.status}`);
    const output = data.output ?? [];
    const calls = output.filter(item => item.type === 'function_call').map(item => ({ id: item.call_id, name: item.name, arguments: item.arguments }));
    const text = output.filter(item => item.type === 'message').flatMap(item => item.content ?? []).filter(item => item.type === 'output_text').map(item => item.text).join('\n');
    body.input.push(...output);
    return { calls, text };
  }
  const choice = data.choices?.[0];
  if (!choice || !['stop', 'tool_calls'].includes(choice.finish_reason)) throw new Error('模型响应不完整或被拒绝');
  const message = choice.message;
  const calls = (message.tool_calls ?? []).map(item => ({ id: item.id, ...item.function }));
  body.messages.push(message);
  return { calls, text: message.content };
}

export function appendToolResult({ endpoint, body }, id, result) {
  if (endpoint === 'responses') body.input.push({ type: 'function_call_output', call_id: id, output: JSON.stringify(result) });
  else body.messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(result) });
}
