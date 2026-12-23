import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { modelConfig, httpUrl, projectKey, ticketLanguage, selectedProjectRepo, selectedProjectWritingRules } from './config.js';
import { modelHeaders, reasoningParameters } from './models.js';
import { openSource, sourceReadLimit } from './source.js';
import { getProjectMetadata, selectedProjectType, listCategories, resolveCategory, selectedProjectCategory, categorySummary } from './backlog.js';
import { selectIssueType, matchesTemplateStructure, cleanSummary, bodyHeadings, localizeGenericHeadings, templateFillingHints, withoutTemplateFillingHints } from './templates.js';
import { imageMime, attachmentNames, draftAttachmentNames, attachmentImages, inlineImageDescription, imageReference, linkSourceIssueImages, maxScreenshotCount, maxScreenshotBytes, screenshotReviewSizeError, resolveLegacyImages } from './attachments.js';
import { withDefaultSchedule, validateDraft, withoutLegacyNotes, parseModelDraft, assertDraftWording } from './core/draft.js';
import { linkReferenceImages } from './core/image-tags.js';
import { referenceFields, sourceIssues } from './core/references.js';
import { sourceMaterial } from './core/editor-draft.js';
import { buildDraftPrompt } from './core/prompt.js';
import { sourceTools, createModelRequest, appendModelResponse, appendToolResult } from './core/model.js';

export { defaultSchedule, withDefaultSchedule, validateDraft, parseModelDraft, assertDraftWording, formatDraft } from './core/draft.js';

const tools = sourceTools(sourceReadLimit);

export async function imageData(filename) {
  const file = await realpath(filename);
  const size = (await stat(file)).size;
  if (size > maxScreenshotBytes || size === 0) throw new Error('截图必须非空且不超过10 MiB');
  const bytes = await readFile(file);
  const mime = imageMime(bytes);
  if (!mime || mime === 'image/gif') throw new Error('截图仅支持 PNG、JPEG、WebP（按内容校验）');
  return { file, size: bytes.length, url: `data:${mime};base64,${bytes.toString('base64')}` };
}

export async function generateDraft(config, options, { fetchImpl = fetch, env = process.env, log = () => {}, warn = log, onEvent = async () => {}, signal } = {}) {
  signal?.throwIfAborted();
  options = { ...options, ...withDefaultSchedule({ startDate: options.startDate ?? options.previousDraft?.startDate, dueDate: options.dueDate ?? options.previousDraft?.dueDate }), notifiedUsers: options.notifiedUsers ?? options.previousDraft?.notifiedUsers ?? [] };
  const language = ticketLanguage(options.language ?? options.previousDraft?.language ?? config.language ?? 'zh-CN');
  const model = modelConfig(config, env);
  const reasoning = reasoningParameters(model);
  if (!options.request?.trim()) throw new Error('问题描述不能为空');
  const previous = options.previousDraft && await resolveLegacyImages(validateDraft(options.previousDraft));
  const savedReferences = previous?.references ?? options.references;
  const references = !previous || options.reuseReferences === true ? savedReferences : undefined;
  validateDraft({ version: 1, summary: 'validation', description: 'validation', unknowns: [], attachments: [], issueType: options.issueType, assignee: options.assignee, startDate: options.startDate, dueDate: options.dueDate, notifiedUsers: options.notifiedUsers });
  const reviewScreenshots = previous && options.reviewScreenshots === true;
  if ((options.images?.length ?? 0) > maxScreenshotCount) throw new Error(`最多支持${maxScreenshotCount}张截图`);
  const images = await Promise.all((options.images ?? []).map(imageData));
  if (reviewScreenshots && images.reduce((sum, image) => sum + image.size, 0) > maxScreenshotBytes) throw new Error(screenshotReviewSizeError);
  const attachments = await Promise.all((options.attachments ?? []).map(file => realpath(file)));
  const imageByFile = new Map(images.map(image => [image.file, image]));
  const allAttachments = [...new Set(previous ? [...attachments, ...imageByFile.keys()] : [...imageByFile.keys(), ...attachments])];
  const previousNames = previous && draftAttachmentNames(previous);
  const preferred = previous && new Map(previous.attachments.map((file, i) => [file, previousNames[i]]));
  const names = attachmentNames(allAttachments, allAttachments.map(file => preferred?.get(file)), savedReferences);
  const nameByFile = new Map(allAttachments.map((file, i) => [file, names[i]]));
  const inlineImages = await attachmentImages(allAttachments);
  const inlineNames = inlineImages.map(file => nameByFile.get(file));
  const project = previous?.target?.project || options.project || config.backlog?.project;
  const target = previous?.target || (project ? { origin: httpUrl(config.backlog?.origin, 'Backlog 地址', { originOnly: true }), project: projectKey(project) } : undefined);
  const repo = options.repo ?? selectedProjectRepo(config, target);
  const source = repo ? await openSource(repo, { signal }) : null;
  const category = options.previousDraft ? options.previousDraft.category : (options.category ?? selectedProjectCategory(config.backlog, project));
  if (category) {
    if (!target) throw new Error('选择分类前请先配置 Backlog 目标项目');
    resolveCategory(await listCategories({ ...config, backlog: { ...config.backlog, ...target } }, { fetchImpl, env, signal }), category);
  }
  let metadata, template, currentTemplateDescription = '';
  let fillingHints = [];
  let issueType = options.issueType || selectedProjectType(config.backlog, project);
  if (options.metadata ?? Boolean(target)) {
    log(options.noTemplate ? '正在读取 Backlog 项目信息…' : '正在读取 Backlog 项目和类型模板…');
    metadata = await getProjectMetadata({ ...config, backlog: { ...config.backlog, ...target } }, { fetchImpl, env, signal, includeUsers: Boolean(options.metadata || options.assignee || options.notifiedUsers.length) });
    const selected = selectIssueType(metadata.types, issueType);
    issueType = selected.name;
    const format = metadata.project.textFormattingRule;
    currentTemplateDescription = selected.templateDescription;
    if (!options.noTemplate && selected.templateDescription) fillingHints = templateFillingHints(selected.templateDescription, format);
    if (previous) log(`沿用原草稿的 ${issueType} 章节结构。`);
    else if (!options.noTemplate) {
      const summary = cleanSummary(selected.templateSummary);
      const cleaned = withoutTemplateFillingHints(selected.templateDescription, fillingHints, format);
      const description = cleaned.trim() ? cleaned : '';
      if (summary || description) {
        template = { issueType, summary, description, textFormattingRule: format };
        log(`使用 ${issueType} 类型的当前模板生成草稿。`);
      }
    }
  }
  if (metadata && options.assignee && !metadata.users.some(user => user.name === options.assignee)) throw new Error('指定负责人不在项目用户列表中');
  if (metadata && options.notifiedUsers.some(name => !metadata.users.some(user => user.name === name))) throw new Error('通知对象不在项目用户列表中');
  const textFormattingRule = previous?.textFormattingRule || metadata?.project.textFormattingRule;
  const previousContent = previous && withoutLegacyNotes(previous, textFormattingRule);
  if (previousContent) previousContent.description = withoutTemplateFillingHints(previousContent.description, fillingHints, textFormattingRule);
  // Older drafts did not record which headings came from the project template.
  const previousHeadings = previousContent ? bodyHeadings(previousContent.description, textFormattingRule).map(({ title }) => title) : [];
  const templateHeadings = previous?.templateHeadings ?? bodyHeadings(previous ? currentTemplateDescription : template?.description ?? '', textFormattingRule)
    .map(({ title }) => title).filter(title => !previous || previousHeadings.includes(title));
  const translating = previous && options.language != null && language !== previous.language;
  if (translating) previousContent.description = localizeGenericHeadings(previousContent.description, textFormattingRule, language, templateHeadings);
  const referenceOrder = reviewScreenshots ? inlineImages : [...new Set([...imageByFile.keys(), ...inlineImages])];
  const modelImages = referenceOrder.filter(file => imageByFile.has(file)).map(file => imageByFile.get(file));
  const imageReferences = referenceOrder.map(file => ({ name: nameByFile.get(file), sentToModel: imageByFile.has(file), ...(textFormattingRule && { reference: imageReference(nameByFile.get(file), textFormattingRule) }) }));
  const modelReferences = (references || options.sourceImages?.length || options.documentTexts?.length) ? {
    ...referenceFields(sourceIssues(references).map(({ comments, attachments, ...issue }) => ({
      ...issue, description: linkSourceIssueImages(issue.description, issue.url),
    }))),
    material: sourceMaterial(references?.material, sourceIssues(references), options.documentTexts) || undefined,
    ...(options.sourceImages?.length && { sourceImages: options.sourceImages.map(({ name, id, source }) => ({ name, id, url: source })) }),
  } : undefined;
  const [ticketRules, writingRules] = await Promise.all([
    readFile(new URL('./writing-rules/backlog-ticket.md', import.meta.url), 'utf8'),
    readFile(new URL('./writing-rules/technical-writing.md', import.meta.url), 'utf8'),
  ]);
  const prompt = buildDraftPrompt({
    report: options.request, previous: previousContent, language, issueType, category,
    projectWritingRules: selectedProjectWritingRules(config, target),
    translating, conversation: options.conversation, project: metadata?.project, template, textFormattingRule,
    images: imageReferences, users: options.metadata && metadata?.users.length ? metadata.users : undefined,
    snapshot: source?.snapshot, references: modelReferences, ticketRules, writingRules, reviewScreenshots,
  });
  const request = createModelRequest(model, prompt, { reasoning, images: [...modelImages, ...(options.sourceImages || [])], tools: source ? tools : undefined });
  let retrying = false;
  for (let round = 1; ; round++) {
    signal?.throwIfAborted();
    log(source ? `模型调查 ${round}` : '正在整理草稿…');
    await onEvent({ type: 'request', round });
    // Reasoning can take minutes; the same deadline covers headers and response body.
    const timeout = AbortSignal.timeout(300_000);
    const retryTimeout = async error => {
      signal?.throwIfAborted();
      if (!timeout.aborted && error?.name !== 'TimeoutError' && !['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error?.cause?.code || error?.code)) return false;
      if (retrying) throw new Error('连接超时，自动重试一次后仍未收到完整响应；单次等待上限为 5 分钟，已有草稿保留，请稍后重试或切换模型');
      retrying = true;
      log('连接超时，正在重试（1/1），保留已有调查上下文…');
      await onEvent({ type: 'retry', round });
      return true;
    };
    let response;
    try { response = await fetchImpl(`${model.baseUrl}/${request.endpoint}`, { method: 'POST', redirect: 'error', headers: { ...modelHeaders(model), 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(request.body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout }); }
    catch (error) {
      if (await retryTimeout(error)) continue;
      throw new Error('模型请求失败或连接中断，请检查网络与服务状态，已有草稿保留');
    }
    if (!response.ok) {
      if ([408, 504].includes(response.status) && await retryTimeout({ name: 'TimeoutError' })) continue;
      throw new Error(`模型请求失败（HTTP ${response.status}），请核对模型、协议、密钥及图片/工具支持情况`);
    }
    let data;
    try { data = await response.json(); }
    catch (error) {
      if (await retryTimeout(error)) continue;
      if (error?.name !== 'SyntaxError') throw new Error('模型响应读取中断，请检查网络与服务状态，已有草稿保留');
      const type = response.headers?.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (type === 'text/html') throw new Error('模型服务返回了网页内容，未收到模型结果；可能是网关错误页或 API 路径不正确');
      if (type === 'text/event-stream') throw new Error('模型服务返回了事件流，但本次请求为非流式模式，请检查服务的协议兼容性');
      throw new Error('模型服务返回的 JSON 格式无效或不完整，可能是响应被截断；请稍后重试，已有草稿保留');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('模型服务响应结构无效，应为 JSON 对象，已有草稿保留');
    await onEvent({ type: 'response', round, data });
    signal?.throwIfAborted();
    const serviceError = data.error || data.choices?.[0]?.error;
    if (serviceError) {
      if ([408, 504].includes(Number(serviceError.code)) && await retryTimeout({ name: 'TimeoutError' })) continue;
      const reasons = { 400: '请求参数不兼容', 401: '密钥无效或已失效', 402: '账户或密钥额度不足', 403: '访问被拒绝', 408: '上游请求超时', 429: '请求被限流', 500: '服务内部错误', 502: '上游模型连接失败', 503: '暂无可用模型服务', 504: '上游网关超时' };
      const reason = Object.hasOwn(reasons, serviceError.code) ? `（${serviceError.code}：${reasons[serviceError.code]}）` : '';
      throw new Error(`模型服务返回错误${reason}，未生成草稿；请稍后重试或切换模型，已有草稿保留`);
    }
    retrying = false;
    const { calls, text } = appendModelResponse(request, data);
    if (!calls.length) {
      if (typeof text !== 'string') throw new Error('模型未返回正文');
      const draft = withoutLegacyNotes(parseModelDraft(text, textFormattingRule, { preserveProse: !!previous }), textFormattingRule);
      draft.description = withoutTemplateFillingHints(draft.description, fillingHints, textFormattingRule);
      if (translating) draft.description = localizeGenericHeadings(draft.description, textFormattingRule, language, templateHeadings);
      draft.summary = categorySummary(draft.summary, category);
      const referenceBody = previousContent?.description ?? template?.description;
      if (referenceBody && !matchesTemplateStructure(draft.description, referenceBody, textFormattingRule)) {
        if (previous) throw new Error('模型未保留原稿的章节或顺序，未保存草稿，请重试');
        warn('草稿的章节或顺序与工单模板不一致，请在提交前检查。');
      }
      assertDraftWording(draft.description, textFormattingRule, { preserveNarration: draft.description === previousContent?.description, unknowns: draft.unknowns });
      const evidence = source?.evidence ?? [];
      if (source && !evidence.length && !previous) {
        log('本次模型未读取源码，生成过程未作源码核实。');
      }
      draft.description = linkReferenceImages(draft.description, savedReferences, inlineNames);
      if (textFormattingRule) draft.description = inlineImageDescription(draft.description, inlineNames, textFormattingRule, previousContent?.description);
      return validateDraft({ version: 1, createdAt: new Date().toISOString(), ...draft, language, templateHeadings,
        ...(textFormattingRule && { textFormattingRule }),
        ...(target && { target }), ...(issueType && { issueType }),
        ...(category && { category }),
        ...(options.assignee && { assignee: options.assignee }), ...(options.startDate && { startDate: options.startDate }), ...(options.dueDate && { dueDate: options.dueDate }),
        notifiedUsers: [...new Set(options.notifiedUsers)],
        attachments: allAttachments,
        ...(names.some((name, i) => name !== path.basename(allAttachments[i])) && { attachmentNames: names }),
        ...(savedReferences && { references: savedReferences }),
        source: evidence.length ? { ...source.snapshot, evidence } : previous?.source || (source ? { ...source.snapshot, evidence } : null),
      });
    }
    if (!source || calls.length > 8) throw new Error('模型请求了未允许的工具或单轮工具调用过多');
    for (const call of calls) {
      let result;
      try { result = await source.call(call.name, JSON.parse(call.arguments)); }
      catch (error) { signal?.throwIfAborted(); result = { error: error.code ? '工具无法读取请求的文件' : error.message }; }
      log(`只读工具：${call.name}`);
      if (result?.error) log(`源码工具未完成：${result.error}`);
      appendToolResult(request, call.id, result);
    }
  }
}

export async function readDraft(filename) {
  const draft = validateDraft(JSON.parse(await readFile(filename, 'utf8')));
  draft.attachments = draft.attachments.map(file => path.resolve(path.dirname(path.resolve(filename)), file));
  return draft;
}
