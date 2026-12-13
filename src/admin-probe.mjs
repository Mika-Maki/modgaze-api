import { PROTOCOLS, upstreamURL } from './router.mjs';
import { assertProtocol } from './admin-keys.mjs';
import { groupById, httpError, resolvedGroupById } from './admin-store.mjs';
import { secretRedactor } from './secrets.mjs';
import { cleanResponseJSON } from './response-privacy.mjs';
import { catalogHeaders, catalogURL } from './admin-discovery.mjs';
import { availableRoutes, isMergedGroup } from './merged-group.mjs';
import { encodeUpstreamBody, fetchWithFallback, getUpstreamFallbacks } from './request-compression.mjs';

async function readLimited(response, limit, { requireComplete = false } = {}) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        if (requireComplete) throw new Error('Probe response exceeds size limit');
        chunks.push(value.subarray(0, Math.max(0, limit - (total - value.byteLength))));
        break;
      }
      chunks.push(value);
    }
  } catch (error) {
    if (requireComplete) throw error;
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
}

// Only show complete JSON. Truncated JSON, event streams and upstream HTML
// errors cannot be safely filtered using the response schema.
async function probePreview(response, redact) {
  try {
    const body = await readLimited(response, 256 * 1024, { requireComplete: true });
    const clean = cleanResponseJSON(body);
    return clean === null ? '' : redact.text(clean);
  } catch {
    return '';
  }
}

// Build one native request for both the local and direct-upstream test panels.
// Discovery never calls this function; generating an image is an explicit test.
function probeRequest(protocol, model, body) {
  const prompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt.trim().slice(0, 4000) : 'ping';
  const limit = Number.isSafeInteger(body.maxTokens) && body.maxTokens > 0 ? Math.min(body.maxTokens, 128) : 16;
  switch (protocol) {
    case 'chat': return ['/v1/chat/completions', { model, messages: [{ role: 'user', content: prompt }], max_tokens: limit, stream: false }];
    case 'responses': return ['/v1/responses', { model, input: prompt, max_output_tokens: limit }];
    case 'messages': return ['/v1/messages', { model, messages: [{ role: 'user', content: prompt }], max_tokens: limit }];
    case 'embeddings': return ['/v1/embeddings', { model, input: prompt }];
    case 'images': return ['/v1/images/generations', { model, prompt, n: 1 }];
    case 'google': {
      const name = model.startsWith('models/') ? model.slice(7) : model;
      if (!name || /[/\\?#]/.test(name) || name === '.' || name === '..') throw httpError(400, 'Google 模型 ID 必须是单个路径片段');
      return ['/v1beta/models/' + encodeURIComponent(name) + ':generateContent', { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: limit } }];
    }
    default: throw httpError(400, '未知协议');
  }
}

function probeURL(base, path, protocol) {
  if (protocol !== 'google') return upstreamURL(base, path);
  const catalog = catalogURL(base, protocol);
  catalog.pathname += path.slice('/v1beta/models'.length);
  return catalog;
}

export function createGroupTest({ store }) {
  return async function groupTest(body) {
    const snapshot = await store.readVersioned();
    const target = body.id ? groupById(snapshot.raw, body.id) : null;
    if (!target) throw httpError(400, '缺少分组 ID');
    const resolvedGroup = resolvedGroupById(snapshot.resolved, target.id) ?? target;
    const mode = body.mode === 'generate' ? 'generate' : 'models';
    const requestedProtocol = body.protocol ? assertProtocol(body.protocol) : null;
    const allowed = (m, p) => availableRoutes(m, target, p)[0];
    const model = body.model ? target.models?.find(item => item.id === body.model)
      : target.models?.find(m => requestedProtocol ? allowed(m, requestedProtocol) : PROTOCOLS.some(p => allowed(m, p)));
    if (body.model && !model) throw httpError(404, '分组中不存在该模型：' + body.model);
    const resolvedModel = model ? resolvedGroup.models?.find(item => item.id === model.id) : null;
    const protocols = PROTOCOLS.filter(protocol => availableRoutes(model ?? (mode === 'models' ? {} : null), target, protocol, { ignoreSupported: mode === 'models' && !body.model }).length);
    const protocol = requestedProtocol ?? protocols[0] ?? null;
    if (!protocol) throw httpError(400, '该模型/分组没有可用协议路由');
    if (!protocols.includes(protocol)) throw httpError(400, '该模型没有 ' + protocol + ' 路由');
    const route = availableRoutes(model ?? {}, target, protocol, { ignoreSupported: mode === 'models' })[0];
    const resolvedRoute = availableRoutes(resolvedModel ?? {}, resolvedGroup, protocol, { ignoreSupported: mode === 'models' })[0] ?? route;
    const upstreamKey = resolvedRoute.upstreamApiKey ?? resolvedGroup.upstreamApiKey;
    if (!upstreamKey) throw httpError(400, '未配置上游 Key；此路由只能直传客户端 Key，管理台无法代为测试');
    const headers = catalogHeaders(protocol, resolvedRoute.auth ?? route.auth, upstreamKey, resolvedRoute);
    let endpoint;
    let requestInit = { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(30000) };
    if (mode === 'models') {
      endpoint = probeURL(route.baseURL, protocol === 'google' ? '/v1beta/models' : '/v1/models', protocol);
    } else {
      if (!model) throw httpError(400, '生成测试需要一个模型');
      const [path, payload] = probeRequest(protocol, model.upstreamModel ?? model.id, body);
      endpoint = probeURL(route.baseURL, path, protocol);
      headers['content-type'] = 'application/json';
      const wireBody = await encodeUpstreamBody(JSON.stringify(payload), headers, resolvedRoute, resolvedGroup, snapshot.resolved.zstdRequestOrigins);
      requestInit = { method: 'POST', headers, body: wireBody, redirect: 'manual', signal: AbortSignal.timeout(30000) };
    }
    const credentials = snapshot.resolved.groups.flatMap(group => [
      group.upstreamApiKey, ...(group.apiKeys ?? []), ...(group.virtualApiKeys ?? []),
      ...(group.upstreams ?? []).flatMap(upstream => upstream.apiKeys ?? []),
      ...Object.values(group.routes ?? {}).map(item => item?.upstreamApiKey),
      ...(group.models ?? []).flatMap(item => Object.values(item.routes ?? {}).map(route => route?.upstreamApiKey)),
    ]).filter(value => typeof value === 'string');
    const redact = secretRedactor(credentials);
    const started = Date.now();
    let response;
    try { response = await fetchWithFallback(fetch, endpoint, requestInit, getUpstreamFallbacks(snapshot.resolved)); }
    catch (error) {
      const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError';
      return { ok: false, status: 0, latencyMs: Date.now() - started, error: timedOut ? '请求超时（30s）' : '上游连接失败', protocol, baseURL: route.baseURL, mode };
    }
    const snippet = (await probePreview(response, redact)).slice(0, 800);
    return {
      ok: response.ok, status: response.status, latencyMs: Date.now() - started,
      endpoint: endpoint.pathname + endpoint.search, baseURL: route.baseURL, protocol, mode,
      contentType: /^(application\/json|text\/event-stream|text\/plain|text\/html)(?:\s*;|$)/i.exec(response.headers.get('content-type') ?? '')?.[1].toLowerCase() ?? null, snippet,
    };
  };
}

// An administrator explicitly selects these paid calls. Never follow redirects,
// try arbitrary URLs/credentials or persist guesses based on an HTTP status.
export async function probeModelProtocols(group, body, options = {}) {
  const { fetchImpl = fetch, signal, zstdRequestOrigins } = options;
  const upstreamFallbacks = getUpstreamFallbacks(options);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['model','upstreamModel','protocols','upstreamIds'].includes(k))) throw httpError(400, '仅接受模型 ID、待实测的协议和共享上游绑定');
  const validName = x => typeof x === 'string' && x.length > 0 && x.length <= 200 && !/[\s\x00-\x1f\x7f]/.test(x);
  if (!validName(body.model) || (body.upstreamModel !== undefined && !validName(body.upstreamModel))) throw httpError(400, '请填写有效模型 ID');
  if (!Array.isArray(body.protocols) || !body.protocols.length || body.protocols.length > PROTOCOLS.length || body.protocols.some(p => !PROTOCOLS.includes(p))) throw httpError(400, '请明确选择要实测的协议');
  const existing = group.models?.find(m => m.id === body.model);
  let draft = existing ?? { id: body.model };
  if (Object.hasOwn(body, 'upstreamIds')) {
    if (!isMergedGroup(group) || !Array.isArray(body.upstreamIds) ||
      new Set(body.upstreamIds).size !== body.upstreamIds.length ||
      body.upstreamIds.some(id => typeof id !== 'string' || !group.upstreams?.some(upstream => upstream.id === id))) {
      throw httpError(400, '共享上游绑定必须是已保存的 MergedGroup 上游 ID 列表');
    }
    draft = { ...draft, upstreamIds: body.upstreamIds };
  }
  const model = body.upstreamModel ?? existing?.upstreamModel ?? body.model;
  const tests = [...new Set(body.protocols)].map(protocol => {
    const route = availableRoutes(draft, group, protocol, { ignoreSupported: true })[0];
    if (!route) throw httpError(400, '未配置 ' + protocol + ' 路由');
    const key = route.upstreamApiKey ?? group.upstreamApiKey;
    if (!key) throw httpError(400, '未配置上游 Key，不会用客户端 Key 实测');
    const headers = { ...catalogHeaders(protocol, route.auth, key, route), 'content-type': 'application/json' };
    const [path, payload] = probeRequest(protocol, model, { prompt: protocol === 'images' ? 'A small plain blue circle.' : 'Hi', maxTokens: 16 });
    return { protocol, route, endpoint: probeURL(route.baseURL, path, protocol), headers, payload };
  });
  const results = [];
  const deadline = AbortSignal.timeout(60000);
  const bounded = signal ? AbortSignal.any([deadline, signal]) : deadline;
  for (const { protocol, route, endpoint, headers, payload } of tests) {
    const unknown = (status, message) => ({ protocol, status, state: 'unknown', message });
    if (bounded.aborted) { results.push(unknown(0, '已取消或超时，未继续实测')); continue; }
    let status = 0;
    try {
      const wireBody = await encodeUpstreamBody(JSON.stringify(payload), headers, route, group, zstdRequestOrigins);
      const response = await fetchWithFallback(fetchImpl, endpoint, {
        method: 'POST', headers, body: wireBody, redirect: 'manual', signal: bounded,
      }, upstreamFallbacks);
      status = response.status;
      if (!response.ok) { await response.body?.cancel().catch(() => {}); results.push(unknown(response.status, '上游返回 HTTP ' + response.status + '，未确认支持')); continue; }
      const value = JSON.parse(await readLimited(response, protocol === 'images' ? 8 * 1024 * 1024 : 512 * 1024, { requireComplete: true }));
      const confirmed = value && !value.error && ({
        chat: () => Array.isArray(value.choices) && value.choices.some(c => c?.message?.role === 'assistant'),
        responses: () => value.object === 'response' && Array.isArray(value.output),
        messages: () => value.type === 'message' && Array.isArray(value.content),
        embeddings: () => Array.isArray(value.data?.[0]?.embedding) && value.data[0].embedding.length > 0,
        images: () => Boolean(value.data?.[0]?.url || value.data?.[0]?.b64_json),
        google: () => Array.isArray(value.candidates) && value.candidates.some(c => Array.isArray(c?.content?.parts)),
      })[protocol]();
      results.push(confirmed ? { protocol, status: response.status, state: 'supported', message: '已确认原生响应格式' } : unknown(response.status, '响应不符合协议格式'));
    } catch { results.push(unknown(status, bounded.aborted ? '已取消或超时' : '请求失败或未能验证响应格式')); }
  }
  return { protocols: results.filter(r => r.state === 'supported').map(r => r.protocol), results };
}

export function createRouterTest({ routerPort }) {
  return async function routerTest(body) {
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!key || /\s/.test(key)) throw httpError(400, '请选择或输入一个本地访问 Key');
    const port = routerPort();
    if (!port) throw httpError(503, '路由服务尚未就绪');
    const mode = body.mode === 'generate' ? 'generate' : 'models';
    const protocol = body.protocol ? assertProtocol(body.protocol) : 'chat';
    const base = 'http://127.0.0.1:' + port;
    const headers = { accept: 'application/json', authorization: 'Bearer ' + key };
    let path = '/v1/models';
    let requestInit = { method: 'GET', headers, signal: AbortSignal.timeout(30000) };
    if (mode === 'generate') {
      if (typeof body.model !== 'string' || !body.model) throw httpError(400, '生成测试需要模型 ID');
      const [requestPath, payload] = probeRequest(protocol, body.model, body);
      path = requestPath;
      if (protocol === 'messages') headers['anthropic-version'] = '2023-06-01';
      headers['content-type'] = 'application/json';
      requestInit = { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) };
    }
    const redact = secretRedactor([key]);
    const started = Date.now();
    let response;
    try { response = await fetch(base + path, requestInit); }
    catch (error) {
      const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError';
      return { ok: false, status: 0, latencyMs: Date.now() - started, error: timedOut ? '请求超时（30s）' : '上游连接失败', mode, protocol };
    }
    const text = await probePreview(response, redact);
    let models;
    if (mode === 'models' && response.ok) {
      try {
        const parsed = JSON.parse(text);
        models = Array.isArray(parsed.data) ? parsed.data.map(item => item.id).filter(Boolean) : undefined;
      } catch {}
    }
    return { ok: response.ok, status: response.status, latencyMs: Date.now() - started, models, snippet: text.slice(0, 800), mode, protocol, endpoint: base + path };
  };
}
