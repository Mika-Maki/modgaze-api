// Shared routing semantics for runtime, configuration validation and admin tools.
// Each pool entry has its own credentials. Only an explicitly configured
// alternate origin for the same service can reuse them during failover.
export const isMergedGroup = group => group?.type === 'merged';

export function poolEntries(group, model, protocol) {
  if (!isMergedGroup(group)) return [];
  const ids = model?.upstreamIds;
  return (group.upstreams ?? []).filter(upstream =>
    upstream.enabled !== false && (!protocol || upstream.protocol === protocol) &&
    (!ids?.length || ids.includes(upstream.id)));
}

export function availableRoutes(model, group, protocol, { ignoreSupported = false } = {}) {
  if (!model || (!ignoreSupported && model.supportedProtocols != null && !model.supportedProtocols.includes(protocol))) return [];
  if (!isMergedGroup(group)) {
    const route = model.routes?.[protocol] ?? group.routes?.[protocol];
    return route ? [route] : [];
  }
  return poolEntries(group, model, protocol).flatMap(upstream => (upstream.apiKeys ?? []).map(key => ({
    baseURL: upstream.baseURL,
    ...(upstream.zstdRequest ? { zstdRequest: upstream.zstdRequest } : {}),
    ...(upstream.auth ? { auth: upstream.auth } : {}),
    ...(upstream.project ? { project: upstream.project } : {}),
    ...(upstream.organization ? { organization: upstream.organization } : {}),
    upstreamApiKey: key,
    upstreamId: upstream.id,
  })));
}

export function validateMergedGroup(group, protocols, validateRoute, secrets) {
  if (!['standard', 'merged'].includes(group.type ?? 'standard')) throw new Error('Invalid group type');
  if (!isMergedGroup(group)) {
    if (group.upstreams !== undefined) throw new Error('MergedGroup pool requires merged group type');
    return;
  }
  if (Object.keys(group.routes ?? {}).length || group.upstreamApiKey !== undefined) throw new Error('MergedGroup uses its upstream pool instead of group routes');
  if (!Array.isArray(group.upstreams) || !group.upstreams.length) throw new Error('MergedGroup requires an upstream pool');
  const ids = new Set();
  for (const upstream of group.upstreams) {
    if (!upstream || typeof upstream !== 'object' || Array.isArray(upstream) ||
      typeof upstream.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(upstream.id) || ids.has(upstream.id)) throw new Error('Invalid or duplicate upstream pool id');
    ids.add(upstream.id);
    if (!protocols.includes(upstream.protocol)) throw new Error('Invalid upstream pool protocol');
    if (upstream.enabled !== undefined && typeof upstream.enabled !== 'boolean') throw new Error('Invalid upstream pool enabled flag');
    if (upstream.name !== undefined && (typeof upstream.name !== 'string' || upstream.name.length > 80)) throw new Error('Invalid upstream pool name');
    validateRoute(upstream, group.id + '/' + upstream.id);
    if (!Array.isArray(upstream.apiKeys) || !upstream.apiKeys.length) throw new Error('Upstream pool requires API keys');
    const seen = new Set();
    for (const key of upstream.apiKeys) {
      if (typeof key !== 'string' || !key || /[\s\x00-\x1f\x7f]/.test(key) || seen.has(key)) throw new Error('Invalid or duplicate upstream pool API key');
      seen.add(key);
      secrets.add(key);
    }
  }
}

export function validateModelPool(model, group) {
  if (model.upstreamIds != null && (!Array.isArray(model.upstreamIds) ||
    model.upstreamIds.some(id => typeof id !== 'string' || !id) || new Set(model.upstreamIds).size !== model.upstreamIds.length)) throw new Error('Invalid model upstreamIds');
  if (!isMergedGroup(group)) {
    if (model.upstreamIds?.length) throw new Error('Model upstreamIds require a MergedGroup');
    return;
  }
  if (Object.keys(model.routes ?? {}).length) throw new Error('MergedGroup model uses upstreamIds instead of route overrides');
  if (model.upstreamIds?.some(id => !group.upstreams.some(upstream => upstream.id === id))) throw new Error('Unknown model upstream pool id');
  if (!poolEntries(group, model).length) throw new Error('MergedGroup model has no available upstream');
}
