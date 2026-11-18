// Presets describe selectable levels, not a default effort or a provider capability probe.
const levels = Object.freeze({
  'openai-standard': Object.freeze(['off','low','medium','high','xhigh','max']),
  'openai-light': Object.freeze(['off','low','medium','high','max']),
});
export function hasReasoningPreset(id) {
  return typeof id === 'string' && Object.hasOwn(levels, id);
}
export function reasoningMetadata(model) {
  if (!hasReasoningPreset(model.reasoningPreset)) return {
    reasoningEfforts: model.reasoningEfforts ?? null,
    availableReasoningEfforts: model.availableReasoningEfforts ?? null,
  };
  const availableReasoningEfforts = [...levels[model.reasoningPreset]];
  return { reasoningEfforts: Object.fromEntries(availableReasoningEfforts.map(level => [level, level === 'off' ? 'none' : level])), availableReasoningEfforts };
}
// Only opt-in models translate the UI alias. Never infer an effort when the
// caller omitted it, and never drop other reasoning options (e.g. summary).
export function applyReasoningPreset(payload, model, path) {
  if (!hasReasoningPreset(model.reasoningPreset)) return payload;
  if (path === '/v1/chat/completions' && payload.reasoning_effort === 'off') return { ...payload, reasoning_effort: 'none' };
  if (path === '/v1/responses' && payload.reasoning?.effort === 'off') return { ...payload, reasoning: { ...payload.reasoning, effort: 'none' } };
  return payload;
}
