// Prices are major currency units per million tokens. Store charges in integer
// nanounits; USD and CNY never share a balance or an implicit exchange rate.
const currencies = ['USD', 'CNY'];
const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
const scale = 1_000_000n;
function fields(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).some(k => !allowed.includes(k))) throw new TypeError(label + ' 字段无效');
}
function fixed(value, label, maximum) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum) throw new TypeError(label + ' 必须为范围内的非负数');
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(value));
  if (!match) throw new TypeError(label + ' 最多允许 6 位小数');
  return BigInt(match[1]) * scale + BigInt((match[2] ?? '').padEnd(6, '0'));
}
export function normalizePricing(value) {
  if (value == null) return null;
  fields(value, ['currency','inputPerMillion','cachedInputPerMillion','outputPerMillion','multiplier'], '模型价格');
  if (!currencies.includes(value.currency)) throw new TypeError('计费币种必须是 USD 或 CNY');
  const out = {currency:value.currency, inputPerMillion:value.inputPerMillion, outputPerMillion:value.outputPerMillion};
  for (const k of ['cachedInputPerMillion','multiplier']) if (value[k] !== undefined) out[k] = value[k];
  for (const [k,v] of Object.entries(out)) if (k !== 'currency') fixed(v, k, 1_000_000);
  return out;
}
export function normalizeBillingLimits(value = {}) {
  fields(value, currencies, '费用限额');
  return Object.fromEntries(currencies.map(c => {
    const v = value[c] === undefined ? 0 : value[c];
    // At the supported precision every limit must also fit a safe nanounit balance.
    if (fixed(v, c, 9_007_200) * 1000n > maxSafe) throw new TypeError('费用限额过大');
    return [c, v];
  }));
}
export function chargeNanos(pricing, usage) {
  const p = normalizePricing(pricing);
  if (!p || !usage || (usage.inputTokens == null && usage.outputTokens == null && usage.cachedTokens == null)) return null;
  const tokens = k => {const n = usage[k] ?? 0; if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('无效的计费 Token 数'); return BigInt(n);};
  const input = tokens('inputTokens'), output = tokens('outputTokens'), cache = tokens('cachedTokens');
  // The usage observer normalizes inclusive input counts across providers.
  const cached = usage.inputTokens == null ? cache : cache > input ? input : cache;
  const normal = usage.inputTokens == null ? 0n : input - cached;
  const rate = v => fixed(v, '计费价格或倍率', 1_000_000);
  const weighted = normal * rate(p.inputPerMillion) + cached * rate(p.cachedInputPerMillion ?? p.inputPerMillion) + output * rate(p.outputPerMillion);
  // (tokens / 1e6) * (rate / 1e6) * (mult / 1e6) * 1e9.
  const amount = (weighted * rate(p.multiplier ?? 1) + 500_000_000n) / 1_000_000_000n;
  if (amount > maxSafe) throw new RangeError('费用超出账本支持范围');
  return Number(amount);
}
