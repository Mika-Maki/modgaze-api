import { applyModelOptions } from './model-options.mjs';
import { createHash } from 'node:crypto';
import { hasReasoningPreset } from './reasoning-presets.mjs';
import {
  atomicWriteConfig, atomicWriteConfigBytes, createBackup, listBackups, readBackup, removeBackup, readRawConfig, readConfigBytes, validateConfig, validateStartupConfig,
} from './config.mjs';
import { PROTOCOLS } from './router.mjs';
import { normalizeGroupRateLimits, normalizeRateLimits } from './rate-limit.mjs';
import { normalizeMRExpiresAt } from './key-expiry.mjs';
import { normalizeAuditConfig } from './request-audit.mjs';
import { normalizeTokenLimits } from './token-usage.mjs';
import { normalizePricing, normalizeBillingLimits } from './billing.mjs';
import { availableRoutes } from './merged-group.mjs';
import { normalizeZstdRequest } from './request-compression.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);

export class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.detail = detail;
  }
}

export const httpError = (status, message, detail) => new HttpError(status, message, detail);

export function assertSafeKeys(value, path = 'body', depth = 0) {
  if (depth > 64) throw httpError(400, 'JSON 嵌套层级过深');
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) assertSafeKeys(value[index], path + '[' + index + ']', depth + 1);
    return;
  }
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (DANGEROUS.has(key)) throw httpError(400, '请求包含不允许的字段：' + key);
    assertSafeKeys(child, path + '.' + key, depth + 1);
  }
}

export function hashKey(key) {
  return createHash('sha256').update(String(key)).digest('hex').slice(0, 16);
}

export function maskSecret(value) {
  if (value && typeof value === 'object' && typeof value.env === 'string') return 'env:' + value.env;
  if (typeof value !== 'string' || !value) return '';
  if (value.length <= 8) return '•'.repeat(Math.max(4, Math.min(8, value.length)));
  return value.slice(0, 4) + '…' + value.slice(-4);
}

export function describeSecret(value) {
  if (value === undefined || value === null || value === '') return null;
  if (isObject(value) && typeof value.env === 'string') return { set: true, source: 'env', env: value.env, masked: 'env:' + value.env };
  if (typeof value === 'string') return { set: true, source: 'inline', masked: maskSecret(value) };
  return { set: true, source: 'unknown', masked: '••••' };
}

const metaField = field => field === 'virtualApiKeys' ? 'virtualKeyMeta' : 'apiKeyMeta';

export function listGroupKeys(rawGroup, resolvedGroup, field) {
  const rawList = Array.isArray(rawGroup[field]) ? rawGroup[field] : [];
  const resolvedList = Array.isArray(resolvedGroup[field]) ? resolvedGroup[field] : [];
  const meta = isObject(rawGroup[metaField(field)]) ? rawGroup[metaField(field)] : {};
  return rawList.map((entry, index) => {
    const isEnv = isObject(entry) && typeof entry.env === 'string';
    const resolved = resolvedList[index] ?? (typeof entry === 'string' ? entry : '');
    const id = hashKey(resolved);
    const info = isObject(meta[id]) ? meta[id] : {};
    return {
      id,
      source: isEnv ? 'env' : 'inline',
      env: isEnv ? entry.env : null,
      // Virtual keys are the local client credentials and must be copyable.
      // Passthrough keys stay masked in every API response.
      value: field === 'virtualApiKeys' && !isEnv ? entry : null,
      masked: isEnv ? 'env:' + entry.env : maskSecret(resolved),
      label: typeof info.label === 'string' ? info.label : null,
      createdAt: typeof info.createdAt === 'string' ? info.createdAt : null,
      ...(field === 'virtualApiKeys' ? {
        expiresAt: normalizeMRExpiresAt(info.expiresAt), tokenLimits: normalizeTokenLimits(info.tokenLimits),
        billingLimits: normalizeBillingLimits(info.billingLimits),
      } : {}),
    };
  });
}

function sanitizeModel(model, group) {
  const routes = {};
  for (const protocol of PROTOCOLS) {
    const route = model.routes?.[protocol];
    if (!route) continue;
    routes[protocol] = {
      baseURL: route.baseURL,
      zstdRequest: route.zstdRequest ? normalizeZstdRequest(route.zstdRequest) : null,
      auth: route.auth ?? null,
      project: route.project ?? null,
      organization: route.organization ?? null,
      key: describeSecret(route.upstreamApiKey),
    };
  }
  return {
    id: model.id,
    name: model.name ?? null,
    upstreamModel: model.upstreamModel ?? null,
    systemPrompt: model.systemPrompt ?? null,
    pricing: normalizePricing(model.pricing),
    responseCompatibility: model.responseCompatibility ?? false,
    fernetKeyEnv: model.fernetKeyEnv ?? null,
    contextWindow: model.contextWindow ?? null,
    maxInputTokens: model.maxInputTokens ?? null,
    maxOutputTokens: model.maxOutputTokens ?? null,
    input: model.input ?? null,
    reasoningPreset: model.reasoningPreset ?? null,
    // Preserve custom levels in the editor even while a preset is active.
    reasoningEfforts: model.reasoningEfforts ?? null,
    availableReasoningEfforts: model.availableReasoningEfforts ?? null,
    supportedProtocols: model.supportedProtocols ?? null,
    defaults: model.defaults ?? null,
    metadataSource: model.metadataSource ?? null,
    providerCompat: model.providerCompat ?? null,
    routes,
    upstreamIds: model.upstreamIds ?? [],
    effectiveProtocols: PROTOCOLS.filter(protocol => availableRoutes(model, group, protocol).length),
    hasProvenance: Boolean(model.provenance || model.sourceMetadata),
  };
}

export function sanitizeGroup(rawGroup, resolvedGroup) {
  const routes = {};
  for (const protocol of PROTOCOLS) {
    const route = rawGroup.routes?.[protocol];
    if (!route) continue;
    routes[protocol] = {
      baseURL: route.baseURL,
      zstdRequest: route.zstdRequest ? normalizeZstdRequest(route.zstdRequest) : null,
      auth: route.auth ?? (protocol === 'google' ? 'x-goog-api-key' : protocol === 'messages' ? 'x-api-key' : 'bearer'),
      project: route.project ?? null,
      organization: route.organization ?? null,
      key: describeSecret(route.upstreamApiKey),
    };
  }
  const models = (rawGroup.models ?? []).map(model => sanitizeModel(model, rawGroup));
  const virtualKeys = listGroupKeys(rawGroup, resolvedGroup, 'virtualApiKeys');
  const apiKeys = listGroupKeys(rawGroup, resolvedGroup, 'apiKeys');
  const protocols = PROTOCOLS.filter(protocol => routes[protocol] || rawGroup.models?.some(model =>
    availableRoutes(model, rawGroup, protocol, { ignoreSupported: true }).length));
  const upstreams = (rawGroup.upstreams ?? []).map(upstream => {
    const resolved = resolvedGroup.upstreams?.find(item => item.id === upstream.id) ?? upstream;
    return {
      id: upstream.id, name: upstream.name ?? upstream.id, protocol: upstream.protocol,
      zstdRequest: upstream.zstdRequest ? normalizeZstdRequest(upstream.zstdRequest) : null,
      baseURL: upstream.baseURL, auth: upstream.auth ?? (upstream.protocol === 'google' ? 'x-goog-api-key' : upstream.protocol === 'messages' ? 'x-api-key' : 'bearer'),
      project: upstream.project ?? null,
      organization: upstream.organization ?? null,
      enabled: upstream.enabled !== false,
      apiKeys: (upstream.apiKeys ?? []).map((key, index) => ({
        id: hashKey(resolved.apiKeys?.[index] ?? key), ...describeSecret(key),
      })),
      keyCount: upstream.apiKeys?.length ?? 0,
    };
  });
  return {
    id: rawGroup.id,
    type: rawGroup.type ?? 'standard',
    name: typeof rawGroup.name === 'string' && rawGroup.name ? rawGroup.name : rawGroup.id,
    note: typeof rawGroup.note === 'string' ? rawGroup.note : '',
    enabled: rawGroup.enabled !== false,
    zstdRequest: rawGroup.zstdRequest ? normalizeZstdRequest(rawGroup.zstdRequest) : null,
    rateLimits: normalizeGroupRateLimits(rawGroup.rateLimits),
    upstreamKey: describeSecret(rawGroup.upstreamApiKey),
    routes,
    upstreams,
    models,
    virtualKeys,
    apiKeys,
    protocols,
    counts: {
      models: models.length,
      routes: Object.keys(routes).length,
      virtualKeys: virtualKeys.length,
      apiKeys: apiKeys.length,
      upstreams: upstreams.length,
      upstreamKeys: upstreams.reduce((count, upstream) => count + upstream.keyCount, 0),
    },
  };
}

export function sanitizeSettings(raw, compiled, runtime = {}) {
  return {
    host: compiled.host,
    port: compiled.port,
    adminPort: runtime.adminPort ?? null,
    configuredAdminPort: Number.isInteger(raw.adminPort) ? raw.adminPort : (runtime.adminPort ?? 8788),
    maxBodyBytes: compiled.maxBodyBytes,
    maxResponseBytes: compiled.maxResponseBytes ?? 256 * 1024 * 1024,
    rateLimits: normalizeRateLimits(compiled.rateLimits ?? raw.rateLimits),
    upstreamTimeoutMs: compiled.upstreamTimeoutMs,
    requestTimeoutMs: compiled.requestTimeoutMs,
    accessLog: compiled.accessLog === true,
    legacyZstd: Boolean(raw.zstdRequestOrigins?.length),
    audit: normalizeAuditConfig(compiled.audit ?? raw.audit),
    groups: raw.groups.length,
    activeGroups: raw.groups.filter(group => group.enabled !== false).length,
    models: raw.groups.reduce((total, group) => total + (group.models?.length ?? 0), 0),
    configPath: runtime.configPath ?? null,
    runDir: runtime.runDir ?? null,
    authFile: runtime.authFile ?? null,
  };
}

export function friendlyError(error) {
  const raw = error instanceof Error ? error.message : String(error);
  const table = [
    [/Invalid group type/i, '分组类型必须是 standard 或 merged'],
    [/MergedGroup|upstream pool|upstreamIds/i, '共享池配置无效：检查上游 ID、协议、URL、密钥，以及模型绑定的可用上游'],
    [/At least one key group is required/i, '至少保留一个上游分组'],
    [/Invalid or duplicate group id/i, '分组 ID 为空或重复'],
    [/Invalid group enabled flag/i, '分组启用状态必须是布尔值'],
    [/requires Node.js with Zstandard support/i, '当前 Node.js 缺少 Zstandard 支持，请升级 Node.js 后再启用压缩'],
    [/zstdRequestOrigins|upstreamFallbacks|zstdRequestFallbacks/i, '请检查上游地址和备用映射，使用完整的 HTTPS 源并避免链式切换'],
    [/zstdRequest/i, 'Zstd 请求压缩需要布尔开关 enabled，level 可设为 1–22 的整数'],
    [/Group requires apiKeys or virtualApiKeys/i, '分组至少需要一个访问密钥（虚拟 Key 或直通 Key）'],
    [/new keys require a future expiry/i, '新密钥的 Expires At 必须晚于当前时间'],
    [/Invalid MR (?:Expires at|expiry metadata)/i, 'MR Expires at 无效，请提供带时区的日期时间；留空表示永不过期'],
    [/Invalid API key/i, '访问密钥格式无效：不能为空或包含空白字符'],
    [/Duplicate API key across groups/i, '访问密钥与其他分组重复；同一密钥只能属于一个分组'],
    [/Invalid upstreamApiKey/i, '上游 API Key 格式无效'],
    [/Invalid group routes/i, '分组路由格式无效'],
    [/Unknown route protocol/i, '包含未知协议的分组路由'],
    [/Invalid route auth/i, '路由鉴权方式只能是 bearer 或 x-api-key'],
    [/Invalid route upstreamApiKey/i, '路由级上游 Key 格式无效'],
    [/Invalid route/i, '路由格式无效'],
    [/Invalid baseURL/i, '上游 Base URL 格式无效'],
    [/Unsafe baseURL/i, 'Base URL 不安全：只允许 http/https，且不能包含用户名、密码、查询参数或锚点'],
    [/Virtual API keys require an upstreamApiKey on every group route/i, '使用虚拟 Key 时，每个分组路由都必须配置上游 API Key'],
    [/Virtual API keys require an upstreamApiKey on every effective route/i, '使用虚拟 Key 时，每个模型实际使用的路由都必须配置上游 API Key'],
    [/Group requires models/i, '分组至少需要一个模型'],
    [/Invalid or duplicate model id/i, '模型 ID 为空或重复'],
    [/Invalid upstreamModel/i, '上游模型名格式无效'],
    [/Invalid model defaults/i, '模型 defaults 必须是 JSON 对象'],
    [/Invalid protocol defaults/i, '模型 defaults 只能包含 chat/responses/messages，且不能覆盖 model 或路由字段'],
    [/Unknown model route protocol/i, '模型路由包含未知协议'],
    [/Model has no available route/i, '模型没有可用的协议路由'],
    [/Invalid listen address/i, '监听地址或端口无效'],
    [/Invalid maxBodyBytes/i, '最大请求体大小无效'],
    [/Invalid maxResponseBytes/i, '最大响应体大小无效'],
    [/requestAudit\.trustedProxies/i, '审计可信代理必须是精确 IP 地址，不接受 CIDR、主机名或端口'],
    [/requestAudit\.maxEntries/i, '审计内存条数必须在 1–2000 之间'],
    [/requestAudit\.maxPromptChars/i, '审计 System Prompt 字符上限必须在 1–65536 之间'],
    [/requestAudit/i, '审计配置无效：检查字段名称、布尔开关及 IP 来源'],
    [/rateLimits/i, '限流配置无效：仅支持已知字段及有效的非负安全整数'],
    [/tokenLimits|token limits/i, 'Token 限额无效：仅支持已知字段及有效的非负安全整数，0 表示不限'],
    [/Invalid requestTimeoutMs/i, '总请求超时无效'],
    [/Invalid upstreamTimeoutMs/i, '上游空闲超时无效'],
    [/Upstream credential must not be a virtual API key/i, '上游 Key 不能与虚拟 Key 相同'],
    [/Required API key environment variable is missing/i, '密钥环境变量未设置，无法解析配置'],
    [/Config must have mode 0600/i, '配置文件权限必须为 0600（chmod 600 config/local.json）'],
    [/Admin password file must have mode 0600/i, '管理员密码文件权限必须为 0600'],
    [/Invalid configuration JSON/i, '配置文件不是合法 JSON'],
  ];
  for (const [pattern, replacement] of table) {
    const match = raw.match(pattern);
    if (match) return { message: typeof replacement === 'function' ? replacement(match) : replacement, detail: null };
  }
  return { message: '操作失败，请在本机检查配置或服务日志', detail: null };
}

export function assertGroupId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    throw httpError(400, '分组 ID 只能包含字母、数字、点、下划线和短横线，长度 1-64，且不能以符号开头');
  }
  return id;
}

export function assertModelId(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id) || /\s/.test(id)) {
    throw httpError(400, '模型 ID 不能为空、不能包含空白或控制字符，长度不超过 200');
  }
  return id;
}

export function assertLabel(label) {
  if (label === undefined || label === null) return null;
  if (typeof label !== 'string' || label.length > 80) throw httpError(400, '标签必须是不超过 80 字符的文本');
  return label.trim();
}

export function assertNote(note) {
  if (note === undefined || note === null) return '';
  if (typeof note !== 'string' || note.length > 4000) throw httpError(400, '备注不能超过 4000 字符');
  return note;
}

export function normalizeSecret(value, name = '密钥') {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'string') {
    if (value.length > 4096 || /[\r\n\u0000]/.test(value)) throw httpError(400, name + '格式无效');
    return value;
  }
  if (isObject(value) && typeof value.env === 'string') {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value.env)) throw httpError(400, '环境变量名无效');
    return { env: value.env };
  }
  throw httpError(400, name + '必须是字符串、{env: "NAME"} 或 null');
}

// Omission preserves a saved setting. Explicit null removes the override.
export function updateZstdRequest(target, value) {
  if (value === undefined) return;
  if (value === null) delete target.zstdRequest;
  else {
    try { target.zstdRequest = normalizeZstdRequest(value, target.zstdRequest); }
    catch (error) { throw httpError(400, friendlyError(error).message); }
  }
}

export function normalizeRoute(route, existing, name = '路由') {
  if (route === null) return null;
  if (!isObject(route)) throw httpError(400, name + '必须是 JSON 对象');
  const merged = existing ? structuredClone(existing) : {};
  updateZstdRequest(merged, route.zstdRequest);
  if (route.baseURL !== undefined) {
    if (typeof route.baseURL !== 'string' || !route.baseURL.trim()) throw httpError(400, 'Base URL 不能为空');
    merged.baseURL = route.baseURL.trim();
  }
  if (route.auth !== undefined) {
    if (route.auth === null) delete merged.auth;
    else if (['bearer', 'x-api-key', 'x-goog-api-key'].includes(route.auth)) merged.auth = route.auth;
    else throw httpError(400, '鉴权方式只能是 bearer、x-api-key 或 x-goog-api-key');
  }
  for (const field of ['project', 'organization']) {
    if (route[field] === undefined) continue;
    if (route[field] === null || route[field] === '') delete merged[field];
    else if (typeof route[field] !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(route[field])) throw httpError(400, field + ' 必须是 1–256 个可打印 ASCII 字符（不含空格）');
    else merged[field] = route[field];
  }
  const key = normalizeSecret(route.upstreamApiKey, '路由级上游 Key');
  if (key !== undefined) {
    if (key === null) delete merged.upstreamApiKey;
    else merged.upstreamApiKey = key;
  }
  if (!merged.baseURL) throw httpError(400, '路由必须包含 Base URL');
  return merged;
}

// A whole-pool edit retains keys by opaque ID; secret values never round-trip
// through the browser. Omitted apiKeys preserves the existing entry's keys.
export function normalizeUpstreams(values, existing = [], resolved = existing) {
  if (!Array.isArray(values) || !values.length) throw httpError(400, '共享池至少需要一个上游');
  const seen = new Set();
  return values.map(value => {
    if (!isObject(value)) throw httpError(400, '上游必须是 JSON 对象');
    const id = assertGroupId(value.id);
    if (seen.has(id)) throw httpError(400, '上游 ID 重复：' + id);
    seen.add(id);
    const previous = existing.find(item => item.id === id);
    const oldResolved = resolved.find(item => item.id === id) ?? previous;
    const upstream = previous ? structuredClone(previous) : { id };
    if (value.protocol !== undefined) upstream.protocol = value.protocol;
    if (!PROTOCOLS.includes(upstream.protocol)) throw httpError(400, '上游协议无效');
    if (value.name !== undefined) {
      if (typeof value.name !== 'string' || value.name.length > 80) throw httpError(400, '上游名称不能超过 80 字符');
      upstream.name = value.name.trim();
    }
    if (value.enabled !== undefined) {
      if (typeof value.enabled !== 'boolean') throw httpError(400, 'enabled 必须是布尔值');
      upstream.enabled = value.enabled;
    }
    const route = normalizeRoute({
      baseURL: value.baseURL, auth: value.auth, project: value.project, organization: value.organization,
      zstdRequest: value.zstdRequest,
    }, upstream);
    upstream.baseURL = route.baseURL;
    if (route.auth) upstream.auth = route.auth;
    else delete upstream.auth;
    for (const field of ['project', 'organization', 'zstdRequest']) {
      if (route[field] !== undefined) upstream[field] = route[field];
      else delete upstream[field];
    }
    if (value.apiKeys !== undefined) {
      if (!Array.isArray(value.apiKeys)) throw httpError(400, 'apiKeys 必须是数组');
      upstream.apiKeys = value.apiKeys.map(key => {
        if (isObject(key) && Object.hasOwn(key, 'id')) {
          const index = oldResolved?.apiKeys?.findIndex(secret => hashKey(secret) === key.id) ?? -1;
          if (index < 0) throw httpError(409, '共享池密钥已变化，请刷新后重试');
          return structuredClone(previous.apiKeys[index]);
        }
        const normalized = normalizeSecret(key, '上游 API Key');
        if (!normalized) throw httpError(400, '上游 API Key 不能为空');
        return normalized;
      });
    }
    if (!upstream.apiKeys?.length) throw httpError(400, '每个上游至少配置一个 API Key');
    return upstream;
  });
}

export function normalizeModel(body, existing = null) {
  assertSafeKeys(body);
  if (!isObject(body)) throw httpError(400, '模型必须是一个 JSON 对象');
  const model = existing ? structuredClone(existing) : {};
  if (body.id !== undefined) model.id = assertModelId(body.id);
  else if (!existing) throw httpError(400, '模型 ID 不能为空');
  if (body.upstreamIds !== undefined) {
    if (body.upstreamIds === null) delete model.upstreamIds;
    else if (!Array.isArray(body.upstreamIds) || body.upstreamIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id))) throw httpError(400, 'upstreamIds 必须是上游 ID 数组');
    else model.upstreamIds = [...new Set(body.upstreamIds)];
  }

  try { applyModelOptions(model, body); } catch (error) { throw httpError(400, error.message); }
  const optionalStrings = ['name', 'upstreamModel', 'metadataSource'];
  for (const field of optionalStrings) {
    if (body[field] === undefined) continue;
    if (body[field] === null || body[field] === '') delete model[field];
    else if (typeof body[field] !== 'string' || body[field].length > 500) throw httpError(400, field + ' 必须是不超过 500 字符的文本');
    else model[field] = body[field];
  }
  for (const field of ['contextWindow', 'maxInputTokens', 'maxOutputTokens']) {
    if (body[field] === undefined) continue;
    if (body[field] === null) delete model[field];
    else if (!Number.isSafeInteger(body[field]) || body[field] <= 0) throw httpError(400, field + ' 必须是正整数，或留空表示不限制');
    else model[field] = body[field];
  }
  if (body.input !== undefined) {
    if (body.input === null) delete model.input;
    else if (!Array.isArray(body.input) || body.input.some(item => typeof item !== 'string' || !item)) throw httpError(400, 'input 必须是字符串数组');
    else model.input = [...new Set(body.input)];
  }
  if (body.supportedProtocols !== undefined) {
    if (body.supportedProtocols === null) delete model.supportedProtocols;
    else if (!Array.isArray(body.supportedProtocols) || body.supportedProtocols.some(protocol => !PROTOCOLS.includes(protocol))) throw httpError(400, 'supportedProtocols 只能包含：' + PROTOCOLS.join('、'));
    else model.supportedProtocols = [...new Set(body.supportedProtocols)];
  }
  if (body.reasoningPreset !== undefined) {
    if (body.reasoningPreset === null) delete model.reasoningPreset;
    else if (hasReasoningPreset(body.reasoningPreset)) model.reasoningPreset = body.reasoningPreset;
    else throw httpError(400, '未知思考预设，可选 openai-standard 或 openai-light');
  }
  for (const field of ['reasoningEfforts', 'availableReasoningEfforts', 'providerCompat', 'provenance', 'sourceMetadata']) {
    if (body[field] === undefined) continue;
    if (body[field] === null) delete model[field];
    else if (!isObject(body[field]) && !Array.isArray(body[field])) throw httpError(400, field + ' 必须是 JSON 对象或数组');
    else model[field] = structuredClone(body[field]);
  }
  if (body.defaults !== undefined) {
    if (body.defaults === null) delete model.defaults;
    else if (!isObject(body.defaults)) throw httpError(400, 'defaults 必须是 JSON 对象');
    else model.defaults = structuredClone(body.defaults);
  }
  if (body.routes !== undefined) {
    if (!isObject(body.routes)) throw httpError(400, 'routes 必须是 JSON 对象');
    for (const [protocol, route] of Object.entries(body.routes)) {
      if (!PROTOCOLS.includes(protocol)) throw httpError(400, '未知协议：' + protocol);
      if (route === null) {
        if (model.routes) delete model.routes[protocol];
      } else {
        model.routes ??= {};
        model.routes[protocol] = normalizeRoute(route, model.routes[protocol], protocol + ' 路由');
      }
    }
    if (model.routes && !Object.keys(model.routes).length) delete model.routes;
  }
  return model;
}

export function groupById(raw, id) {
  const group = (raw.groups ?? []).find(item => item.id === id);
  if (!group) throw httpError(404, '分组不存在：' + id);
  return group;
}

export function resolvedGroupById(resolved, id) {
  return (resolved.groups ?? []).find(item => item.id === id) ?? null;
}

export function groupPayload(result, id) {
  const rawGroup = result.raw.groups.find(item => item.id === id);
  if (!rawGroup) return null;
  const resolvedGroup = resolvedGroupById(result.resolved, id) ?? rawGroup;
  return sanitizeGroup(rawGroup, resolvedGroup);
}

export function findKeyEntry(rawGroup, resolvedGroup, field, keyId) {
  const rawList = Array.isArray(rawGroup[field]) ? rawGroup[field] : [];
  const resolvedList = Array.isArray(resolvedGroup[field]) ? resolvedGroup[field] : [];
  const index = rawList.findIndex((entry, position) => hashKey(resolvedList[position] ?? (typeof entry === 'string' ? entry : '')) === keyId);
  if (index === -1) throw httpError(404, '访问密钥不存在或已被轮换');
  return { index, entry: rawList[index], resolved: resolvedList[index] };
}

export function setKeyLabel(rawGroup, field, keyId, label) {
  const metaName = metaField(field);
  rawGroup[metaName] ??= {};
  if (label) rawGroup[metaName][keyId] = { ...(rawGroup[metaName][keyId] ?? {}), label, createdAt: rawGroup[metaName][keyId]?.createdAt ?? new Date().toISOString() };
  else if (rawGroup[metaName][keyId]) delete rawGroup[metaName][keyId].label;
  if (!Object.keys(rawGroup[metaName]).length) delete rawGroup[metaName];
}

export function recordKeyMeta(rawGroup, field, resolvedKey, label) {
  const metaName = metaField(field);
  rawGroup[metaName] ??= {};
  rawGroup[metaName][hashKey(resolvedKey)] = {
    ...(rawGroup[metaName][hashKey(resolvedKey)] ?? {}),
    ...(label ? { label } : {}),
    createdAt: new Date().toISOString(),
  };
}

export function removeKeyMeta(rawGroup, field, keyId) {
  const metaName = metaField(field);
  if (rawGroup[metaName]?.[keyId]) {
    delete rawGroup[metaName][keyId];
    if (!Object.keys(rawGroup[metaName]).length) delete rawGroup[metaName];
  }
}

export class ConfigStore {
  #expiryCache = null;

  constructor({ configPath, backupDir, reload }) {
    this.configPath = configPath;
    this.backupDir = backupDir;
    this.reload = reload;
    this.chain = Promise.resolve();
    this.revision = 0;
    this.lastApplied = null;
  }

  async read() {
    const raw = await readRawConfig(this.configPath);
    const validated = validateConfig(raw);
    const snapshot = { raw, resolved: validated.resolved, compiled: validated.compiled, summary: validated.summary };
    // The first read initializes the running configuration. Later disk reads
    // may contain external edits that have not been applied to the router.
    this.lastApplied ??= structuredClone(snapshot);
    return snapshot;
  }

  readVersioned() {
    // Wait for writes (including reload/rollback) and capture the revision in
    // the same queue slot as the configuration it describes.
    return this.enqueue(async () => ({ ...await this.read(), revision: this.revision }));
  }

  reloadCurrent() {
    return this.enqueue(async () => {
      this.#expiryCache = null;
      const snapshot = await this.read();
      await validateStartupConfig(snapshot.raw, this.configPath, this.startupOptions);
      await this.reload(snapshot.resolved);
      this.lastApplied = structuredClone(snapshot);
      this.revision += 1;
      return { ...snapshot, revision: this.revision };
    });
  }

  enqueue(task) {
    const next = this.chain.then(task, task);
    this.chain = next.then(() => {}, () => {});
    return next;
  }

  async apply(raw, before, label, previousBytes) {
    this.#expiryCache = null;
    const previousRuntime = this.lastApplied ?? before;
    let validated;
    try { validated = await validateStartupConfig(raw, this.configPath, this.startupOptions); }
    catch (error) { throw httpError(400, friendlyError(error).message); }
    const { resolved, compiled, summary } = validated;
    const backup = await createBackup(this.configPath, this.backupDir, { label }).catch(error => {
      throw httpError(500, '无法创建配置备份，已取消写入');
    });
    await atomicWriteConfig(this.configPath, raw);
    try {
      await this.reload(resolved);
    } catch (error) {
      let rolledBack = true;
      try {
        if (previousBytes !== undefined) await atomicWriteConfigBytes(this.configPath, previousBytes);
        else await atomicWriteConfig(this.configPath, before.raw);
      } catch { rolledBack = false; }
      if (previousRuntime) {
        try { await this.reload(previousRuntime.resolved); } catch { rolledBack = false; }
      }
      throw httpError(500, rolledBack ? '配置已回滚：路由热重载失败' : '路由热重载失败，配置回滚未完成，请在本机检查备份与服务状态');
    }
    this.lastApplied = structuredClone({ raw, resolved, compiled, summary });
    this.revision += 1;
    return { raw, resolved, compiled, summary, backup };
  }

  update(mutator, { label = 'update' } = {}) {
    return this.enqueue(async () => {
      const before = await this.read();
      const raw = structuredClone(before.raw);
      const result = await mutator(raw, before);
      if (result === false) return { unchanged: true, before };
      const saved = await this.apply(raw, before, label);
      return { ...saved, before };
    });
  }

  async removeExpiredMRKeys(now = Date.now()) {
    if (!Number.isFinite(now)) throw new Error('Invalid MR expiry cleanup time');
    return this.enqueue(async () => {
      const cached = await this.#readMaintenanceConfig();
      if (now < cached.nextExpiry) {
        // Keep the public snapshot detached without cloning it for maintenance.
        let detached;
        return { unchanged: true, removed: [], nextExpiry: cached.nextExpiry, get before() { return detached ??= structuredClone(cached.before); } };
      }
      const before = cached.before, raw = structuredClone(before.raw), removed = [];
      const resolvedGroups = new Map(before.resolved.groups.map(group => [group.id, group]));
      for (const group of raw.groups) {
        const resolved = resolvedGroups.get(group.id);
        for (let index = (group.virtualApiKeys?.length ?? 0) - 1; index >= 0; index--) {
          const key = resolved?.virtualApiKeys?.[index];
          if (typeof key !== 'string') continue;
          const keyId = hashKey(key);
          const expiry = normalizeMRExpiresAt(group.virtualKeyMeta?.[keyId]?.expiresAt);
          if (expiry === null || Date.parse(expiry) > now) continue;
          group.virtualApiKeys.splice(index, 1);
          removeKeyMeta(group, 'virtualApiKeys', keyId);
          removed.push({ group: group.id, keyId });
        }
        // Keep empty groups editable, but unable to accept traffic.
      }
      const saved = await this.apply(raw, before, 'key.expire');
      let nextExpiry = Infinity;
      for (const group of saved.compiled.groups) {
        for (const expiry of group.virtualKeyExpirations.values()) nextExpiry = Math.min(nextExpiry, expiry);
      }
      return { ...saved, before, removed, nextExpiry };
    });
  }

  // Callers serialize this with writes using enqueue, just like read(). Only
  // the small, detached limits object escapes the shared maintenance cache.
  async readRateLimits() {
    const cached = await this.#readMaintenanceConfig();
    return normalizeRateLimits(cached.before.compiled.rateLimits);
  }

  async #readMaintenanceConfig() {
    try {
      // Keep secure open/fstat/read checks and byte comparisons on every read;
      // filesystem timestamps alone cannot safely identify unchanged content.
      const bytes = await readConfigBytes(this.configPath);
      let cached = this.#expiryCache;
      if (!cached || !cached.bytes.equals(bytes) || cached.environment.some(([name, value]) => process.env[name] !== value)) {
        this.#expiryCache = null;
        const raw = JSON.parse(bytes.toString('utf8'));
        const before = { raw, ...validateConfig(raw) };
        this.lastApplied ??= structuredClone(before);
        let nextExpiry = Infinity;
        for (const group of before.compiled.groups) {
          for (const expiry of group.virtualKeyExpirations.values()) nextExpiry = Math.min(nextExpiry, expiry);
        }
        const environment = new Map();
        const track = value => {
          if (isObject(value) && typeof value.env === 'string') environment.set(value.env, process.env[value.env]);
        };
        for (const group of raw.groups) {
          for (const value of [...(group.apiKeys ?? []), ...(group.virtualApiKeys ?? []), group.upstreamApiKey]) track(value);
          for (const upstream of group.upstreams ?? []) for (const value of upstream.apiKeys ?? []) track(value);
          for (const route of Object.values(group.routes ?? {})) track(route.upstreamApiKey);
          for (const model of group.models) for (const route of Object.values(model.routes ?? {})) track(route.upstreamApiKey);
        }
        cached = this.#expiryCache = { bytes, before, nextExpiry, environment: [...environment] };
      }
      return cached;
    } catch (error) {
      this.#expiryCache = null;
      throw error;
    }
  }

  replace(raw, { label = 'replace' } = {}) {
    return this.enqueue(async () => {
      // IO, permissions and symlink errors must still fail closed. Only parsing
      // and validation may fall back to the last applied configuration.
      const previousBytes = await readConfigBytes(this.configPath);
      let before;
      try {
        const previousRaw = JSON.parse(previousBytes.toString('utf8'));
        before = { raw: previousRaw, ...validateConfig(previousRaw) };
      } catch { before = this.lastApplied; }
      const saved = await this.apply(raw, before, label, previousBytes);
      return { ...saved, before };
    });
  }

  async snapshot() {
    return await this.readVersioned();
  }

  async listBackups() {
    return await listBackups(this.backupDir);
  }

  async createBackup(label = 'manual') {
    return await this.enqueue(() => createBackup(this.configPath, this.backupDir, { label }));
  }

  async readBackup(name) {
    const raw = await readBackup(this.backupDir, name);
    const validated = validateConfig(raw);
    return { raw, ...validated };
  }

  async restoreBackup(name) {
    const backup = await this.readBackup(name);
    const saved = await this.replace(backup.raw, { label: 'restore' });
    return { ...saved, restoredFrom: name };
  }

  async removeBackup(name) {
    await removeBackup(this.backupDir, name);
  }
}
