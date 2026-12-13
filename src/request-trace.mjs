import { createHash } from 'node:crypto';
import { redactFernet } from './response-privacy.mjs';
import { logClient } from './log-config.mjs';

const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0, 16);

// Only request identifiers and model names belong here. Never copy a header
// collection, path/query from the wire, error message or generation payload.
export function logText(value, redact, limit = 256) {
  if (typeof value !== 'string' || !value || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) return null;
  const clean = redactFernet(redact.text(value));
  if (clean !== value || /(?:\bBearer\s|\b(?:sk|mr|sess)-[A-Za-z0-9_-]{12,})/i.test(clean)) return null;
  return clean;
}

export function createRequestTrace(req, requestId, startedAt, config, redact) {
  const clean = value => logText(value, redact);
  const identifier = value => typeof value === 'string' && /^[\w.:@/+~-]{1,256}={0,2}$/.test(value) ? clean(value) : null;
  const attempts = [];
  const entry = {
    kind: 'request', requestId, startedAt, method: req.method,
    clientRequestId: identifier(req.headers['x-request-id']),
    clientHeaderId: identifier(req.headers['request-id']),
    platformRequestId: identifier(req.headers['x-aihub-request-id']),
    ...logClient(req, config.logging),
    attempts,
  };
  function identify(group, auth, keyHash) {
    // TODO (AIHub Supplier): link a verified supplier/caller identity when that
    // integration exists. A shared client key identifies a credential, not a person.
    entry.group = clean(group.id);
    entry.auth = auth;
    entry.key = keyHash.slice(0, 16);
  }
  function endpoint(path, route, body, modelId, resourceId) {
    entry.protocol = route.protocol;
    entry.endpoint = route.protocol === 'google' ? '/v1beta/models/:model:' + route.action
      : resourceId ? path.replace('/' + resourceId, '/:id') : path;
    entry.model = clean(modelId);
    entry.stream = route.protocol === 'google' ? route.action === 'streamGenerateContent' : body?.stream === true;
    if (resourceId) entry.responseId = identifier(resourceId);
    if (body?.previous_response_id) entry.previousResponseId = identifier(body.previous_response_id);
    if (body?.background === true) entry.background = true;
  }
  function beginAttempt({ destination, route, upstreamKey, backup, forwardedId, sentModel }) {
    const attempt = {
      startedAt: Date.now(), upstream: clean(route.upstreamId), origin: clean(destination.origin),
      upstreamKey: fingerprint(upstreamKey), backup, sentRequestId: identifier(forwardedId),
      status: null, requestId: null, headerId: null,
    };
    attempts.push(attempt);
    entry.forwardedModel = clean(sentModel);
    return {
      headers(response) {
        attempt.status = response.statusCode;
        attempt.headersMs = Date.now() - attempt.startedAt;
        attempt.requestId = identifier(response.headers['x-request-id']);
        attempt.headerId = identifier(response.headers['request-id']);
      },
      finish(result, error) {
        attempt.durationMs ??= Date.now() - attempt.startedAt;
        if (error) attempt.error = error.type ?? 'api_error';
        if (result?.fallback) attempt.next = 'fallback';
        if (result?.retry) attempt.next = 'retry';
      },
    };
  }
  function observeMetadata(doc) {
    if (!doc || typeof doc.type === 'string' && doc.type.startsWith('codex.')) return;
    const source = doc.response ?? doc.message ?? doc;
    const model = clean(source.model ?? doc.modelVersion ?? doc.model_version);
    if (model) entry.reportedModel = model;
    if (entry.protocol !== 'responses') {
      const id = identifier(doc.responseId ?? doc.response_id ?? source.id);
      if (id) entry.responseId = id;
    }
    const error = doc.error ?? doc.response?.error;
    if (error || doc.type === 'error' || doc.type === 'response.failed') {
      entry.providerError = identifier(error?.code) ?? identifier(error?.type) ?? 'upstream_error';
    }
  }
  function finish({ time, protocol, status, outcome, durationMs, usage, responseStatus, sentStatus }) {
    const last = attempts.at(-1);
    if (last) last.durationMs ??= time - last.startedAt;
    return {
      ...entry, time, protocol, status, outcome, durationMs, sentStatus, responseStatus,
      usage: usage ?? null, attempts: attempts.map(attempt => ({ ...attempt })),
    };
  }
  return {
    entry, identify, endpoint, beginAttempt, observeMetadata, finish,
    observeResponseId(id) { entry.responseId ??= identifier(id); },
  };
}
