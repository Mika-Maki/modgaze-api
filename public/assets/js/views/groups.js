import { canCreateVirtualKey, hasActiveAccessKey, $, $$, icon, esc, PROTOCOLS, PROTOCOL_LABEL, PROTOCOL_AUTH, AUDIT_LABELS, app, nf, fmtNum, fmtMs, fmtBytes, fmtPercent, fmtDuration, fmtTime, timeAgo, statusClass, protoBadge, protoBadges, groupAccent, routerBase, routerV1, findGroup, findKey, groupRequestStats, renderGroupTokenLine, summary, settings, runtime, api, applyTheme, toggleTheme, updateChrome, setUnauthorizedHandler, emptyState, toast, dismissToast, openModal, closeModal, confirmModal, showTestResult, setTestLoading, copyToClipboard, copyEndpoint, downloadText, applyKeyReveals } from "../core.js";
/* ---------------- groups page ---------------- */
function renderGroupsPage() {
  const groups = app.data.groups || [];
  const protocols = summary().protocols || [];
  return `
    <div class="page-head management-heading">
      <div><div class="eyebrow"><i></i>GROUPS</div><h1 class="page-title">上游分组</h1><p class="page-sub">每个分组是一片独立的模型与凭证池。客户端用本地 Key 进入，路由器按分组选择上游。</p></div>
      <div class="page-actions"><button class="btn btn-primary" data-action="new-group">${icon('plus')} 新建分组</button></div>
    </div>
    <div class="toolbar">
      <div class="search-field">${icon('search')}<input type="search" placeholder="搜索分组、ID 或模型…" value="${esc(app.search)}" data-filter="group-search" autocomplete="off"></div>
      <div class="filter-chips">
        <button class="filter-chip ${app.protocolFilter === 'all' ? 'active' : ''}" data-action="filter-protocol" data-protocol="all">全部</button>
        ${protocols.map(protocol => '<button class="filter-chip ' + (app.protocolFilter === protocol ? 'active' : '') + '" data-action="filter-protocol" data-protocol="' + protocol + '">' + PROTOCOL_LABEL[protocol] + '</button>').join('')}
      </div>
      <span class="faint tiny" style="margin-left:auto">${groups.length} 个分组</span>
    </div>
    <div class="group-list-columns" aria-hidden="true"><span>分组名称</span><span>协议与状态</span><span>凭证与管理</span></div><div class="group-grid group-list">${groups.map(renderGroupCard).join('')}</div>
    <div id="groups-empty-filter" class="empty-state ${groups.length ? 'hidden' : ''}">
      <div class="empty-icon">${icon('search')}</div><b>没有匹配的分组</b><p>换个关键词，或者新建一个上游分组。</p>
      <button class="btn" data-action="new-group">${icon('plus')} 新建分组</button>
    </div>`;
}
function renderGroupCard(group) {
  const stats = groupRequestStats(group.id);
  const upstream = group.upstreamKey;
  const virtual = canCreateVirtualKey(group);
  const search = [group.id, group.name, group.note, ...group.models.map(model => model.id)].join(' ').toLowerCase();
  return `<article class="group-card group-list-entry ${group.enabled ? '' : 'disabled'}" data-group-card data-id="${esc(group.id)}" data-protocols="${esc((group.protocols || []).join(','))}" data-search="${esc(search)}" style="--card-accent:${groupAccent(group.id)}">
    <div class="group-card-top">
      <div class="chip-row">${group.type === 'merged' ? '<span class="badge badge-purple">MergedGroup</span>' : ''}${protoBadges(group.protocols)}</div>
      <span class="badge ${group.enabled ? 'badge-green' : 'badge-red'}"><i class="dot ${group.enabled ? 'dot-green' : 'dot-red'}"></i>${group.enabled ? (hasActiveAccessKey(group) ? '启用' : '启用 · 无凭证') : '禁用'}</span>
    </div>
    <div class="group-card-body">
      <h3><a href="#/groups/${encodeURIComponent(group.id)}/overview">${esc(group.name)}</a></h3>
      <code class="group-id">${esc(group.id)}</code>
      ${group.note ? `<p class="group-note">${esc(group.note)}</p>` : ''}
      <div class="group-metrics">
        <a class="group-metric" href="#/groups/${encodeURIComponent(group.id)}/models"><b>${group.models.length}</b><span>模型</span></a>
        <a class="group-metric" href="#/groups/${encodeURIComponent(group.id)}/keys"><b>${group.virtualKeys.length + group.apiKeys.length}</b><span>Key</span></a>
        <div class="group-metric"><b data-group-live="${esc(group.id)}">${fmtNum(stats.requests)}</b><span>累计请求</span></div>
      </div>
      <div class="group-token faint tiny mono" data-group-token-usage="${esc(group.id)}">${renderGroupTokenLine(group.id)}</div>
    </div>
    <div class="group-card-footer">
      <span class="upstream-state">${group.type === 'merged' ? group.upstreams.length + ' 个上游 · ' + group.upstreams.reduce((n,u) => n + u.apiKeys.length,0) + ' 个 Key' : upstream ? '<i class="dot dot-green"></i><code>' + esc(upstream.masked) + '</code>' : virtual ? '使用路由级上游 Key' : '允许客户端凭证直通'}</span>
      <div class="card-actions">
        <button class="btn btn-sm" data-action="${virtual ? 'new-virtual-key' : 'new-api-key'}" data-group="${esc(group.id)}">添加 Key</button>
        <button class="btn btn-sm" data-action="test-group-quick" data-group="${esc(group.id)}" title="测试上游">${icon('play')} 测试</button>
        <button class="btn btn-sm" data-action="toggle-group" data-group="${esc(group.id)}" title="${group.enabled ? '禁用' : '启用'}">${icon(group.enabled ? 'eye-off' : 'play')} ${group.enabled ? '禁用' : '启用'}</button>
        <button class="btn btn-sm btn-danger" data-action="delete-group" data-group="${esc(group.id)}" title="删除分组">${icon('trash')} 删除</button>
      </div>
    </div>
  </article>`;
}
function filterGroups() {
  const cards = $$('[data-group-card]');
  if (!cards.length) return;
  const query = app.search.trim().toLowerCase();
  let visible = 0;
  for (const card of cards) {
    const matchesQuery = !query || (card.dataset.search || '').includes(query);
    const protocols = (card.dataset.protocols || '').split(',');
    const matchesProtocol = app.protocolFilter === 'all' || protocols.includes(app.protocolFilter);
    const show = matchesQuery && matchesProtocol;
    card.classList.toggle('hidden', !show);
    if (show) visible += 1;
  }
  $('#groups-empty-filter')?.classList.toggle('hidden', visible > 0 || !(app.data?.groups || []).length);
}


export { renderGroupsPage, renderGroupCard, filterGroups };
