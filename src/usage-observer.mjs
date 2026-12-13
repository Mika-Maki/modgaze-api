import { createUsageProjection } from './usage-projection.mjs';

const plainObject = value => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function googleUsage(parsed) {
  const usage = parsed?.usageMetadata ?? parsed?.usage_metadata;
  if (!plainObject(usage)) return {};
  const fields = { inputTokens: usage.promptTokenCount ?? usage.prompt_token_count,
    outputTokens: usage.candidatesTokenCount ?? usage.candidates_token_count,
    cachedTokens: usage.cachedContentTokenCount ?? usage.cached_content_token_count,
    reasoningTokens: usage.thoughtsTokenCount ?? usage.thoughts_token_count,
    totalTokens: usage.totalTokenCount ?? usage.total_token_count };
  return Object.fromEntries(Object.entries(fields).filter(([,count]) => Number.isSafeInteger(count) && count >= 0));
}

export function createUsageObserver(contentType, onUsage, {
  protocol, onResponseState, onProtocolError, onTerminalChatUsage, onMetadata,
} = {}) {
  let latest = {};
  const rawUsage = {};
  let anthropic = protocol === 'messages' || protocol === 'anthropic';
  function tokenFields(parsed) {
    if (!plainObject(parsed)) return {};
    const source = parsed.response?.usage ?? parsed.message?.usage ?? parsed.usage ?? parsed;
    if (!plainObject(source)) return {};
    anthropic ||= ['message_start', 'message_delta'].includes(parsed.type)
      || Object.hasOwn(source, 'cache_read_input_tokens') || Object.hasOwn(source, 'cache_creation_input_tokens');
    const fields = {
      input: source.input_tokens ?? source.prompt_tokens,
      output: source.output_tokens ?? source.completion_tokens,
      cached: source.input_tokens_details?.cached_tokens ?? source.prompt_tokens_details?.cached_tokens,
      cacheRead: source.cache_read_input_tokens, cacheCreation: source.cache_creation_input_tokens,
      total: source.total_tokens,
      reasoning: source.output_tokens_details?.reasoning_tokens ?? source.completion_tokens_details?.reasoning_tokens,
    };
    let changed = false;
    for (const [key, value] of Object.entries(fields)) {
      if (Number.isSafeInteger(value) && value >= 0) { rawUsage[key] = value; changed = true; }
    }
    if (!changed) return {};
    const result = {};
    if (rawUsage.input !== undefined) {
      const input = rawUsage.input + (anthropic ? (rawUsage.cacheRead ?? 0) + (rawUsage.cacheCreation ?? 0) : 0);
      if (Number.isSafeInteger(input)) result.inputTokens = input;
    }
    if (rawUsage.output !== undefined) result.outputTokens = rawUsage.output;
    const cached = anthropic ? rawUsage.cacheRead : rawUsage.cached;
    if (cached !== undefined) result.cachedTokens = cached;
    if (rawUsage.reasoning !== undefined) result.reasoningTokens = rawUsage.reasoning;
    if (result.inputTokens !== undefined && result.outputTokens !== undefined) {
      const total = result.inputTokens + result.outputTokens;
      if (Number.isSafeInteger(total)) result.totalTokens = total;
    } else if (rawUsage.total !== undefined) result.totalTokens = rawUsage.total;
    return result;
  }
  function acceptUsage(parsed) {
    try {
      if (onMetadata) {
        try { onMetadata(parsed); } catch { /* Optional metadata cannot suppress usage. */ }
      }
      if (parsed?.error || parsed?.type === 'error' || parsed?.type === 'response.failed' || parsed?.response?.status === 'failed') onProtocolError?.();
      const fields = protocol === 'google' ? googleUsage(parsed) : tokenFields(parsed);
      if (protocol === 'responses' && onResponseState) {
        const status = parsed.response?.status ?? parsed.status ?? (/^response\.(completed|incomplete|failed|cancelled|queued|in_progress|created)$/.exec(parsed.type ?? '')?.[1]);
        if (['completed', 'incomplete', 'failed', 'cancelled', 'queued', 'in_progress', 'created'].includes(status)) {
          onResponseState({ status, hasUsage: Object.keys(fields).some(field => field !== 'reasoningTokens') });
        }
      }
      if (!Object.keys(fields).length) return;
      latest = { ...latest, ...fields };
      onUsage?.({ ...latest });
    } catch { /* Malformed upstream data or observer callbacks cannot break traffic. */ }
  }
  return createUsageProjection(contentType, acceptUsage, onTerminalChatUsage);
}
