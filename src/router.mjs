import { replyCompatibility } from './reply-compat.mjs';
import { createReasoningReplay, needsReasoningReplay } from './reasoning-replay.mjs';
import { applyModelOptions } from './model-options.mjs';
import http from 'node:http';
import { callerInstructions, withModelSystemPrompt } from './model-system-prompt.mjs';
import { applyReasoningPreset, hasReasoningPreset, reasoningMetadata } from './reasoning-presets.mjs';
import https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline, Transform, Writable } from 'node:stream';
import { adminClient, trustedProxyAddresses } from './admin-client.mjs';
import { normalizeIngressLimits, normalizeRateLimits, normalizeGroupRateLimits, createRequestLimiter } from './rate-limit.mjs';
import { createResponseScope, createResponseObserver } from './response-scope.mjs';
import { createGunzip, createBrotliDecompress, createUnzip } from 'node:zlib';
import { encodeUpstreamBody, fallbackURL, getUpstreamFallbacks, normalizeZstdRequest, unavailableStatus, validateUpstreamSettings } from './request-compression.mjs';
import { secretRedactor, createReplacementStream } from './secrets.mjs';
import { redactFernet, responsePrivacyStream, fernetTextStream } from './response-privacy.mjs';
import { structuredErrorAlias } from './error-alias.mjs';
import { normalizeMRExpiresAt } from './key-expiry.mjs';
import { normalizeTokenLimits, groupUsageIdentity } from './token-usage.mjs';
import { normalizeBillingLimits } from './billing.mjs';
import { isUsageLimited, forceChatStreamUsage } from './usage-policy.mjs';
import { availableRoutes, isMergedGroup, poolEntries, validateMergedGroup, validateModelPool } from './merged-group.mjs';
import { createMergedAffinity } from './merged-affinity.mjs';
import { validateResourceReferences, rejectResourceQuery } from './resource-policy.mjs';
import { logConfigFrom } from './log-config.mjs';
import { createUsageObserver } from './usage-observer.mjs';
import { createRequestTrace } from './request-trace.mjs';

export const PROTOCOLS = ['chat', 'responses', 'messages', 'embeddings', 'images', 'google'];
const FORBIDDEN = ['base_url', 'baseURL', 'baseUrl', 'upstream_url', 'upstreamURL', 'api_base', 'api_key', 'apiKey', 'x-goog-api-key', 'x_goog_api_key'];
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length']);
const digest = key => createHash('sha256').update(key).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (status, message, type = 'invalid_request_error') => Object.assign(new Error(message), { status, type });
const positive = (n, fallback, name) => {
  if (n === undefined) return fallback;
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid ' + name);
  return n;
};

function validateRoute(route, label) {
  if (!object(route)) throw new Error('Invalid route: ' + label);
  if (route.zstdRequest !== undefined) route.zstdRequest = normalizeZstdRequest(route.zstdRequest);
  let url;
  try { url = new URL(route.baseURL); } catch { throw new Error('Invalid baseURL: ' + label); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Unsafe baseURL: ' + label);
  if (route.auth !== undefined && !['bearer', 'x-api-key', 'x-goog-api-key'].includes(route.auth)) throw new Error('Invalid route auth: ' + label);
  for (const name of ['project', 'organization']) {
    if (route[name] !== undefined && (typeof route[name] !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(route[name]))) throw new Error('Invalid route ' + name + ': ' + label);
  }
  if (route.upstreamApiKey !== undefined && (typeof route.upstreamApiKey !== 'string' || !route.upstreamApiKey || /[\r\n]/.test(route.upstreamApiKey))) throw new Error('Invalid route upstreamApiKey');
}

export function compileConfig(input) {
  const config = structuredClone(input);
  if (!object(config) || !Array.isArray(config.groups) || !config.groups.length) throw new Error('At least one key group is required');
  validateUpstreamSettings(config);
  config.host ??= '127.0.0.1';
  config.port ??= 8787;
  if (typeof config.host !== 'string' || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('Invalid listen address');
  config.maxBodyBytes = positive(config.maxBodyBytes, 64 * 1024 * 1024, 'maxBodyBytes');
  config.maxResponseBytes = positive(config.maxResponseBytes, 256 * 1024 * 1024, 'maxResponseBytes');
  config.ingressLimits = normalizeIngressLimits(config.ingressLimits);
  const ingressPeers = trustedProxyAddresses(config.ingressTrustedProxy);
  config.rateLimits = normalizeRateLimits(config.rateLimits);
  config.logging = logConfigFrom(config);
  delete config.audit;
  delete config.accessLog;
  config.requestTimeoutMs = positive(config.requestTimeoutMs, 600000, 'requestTimeoutMs');
  config.upstreamTimeoutMs = positive(config.upstreamTimeoutMs, 120000, 'upstreamTimeoutMs');
  const keys = new Map();
  const configuredKeyHashes = new Set();
  const secrets = new Set();
  const ids = new Set();
  const ledgerIds = new Set();
  for (const group of config.groups) {
    if (!object(group) || typeof group.id !== 'string' || !group.id || ids.has(group.id)) throw new Error('Invalid or duplicate group id');
    if (group.enabled !== undefined && typeof group.enabled !== 'boolean') throw new Error('Invalid group enabled flag');
    ids.add(group.id);
    const ledgerId = groupUsageIdentity(group.id, group.groupUsageIdentity);
    if (ledgerId && ledgerIds.has(ledgerId)) throw new Error('Duplicate groupUsageIdentity');
    if (ledgerId) ledgerIds.add(ledgerId);
    group.rateLimits = normalizeGroupRateLimits(group.rateLimits);
    if (group.zstdRequest !== undefined) group.zstdRequest = normalizeZstdRequest(group.zstdRequest);
    group.apiKeys ??= [];
    group.virtualApiKeys ??= [];
    if (!Array.isArray(group.apiKeys) || !Array.isArray(group.virtualApiKeys)) throw new Error('Group requires apiKeys or virtualApiKeys');
    for (const key of [...group.apiKeys, ...group.virtualApiKeys]) {
      if (typeof key !== 'string' || !key || /[\s]/.test(key)) throw new Error('Invalid API key');
      const hash = digest(key);
      if (configuredKeyHashes.has(hash)) throw new Error('Duplicate API key across groups; merge routes first');
      configuredKeyHashes.add(hash);
      // Disabled groups stay in the file (and in redaction) but cannot authenticate.
      if (group.enabled !== false) keys.set(hash, group);
      secrets.add(key);
    }
    group.virtualKeyExpirations = new Map();
    group.virtualKeyTokenLimits = new Map();
    group.virtualKeyBillingLimits = new Map();
    group.virtualKeyUsageIds = new Map();
    if (group.virtualKeyMeta !== undefined && !object(group.virtualKeyMeta)) throw new Error('Invalid MR expiry metadata');
    for (const key of group.virtualApiKeys) {
      const hash = digest(key);
      const meta = group.virtualKeyMeta?.[hash.slice(0, 16)];
      if (meta !== undefined && !object(meta)) throw new Error('Invalid MR expiry metadata');
      const expiry = normalizeMRExpiresAt(meta?.expiresAt);
      if (expiry !== null) group.virtualKeyExpirations.set(hash, Date.parse(expiry));
      group.virtualKeyTokenLimits.set(hash, normalizeTokenLimits(meta?.tokenLimits));
      group.virtualKeyBillingLimits.set(hash, normalizeBillingLimits(meta?.billingLimits));
      if (meta?.tokenUsageId !== undefined && (typeof meta.tokenUsageId !== 'string' || !/^[a-f0-9]{64}$/.test(meta.tokenUsageId))) throw new Error('Invalid MR token usage identity');
      group.virtualKeyUsageIds.set(hash, meta?.tokenUsageId ?? hash);
    }
    if (group.upstreamApiKey !== undefined && (typeof group.upstreamApiKey !== 'string' || !group.upstreamApiKey || /[\r\n]/.test(group.upstreamApiKey))) throw new Error('Invalid upstreamApiKey');
    if (group.upstreamApiKey) secrets.add(group.upstreamApiKey);
    validateMergedGroup(group, PROTOCOLS, validateRoute, secrets);
    if (!object(group.routes ?? {})) throw new Error('Invalid group routes');
    for (const [protocol, route] of Object.entries(group.routes ?? {})) {
      if (!PROTOCOLS.includes(protocol)) throw new Error('Unknown route protocol');
      validateRoute(route, group.id + '/' + protocol);
      if (route.upstreamApiKey) secrets.add(route.upstreamApiKey);
      if (group.virtualApiKeys.length && !route.upstreamApiKey && !group.upstreamApiKey) throw new Error('Virtual API keys require an upstreamApiKey on every group route');
    }
    if (!Array.isArray(group.models) || !group.models.length) throw new Error('Group requires models');
    group.modelIndex = new Map();
    for (const model of group.models) {
      if (!object(model) || typeof model.id !== 'string' || !model.id || group.modelIndex.has(model.id)) throw new Error('Invalid or duplicate model id');
      if (model.supportedProtocols != null && (!Array.isArray(model.supportedProtocols) || model.supportedProtocols.some(p => !PROTOCOLS.includes(p)))) throw new Error('Invalid supportedProtocols');
      applyModelOptions(model, model);
      if (model.reasoningPreset != null && !hasReasoningPreset(model.reasoningPreset)) throw new Error('Unknown reasoningPreset');
      if (model.maxInputTokens != null) positive(model.maxInputTokens, undefined, 'maxInputTokens');
      if (model.maxOutputTokens != null) positive(model.maxOutputTokens, undefined, 'maxOutputTokens');
      if (model.upstreamModel !== undefined && (typeof model.upstreamModel !== 'string' || !model.upstreamModel)) throw new Error('Invalid upstreamModel');
      if (model.defaults !== undefined && !object(model.defaults)) throw new Error('Invalid model defaults');
      for (const [protocol, defaults] of Object.entries(model.defaults ?? {})) {
        if (!PROTOCOLS.includes(protocol) || !object(defaults) || Object.hasOwn(defaults, 'model') || FORBIDDEN.some(k => Object.hasOwn(defaults, k))) throw new Error('Invalid protocol defaults');
      }
      for (const [protocol, route] of Object.entries(model.routes ?? {})) {
        if (!PROTOCOLS.includes(protocol)) throw new Error('Unknown model route protocol');
        validateRoute(route, group.id + '/' + model.id + '/' + protocol);
        if (route.upstreamApiKey) secrets.add(route.upstreamApiKey);
      }
      validateModelPool(model, group);
      if (!PROTOCOLS.some(p => availableRoutes(model, group, p, { ignoreSupported: true }).length)) throw new Error('Model has no available route');
      if (group.virtualApiKeys.length && PROTOCOLS.some(p => (model.routes?.[p] ?? group.routes?.[p]) && !(model.routes?.[p] ?? group.routes?.[p]).upstreamApiKey && !group.upstreamApiKey)) throw new Error('Virtual API keys require an upstreamApiKey on every effective route');
      group.modelIndex.set(model.id, model);
    }
  }
  const virtualKeys = new Set(config.groups.flatMap(g => g.virtualApiKeys));
  for (const g of config.groups) {
    const upstreamKeys = [g.upstreamApiKey, ...(g.upstreams ?? []).flatMap(u => u.apiKeys), ...Object.values(g.routes ?? {}).map(r => r.upstreamApiKey), ...g.models.flatMap(m => Object.values(m.routes ?? {}).map(r => r.upstreamApiKey))].filter(Boolean);
    if (upstreamKeys.some(k => virtualKeys.has(k))) throw new Error('Upstream credential must not be a virtual API key');
  }
  return { config, keys, ingressPeers, secrets: [...secrets] };
}

// API-prefix normalization: /v1 stays /v1; /anthropic becomes /anthropic/v1.
export function upstreamURL(baseURL, endpoint, search = '') {
  const url = new URL(baseURL);
  let prefix = url.pathname.replace(/\/+$/, '');
  if (url.hostname === 'api.deepseek.com' && /^\/v1\/messages(?:\/count_tokens)?$/.test(endpoint) && ['', '/v1'].includes(prefix)) prefix = '/anthropic';
  const versioned = /\/v\d+(?:beta\d*)?$/.test(prefix);
  url.pathname = prefix + (versioned ? endpoint.replace(/^\/v\d+(?:beta\d*)?(?=\/)/, '') : endpoint);
  url.search = search;
  return url;
}

function authenticate(req, keys) {
  const auth = req.headers.authorization;
  const apiKey = req.headers['x-api-key'];
  let bearer;
  if (auth !== undefined) {
    const match = /^Bearer ([^\s]+)$/i.exec(auth);
    if (!match) throw fail(401, 'Invalid API key', 'authentication_error');
    bearer = match[1];
  }
  const supplied = [bearer, apiKey, req.headers['x-goog-api-key']].filter(value => value !== undefined);
  if (new Set(supplied).size > 1) throw fail(401, 'Conflicting API key headers', 'authentication_error');
  const key = supplied[0];
  const hash = typeof key === 'string' ? digest(key) : null;
  const group = hash && keys.get(hash);
  if (!group) throw fail(401, 'Invalid API key', 'authentication_error');
  const expiry = group.virtualKeyExpirations.get(hash);
  if (expiry !== undefined && Date.now() >= expiry) throw fail(401, 'MR API key has expired', 'authentication_error');
  return { group, key, keyHash: hash, usageId: group.virtualKeyUsageIds.get(hash) ?? hash, tokenLimits: group.virtualKeyTokenLimits.get(hash), billingLimits: group.virtualKeyBillingLimits.get(hash) };
}

function effectiveRoute(model, group, protocol) {
  return availableRoutes(model, group, protocol)[0] ?? null;
}

function modelMetadata(model, group) {
  const reasoning = reasoningMetadata(model);
  return {
    id: model.id, object: 'model', created: 0, owned_by: 'modgaze',
    type: 'model', display_name: model.name ?? model.id,
    context_window: model.contextWindow ?? null,
    max_input_tokens: model.maxInputTokens ?? null,
    max_output_tokens: model.maxOutputTokens ?? null,
    input_modalities: model.input ?? null,
    reasoning_efforts: reasoning.reasoningEfforts,
    available_reasoning_efforts: reasoning.availableReasoningEfforts ?? (model.reasoningEfforts ? Object.keys(model.reasoningEfforts) : null),
    metadata_provenance: model.provenance ?? null,
    metadata_source: model.metadataSource ?? 'configured; not remotely verified',
    supported_endpoints: PROTOCOLS.filter(p => effectiveRoute(model, group, p)),
  };
}

function json(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': bytes.length, 'cache-control': 'no-store' });
  res.end(bytes);
}

function sendError(res, error, format) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  const status = error.status ?? 500;
  if (status === 429 && Number.isSafeInteger(error.retryAfter) && error.retryAfter > 0) res.setHeader('retry-after', String(error.retryAfter));
  const type = error.type ?? (status === 504 ? 'timeout_error' : 'api_error');
  const message = error.status ? error.message : 'Internal router error';
  if (format === 'google') {
    const name = { 400:'INVALID_ARGUMENT', 401:'UNAUTHENTICATED', 403:'PERMISSION_DENIED', 404:'NOT_FOUND', 408:'DEADLINE_EXCEEDED', 413:'RESOURCE_EXHAUSTED', 415:'INVALID_ARGUMENT', 429:'RESOURCE_EXHAUSTED', 502:'UNAVAILABLE', 503:'UNAVAILABLE', 504:'DEADLINE_EXCEEDED' }[status] ?? 'INTERNAL';
    json(res, status, { error: { code: status, message, status: name } }); return;
  }
  json(res, status, format === 'anthropic' ? { type: 'error', error: { type, message } } : { error: { message, type, param: null, code: String(status) } });
}

async function readBody(req, limit, timeoutMs) {
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') throw fail(415, 'Compressed request bodies are not supported');
  if (Number(req.headers['content-length']) > limit) throw fail(413, 'Request body exceeds configured limit');
  return await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => done(fail(408, 'Request body timeout')), timeoutMs);
    const cleanup = () => { clearTimeout(timer); req.off('data', data); req.off('end', end); req.off('error', error); req.off('aborted', aborted); };
    const done = (err, value) => { cleanup(); if (err) { req.resume(); reject(err); } else resolve(value); };
    const data = chunk => { size += chunk.length; if (size > limit) done(fail(413, 'Request body exceeds configured limit')); else chunks.push(chunk); };
    const end = () => done(null, Buffer.concat(chunks));
    const error = () => done(fail(400, 'Request body interrupted'));
    const aborted = () => done(fail(400, 'Request aborted'));
    req.on('data', data); req.on('end', end); req.on('error', error); req.on('aborted', aborted);
  });
}

// Recursively fill missing values only. Explicit null, false, zero and arrays win.
function withDefaults(value, defaults) {
  if (!object(defaults) || !object(value)) return value;
  const result = { ...value };
  for (const [key, fallback] of Object.entries(defaults)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    if (!Object.hasOwn(value, key)) result[key] = structuredClone(fallback);
    else if (object(value[key]) && object(fallback)) result[key] = withDefaults(value[key], fallback);
  }
  return result;
}

const safeGoogleId = value => typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.@-]*$/.test(value);

function endpointFor(method, path) {
  if (method === 'POST') {
    if (path === '/v1/embeddings') return { protocol: 'embeddings', needsModel: true };
    if (path === '/v1/images/generations') return { protocol: 'images', needsModel: true };
    const native = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/.exec(path);
    if (native) {
      let id; try { id = decodeURIComponent(native[1]); } catch { throw fail(400, 'Invalid model ID encoding'); }
      if (!safeGoogleId(id)) throw fail(400, 'Invalid Google model ID');
      return { protocol: 'google', needsModel: true, model: id, action: native[2] };
    }
    if (['/v1/chat/completions', '/v1/completions'].includes(path)) return { protocol: 'chat', needsModel: true };
    if (['/v1/responses', '/v1/responses/compact'].includes(path)) return { protocol: 'responses', needsModel: true };
    if (['/v1/messages', '/v1/messages/count_tokens'].includes(path)) return { protocol: 'messages', needsModel: true };
  }
  if ((['GET', 'DELETE'].includes(method) && /^\/v1\/responses\/[a-zA-Z0-9_-]+$/.test(path)) || (method === 'GET' && /^\/v1\/responses\/[a-zA-Z0-9_-]+\/input_items$/.test(path)) || (method === 'POST' && /^\/v1\/responses\/[a-zA-Z0-9_-]+\/cancel$/.test(path))) return { protocol: 'responses', needsModel: false };
  throw fail(404, 'Unknown API endpoint', 'not_found_error');
}

function routeFingerprint(route, group, key) {
  return digest(JSON.stringify([new URL(route.baseURL).href, route.auth ?? 'bearer', digest(route.upstreamApiKey ?? group.upstreamApiKey ?? key), route.project ?? null, route.organization ?? null]));
}

function reasoningRouteScope(owner, model, protocol, route, group, key) {
  return digest(JSON.stringify([owner, model.id, model.upstreamModel, protocol, routeFingerprint(route, group, key), route.auth ?? (protocol === 'messages' ? 'x-api-key' : 'bearer')]));
}

function capOutputTokens(parsed, model, protocol, path) {
  if (protocol === 'embeddings' || protocol === 'images') return parsed;
  if (protocol === 'google') {
    const cfg = parsed.generationConfig ?? parsed.generation_config ?? {};
    if (!object(cfg) || (Object.hasOwn(parsed, 'generationConfig') && Object.hasOwn(parsed, 'generation_config'))) throw fail(400, 'Invalid generationConfig');
    if (Object.hasOwn(cfg, 'maxOutputTokens') && Object.hasOwn(cfg, 'max_output_tokens')) throw fail(400, 'Ambiguous maxOutputTokens');
    const max = cfg.maxOutputTokens ?? cfg.max_output_tokens;
    if (max != null && (!Number.isSafeInteger(max) || max < 1 || (model.maxOutputTokens != null && max > model.maxOutputTokens))) throw fail(400, 'Invalid maxOutputTokens');
    if (max == null && model.maxOutputTokens != null) {
      const { max_output_tokens, ...rest } = cfg;
      return { ...parsed, [Object.hasOwn(parsed, 'generation_config') ? 'generation_config' : 'generationConfig']: { ...rest, maxOutputTokens: model.maxOutputTokens } };
    }
    return parsed;
  }
  const fields = protocol === 'responses' ? ['max_output_tokens'] : protocol === 'messages' ? ['max_tokens'] : ['max_tokens', 'max_completion_tokens'];
  for (const field of fields) {
    if (model.maxOutputTokens == null && parsed[field] === null) continue;
    if (Object.hasOwn(parsed, field) && (!Number.isSafeInteger(parsed[field]) || parsed[field] <= 0 || (model.maxOutputTokens != null && parsed[field] > model.maxOutputTokens))) throw fail(400, field + ' must be a positive integer within the configured output limit');
  }
  if (model.maxOutputTokens != null && !path.endsWith('/count_tokens') && !path.endsWith('/compact') && !fields.some(field => Object.hasOwn(parsed, field))) {
    return { ...parsed, [protocol === 'chat' && path === '/v1/chat/completions' ? 'max_completion_tokens' : fields[0]]: model.maxOutputTokens };
  }
  return parsed;
}

function validateReferences(parsed, protocol, allowPrevious, checkPrevious) {
  validateResourceReferences(parsed, protocol);
  // Only protocol-level fields carry object authority. Tool schemas, metadata,
  // and user JSON with similarly named properties are ordinary opaque data.
  for (const [name, value] of Object.entries(parsed)) {
    const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (normalized.startsWith('conversation') && value !== null) throw fail(400, 'Conversation references are not supported');
    if (normalized === 'previousresponseid' && value !== null) {
      if (name !== 'previous_response_id' || protocol !== 'responses' || !allowPrevious) throw fail(400, 'Response references are not supported here');
      checkPrevious(value);
    }
    if (normalized === 'responseid' && value !== null) throw fail(400, 'Untracked response references are not supported');
  }
}

const deadlineError = () => fail(504, 'Upstream request deadline exceeded', 'timeout_error');
function remainingTime(deadline) {
  const ms = deadline - Date.now();
  if (ms <= 0) throw deadlineError();
  return ms;
}

async function checkTokenQuota(store, usageId, limits, deadline, res, billingLimits, currency, admission, onAdmitted) {
  const ms = remainingTime(deadline);
  let timer, onClose;
  let waiting = true;
  try {
    const stopped = new Promise((resolve, reject) => {
      onClose = resolve;
      res.once('close', onClose);
      timer = setTimeout(() => reject(deadlineError()), ms);
    });
    const checked = admission
      ? Promise.resolve(store.check(usageId, limits, billingLimits, currency, admission)).then(() => onAdmitted(waiting))
      : store.check(usageId, limits, billingLimits, currency);
    await Promise.race([checked, stopped]);
  } finally {
    waiting = false;
    clearTimeout(timer);
    res.off('close', onClose);
  }
}

async function proxy(req, res, target, body, route, group, key, protocol, config, anthropic, deadline, redact, { owner, model, instructionsEcho, observeId, deleted, markError, observeUsage, observeResponseState, onTerminalChatUsage, meteredRequestId, onDispatch, onStatus, replay, replayScope, replayAffinity, onFailure, onAccepted, trace, sentModel }) {
  const headers = { 'accept-encoding': 'identity' };
  const wireBody = await encodeUpstreamBody(body, headers, route, group, config.zstdRequestOrigins);
  if (res.destroyed || req.aborted) return;
  const backup = fallbackURL(target, getUpstreamFallbacks(config));
  const connectionHeaders = new Set(String(req.headers.connection ?? '').toLowerCase().split(',').map(x => x.trim()));
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP.has(name) || connectionHeaders.has(name) || value === undefined) continue;
    if (['accept', 'anthropic-version', 'anthropic-beta', 'openai-beta', 'idempotency-key', 'x-request-id'].includes(name) || name.startsWith('x-stainless-')) headers[name] = Array.isArray(value) ? value.map(v => redact.text(v)) : redact.text(value);
  }
  if (headers['idempotency-key'] !== undefined) headers['idempotency-key'] = digest(JSON.stringify([owner, headers['idempotency-key']]));
  if (meteredRequestId) headers['x-request-id'] = meteredRequestId;
  else if (trace && !connectionHeaders.has('x-request-id')) headers['x-request-id'] ??= trace.entry.requestId;
  for (const name of ['project', 'organization']) if (route[name] !== undefined) headers['openai-' + name] = route[name];
  const upstreamKey = route.upstreamApiKey ?? group.upstreamApiKey ?? key;
  const auth = route.auth ?? (protocol === 'messages' ? 'x-api-key' : protocol === 'google' ? 'x-goog-api-key' : 'bearer');
  if (auth !== 'bearer') headers[auth] = upstreamKey;
  else headers.authorization = 'Bearer ' + upstreamKey;
  if (protocol === 'messages') headers['anthropic-version'] ??= '2023-06-01';
  if (wireBody !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = wireBody.length;
  }

  const dispatch = destination => new Promise(resolve => {
    const canSwitch = () => destination === target && backup && !res.headersSent &&
      !res.destroyed && !req.aborted && Date.now() < deadline;
    let finished = false;
    let incoming;
    let timer;
    let connectTimer;
    // Check the absolute deadline before creating an upstream request, even if
    // synchronous work or promise continuations ran ahead of the deadline timer.
    const idleTimeoutMs = Math.min(config.upstreamTimeoutMs, remainingTime(deadline));
    // Set the initial socket timeout too: request.setTimeout() only applies
    // after connect, leaving slow DNS under the global Agent's 5s default.
    const outgoing = (destination.protocol === 'https:' ? https : http).request(destination, { method: req.method, headers, timeout: idleTimeoutMs });
    // Node has validated the target and headers. No bytes have been written.
    try { if (destination === target) onDispatch(wireBody?.length ?? 0); } catch (error) {
      outgoing.on('error', () => {});
      outgoing.destroy();
      throw error;
    }
    const attempt = trace?.beginAttempt({
      destination, route, upstreamKey, backup: destination !== target, forwardedId: headers['x-request-id'], sentModel,
    });
    const finish = (result, error) => {
      if (finished) return;
      finished = true;
      attempt?.finish(result, error);
      clearTimeout(timer);
      clearTimeout(connectTimer);
      res.off('close', disconnected);
      resolve(result);
    };
    let failureReported = false;
    const reportFailure = http => { if (failureReported) return false; failureReported = true; return onFailure?.({http, status:incoming?.statusCode}) === true; };
    const disconnected = () => { outgoing.destroy(); incoming?.destroy(); finish(); };
    const failed = error => { if (finished) return;
      if (!incoming && canSwitch()) {
        finish({fallback:true}, error); outgoing.destroy(); return;
      }
      if (reportFailure(false) && !res.headersSent && !res.destroyed && !req.aborted && Date.now() < deadline) {
        finish({retry:true}, error); outgoing.destroy(); incoming?.destroy(); return;
      }
      markError(error); sendError(res, error, anthropic); outgoing.destroy(); incoming?.destroy(); finish(undefined, error);
    };
    res.on('close', disconnected);
    outgoing.on('error', () => { if (!finished) failed(fail(502, 'Upstream connection failed', 'api_error')); });
    if (canSwitch()) outgoing.once('socket', socket => {
      if (finished || !socket.connecting) return;
      // Bound the initial DNS/TCP/TLS wait, not model generation or SSE reads.
      connectTimer = setTimeout(() => failed(fail(504, 'Upstream connect timeout', 'timeout_error')), Math.min(8000, idleTimeoutMs));
      socket.once('secureConnect', () => clearTimeout(connectTimer));
    });
    outgoing.setTimeout(idleTimeoutMs, () => failed(fail(504, 'Upstream idle timeout', 'timeout_error')));
    timer = setTimeout(() => failed(deadlineError()), Math.max(1, deadline - Date.now()));
    outgoing.on('response', upstream => {
      clearTimeout(connectTimer);
      incoming = upstream;
      if (finished) { upstream.destroy(); return; }
      attempt?.headers(upstream);
      if (unavailableStatus(upstream.statusCode) && canSwitch()) {
        finish({fallback:true}); upstream.destroy(); outgoing.destroy(); return;
      }
      onStatus(upstream.statusCode);
      upstream.once('aborted', () => { if (!finished) markError(fail(502, 'Upstream response interrupted', 'api_error')); });
      // Never follow redirects or expose their internal Location target.
      if (upstream.statusCode >= 300 && upstream.statusCode < 400) { failed(fail(502, 'Upstream redirect rejected', 'api_error')); return; }
      if (upstream.statusCode >= 400 && reportFailure(true) && Date.now() < deadline && !res.destroyed && !req.aborted) {
        finish({retry:true}); upstream.destroy(); outgoing.destroy(); return;
      }
      if (upstream.statusCode >= 200 && upstream.statusCode < 300) {
        try { onAccepted?.(); } catch { /* Optional replay capture cannot break a native response. */ }
      }
      const responseHeaders = {};
      const excluded = new Set(String(upstream.headers.connection ?? '').toLowerCase().split(',').map(x => x.trim()));
      for (const [name, value] of Object.entries(upstream.headers)) {
        if (HOP.has(name) || excluded.has(name) || ['set-cookie', 'location', 'server', 'x-powered-by', 'via'].includes(name) || value === undefined) continue;
        if (['content-type', 'content-encoding', 'retry-after', 'request-id', 'x-request-id', 'openai-processing-ms', 'openai-version'].includes(name) || name.startsWith('x-ratelimit-') || name.startsWith('anthropic-ratelimit-')) responseHeaders[name] = Array.isArray(value) ? value.map(v => redactFernet(redact.text(v))) : redactFernet(redact.text(value));
      }
      const encoding = String(upstream.headers['content-encoding'] ?? 'identity').toLowerCase();
      const decoders = [];
      if (encoding !== 'identity') {
        if (encoding === 'gzip') decoders.push(createGunzip());
        else if (encoding === 'deflate') decoders.push(createUnzip());
        else if (encoding === 'br') decoders.push(createBrotliDecompress());
        else { failed(fail(502, 'Unsupported upstream content encoding', 'api_error')); return; }
        delete responseHeaders['content-encoding'];
      }
      for (const decoder of decoders) decoder.once('error', () => markError(fail(502, 'Invalid upstream compressed response', 'api_error')));
      let size = 0;
      const guard = new Transform({ transform(chunk, encoding, callback) {
        size += chunk.length;
        if (size > config.maxResponseBytes) {
          const error = fail(502, 'Upstream response exceeds configured decompressed limit', 'response_limit_error');
          markError(error); callback(error);
        } else callback(null, chunk);
      } });
      const media = String(upstream.headers['content-type'] ?? '');
      const creation = req.method === 'POST' && ['/v1/responses','/v1/chat/completions'].includes(req.url.split('?')[0]);
      const compat = creation && model?.responseCompatibility === true && upstream.statusCode >= 200 && upstream.statusCode < 300 ? replyCompatibility({protocol, model, onWrappedId:observeId, contentType:media, streamRequested:body && JSON.parse(body).stream === true}) : null;
      const contentType = compat?.contentType ?? media;
      if (compat) responseHeaders['content-type'] = contentType;
      const provenance = observeId && upstream.statusCode >= 200 && upstream.statusCode < 300 ? [createResponseObserver(media, observeId)] : [];
      const replayObserver = replayScope && upstream.statusCode >= 200 && upstream.statusCode < 300 ? replay.observe(replayScope, protocol, media, {affinityScope:replayAffinity}) : null;
      const observeMeteredChat = onTerminalChatUsage && upstream.statusCode >= 200 && upstream.statusCode < 300;
      if (observeMeteredChat) provenance.push(createUsageObserver(media, observeUsage, {
        protocol, onTerminalChatUsage, onMetadata: trace?.observeMetadata,
      }));
      // Converted responses can contain synthetic IDs and model names. Only
      // use the original provider document for the log's provenance fields.
      if (compat && trace && !observeMeteredChat) provenance.push(createUsageObserver(media, undefined, {
        protocol, onMetadata: trace.observeMetadata,
      }));
      const observers = [];
      if (isMergedGroup(group) && upstream.statusCode >= 200 && upstream.statusCode < 300) observers.push(createUsageObserver(contentType, undefined, {onProtocolError: () => {
        reportFailure(false);
        markError(fail(502, 'Upstream protocol error', 'api_error'));
      }}));
      if (observeUsage && !observeMeteredChat) observers.push(createUsageObserver(contentType, observeUsage, { protocol,
        onMetadata: compat ? undefined : trace?.observeMetadata,
        onResponseState: upstream.statusCode >= 200 && upstream.statusCode < 300 ? observeResponseState : undefined }));
      const privacy = responsePrivacyStream(contentType, config.maxResponseBytes, instructionsEcho, {
        preserveProtocolPayloads: ['responses','messages'].includes(protocol) && upstream.statusCode >= 200 && upstream.statusCode < 300,
        protocol,
      }) ??
        (upstream.statusCode >= 400 || /^text\//i.test(contentType.trim()) ? fernetTextStream() : null);
      const alias = [redact.stream()];
      if (upstream.statusCode >= 400 && model?.upstreamModel && model.upstreamModel !== model.id) {
        const json = /^(?:application\/(?:[a-z0-9.+-]+\+)?json|text\/event-stream)(?:[ \t]*;|$)/i.test(contentType.trim());
        // Mask original credentials before alias substitution can alter them.
        // The final redactor also masks credentials introduced by an alias.
        if (json) alias[0] = structuredErrorAlias({ model, protocol, redact, sse: /^text\/event-stream/i.test(contentType.trim()), status: upstream.statusCode });
        else alias.push(createReplacementStream(model.upstreamModel, model.id, { wholeToken: true }), redact.stream());
      }
      responseHeaders['cache-control'] = 'no-store';
      responseHeaders['x-accel-buffering'] = 'no';
      const startResponse = () => { if (!res.headersSent) res.writeHead(upstream.statusCode, responseHeaders); };
      if (!compat) { startResponse(); res.flushHeaders(); }
      // Delay headers for opt-in conversions so authentication failures can still return a real 502.
      const sink = compat ? new Writable({write(chunk, _, done) { startResponse(); res.write(chunk, done); }}) : res;
      pipeline(upstream, ...decoders, guard, ...provenance, ...(replayObserver ? [replayObserver] : []), ...(compat ? [compat.transform] : []), ...(privacy ? [privacy] : []), ...observers, ...alias, sink, error => {
        if (error && !finished && !req.aborted) reportFailure(false);
        if (compat && !finished && !req.aborted) {
          if (error) {
            const failure = fail(502, 'Unable to read upstream assistant reply', 'api_error');
            markError(failure);
            if (res.headersSent && contentType === 'text/event-stream') {
              const entry = {type:'error',error:{type:'api_error',message:failure.message}};
              res.end((protocol === 'responses' ? 'event: error\n' : '') + 'data: ' + JSON.stringify(entry) + '\n\n' + (protocol === 'chat' ? 'data: [DONE]\n\n' : ''));
            } else sendError(res, failure, anthropic);
          } else { startResponse(); res.end(); }
        }
        if (!compat && error && !finished && !res.writableFinished && !req.aborted) markError(fail(502, 'Upstream response interrupted', 'api_error'));
        if (!error && upstream.statusCode >= 200 && upstream.statusCode < 300) deleted?.();
        finish();
      });
    });
    outgoing.end(wireBody);
  });
  const result = await dispatch(target);
  // Both origins represent the same logical upstream: preserve model, key,
  // request ID, compression and accounting before considering pool rotation.
  if (result?.fallback && !res.destroyed && !req.aborted) return dispatch(backup);
  return result;
}

function compileState(input, previous) {
  const { config, keys, secrets, ingressPeers } = compileConfig(input);
  const secretSet = new Set(secrets);
  const unchanged = previous && previous.secretSet.size === secretSet.size && secrets.every(value => previous.secretSet.has(value));
  return { config, keys, ingressPeers, secrets, secretSet, redact: unchanged ? previous.redact : secretRedactor(secrets) };
}

function applyTimeouts(server, config) {
  server.requestTimeout = config.requestTimeoutMs;
  server.headersTimeout = Math.min(60000, config.requestTimeoutMs);
}

export function createRouter(input, { onRequest, logStore, tokenUsageStore, responseScope = createResponseScope(), onResponseScopeError = () => console.error(JSON.stringify({ event: 'response_scope_error' })), onTokenUsageError = () => console.error(JSON.stringify({ event: 'token_usage_error' })) } = {}) {
  const replay = createReasoningReplay();
  let state = compileState(input);
  // Keep the current successful credential. Only a failure advances the pool;
  // fingerprints keep selection stable across configuration reordering.
  const poolCursors = new Map();
  const mergedAffinity = createMergedAffinity();
  const rotationKey = (model, group, protocol) => JSON.stringify([group.id, protocol, ...poolEntries(group, model, protocol).map(upstream => upstream.id).sort()]);
  function selectRoute(model, group, protocol, fingerprint, key) {
    const routes = availableRoutes(model, group, protocol);
    if (fingerprint) return routes.find(route => routeFingerprint(route, group, key) === fingerprint);
    if (!isMergedGroup(group) || !routes.length) return routes[0];
    const cursorKey = rotationKey(model, group, protocol);
    const selected = routes.find(route => routeFingerprint(route, group, key) === poolCursors.get(cursorKey)) ?? routes[0];
    poolCursors.set(cursorKey, routeFingerprint(selected, group, key));
    return selected;
  }
  let usageUnavailable = false;
  function usageFailed() {
    usageUnavailable = true;
    try { onTokenUsageError(); } catch {}
  }
  // Keep admission/RPM and ownership state across reload; never infer old owners.
  const ingressLimiter = createRequestLimiter();
  const limiter = createRequestLimiter();
  let scopeDown = false;
  function scopeCall(method, ...args) {
    // Only a store with a recovery contract can clear the outage latch. A
    // DELETE already in flight must still deliver its revocation while down.
    if (scopeDown && responseScope.available === true) scopeDown = false;
    if (!scopeDown || (method === 'forget' && responseScope.available === false)) try {
      return responseScope[method](...args);
    } catch (error) {
      if (method === 'require' && error?.status === 404) throw fail(404, 'Response not available for this API key and route', 'not_found_error');
      if (!scopeDown) {
        scopeDown = true;
        try { onResponseScopeError(); } catch {}
      }
    }
    if (method === 'require') throw fail(503, 'Response ownership storage is unavailable', 'api_error');
  }
  const server = http.createServer(async (req, res) => {
    const snapshot = state;
    const { config, keys, redact } = snapshot;
    const requestId = randomUUID();
    const started = Date.now();
    const trace = logStore ? createRequestTrace(req, requestId, started, config, redact) : null;
    let protocol;
    let groupId = null;
    let ledgerIdentity;
    let authKind = null;
    let modelId = null;
    let usageKeyId = null;
    let observedUsage;
    let requestPricing;
    let responseUsageKey;
    let observedResponseState;
    let persistUsage = true;
    let meteredChat = false, chatAdmitted = false, terminalChatUsage;
    let dispatched = false, upstreamStatus;
    let affinityRequested = false;
    let requestBytes = 0, restoredBytes = 0, upstreamBytes = 0, logBodyBudget = false;
    async function settleChat(outcome) {
      try {
        const result = await tokenUsageStore.finishChatStream({
          requestId, outcome, usage: terminalChatUsage, ...(trace && { includeReceipt: true }),
        });
        const state = result?.state ?? outcome;
        if (result?.found === false) return { state: 'unlinked' };
        return result?.receipt ?? { state, pricing: requestPricing, pending: ['missing_usage', 'interrupted'].includes(state) };
      } catch { usageFailed(); return { state: 'failed', pricing: requestPricing }; }
    }
    let releaseIngress;
    let release;
    let terminal = false;
    let terminalError;
    const markError = error => { terminalError ??= error; };
    res.setHeader('x-request-id', requestId);
    res.setHeader('x-amerge-request-id', requestId);
    // finish and close can both fire. Every request releases and reports once,
    // including clients that disconnect before a response has been generated.
    const finalize = () => {
      if (terminal) return;
      terminal = true;
      releaseIngress?.();
      release?.();
      const aborted = !res.writableFinished && !terminalError;
      const status = aborted ? 499 : terminalError?.status ?? res.statusCode;
      const outcome = aborted ? 'aborted' : terminalError?.type ?? (status >= 400 ? 'error' : 'success');
      const time = Date.now();
      const duration = time - started;
      let settlement, completion;
      if (chatAdmitted) {
        if (!dispatched || (upstreamStatus >= 400 && upstreamStatus < 500)) settlement = settleChat('rejected');
        else if (!res.writableFinished || terminalError || !(upstreamStatus >= 200 && upstreamStatus < 300)) settlement = settleChat('interrupted');
        else settlement = settleChat(terminalChatUsage ? 'completed' : 'missing_usage');
      } else if (!meteredChat && tokenUsageStore && usageKeyId && observedUsage && persistUsage) {
        const usage = Object.fromEntries(['inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens']
          .filter(field => Object.hasOwn(observedUsage, field)).map(field => [field, observedUsage[field]]));
        if (Object.keys(usage).length) {
          try {
            settlement = Promise.resolve(tokenUsageStore.record({
              requestId, keyId: usageKeyId, group: groupId, groupUsageIdentity: ledgerIdentity, usage, time,
              ...(requestPricing && { pricing: requestPricing }), ...(responseUsageKey && { responseKey: responseUsageKey }),
              ...(trace && { includeReceipt: true }),
            })).then(result => result?.receipt).catch(() => { usageFailed(); return { state: 'failed' }; });
          } catch { usageFailed(); settlement = { state: 'failed' }; }
        }
      }
      if (responseUsageKey && (observedResponseState || trace) && typeof tokenUsageStore?.completeResponse === 'function') {
        try {
          completion = Promise.resolve(tokenUsageStore.completeResponse({
            responseKey: responseUsageKey, ...observedResponseState, ...(trace && { includeReceipt: true }),
          })).catch(() => { usageFailed(); return { completionFailed: true }; });
        } catch { usageFailed(); completion = { completionFailed: true }; }
      }
      if (trace) {
        const record = trace.finish({
          time, protocol: protocol ?? 'local', status, outcome, durationMs: duration, usage: observedUsage,
          responseStatus: observedResponseState?.status, sentStatus: res.headersSent ? res.statusCode : null,
        });
        if (!state.config.logging.requestIp) {
          delete record.requestIp;
          delete record.ipSource;
        }
        if (logBodyBudget) record.bodyBytes = { request: requestBytes, restored: restoredBytes, upstream: upstreamBytes, limit: config.maxBodyBytes };
        if (affinityRequested) record.affinity = {
          entries: mergedAffinity.size, rejectedBeforeSend: !dispatched, capacityRejections: mergedAffinity.capacityRejections,
        };
        const billing = Promise.all([settlement, completion]).then(([receipt, lifecycle]) => {
          let state = receipt?.state;
          if (lifecycle?.completionFailed) state = 'failed';
          if (!state) {
            if (lifecycle?.pending) state = 'pending';
            else if (!dispatched || status >= 400 || ['failed', 'cancelled'].includes(observedResponseState?.status) ||
                req.method === 'DELETE' || record.endpoint?.endsWith('/input_items')) state = 'not_billed';
            else state = observedUsage ? 'unlinked' : 'missing_usage';
          }
          return { pricing: requestPricing ?? null, ...receipt, ...lifecycle, state };
        });
        logStore.recordRequest(record, billing);
      }
      try { onRequest?.({ requestId, method: req.method, protocol: protocol ?? 'local', status, outcome, durationMs: duration, group: groupId, model: modelId, auth: authKind }); } catch {}
    };
    res.once('finish', finalize);
    res.once('close', finalize);
    let anthropic = false;
    try {
      const deadline = started + config.requestTimeoutMs;
      const health = req.method === 'GET' && req.url.split('?')[0] === '/healthz';
      if (!health) {
        const { maxConcurrent, rpm, perIpMaxConcurrent, perIpRpm } = config.ingressLimits;
        const rules = [];
        if (maxConcurrent || rpm) rules.push({ id: 'global', maxConcurrent, rpm });
        if (perIpMaxConcurrent || perIpRpm) {
          const { ip } = adminClient(req, true, snapshot.ingressPeers);
          rules.push({ id: 'ip:' + ip, maxConcurrent: perIpMaxConcurrent, rpm: perIpRpm });
        }
        if (rules.length) releaseIngress = ingressLimiter.acquire(rules);
      }
      const url = new URL(req.url, 'http://localhost');
      anthropic = req.url.startsWith('/v1beta/') ? 'google' : url.pathname.startsWith('/v1/messages') ? 'anthropic' : null;
      // Never route a normalized dot-segment, escaped separator or authority-form target.
      const rawPath = req.url.split('?')[0];
      if (!rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath !== url.pathname || /%2f|%5c/i.test(rawPath) && rawPath.startsWith('/v1beta/')) throw fail(400, 'Invalid request path');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        if (trace) trace.entry.endpoint = '/healthz';
        json(res, 200, { status: 'ok' }); return;
      }
      const { group, key, keyHash, usageId, tokenLimits, billingLimits } = authenticate(req, keys);
      groupId = group.id;
      ledgerIdentity = group.groupUsageIdentity;
      authKind = group.virtualApiKeys.includes(key) ? 'virtual' : 'apiKey';
      usageKeyId = usageId;
      trace?.identify(group, authKind, keyHash);
      const owner = digest(JSON.stringify([group.id, keyHash]));
      affinityRequested = isMergedGroup(group) && req.headers['idempotency-key'] !== undefined;
      const limits = config.rateLimits.api;
      release = limiter.acquire([
        { id: 'api', maxConcurrent: limits.maxConcurrent, rpm: limits.rpm },
        { id: 'api:key:' + keyHash, maxConcurrent: limits.perKeyMaxConcurrent, rpm: limits.perKeyRpm },
        { id: 'api:group:' + group.id, ...group.rateLimits },
      ]);
      if (terminal || res.destroyed || req.aborted) { release(); return; }
      if (FORBIDDEN.some(k => url.searchParams.has(k))) throw fail(400, 'Upstream routing parameters are not accepted');
      for (const name of url.searchParams.keys()) {
        rejectResourceQuery(name);
        const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (['key','apikey','xgoogapikey','accesstoken','authorization','baseurl','upstreamurl','apibase'].includes(normalized)) throw fail(400, 'Credential and routing query parameters are not accepted');
        if (/previousresponse|conversation|responseid/.test(normalized)) throw fail(400, 'Object references are not accepted in query parameters');
      }
      if (req.method !== 'POST' && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'])) throw fail(400, 'This endpoint does not accept a request body');
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        if (trace) trace.entry.endpoint = '/v1/models';
        const data = group.models.map(model => JSON.parse(redact.text(JSON.stringify(modelMetadata(model, group)))));
        json(res, 200, { object: 'list', data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null }); return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/models/')) {
        let id;
        try { id = decodeURIComponent(url.pathname.slice('/v1/models/'.length)); } catch { throw fail(400, 'Invalid model ID encoding'); }
        const model = group.modelIndex.get(id);
        if (!model) throw fail(404, 'Model not available for this API key', 'not_found_error');
        modelId = model.id;
        trace?.endpoint('/v1/models/:id', { protocol: 'local' }, null, modelId);
        json(res, 200, JSON.parse(redact.text(JSON.stringify(modelMetadata(model, group))))); return;
      }
      const endpoint = endpointFor(req.method, url.pathname);
      protocol = endpoint.protocol;
      const resourceId = endpoint.needsModel ? undefined : url.pathname.split('/')[3];
      trace?.endpoint(url.pathname, endpoint, null, null, resourceId);
      let body;
      let model;
      let parsed;
      if (req.method === 'POST') {
        body = await readBody(req, config.maxBodyBytes, Math.max(1, deadline - Date.now()));
        requestBytes = body.length;
        if (body.length || endpoint.needsModel) {
          try { parsed = JSON.parse(body.toString('utf8')); } catch { throw fail(400, 'Invalid JSON request body'); }
          if (!object(parsed)) throw fail(400, 'Request body must be an object');
          if (FORBIDDEN.some(k => Object.hasOwn(parsed, k))) throw fail(400, 'Upstream routing parameters are not accepted');
          if (endpoint.needsModel) {
            if (protocol === 'google' && Object.hasOwn(parsed, 'model')) throw fail(400, 'Google model is specified in the URL');
            const requestedModel = endpoint.model ?? parsed.model;
            if (typeof requestedModel !== 'string' || !requestedModel) throw fail(400, 'model must be a non-empty string');
            trace?.endpoint(url.pathname, endpoint, parsed, requestedModel);
            model = group.modelIndex.get(requestedModel);
            if (!model) throw fail(404, 'Model not available for this API key', 'not_found_error');
            modelId = model.id;
            if (model.defaults?.[protocol]) parsed = withDefaults(parsed, model.defaults[protocol]);
            parsed = applyReasoningPreset(parsed, model, url.pathname);
            parsed = capOutputTokens(parsed, model, protocol, url.pathname);
            if (model.upstreamModel && protocol !== 'google') parsed = { ...parsed, model: model.upstreamModel };
          }
        }
      }
      let instructionsEcho;
      let route;
      const replayRequest = endpoint.needsModel && ['/v1/responses','/v1/messages','/v1/chat/completions'].includes(url.pathname);
      const replayAffinity = replayRequest && isMergedGroup(group) ? digest(JSON.stringify([owner, model.id, model.upstreamModel, protocol])) : null;
      const toolScope = replayAffinity ? replay.route(replayAffinity, protocol, parsed) : null;
      if (!endpoint.needsModel) {
        const binding = scopeCall('require', owner, resourceId);
        instructionsEcho = binding.instructionsEcho;
        model = group.modelIndex.get(binding.modelId);
        modelId = model?.id ?? null;
        trace?.endpoint(url.pathname, endpoint, parsed, modelId, resourceId);
        route = selectRoute(model, group, protocol, binding.fingerprint, key);
        if (!route || routeFingerprint(route, group, key) !== binding.fingerprint) throw fail(404, 'Response not available for this API key and route', 'not_found_error');
      } else if (protocol === 'responses' && typeof parsed?.previous_response_id === 'string') {
        const binding = scopeCall('require', owner, parsed.previous_response_id);
        route = selectRoute(model, group, protocol, binding.fingerprint, key);
        if (!route) throw fail(404, 'Response not available for this API key and route', 'not_found_error');
      } else if (toolScope) {
        route = availableRoutes(model, group, protocol).find(candidate => reasoningRouteScope(owner, model, protocol, candidate, group, key) === toolScope);
        if (!route) throw fail(409, 'Tool continuation is bound to an unavailable upstream route');
      } else route = selectRoute(model, group, protocol, null, key);
      if (!route) throw fail(400, 'Protocol is not configured for this model and API key');
      if (toolScope && reasoningRouteScope(owner, model, protocol, route, group, key) !== toolScope) throw fail(409, 'Tool continuation conflicts with the previous response route');
      let affinitySelection;
      if (affinityRequested) {
        affinitySelection = mergedAffinity.prepare({ owner, scope: protocol, idempotencyKey: req.headers['idempotency-key'],
          routes: availableRoutes(model, group, protocol), fingerprint: candidate => routeFingerprint(candidate, group, key),
          defaultFingerprint: routeFingerprint(route, group, key),
          preferredFingerprint: toolScope || !endpoint.needsModel || (protocol === 'responses' && typeof parsed?.previous_response_id === 'string')
            ? routeFingerprint(route, group, key) : undefined });
        route = affinitySelection.route;
      }
      let fingerprint = routeFingerprint(route, group, key);
      let replayScope = replayRequest && needsReasoningReplay(model, route)
        ? reasoningRouteScope(owner, model, protocol, route, group, key) : null;
      // Only after scope/route authorization may a lifecycle read address its
      // accounting row. The row itself preserves the original tariff and owner.
      if (resourceId && protocol === 'responses') {
        if (typeof tokenUsageStore?.bindResponse === 'function') responseUsageKey = digest(JSON.stringify([owner, resourceId, fingerprint]));
        else persistUsage = false;
      }
      requestPricing = endpoint.needsModel && !url.pathname.endsWith('/count_tokens') ? model?.pricing : null;
      const currency = requestPricing?.currency;
      const limited = endpoint.needsModel && isUsageLimited(tokenLimits, billingLimits, currency);
      if (parsed) {
        validateReferences(parsed, protocol, endpoint.needsModel, previousId => {
          const binding = scopeCall('require', owner, previousId);
          const previousModel = group.modelIndex.get(binding.modelId);
          const previousRoute = selectRoute(previousModel, group, protocol, binding.fingerprint, key);
          if (!previousRoute || routeFingerprint(previousRoute, group, key) !== binding.fingerprint || binding.fingerprint !== fingerprint) throw fail(404, 'Response not available for this API key and route', 'not_found_error');
        });
        if (!endpoint.needsModel && Object.keys(parsed).length) throw fail(400, 'Response cancel does not accept request parameters');
        // Canonicalize validated JSON so upstreams parse the same values.
        if (endpoint.needsModel && protocol === 'responses' && model.systemPrompt) instructionsEcho = callerInstructions(parsed.instructions);
        if (limited && url.pathname === '/v1/chat/completions') {
          parsed = forceChatStreamUsage(parsed);
          meteredChat = parsed.stream === true;
        }
        const upstreamBody = endpoint.needsModel ? withModelSystemPrompt(parsed, model.systemPrompt, protocol, url.pathname) : parsed;
        function checkSize(bytes) {
          if (bytes > config.maxBodyBytes) {
            logBodyBudget = true;
            throw fail(413, 'Expanded upstream request body exceeds configured limit', 'request_expansion_limit');
          }
        }
        let wire = JSON.stringify(upstreamBody);
        const baseBytes = Buffer.byteLength(wire);
        checkSize(baseBytes);
        if (replayScope) {
          logBodyBudget = true;
          let changed = false;
          const restored = replay.restore(replayScope, protocol, upstreamBody, added => {
            checkSize(baseBytes + restoredBytes + added);
            restoredBytes += added;
            changed = true;
          });
          if (changed) {
            wire = JSON.stringify(restored);
            checkSize(Buffer.byteLength(wire));
          }
        }
        body = Buffer.from(wire);
      }
      if (res.destroyed || req.aborted) return;
      // Retrieval/cancel does not admit another generation. Keep it available
      // after exhaustion so background work can be polled, settled or cancelled.
      if (limited) {
        if (!tokenUsageStore || usageUnavailable || (meteredChat && typeof tokenUsageStore.finishChatStream !== 'function')) throw fail(503, 'Token usage accounting is unavailable', 'token_usage_unavailable');
        const admission = meteredChat ? {requestId, group:groupId, groupUsageIdentity:ledgerIdentity, pricing:requestPricing} : undefined;
        await checkTokenQuota(tokenUsageStore, usageId, tokenLimits, deadline, res, billingLimits, currency, admission, waiting => {
          if (!waiting || terminal || res.destroyed || req.aborted) settleChat('rejected');
          else chatAdmitted = true;
        });
        if (res.destroyed || req.aborted) return;
      }
      let path = url.pathname, search = url.search;
      if (protocol === 'google') {
        const name = (model.upstreamModel ?? model.id).replace(/^models\//, '');
        if (!safeGoogleId(name)) throw fail(400, 'Invalid configured Google upstream model');
        path = '/v1beta/models/' + encodeURIComponent(name) + ':' + endpoint.action;
        if ([...url.searchParams].some(([k,v]) => k !== 'alt' || v !== 'sse' || endpoint.action !== 'streamGenerateContent')) throw fail(400, 'Unsupported Google query parameter');
        search = endpoint.action === 'streamGenerateContent' ? '?alt=sse' : '';
      }
      const originReplayScope = replayScope;
      const candidates = isMergedGroup(group) ? [...new Map(availableRoutes(model, group, protocol).map(candidate => [routeFingerprint(candidate, group, key), candidate])).values()] : [route];
      const firstIndex = candidates.findIndex(candidate => routeFingerprint(candidate, group, key) === fingerprint);
      const attempts = [...candidates.slice(firstIndex), ...candidates.slice(0, firstIndex)];
      const resourcePinned = !endpoint.needsModel || typeof parsed?.previous_response_id === 'string';
      for (let attempt=0; attempt<attempts.length; attempt++) {
      remainingTime(deadline);
      if (res.destroyed || req.aborted) break;
      if (attempt) {
        const next = attempts[attempt];
        const nextFingerprint = routeFingerprint(next, group, key);
        route = next; fingerprint = nextFingerprint;
        replayScope = replayRequest && needsReasoningReplay(model, route) ? reasoningRouteScope(owner, model, protocol, route, group, key) : null;
      }
      const result = await proxy(req, res, upstreamURL(route.baseURL, path, search), body, route, group, key, protocol, config, anthropic, deadline, redact, {
        owner, model, instructionsEcho, markError, replay, replayScope, replayAffinity,
        trace, sentModel: protocol === 'google' ? (model.upstreamModel ?? model.id).replace(/^models\//, '') : parsed?.model,
        meteredRequestId:meteredChat ? requestId : undefined,
        onTerminalChatUsage:meteredChat ? usage => { terminalChatUsage = usage; } : undefined,
        onDispatch: bytes => {
          if (attempt === 0) affinitySelection?.commit();
          else if (affinitySelection) mergedAffinity.advance({owner, scope:protocol, idempotencyKey:req.headers['idempotency-key'], from:routeFingerprint(attempts[attempt-1],group,key), to:fingerprint});
          dispatched = true;
          upstreamBytes = bytes;
          upstreamStatus = undefined;
        },
        onStatus: status => { upstreamStatus = status; },
        onFailure: ({http,status}) => {
          if (!isMergedGroup(group)) return false;
          const cursorKey = rotationKey(model, group, protocol), current = poolCursors.get(cursorKey);
          const next = attempts[(attempt+1)%attempts.length];
          if (current === undefined || current === fingerprint) poolCursors.set(cursorKey, routeFingerprint(next, group, key));
          const safeToRetry = meteredChat ? http && status >= 400 && status < 500 : http || req.headers['idempotency-key'] === undefined;
          return !resourcePinned && !res.headersSent && attempt+1 < attempts.length && safeToRetry;
        },
        onAccepted: attempt && replayScope && originReplayScope && body ? () => replay.adopt(replayScope, protocol, JSON.parse(body), {affinityScope:replayAffinity, rebindFrom:originReplayScope}) : undefined,
        observeResponseState: state => { observedResponseState = state; },
        observeUsage: tokenUsageStore || trace ? usage => { observedUsage = usage; } : undefined,
        observeId: protocol === 'responses' && url.pathname === '/v1/responses' ? id => {
          trace?.observeResponseId(id);
          scopeCall('remember', owner, id, { modelId: model.id, fingerprint, instructionsEcho });
          if (typeof tokenUsageStore?.bindResponse === 'function' && !responseUsageKey) {
            responseUsageKey = digest(JSON.stringify([owner, id, fingerprint]));
            try { Promise.resolve(tokenUsageStore.bindResponse({ responseKey: responseUsageKey, keyId: usageKeyId, group: groupId, groupUsageIdentity: ledgerIdentity, pricing: requestPricing, background: parsed?.background === true })).catch(usageFailed); }
            catch { usageFailed(); }
          }
        } : undefined,
        deleted: resourceId && req.method === 'DELETE' ? () => scopeCall('forget', owner, resourceId) : undefined,
      });
      if (!result?.retry) break;
      }
    } catch (error) { markError(error); req.resume(); sendError(res, error, anthropic); }
  });
  applyTimeouts(server, state.config);
  server.keepAliveTimeout = 5000;
  // In-flight requests retain their immutable routing/credential snapshot.
  server.reload = nextInput => {
    const next = compileState(nextInput, state);
    state = next;
    const rotations = new Set(next.config.groups.filter(isMergedGroup).flatMap(group => group.models.flatMap(model => PROTOCOLS.map(protocol => rotationKey(model, group, protocol)))));
    for (const cursorKey of poolCursors.keys()) {
      if (!rotations.has(cursorKey)) poolCursors.delete(cursorKey);
    }
    applyTimeouts(server, next.config);
    return { groups: next.config.groups.length, models: next.config.groups.reduce((total, group) => total + group.models.length, 0), compiled: next.config };
  };
  return server;
}
