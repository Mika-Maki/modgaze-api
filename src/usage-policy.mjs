export function isUsageLimited(tokenLimits, billingLimits, currency) {
  return Object.values(tokenLimits ?? {}).some(limit => limit > 0) || (billingLimits?.[currency] ?? 0) > 0;
}

export function forceChatStreamUsage(parsed) {
  if (parsed.stream != null && typeof parsed.stream !== 'boolean') {
    throw Object.assign(new Error('stream must be a boolean'), { status: 400, type: 'invalid_request_error' });
  }
  if (parsed.stream !== true) return parsed;
  const options = parsed.stream_options;
  if (options != null && (typeof options !== 'object' || Array.isArray(options))) {
    throw Object.assign(new Error('stream_options must be an object'), { status: 400, type: 'invalid_request_error' });
  }
  return { ...parsed, stream_options: { ...options, include_usage: true } };
}

const counter = value => Number.isSafeInteger(value) && value >= 0;

// Use a single provider usage document. Mid-stream deltas aggregated by the
// usage observer cannot establish the final counts for this generation.
export function terminalChatUsage(document) {
  const usage = document?.usage;
  if (!usage) return;
  const inputTokens = usage.prompt_tokens ?? usage.input_tokens;
  const outputTokens = usage.completion_tokens ?? usage.output_tokens;
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens;
  const totalTokens = inputTokens + outputTokens;
  if (!counter(inputTokens) || !counter(outputTokens) || !counter(totalTokens)
      || (usage.total_tokens !== undefined && usage.total_tokens !== totalTokens)
      || (cachedTokens !== undefined && (!counter(cachedTokens) || cachedTokens > inputTokens))) return;
  return { inputTokens, outputTokens, totalTokens, ...(cachedTokens !== undefined ? { cachedTokens } : {}) };
}
