import { PROTOCOLS } from './router.mjs';
import { RATE_LIMIT_DEFAULTS } from './rate-limit.mjs';
import { resolveSecretValue } from './config.mjs';
import { secretRedactor } from './secrets.mjs';

// This projection is for sharing. Raw export and local restore use the original
// file. New application fields require an explicit decision before publication.
const scalar = Symbol('scalar');
const placeholder = '__REDACTED__';
const protocols = new Set(PROTOCOLS);
const authSchemes = new Set(['bearer', 'x-api-key', 'x-goog-api-key']);
const modalities = new Set(['text', 'image', 'audio', 'video']);
const credential = Symbol('credential');
const keyMetadata = Symbol('fingerprint-indexed key metadata');
const fernetEnv = Symbol('fernet environment variable');
const fields = (...names) => Object.fromEntries(names.map(name => [name, scalar]));
const byProtocol = shape => Object.fromEntries(PROTOCOLS.map(name => [name, shape]));
const provenance = fields('contextWindow', 'maxOutputTokens', 'input', 'reasoningEfforts');
const rateLimits = fields('maxConcurrent', 'rpm');
const zstdRequest = fields('enabled', 'level');
const route = { ...fields('baseURL', 'project', 'organization'), auth: authSchemes, upstreamApiKey: credential, zstdRequest };
const model = {
  ...fields('id', 'name', 'upstreamModel', 'contextWindow', 'maxInputTokens', 'maxOutputTokens',
    'reasoningPreset', 'metadataSource', 'responseCompatibility'),
  input: [modalities], availableReasoningEfforts: [scalar], supportedProtocols: [protocols], upstreamIds: [scalar],
  reasoningEfforts: fields('off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'),
  pricing: { currency: new Set(['USD', 'CNY']), ...fields('inputPerMillion', 'cachedInputPerMillion', 'outputPerMillion', 'multiplier') },
  provenance, sourceMetadata: [{ ...fields('system', 'provider', 'sectionLine', 'contextWindow', 'maxOutputTokens'), provenance }],
  fernetKeyEnv: fernetEnv, routes: byProtocol(route),
  defaults: byProtocol({
    ...fields('temperature', 'top_p', 'max_tokens', 'max_output_tokens', 'max_completion_tokens', 'reasoning_effort'),
    reasoning: fields('effort', 'summary'), thinking: fields('type', 'budget_tokens'),
  }),
};
const keyInfo = {
  ...fields('label', 'createdAt', 'expiresAt'),
  tokenLimits: fields('totalTokens', 'inputTokens', 'outputTokens', 'cachedTokens', 'dayTokens'),
  billingLimits: fields('USD', 'CNY'),
};
const group = {
  ...fields('id', 'name', 'note', 'enabled'), type: new Set(['standard', 'merged']),
  apiKeys: [credential], virtualApiKeys: [credential], upstreamApiKey: credential,
  virtualKeyMeta: keyMetadata, apiKeyMeta: keyMetadata, rateLimits, zstdRequest, routes: byProtocol(route), models: [model],
  upstreams: [{ ...fields('id', 'name', 'enabled', 'baseURL', 'project', 'organization'),
    auth: authSchemes, protocol: protocols, apiKeys: [credential], zstdRequest }],
};
const limits = fields('maxConcurrent', 'rpm', 'perIpMaxConcurrent', 'perIpRpm');
const tls = { ...fields('enabled', 'host', 'port'), allowedHosts: [scalar] };
const proxy = { header: scalar, addresses: [scalar] };
const config = {
  ...fields('host', 'port', 'adminHost', 'adminPort', 'adminPublicOrigin', 'accessLog', 'maxBodyBytes',
    'maxResponseBytes', 'upstreamTimeoutMs', 'requestTimeoutMs'),
  adminAllowedHosts: [scalar], adminTrustedProxy: proxy, ingressTrustedProxy: proxy, ingressLimits: limits,
  rateLimits: { api: fields(...Object.keys(RATE_LIMIT_DEFAULTS.api)), admin: fields(...Object.keys(RATE_LIMIT_DEFAULTS.admin)) },
  https: tls, adminHttps: tls, groups: [group],
  audit: { ...fields('enabled', 'ipSource', 'maxEntries', 'maxPromptChars'), trustedProxies: [scalar],
    fields: fields('requestIp', 'inputTokens', 'outputTokens', 'systemPrompt', 'reasoningTokens', 'model', 'group', 'key') },
};

export function redactedConfig(raw, { historical = false } = {}) {
  const secrets = new Set();
  let structuralOnly = false;
  function project(value, shape) {
    if (value === undefined || value === null) return value;
    if (shape === credential) {
      if (historical && typeof value.env === 'string') {
        // The backup contains the variable name, not its value at backup time.
        structuralOnly = true;
        return placeholder;
      }
      const secret = resolveSecretValue(value);
      if (typeof secret === 'string') secrets.add(secret);
      return typeof value.env === 'string' ? { env: value.env } : placeholder;
    }
    if (shape === fernetEnv) {
      if (typeof value !== 'string') return undefined;
      if (historical) {
        structuralOnly = true;
        return placeholder;
      }
      if (process.env[value]) secrets.add(process.env[value]);
      return value;
    }
    if (shape === scalar || shape instanceof Set) return typeof value === 'object' ? undefined : value;
    if (Array.isArray(shape)) {
      if (Array.isArray(value)) return value.map(item => project(item, shape[0])).filter(item => item !== undefined);
      return undefined;
    }
    if (value === false && shape === tls) return false;
    if (typeof value !== 'object' || Array.isArray(value)) return undefined;
    const entries = shape === keyMetadata
      ? Object.keys(value).filter(key => /^[a-f0-9]{16}$/.test(key)).map(key => [key, keyInfo])
      : Object.entries(shape);
    return Object.fromEntries(entries.flatMap(([key, child]) => {
      if (!Object.hasOwn(value, key)) return [];
      const safe = project(value[key], child);
      return safe === undefined ? [] : [[key, safe]];
    }));
  }
  const shareable = project(raw, config);
  const redact = secretRedactor(secrets).text;
  function scrub(value, shape) {
    if (typeof value === 'string') {
      if (structuralOnly && !(shape instanceof Set && shape.has(value))) return placeholder;
      return redact(value);
    }
    if (Array.isArray(value)) return value.map(item => scrub(item, shape[0]));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item], index) => {
      if (shape === keyMetadata) {
        const label = structuralOnly ? String(index + 1) : redact(key);
        return [label, scrub(item, keyInfo)];
      }
      return [key, scrub(item, shape[key])];
    }));
  }
  return scrub(shareable, config);
}
