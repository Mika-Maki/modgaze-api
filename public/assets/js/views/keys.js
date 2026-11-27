import { canCreateVirtualKey, $, $$, icon, esc, PROTOCOLS, PROTOCOL_LABEL, PROTOCOL_AUTH, AUDIT_LABELS, app, nf, fmtNum, fmtMs, fmtBytes, fmtPercent, fmtDuration, fmtTime, timeAgo, statusClass, protoBadge, protoBadges, groupAccent, routerBase, routerV1, findGroup, findKey, groupRequestStats, summary, settings, runtime, api, applyTheme, toggleTheme, updateChrome, setUnauthorizedHandler, emptyState, toast, dismissToast, openModal, closeModal, confirmModal, showTestResult, setTestLoading, copyToClipboard, copyEndpoint, downloadText, applyKeyReveals } from "../core.js";
import { keyRow } from "./group-detail.js";
/* ---------------- keys page ---------------- */
function renderKeysPage() {
  const groups = app.data.groups || [];
  const allVirtual = groups.flatMap(function (group) { return group.virtualKeys || []; });
  const allApi = groups.flatMap(function (group) { return group.apiKeys || []; });
  const blocks = groups.map(renderKeyGroupBlock).join('');
  const virtual = groups.some(canCreateVirtualKey);
  const createKey = groups.length ? '<button class="btn btn-primary" data-action="' + (virtual ? 'new-virtual-key' : 'new-api-key') + '">' + icon('plus') + (virtual ? ' 新建虚拟 Key' : ' 添加直通 Key') + '</button>' : '';
  const exportKeys = allVirtual.length ? '<button class="btn" data-action="export-keys">' + icon('download') + ' 导出全部虚拟 Key</button>' : '';
  return '<div class="page-head management-heading"><div><div class="eyebrow"><i></i>KEYS</div><h1 class="page-title">本地密钥</h1><p class="page-sub">按分组创建、轮换或撤销客户端访问凭证。</p></div><div class="page-actions">' + exportKeys + createKey + '</div></div>' +
    '<div class="keys-summary"><div class="stat-card"><div class="stat-top"><span class="stat-label">虚拟 Key</span><span class="stat-icon purple">' + icon('key') + '</span></div><div class="stat-value">' + fmtNum(allVirtual.length) + '</div><div class="stat-sub">可安全交给本地客户端</div></div><div class="stat-card"><div class="stat-top"><span class="stat-label">覆盖分组</span><span class="stat-icon">' + icon('groups') + '</span></div><div class="stat-value">' + fmtNum(groups.filter(function (group) { return group.virtualKeys.length || group.apiKeys.length; }).length) + '</div><div class="stat-sub">一个 Key 只能进入一个分组</div></div><div class="stat-card"><div class="stat-top"><span class="stat-label">直通 Key</span><span class="stat-icon pink">' + icon('shield') + '</span></div><div class="stat-value">' + fmtNum(allApi.length) + '</div><div class="stat-sub">使用已有客户端凭证</div></div></div>' +
    '<div class="toolbar"><div class="search-field">' + icon('search') + '<input type="search" placeholder="搜索标签、分组或 Key 尾号…" value="' + esc(app.keySearch) + '" data-filter="key-search" autocomplete="off"></div><span class="faint tiny" style="margin-left:auto">' + allVirtual.length + ' 个虚拟 Key · ' + allApi.length + ' 个直通 Key</span></div>' +
    (blocks || emptyState('还没有分组', '先创建分组，选择上游与模型后即可分配访问凭证。', 'groups', '新建分组', 'new-group')) +
    '<div id="keys-empty-filter" class="empty-state hidden"><div class="empty-icon">' + icon('search') + '</div><b>没有匹配的分组或 Key</b><p>换个关键词试试。</p></div>' +
    '<div class="info-box mt-4">' + icon('link') + '<span>客户端连接：OpenAI 兼容 base_url <code class="mono">' + esc(routerV1()) + '</code>，Anthropic base_url <code class="mono">' + esc(routerBase()) + '</code>。Key 填所属分组的访问凭证。</span></div>';
}

function renderKeyGroupBlock(group) {
  const virtualRows = group.virtualKeys.map(function (key) { return keyRow(group, key, 'virtual'); }).join('');
  const apiRows = group.apiKeys.map(function (key) { return keyRow(group, key, 'api'); }).join('');
  const virtualAction = canCreateVirtualKey(group)
    ? '<button class="btn btn-sm btn-ghost" data-action="new-virtual-key" data-group="' + esc(group.id) + '">' + icon('plus') + ' 虚拟 Key</button>' : '';
  return '<section class="panel key-group-block" data-key-group data-search="' + esc([group.id, group.name].join(' ').toLowerCase()) + '"><div class="key-group-head"><h3>' + icon('groups') + '<span>' + esc(group.name) + '</span><code>' + esc(group.id) + '</code></h3><div class="panel-actions">' + virtualAction + '<button class="btn btn-sm btn-ghost" data-action="new-api-key" data-group="' + esc(group.id) + '">' + icon('plus') + ' 直通 Key</button></div></div><div class="key-group-body">' +
    (virtualRows ? '<div class="key-list">' + virtualRows + '</div>' : '') +
    (apiRows ? '<div class="divider-labeled" style="margin:14px 0 10px">直通 Key</div><div class="key-list">' + apiRows + '</div>' : '') +
    (!virtualRows && !apiRows ? '<p class="field-hint">该分组还没有访问凭证。</p>' : '') + '</div></section>';
}

function filterKeys() {
  const blocks = $$('[data-key-group]');
  if (!blocks.length) return;
  const query = app.keySearch.trim().toLowerCase();
  let visible = 0;
  for (const block of blocks) {
    const groupMatch = !query || block.dataset.search.includes(query);
    let showGroup = groupMatch;
    for (const row of block.querySelectorAll('[data-key-row]')) {
      const show = groupMatch || row.dataset.search.includes(query);
      row.classList.toggle('hidden', !show);
      if (show) showGroup = true;
    }
    block.classList.toggle('hidden', !showGroup);
    if (showGroup) visible += 1;
  }
  $('#keys-empty-filter')?.classList.toggle('hidden', visible > 0);
}

export { renderKeysPage, renderKeyGroupBlock, filterKeys };
