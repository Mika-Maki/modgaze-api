import {
  $, $$, icon, esc, app, api, fmtMs, fmtNum, PROTOCOL_LABEL, AUDIT_LABELS,
  emptyState, openModal, closeModal, copyToClipboard, toast,
} from '../core.js';

const kinds = { request: '调用记录', reconciliation: '补账记录', admin: '管理操作', security: '安全事件', all: '全部' };
const billingLabels = {
  settled: '已入账', pending: '待结算', unpriced: '未配置价格', missing_usage: '缺少用量',
  interrupted: '结算中断', insufficient_usage: '用量不全', failed: '入账失败',
  duplicate: '未重复入账', not_billed: '未计费', rejected: '已拒绝', unlinked: '未关联账本', legacy: '历史记录',
};
const statusLabels = { success: '成功', error: '失败', aborted: '已中断' };
const protocols = { ...PROTOCOL_LABEL, local: '本地' };
const ranges = { all: '全部时间', '1d': '最近 24 小时', '7d': '最近 7 天', '30d': '最近 30 天', custom: '自定义时间' };
const defaultFilters = { kind: 'request', q: '', status: '', protocol: '', billing: '', range: 'all', from: '', to: '', exact: false };

function options(choices, selected) {
  return Object.entries(choices).map(([id, label]) =>
    `<option value="${id}"${selected === id ? ' selected' : ''}>${esc(label)}</option>`).join('');
}

function renderLogsPage() {
  const values = app.logFilters ?? defaultFilters;
  const tabs = Object.entries(kinds).map(([kind, label]) =>
    `<button type="button" class="filter-chip${values.kind === kind ? ' active' : ''}" data-kind="${kind}" aria-pressed="${values.kind === kind}">${label}</button>`).join('');
  return `<section class="log-page" data-logs>
    <div class="page-head management-heading">
      <div><h1 class="page-title">日志</h1></div>
      <div class="page-actions">
        <button class="btn" type="button" data-log="refresh">${icon('refresh')} 刷新</button>
        <button class="btn btn-primary" type="button" data-log="export" disabled>${icon('download')} 导出</button>
      </div>
    </div>
    <form class="toolbar log-tools" autocomplete="off">
      <div class="filter-chips" role="group" aria-label="日志类型">${tabs}</div>
      <div class="log-search">
        <div class="search-field">${icon('search')}<input type="search" data-log-search name="q" value="${esc(values.q)}" maxlength="256" placeholder="搜索 RequestID、模型、分组、Key 指纹或 IP" aria-label="搜索日志" spellcheck="false"></div>
        <label class="log-exact"><input type="checkbox" name="exact"${values.exact ? ' checked' : ''}> 精确匹配</label>
        <button class="btn" type="submit">查询</button>
      </div>
      <div class="log-selects">
        <select class="select" name="range" aria-label="时间范围">${options(ranges, values.range)}</select>
        <select class="select" name="status" aria-label="状态">${options({ '': '全部状态', ...statusLabels }, values.status)}</select>
        <select class="select" name="protocol" aria-label="协议">${options({ '': '全部协议', ...protocols }, values.protocol)}</select>
        <select class="select" name="billing" aria-label="计费状态">${options({ '': '全部计费状态', ...billingLabels }, values.billing)}</select>
        <button class="btn btn-ghost" type="button" data-log="reset">重置</button>
      </div>
      <div class="log-dates" hidden>
        <label>开始时间<input class="input" type="datetime-local" name="from" value="${esc(values.from)}"></label>
        <label>结束时间<input class="input" type="datetime-local" name="to" value="${esc(values.to)}"></label>
      </div>
    </form>
    <p class="log-message" data-log-message role="alert" hidden></p>
    <div data-log-results aria-live="polite" aria-busy="true"></div>
  </section>`;
}

function queryParams(values, now) {
  const params = new URLSearchParams({ kind: values.kind });
  for (const name of ['q', 'status', 'billing', 'protocol']) if (values[name]) params.set(name, values[name]);
  if (values.exact && values.q) params.set('exact', '1');
  if (values.range === 'custom') {
    const from = values.from ? new Date(values.from).getTime() : 0;
    const to = values.to ? new Date(values.to).getTime() + 59999 : undefined;
    if (!Number.isSafeInteger(from) || from < 0 || (to !== undefined && (!Number.isSafeInteger(to) || to < from))) {
      throw new Error('请选择有效的起止时间，结束时间需晚于开始时间。');
    }
    if (from) params.set('from', from);
    if (to) params.set('to', to);
  } else if (values.range !== 'all') {
    params.set('from', now - parseInt(values.range, 10) * 86400000);
  }
  return params;
}

const valueOrDash = value => value == null || value === '' ? '—' : esc(value);
const count = n => Number.isSafeInteger(n) ? fmtNum(n) : '—';
const ms = n => n == null ? '—' : fmtMs(n);
const localTime = time => new Date(time).toLocaleString('zh-CN', { hour12: false, dateStyle: 'short', timeStyle: 'medium' });
const labelFor = (map, key) => Object.hasOwn(map, key) ? map[key] : key;
function amount(billing, nanos = billing?.chargeNanos) {
  if (!Number.isSafeInteger(nanos) || !billing?.pricing?.currency) return '—';
  const digits = String(Math.abs(nanos)).padStart(10, '0');
  const decimal = digits.slice(-9).replace(/0+$/, '');
  return esc(billing.pricing.currency) + ' ' + (nanos < 0 ? '−' : '') + digits.slice(0, -9) + (decimal ? '.' + decimal : '');
}
function billingStatus(billing) {
  if (!billing) return '—';
  const state = valueOrDash(labelFor(billingLabels, billing.state));
  return billing.pending && billing.state !== 'pending' ? state + ' · 待结算' : state;
}

function resultStatus(row) {
  const color = { success: 'green', error: 'red', aborted: 'amber' }[row.category] ?? 'amber';
  const status = labelFor(statusLabels, row.category);
  const text = row.status == null ? status : row.status + (row.status < 400 && row.category !== 'success' ? ' · ' + status : '');
  return `<span class="badge badge-${color}">${valueOrDash(text)}</span>`;
}

function renderLogList(items, kind) {
  if (!items.length) return emptyState('没有匹配的日志', '可调整筛选条件或稍后刷新。', 'clock');
  const management = ['admin', 'security'].includes(kind);
  const columns = management
    ? ['时间', '事件 / RequestID', '目标 / 来源', '处理结果', '状态']
    : ['时间', '模型 / RequestID', '分组 / Key 指纹', '状态 / 耗时', 'Token 入 / 出', '本次入账'];
  if (kind === 'all') {
    columns[1] = '模型或事件 / RequestID';
    columns[2] = '分组或来源';
  }
  const header = columns.map(label => `<span>${label}</span>`).join('');
  const entries = items.map((row, index) => {
    const { usage, billing } = row;
    const event = ['admin', 'security'].includes(row.kind);
    const title = row.model || labelFor(AUDIT_LABELS, row.action) || row.endpoint || row.outcome;
    const source = event ? row.target || row.requestIp : row.group;
    const secondary = event ? (row.target ? row.requestIp : row.transport) : row.key || row.requestIp;
    const time = new Date(row.time);
    const day = time.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
    const clock = time.toLocaleTimeString('zh-CN', { hour12: false });
    const protocol = row.protocol ? labelFor(protocols, row.protocol) : kinds[row.kind];
    return `<button class="log-line" type="button" data-item="${index}" aria-haspopup="dialog">
      <span class="log-time"><time datetime="${time.toISOString()}">${clock}</time><small>${day}${row.archived ? ' · 已归档' : ''}</small></span>
      <span class="log-subject"><strong>${valueOrDash(title)}</strong><small class="mono" title="${esc(row.requestId)}">${esc(row.requestId)}</small></span>
      <span class="log-source"><span>${valueOrDash(source)}</span><small class="mono">${valueOrDash(secondary)}</small></span>
      ${management ? `<span class="log-decision">${valueOrDash(row.decision || row.action)}</span>` : ''}
      <span class="log-status">${resultStatus(row)}<small>${ms(row.durationMs)}</small></span>
      ${management ? '' : `<span class="log-tokens">${event ? '—' : count(usage?.inputTokens) + ' / ' + count(usage?.outputTokens)}<small>${valueOrDash(protocol)}</small></span>
        <span class="log-amount">${amount(billing)}<small>${billingStatus(billing)}</small></span>`}
      ${icon('chevron-right')}
    </button>`;
  }).join('');
  return `<div class="log-list${management ? ' log-events' : ''}"><div class="log-head" aria-hidden="true">${header}</div>${entries}</div>`;
}

function fields(items) {
  return `<dl class="log-fields">${items.filter(([, value]) => value != null && value !== '').map(([name, value, copy]) =>
    `<div><dt>${esc(name)}</dt><dd>${esc(value)}${copy ? `<button type="button" class="icon-btn" data-copy-id="${esc(value)}" aria-label="复制${esc(name)}" title="复制">${icon('copy')}</button>` : ''}</dd></div>`
  ).join('')}</dl>`;
}

function logDetail(row) {
  const { usage, billing, attempts = [] } = row;
  const pricing = billing?.pricing;
  const details = [
    ['RequestID', row.requestId, true], ['AIHub 请求头 ID', row.platformRequestId, true],
    ['客户端 X-Request-ID', row.clientRequestId, true], ['客户端 Request-ID', row.clientHeaderId, true],
    ['Response ID', row.responseId, true], ['上一个 Response ID', row.previousResponseId, true],
    ['开始时间', row.startedAt && new Date(row.startedAt).toISOString()], ['记录时间', new Date(row.time).toISOString()],
    ['请求', [row.method, row.endpoint].filter(Boolean).join(' ')], ['协议', labelFor(protocols, row.protocol)],
    ['请求模式', row.background ? '后台' : row.stream ? '流式' : undefined],
    ['请求模型', row.model], ['转发模型', row.forwardedModel], ['上游报告模型', row.reportedModel],
    ['分组', row.group], ['调用 Key 指纹', row.key, true], ['凭证类型', { apiKey: '直通 Key', virtual: '虚拟 Key' }[row.auth]],
    ['请求 IP', row.requestIp], ['IP 来源', row.ipSource], ['连接地址', row.peerIp], ['传输方式', row.transport],
    ['事件', labelFor(AUDIT_LABELS, row.action)], ['操作目标', row.target], ['处理决定', row.decision],
    ['结果', labelFor(statusLabels, row.category)], ['HTTP 状态', row.status],
    ['已发送状态', row.sentStatus !== row.status ? row.sentStatus : null],
    ['路由结果', row.outcome], ['上游错误', row.providerError], ['响应状态', row.responseStatus],
    ['总耗时', row.durationMs == null ? null : row.durationMs + ' ms'],
    ['来源', row.legacy ? '旧版日志' : null], ['存储', row.archived ? '已归档' : '未压缩'],
  ];
  const costs = billing ? `<h3>用量与计费</h3>
    <div class="log-counts">${[['输入', 'inputTokens'], ['缓存', 'cachedTokens'], ['输出', 'outputTokens'], ['推理', 'reasoningTokens'], ['合计', 'totalTokens']].map(([label, key]) =>
      `<div>${label}<b>${count(usage?.[key])}</b></div>`).join('')}</div>
    ${fields([
      ['本次入账', amount(billing)], ['入账日期', billing.day],
      ['入账 Token', billing.tokens && `输入 ${count(billing.tokens.inputTokens)} / 缓存 ${count(billing.tokens.cachedTokens)} / 输出 ${count(billing.tokens.outputTokens)} / 合计 ${count(billing.tokens.totalTokens)}`],
      ['累计费用', billing.cumulativeNanos == null ? null : amount(billing, billing.cumulativeNanos)],
      ['币种', pricing?.currency], ['输入单价 / 百万', pricing?.inputPerMillion],
      ['缓存单价 / 百万', pricing?.cachedInputPerMillion ?? pricing?.inputPerMillion],
      ['输出单价 / 百万', pricing?.outputPerMillion], ['倍率', pricing && (pricing.multiplier ?? 1)],
    ])}` : '';
  const attemptsHtml = attempts.map((attempt, index) => `<h3>上游请求 ${index + 1}${attempt.backup ? ' · 备用入口' : ''}</h3>
    ${fields([
      ['上游', attempt.upstream], ['地址', attempt.origin], ['上游 Key 指纹', attempt.upstreamKey, true],
      ['发送 X-Request-ID', attempt.sentRequestId, true], ['上游 X-Request-ID', attempt.requestId, true],
      ['上游 Request-ID', attempt.headerId, true], ['开始时间', new Date(attempt.startedAt).toISOString()],
      ['HTTP 状态', attempt.status], ['收到响应头', ms(attempt.headersMs)], ['耗时', ms(attempt.durationMs)],
      ['错误类型', attempt.error], ['后续动作', { retry: '切换凭证或上游', fallback: '使用备用入口' }[attempt.next]],
    ])}`).join('');
  return `<div class="log-detail">${fields(details)}
    ${billing ? `<div class="log-billing-state">计费状态　${billingStatus(billing)}</div>` : ''}${costs}${attemptsHtml}</div>`;
}

function mountLogs() {
  const root = $('[data-logs]');
  const form = $('form', root);
  const controls = form.elements;
  const results = $('[data-log-results]', root);
  const message = $('[data-log-message]', root);
  const download = $('[data-log="export"]', root);
  const session = app.csrf;
  let kind = app.logFilters?.kind || defaultFilters.kind;
  let controller, page, query, history = [];

  function syncFields() {
    for (const button of $$('[data-kind]', root)) {
      button.classList.toggle('active', button.dataset.kind === kind);
      button.setAttribute('aria-pressed', String(button.dataset.kind === kind));
    }
    const showProtocol = kind === 'request' || kind === 'all';
    controls.protocol.hidden = !showProtocol;
    controls.billing.hidden = !showProtocol && kind !== 'reconciliation';
    $('.log-dates', root).hidden = controls.range.value !== 'custom';
    controls.q.placeholder = ['admin', 'security'].includes(kind)
      ? '搜索 RequestID、事件、目标或 IP' : '搜索 RequestID、模型、分组、Key 指纹或 IP';
  }

  function filters() {
    return {
      kind, q: controls.q.value.trim(), exact: controls.exact.checked, status: controls.status.value,
      protocol: controls.protocol.hidden ? '' : controls.protocol.value,
      billing: controls.billing.hidden ? '' : controls.billing.value,
      range: controls.range.value, from: controls.from.value, to: controls.to.value,
    };
  }

  async function load(cursors = []) {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const active = () => !signal.aborted && root.isConnected && app.authenticated && app.csrf === session;
    const values = filters();
    download.disabled = true;
    message.hidden = true;
    results.setAttribute('aria-busy', 'true');
    results.innerHTML = '<div class="log-loading" role="status">正在读取日志…</div>';
    try {
      const params = cursors.length ? new URLSearchParams(query) : queryParams(values, Date.now());
      const cursor = cursors.at(-1);
      if (cursor) params.set('cursor', cursor.time + '.' + cursor.seq);
      const data = await api('/api/logs?' + params, { signal });
      if (!active()) return;
      if (!Array.isArray(data.items) || !Number.isSafeInteger(data.asOf)) throw new Error('日志数据格式异常，请刷新。');
      params.delete('cursor');
      params.set('to', data.asOf);
      query = params;
      app.logFilters = values;
      page = data;
      history = cursors;
      const warnings = [];
      if (data.failures) warnings.push(`本次运行发生 ${fmtNum(data.failures)} 次日志存储错误，请检查磁盘和文件权限。`);
      if (data.skipped) warnings.push(`旧版日志中有 ${fmtNum(data.skipped)} 条记录无法导入。`);
      message.textContent = warnings.join(' ');
      message.hidden = !warnings.length;
      results.innerHTML = renderLogList(data.items, values.kind) + `<div class="log-pagination">
        <span>第 ${cursors.length + 1} 页 · 本页 ${data.items.length} 条</span>
        <button type="button" class="btn btn-sm" data-log="prev"${cursors.length ? '' : ' disabled'}>${icon('chevron-left')} 上一页</button>
        <button type="button" class="btn btn-sm" data-log="next"${data.next ? '' : ' disabled'}>下一页 ${icon('chevron-right')}</button>
      </div>`;
      download.disabled = !data.items.length || dirty();
    } catch (error) {
      if (!active()) return;
      results.innerHTML = `<div class="log-loading" role="alert">${esc(error.message || '日志读取失败')}
        <button class="btn btn-sm" type="button" data-log="refresh">重试</button></div>`;
    } finally {
      if (active()) results.setAttribute('aria-busy', 'false');
    }
  }

  function dirty() {
    const current = filters();
    return Object.keys(current).some(key => current[key] !== app.logFilters?.[key]);
  }

  function showDetail(row) {
    openModal({
      title: kinds[row.kind] || '日志详情', subtitle: localTime(row.time), size: 'wide', showIcon: false,
      body: logDetail(row),
      footer: `<button type="button" class="btn" data-related>${icon('search')} 关联记录</button>
        <button type="button" class="btn btn-primary" data-copy-id="${esc(row.requestId)}">${icon('copy')} 复制 RequestID</button>`,
      onMount(modal) {
        modal.addEventListener('click', async event => {
          const button = event.target.closest('[data-copy-id]');
          if (button) {
            if (await copyToClipboard(button.dataset.copyId)) toast('已复制');
            else toast('复制失败，请手动选择', 'error');
          }
        });
        $('[data-related]', modal).addEventListener('click', () => {
          closeModal();
          reset('all');
          controls.q.value = row.responseId || row.requestId;
          controls.exact.checked = true;
          void load();
          controls.q.focus();
        });
      },
    });
  }

  function showExport() {
    const link = format => {
      const params = new URLSearchParams(query);
      params.set('format', format);
      return `<a class="btn" download href="/api/logs/export?${esc(params.toString())}">${icon('download')} ${format.toUpperCase()}</a>`;
    };
    openModal({
      title: '导出日志', icon: 'download',
      body: `<p>${esc(kinds[app.logFilters.kind])} · 导出符合当前筛选条件的所有页</p>
        <p class="log-export-range">${query.has('from') ? localTime(Number(query.get('from'))) : '最早记录'} 至 ${localTime(Number(query.get('to')))}</p>`,
      footer: link('csv') + link('jsonl'),
    });
  }

  function reset(nextKind) {
    kind = nextKind;
    for (const [name, value] of Object.entries(defaultFilters)) {
      if (name === 'kind') continue;
      if (name === 'exact') controls[name].checked = value;
      else controls[name].value = value;
    }
    syncFields();
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  form.addEventListener('input', () => {
    download.disabled = dirty() || !page?.items.length || results.getAttribute('aria-busy') === 'true';
  });
  form.addEventListener('change', event => {
    if (event.target === controls.q) return;
    syncFields();
    if (event.target === controls.range && controls.range.value === 'custom') {
      controls.from.focus();
      return;
    }
    void load();
  });
  controls.q.addEventListener('search', () => { if (!controls.q.value && dirty()) void load(); });
  root.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.dataset.kind) {
      kind = button.dataset.kind;
      syncFields();
      void load();
    } else if (button.dataset.item != null) {
      showDetail(page.items[Number(button.dataset.item)]);
    } else {
      switch (button.dataset.log) {
        case 'reset': reset('request'); void load(); break;
        case 'refresh': void load(); break;
        case 'export': showExport(); break;
        case 'prev': case 'next':
          void load(dirty() ? [] : button.dataset.log === 'prev' ? history.slice(0, -1) : [...history, page.next]);
          root.scrollIntoView({ block: 'start' });
          break;
      }
    }
  });
  syncFields();
  void load();
}

export { renderLogsPage, mountLogs, renderLogList, logDetail, queryParams };
