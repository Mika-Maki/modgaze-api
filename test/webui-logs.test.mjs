import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Run shipped rendering and submit functions at the same DOM boundary as webui-limits.
async function browserModule(path, bindings = {}) {
  const source = await readFile(new URL('../public/assets/js/' + path, import.meta.url), 'utf8');
  const named = [...source.matchAll(/export\s*\{([^}]+)\};/g)].flatMap(match => match[1].split(',').map(name => name.trim()));
  const functions = [...source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map(match => match[1]);
  const script = source
    .replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '')
    .replace(/export\s*\{[^}]+\};/g, '')
    .replace(/export\s+(?=(?:async\s+)?function)/g, '');
  return vm.runInNewContext(script + '\n;({' + [...named, ...functions].join(',') + '});', bindings, { filename: path });
}
const plain = value => JSON.parse(JSON.stringify(value));
const classList = () => ({ add() {}, remove() {}, toggle() {} });
async function coreModule() {
  return browserModule('core.js', { document: { hidden: false, querySelector: () => null, querySelectorAll: () => [], documentElement: { dataset: {} } } });
}
class FormDataStub {
  constructor(form) { this.fields = form.fields; }
  get(name) { return this.fields[name] ?? null; }
}
function formFixture(values = {}, checked = {}) {
  const error = { textContent: '', classList: classList() };
  const button = { disabled: false, classList: classList() };
  const form = {
    dataset: { form: 'settings-request-ip' },
    fields: { ipSource: 'cloudflare', trustedProxies: '127.0.0.1\n::1', ...values },
    querySelector(selector) {
      if (selector === '.form-error') return error;
      if (selector === '[type="submit"]') return button;
      const name = selector.match(/^\[name="([^"]+)"\]$/)?.[1];
      return name ? { checked: Boolean(checked[name]) } : null;
    },
  };
  return { error, button, event: { target: { closest: () => form }, preventDefault() {} } };
}
async function submitter(overrides = {}) {
  const requests = [];
  const reloads = [];
  const forms = await browserModule('forms.js', {
    ...await coreModule(), FormData: FormDataStub,
    api: async (path, options) => { requests.push(plain({ path, ...options })); return {}; },
    loadState: async () => { reloads.push(true); }, toast() {}, showOffline() {}, ...overrides,
  });
  return { submit: forms.handleSubmit, requests, reloads };
}

async function renderer() {
  const core = await coreModule();
  return { core, ...await browserModule('views/logs.js', { ...core, URLSearchParams }) };
}

const sample = { time: Date.now(), kind: 'request', requestId: 'req-one', method: 'POST', protocol: 'chat',
  status: 200, outcome: 'success', category: 'success', durationMs: 0 };

test('standalone logs UI includes search, related event types, filters and export', async () => {
  const { core, renderLogsPage } = await renderer();
  core.app.logFilters = { q: '"<script>', kind: 'security' };
  const page = renderLogsPage();
  assert.match(page, /data-kind="security" aria-pressed="true"/);
  for (const kind of ['all', 'request', 'admin', 'reconciliation']) assert.ok(page.includes('data-kind="' + kind + '"'));
  assert.match(page, /data-log="export"/);
  assert.match(page, /&quot;&lt;script&gt;/);
  assert.doesNotMatch(page, /<script>|settings-audit|systemPrompt/);
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /href="#\/logs"/);
});

test('rows and detail distinguish zero, missing, archived and corrected charges', async () => {
  const { renderLogList, logDetail } = await renderer();
  const entry = { ...sample, archived: true, usage: { inputTokens: 0, outputTokens: null, reasoningTokens: 2 },
    billing: { state: 'settled', pricing: { currency: 'USD', multiplier: 0 }, chargeNanos: -6000, cumulativeNanos: 4000 } };
  const list = renderLogList([entry], 'request');
  assert.match(list, /0 \/ —/);
  assert.match(list, /USD −0.000006/);
  assert.match(list, /已归档/);
  assert.match(list, /0 ms/);
  const detail = logDetail(entry);
  assert.match(detail, /USD 0.000004/);
  assert.match(detail, /推理<b>2/);
  assert.match(detail, /倍率<\/dt><dd>0/);
  assert.match(logDetail({ ...entry, billing: { state: 'missing_usage', pending: true } }), /缺少用量 · 待结算/);
});

test('log view escapes caller- and provider-controlled values and never renders raw messages', async () => {
  const { renderLogList, logDetail } = await renderer();
  const hostile = '<img src=x onerror="evil()">';
  const row = { ...sample, model: hostile, requestId: hostile, group: hostile, key: hostile,
    requestIp: hostile, platformRequestId: hostile, systemPrompt: 'private-input', attempts: [{
      startedAt: sample.time, origin: hostile, requestId: hostile, headerId: hostile, upstream: hostile,
    }] };
  for (const html of [renderLogList([row], 'all'), logDetail(row)]) {
    assert.doesNotMatch(html, /<img|onerror="evil|private-input/);
    assert.match(html, /&lt;img src=x onerror=&quot;evil\(\)&quot;&gt;/);
  }
  assert.match(logDetail(row), /上游 Request-ID/);
  assert.match(renderLogList([{ ...sample, kind: 'admin', action: 'logs.export' }], 'admin'), /导出日志/);
});

test('search preserves special characters and handles inclusive local minute ranges', async () => {
  const { queryParams } = await renderer();
  const input = { kind: 'request', range: '7d', exact: true, q: 'a+b/c?x=3', billing: 'settled', status: 'success' };
  const params = queryParams(input, 900000000);
  assert.equal(params.get('from'), String(900000000 - 7 * 86400000));
  assert.equal(params.get('exact'), '1');
  assert.equal(new URLSearchParams(params.toString()).get('q'), input.q);
  const custom = { kind: 'all', range: 'custom', from: '2026-01-01T10:00', to: '2026-01-01T10:00' };
  const minutes = queryParams(custom);
  assert.equal(Number(minutes.get('to')) - Number(minutes.get('from')), 59999);
  assert.throws(() => queryParams({ ...custom, to: '2026-01-01T09:00' }), /起止时间/);
});

test('IP form saves only the current preferences, supports opt-out and handles invalid source', async () => {
  const { submit, requests, reloads } = await submitter();
  for (const checked of [false, true]) {
    const fixture = formFixture({ ipSource: 'x-forwarded-for', trustedProxies: '127.0.0.1, ::1\n192.0.2.1' }, { requestIp: checked });
    await submit(fixture.event);
    assert.equal(fixture.error.textContent, '');
    assert.equal(fixture.button.disabled, false);
    assert.deepEqual(requests.at(-1), { path: '/api/settings', method: 'PATCH', body: { logging: {
      ipSource: 'x-forwarded-for', trustedProxies: ['127.0.0.1', '::1', '192.0.2.1'], requestIp: checked,
    } } });
  }
  const invalid = formFixture({ ipSource: 'forwarded' });
  await submit(invalid.event);
  assert.match(invalid.error.textContent, /IP 来源/);
  assert.equal(requests.length, 2);
  assert.equal(reloads.length, 2);
});
