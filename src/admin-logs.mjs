import { pipeline } from 'node:stream/promises';
import { httpError } from './admin-store.mjs';
import { sendJson } from './admin-http.mjs';
import { PROTOCOLS } from './router.mjs';

const kinds = ['request', 'admin', 'security', 'reconciliation', 'all'];
const states = ['settled', 'unpriced', 'pending', 'missing_usage', 'duplicate', 'failed',
  'not_billed', 'rejected', 'legacy', 'unlinked', 'insufficient_usage', 'interrupted'];

function filters(params) {
  const values = {};
  for (const [name, raw] of params) {
    if (!raw || name === 'format') continue;
    if (Object.hasOwn(values, name)) throw httpError(400, '日志筛选条件重复');
    switch (name) {
      case 'from': case 'to': case 'limit':
        if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw httpError(400, '日志查询范围无效');
        values[name] = Number(raw);
        break;
      case 'cursor': {
        const match = /^(\d{1,16})\.(\d{1,16})$/.exec(raw);
        if (!match || !match.slice(1).every(n => Number.isSafeInteger(Number(n)))) throw httpError(400, '日志分页位置无效');
        values.cursor = { time: Number(match[1]), seq: Number(match[2]) };
        break;
      }
      case 'q':
        if (raw.length > 256 || /[\x00-\x1f\x7f]/.test(raw)) throw httpError(400, '日志搜索内容无效');
        values.q = raw.trim();
        break;
      case 'exact':
        if (!['0', '1'].includes(raw)) throw httpError(400, '匹配方式无效');
        values.exact = raw === '1';
        break;
      case 'kind': case 'protocol': case 'status': case 'billing': {
        const allowed = { kind: kinds, protocol: [...PROTOCOLS, 'local'], status: ['success', 'error', 'aborted'], billing: states };
        if (!allowed[name].includes(raw) && !(name === 'status' && /^[1-5]\d\d$/.test(raw))) throw httpError(400, '日志筛选项无效');
        values[name] = raw;
        break;
      }
      default: throw httpError(400, '未知的日志筛选条件');
    }
  }
  if (values.limit !== undefined && (values.limit < 1 || values.limit > 100)) throw httpError(400, '每页可显示 1 到 100 条日志');
  if (values.from > values.to) throw httpError(400, '开始时间需早于结束时间');
  return values;
}

const columns = [
  'time', 'startedAt', 'kind', 'requestId', 'platformRequestId', 'clientRequestId', 'clientHeaderId', 'responseId',
  'previousResponseId', 'requestIp', 'ipSource', 'peerIp', 'transport', 'method', 'endpoint', 'protocol', 'stream', 'background', 'status', 'sentStatus', 'outcome', 'category', 'durationMs',
  'group', 'auth', 'key', 'model', 'forwardedModel', 'reportedModel', 'providerError', 'responseStatus',
  'usage.inputTokens', 'usage.cachedTokens', 'usage.outputTokens', 'usage.reasoningTokens', 'usage.totalTokens',
  'billing.state', 'billing.pending', 'billing.day', 'billing.pricing.currency', 'billing.chargeNanos', 'billing.cumulativeNanos',
  'billing.pricing', 'billing.tokens', 'attempts', 'action', 'target', 'ok', 'decision', 'legacy', 'archived',
];

function csvLine(row) {
  return row.map(value => {
    let text = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (typeof value === 'string' && /^[\s]*[=+@-]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  }).join(',') + '\r\n';
}

export async function serveLogs(req, res, url, logStore, auditEvent) {
  if (req.method !== 'GET' || !['/api/logs', '/api/logs/export'].includes(url.pathname)) throw httpError(404, '未知日志接口');
  const options = filters(url.searchParams);
  async function query(page) {
    try { return await logStore.query(page); }
    catch { throw httpError(503, '日志库暂时不可用，请检查磁盘和文件权限'); }
  }
  if (url.pathname === '/api/logs') {
    sendJson(res, 200, { ok: true, ...await query(options) });
    return;
  }
  const format = url.searchParams.get('format') ?? 'jsonl';
  if (!['jsonl', 'csv'].includes(format)) throw httpError(400, '请选择 JSONL 或 CSV 格式');
  const csv = format === 'csv';
  options.limit = 100;
  delete options.cursor;
  const first = await query(options);
  options.to = first.asOf;
  res.writeHead(200, {
    'content-type': csv ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
    'content-disposition': 'attachment; filename="amerge-' + (options.kind ?? 'request') + '-' + Date.now() + '.' + format + '"',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  });
  async function* lines() {
    if (csv) yield '\uFEFF' + csvLine(columns);
    let page = first;
    while (!res.destroyed) {
      for (const row of page.items) {
        if (csv) yield csvLine(columns.map(name => name === 'time' ? new Date(row.time).toISOString()
          : name.split('.').reduce((value, part) => value?.[part], row)));
        else yield JSON.stringify(row) + '\n';
      }
      if (!page.next || res.destroyed) break;
      page = await query({ ...options, cursor: page.next });
    }
  }
  try {
    await pipeline(lines(), res);
    auditEvent('logs.export', (options.kind ?? 'request') + '/' + format);
  } catch (error) {
    auditEvent('logs.export', (options.kind ?? 'request') + '/' + format, false);
    throw error;
  }
}
