import { PROTOCOLS, upstreamURL } from './router.mjs';
import { HttpError, httpError } from './admin-store.mjs';
import { secretRedactor } from './secrets.mjs';
import { redactFernet } from './response-privacy.mjs';
import { fetchWithFallback, getUpstreamFallbacks } from './request-compression.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const cleanString = (value, max = 500) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : undefined;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
const first = (sources, fields, normalize) => {
  for (const source of sources) for (const field of fields) {
    const value = normalize(source?.[field]);
    if (value !== undefined) return value;
  }
};

function stringList(value) {
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const values = value.map(item => cleanString(item, 100));
  return values.every(item => item !== undefined) ? [...new Set(values)] : undefined;
}

function reasoningMapping(value) {
  if (Array.isArray(value)) return stringList(value);
  if (!isObject(value) || Object.keys(value).length > 64) return undefined;
  const entries = Object.entries(value);
  if (entries.some(([key, mapped]) => !cleanString(key, 100) || unsafeKeys.has(key) || !(mapped === null || typeof mapped === 'boolean' || (typeof mapped === 'number' && Number.isFinite(mapped)) || cleanString(mapped, 100)))) return undefined;
  return Object.fromEntries(entries);
}

const endpointAliases = new Map(Object.entries({
  chat: 'chat', 'chat/completions': 'chat', chat_completions: 'chat', responses: 'responses', messages: 'messages',
  embeddings: 'embeddings', images: 'images', 'images/generations': 'images', google: 'google',
}));

function protocolList(value) {
  const values = Array.isArray(value) ? value : isObject(value) ? Object.keys(value).filter(key => value[key] === true) : undefined;
  if (!values || values.length > 64) return undefined;
  const protocols = values.flatMap(item => {
    if (typeof item !== 'string') return [];
    const normalized = item.trim().toLowerCase().replace(/^\/?(?:v1\/)?/, '').replace(/\/$/, '');
    if (/(?:^|:)(?:streamgeneratecontent|generatecontent)$/.test(normalized)) return ['google'];
    return endpointAliases.has(normalized) ? [endpointAliases.get(normalized)] : [];
  });
  return [...new Set(protocols)]; // [] is a declaration, not permission to inherit.
}

function declaredProtocols(sources) {
  const listed = first(sources, ['protocols', 'supportedProtocols', 'supported_endpoints', 'supportedEndpoints', 'supported_protocols', 'endpoints'], protocolList);
  const methods = first(sources, ['supportedGenerationMethods', 'supported_generation_methods'], stringList);
  if (methods === undefined) return listed;
  // Native embedContent is not evidence of the OpenAI /embeddings wire format.
  return [...new Set([...(listed ?? []), ...(methods.some(name => ['generateContent', 'streamGenerateContent'].includes(name)) ? ['google'] : [])])];
}

// Only explicit upstream metadata is imported. A model name or a successful
// models-list request cannot prove context limits, reasoning or API support.
export function parseDiscoveredModels(payload) {
  const items = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : payload?.models;
  if (!Array.isArray(items)) throw httpError(502, '上游返回的内容不是模型列表');
  const sharedProtocols = declaredProtocols([payload, payload?.metadata]);
  const models = [];
  const seen = new Set();
  let skipped = 0;
  for (const item of items) {
    const raw = typeof item === 'string' ? { id: item } : item;
    const resource = raw?.id === undefined && Array.isArray(payload?.models) && typeof raw?.name === 'string' && raw.name.startsWith('models/');
    const id = cleanString(resource ? raw.name.slice('models/'.length) : raw?.id, 200);
    if (!id || /\s/.test(id)) { skipped++; continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    const sources = [raw, raw.metadata, raw.capabilities, raw.limits, raw.top_provider, raw.model_info].filter(isObject);
    const model = { id };
    const fields = {
      name: first(sources, resource ? ['display_name', 'displayName'] : ['display_name', 'displayName', 'name'], cleanString),
      contextWindow: first(sources, ['contextWindow', 'context_window', 'context_length', 'max_context_length', 'context_window_tokens'], positiveInteger),
      maxInputTokens: first(sources, ['maxInputTokens', 'max_input_tokens', 'inputTokenLimit', 'input_token_limit'], positiveInteger),
      maxOutputTokens: first(sources, ['maxOutputTokens', 'max_output_tokens', 'max_completion_tokens', 'outputTokenLimit', 'output_token_limit', 'maxTokens', 'max_tokens'], positiveInteger),
      input: first([...sources, raw.architecture, raw.modalities], ['input', 'input_modalities', 'inputModalities'], stringList),
      reasoningEfforts: first([...sources, raw.reasoning], ['reasoningEfforts', 'reasoning_efforts', 'efforts'], reasoningMapping),
      availableReasoningEfforts: first([...sources, raw.reasoning], ['availableReasoningEfforts', 'available_reasoning_efforts', 'supported_reasoning_efforts'], stringList),
      protocols: declaredProtocols(sources) ?? sharedProtocols,
    };
    // An available-efforts list is a declaration of choices, not an implicit
    // mapping. Preserve that distinction when only the list was supplied.
    if (fields.availableReasoningEfforts === undefined && fields.reasoningEfforts !== undefined) {
      fields.availableReasoningEfforts = Array.isArray(fields.reasoningEfforts) ? [...fields.reasoningEfforts] : Object.keys(fields.reasoningEfforts);
    }
    for (const [key, value] of Object.entries(fields)) if (value !== undefined) model[key] = value;
    models.push(model);
  }
  return { models, protocols: PROTOCOLS.filter(protocol => models.some(model => model.protocols?.includes(protocol))), skipped };
}

function discoveryInput(body) {
  if (!isObject(body)) throw httpError(400, '发现模型需要 Base URL 和上游 API Key');
  let baseURL;
  try {
    if (typeof body.baseURL !== 'string' || body.baseURL.length > 2048 || /[\x00-\x20\x7f]/.test(body.baseURL.trim())) throw new Error();
    baseURL = new URL(body.baseURL.trim());
    if (!['http:', 'https:'].includes(baseURL.protocol) || baseURL.username || baseURL.password || baseURL.search || baseURL.hash) throw new Error();
  } catch { throw httpError(400, 'Base URL 必须是无用户名、密码、查询参数和片段的 HTTP(S) 地址'); }
  const key = typeof body.upstreamApiKey === 'string' ? body.upstreamApiKey.trim() : '';
  if (!key || key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) throw httpError(400, '请输入有效的上游 API Key');
  const protocols = body.protocols ?? ['chat'];
  if (!Array.isArray(protocols) || !protocols.length || protocols.length > PROTOCOLS.length || protocols.some(protocol => !PROTOCOLS.includes(protocol))) throw httpError(400, '至少选择一个有效的协议：' + PROTOCOLS.join('、'));
  return { baseURL: baseURL.href, key, protocols: [...new Set(protocols)] };
}

async function readMetadata(response, budget) {
  const reader = response.body?.getReader();
  if (!reader) throw httpError(502, '上游返回了空的模型列表响应');
  const chunks = [];
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) { finished = true; break; }
      budget.bytes += value.byteLength;
      if (budget.bytes > budget.maxBytes) throw httpError(502, '上游模型列表过大，请手动添加模型');
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw httpError(502, '上游模型列表不是合法 JSON'); }
}

export function catalogURL(baseURL, protocol) {
  if (protocol !== 'google') return upstreamURL(baseURL, '/v1/models');
  const url = new URL(baseURL);
  const prefix = url.pathname.replace(/\/+$/, '');
  url.pathname = prefix + (/\/v\d+(?:(?:alpha|beta)\d*)?$/.test(prefix) ? '/models' : '/v1beta/models');
  return url;
}

export function catalogHeaders(protocol, auth, key, route = {}) {
  const mode = auth ?? (protocol === 'google' ? 'x-goog-api-key' : protocol === 'messages' ? 'x-api-key' : 'bearer');
  const headers = { accept: 'application/json' };
  if (mode === 'bearer') headers.authorization = 'Bearer ' + key;
  else if (mode === 'x-api-key' || mode === 'x-goog-api-key') headers[mode] = key;
  else throw httpError(400, '未知的上游鉴权方式');
  if (protocol === 'messages') headers['anthropic-version'] = '2023-06-01';
  for (const name of ['project', 'organization']) if (route[name] != null) headers['openai-' + name] = route[name];
  return headers;
}

function nextPage(payload, current, initial) {
  if (payload?.nextPageToken != null && payload.nextPageToken !== '') {
    const token = cleanString(payload.nextPageToken, 4096);
    if (!token || token !== payload.nextPageToken) throw httpError(502, '上游模型列表分页游标无效');
    const url = new URL(initial);
    url.searchParams.set('pageToken', token);
    return url;
  }
  const next = payload?.next ?? payload?.next_page ?? payload?.links?.next;
  if (typeof next === 'string' && next) {
    let url;
    try { url = new URL(next, current); } catch { throw httpError(502, '上游模型列表分页地址无效'); }
    if (url.origin !== initial.origin || url.pathname !== initial.pathname || url.username || url.password || url.hash) throw httpError(502, '上游模型列表分页地址不安全');
    return url;
  }
  if (payload?.has_more === true) {
    const cursor = cleanString(payload.last_id, 200);
    if (!cursor) throw httpError(502, '上游模型列表缺少分页游标');
    const url = new URL(initial);
    url.searchParams.set('after_id', cursor);
    return url;
  }
  return null;
}

export async function discoverUpstreamModels(body, options = {}) {
  const { fetchImpl = fetch, routeAuth, routeContext = {}, privateKeys = [],
    timeoutMs = 15000, maxResponseBytes = 2 * 1024 * 1024, maxPages = 10, maxModels = 2000 } = options;
  const upstreamFallbacks = getUpstreamFallbacks(options);
  const { baseURL, key, protocols } = discoveryInput(body);
  const signal = AbortSignal.timeout(timeoutMs);
  const budget = { bytes: 0, maxBytes: maxResponseBytes };
  const candidates = [];
  for (const protocol of protocols) {
    const endpoint = catalogURL(baseURL, protocol), headers = catalogHeaders(protocol, routeAuth, key, routeContext);
    if (!candidates.some(item => item.endpoint.href === endpoint.href && JSON.stringify(item.headers) === JSON.stringify(headers))) candidates.push({ endpoint, headers });
  }
  let index = 0, { endpoint, headers } = candidates[0];
  const credentials = secretRedactor([key, ...privateKeys]);
  const redact = text => credentials.text(redactFernet(text));
  const models = new Map();
  const pages = new Set();
  let page = endpoint;
  let skipped = 0;
  try {
    while (page) {
      if (pages.has(page.href) || pages.size >= maxPages) throw httpError(502, '上游模型列表分页过多或重复，请手动添加模型');
      const response = await fetchWithFallback(fetchImpl, page, { method: 'GET', headers, redirect: 'manual', signal }, upstreamFallbacks);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (!pages.size) {
          const next = response.status === 404
            ? candidates.findIndex((candidate, i) => i > index && candidate.endpoint.href !== page.href)
            : [401, 403].includes(response.status) ? index + 1 : -1;
          if (next >= 0 && next < candidates.length) {
            index = next; ({ endpoint, headers } = candidates[index]); page = endpoint; continue;
          }
        }
        if (response.status >= 300 && response.status < 400) throw httpError(502, '上游模型列表发生重定向；请填写最终 Base URL 后重试');
        throw httpError(502, '获取上游模型失败（HTTP ' + response.status + '）');
      }
      pages.add(page.href);
      const payload = await readMetadata(response, budget);
      const parsed = parseDiscoveredModels(payload);
      skipped += parsed.skipped;
      for (const model of parsed.models) {
        if (redact(model.id) !== model.id) { skipped++; continue; }
        if (!models.has(model.id)) models.set(model.id, model);
        if (models.size > maxModels) throw httpError(502, '上游模型数量过多，请手动添加模型');
      }
      page = nextPage(payload, page, endpoint);
    }
  } catch (error) {
    if (signal.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw httpError(504, '获取上游模型超时，请重试或手动添加');
    if (error instanceof HttpError) throw error;
    throw httpError(502, '无法连接上游模型接口，请检查地址和网络');
  }
  const values = [...models.values()];
  const warnings = [];
  if (skipped) warnings.push('已忽略 ' + skipped + ' 条无效或包含敏感信息的模型记录。');
  if (!values.length) warnings.push('上游没有返回可导入的模型。');
  else if (values.some(model => !model.contextWindow || (!model.reasoningEfforts && !model.availableReasoningEfforts) || model.protocols === undefined)) warnings.push('部分模型未声明上下文、思考等级或支持协议；未提供的信息保持未设置，请按上游文档补充。');
  if (values.some(model => model.protocols?.length === 0)) warnings.push('部分模型声明的端点与本路由器不兼容；未将目录默认协议应用于这些模型。');
  const result = { models: values, protocols: PROTOCOLS.filter(protocol => values.some(model => model.protocols?.includes(protocol))), warnings };
  // Whitelist metadata, then redact even an upstream that echoes credentials
  // in a model ID or display name. Raw bodies and network errors never escape.
  const redactValue = value => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(redactValue);
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, child]) => [redact(name), redactValue(child)]));
    return value;
  };
  result.models = result.models.map(model => Object.fromEntries(Object.entries(model).map(([name, value]) => [name, redactValue(value)])));
  return result;
}
