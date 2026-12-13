import { $, $$, icon, esc, PROTOCOLS, PROTOCOL_LABEL, PROTOCOL_AUTH, AUDIT_LABELS, app, nf, fmtNum, fmtMs, fmtBytes, fmtPercent, fmtDuration, fmtTime, timeAgo, statusClass, protoBadge, protoBadges, groupAccent, routerBase, routerV1, findGroup, findKey, groupRequestStats, summary, settings, runtime, api, applyTheme, toggleTheme, updateChrome, setUnauthorizedHandler, emptyState, toast, dismissToast, openModal, closeModal, confirmModal, showTestResult, setTestLoading, copyToClipboard, copyEndpoint, downloadText, applyKeyReveals } from "./core.js";
import { renderOverview, renderTrafficChart, updateLiveStats } from "./views/dashboard.js";
import { renderHub, mountHub } from "./views/hub.js";
import { cleanupOrbit } from "./orbit.js";
import { stopEye } from "./eye.js";
import { standDownCrt, buildRemaining } from "./crt.js";
import { loadTokenUsage, loadTokenBackups, loadGroupTokenUsage } from "./data.js";
import { renderGroupsPage, filterGroups } from "./views/groups.js";
import { renderGroupDetailPage } from "./views/group-detail.js";
import { renderKeysPage, filterKeys } from "./views/keys.js";
import { renderLogsPage, mountLogs } from "./views/logs.js";
import { renderSystemPage } from "./views/system.js";
/* ---------------- routing / render ---------------- */
function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '').trim();
  if (!raw) return { name: 'overview' };
  const parts = raw.split('/').filter(Boolean);
  if (parts[0] === 'groups') {
    if (parts.length === 1) return { name: 'groups' };
    return { name: 'group', id: decodeURIComponent(parts[1]), tab: parts[2] || 'overview' };
  }
  if (parts[0] === 'keys') return { name: 'keys' };
  if (parts[0] === 'logs' || (parts[0] === 'system' && parts[1] === 'audit')) return { name: 'logs' };
  if (parts[0] === 'system') return { name: 'system', tab: parts[1] || 'general' };
  return { name: 'overview' };
}
function navigate(hash) {
  if (location.hash === hash) { app.route = parseRoute(); render(); }
  else location.hash = hash;
}
function navigateFromHub(hash) {
  if (!hash || (location.hash === hash && app.route.name === 'overview')) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { navigate(hash); return; }
  const stage = $('#hub-stage');
  if (!stage) { navigate(hash); return; }
  if (stage.classList.contains('is-departing')) return;
  stage.classList.add('is-departing');
  document.body.dataset.transition = 'leaving';
  window.setTimeout(function () { navigate(hash); }, 380);
}
function setShell(routeName) {
  const hub = routeName === 'overview' || routeName === 'loading';
  document.body.dataset.route = routeName === 'overview' ? 'hub' : routeName === 'loading' ? 'loading' : 'console';
  const view = $('#view');
  if (view) view.className = 'view ' + (hub ? 'view--hub' : 'view--console');
  const titles = {
    overview: 'Modgaze · 控制中枢', loading: 'Modgaze · 正在连接',
    groups: 'Modgaze · 上游分组', group: 'Modgaze · 分组详情',
    logs: 'Modgaze · 日志', keys: 'Modgaze · 本地密钥', system: 'Modgaze · 系统与维护',
  };
  document.title = titles[routeName] || 'Modgaze · 控制中枢';
}
let pendingEntry = 0;
function render({ focus = false } = {}) {
  clearTimeout(pendingEntry);
  const loadingStage = document.querySelector('.observatory.is-loading');
  const remaining = buildRemaining();
  if (loadingStage && app.route.name !== 'overview' && remaining > 0) {
    const session = app.csrf;
    const route = JSON.stringify(app.route);
    const hash = location.hash;
    pendingEntry = setTimeout(() => {
      if (!app.authenticated || app.csrf !== session || JSON.stringify(app.route) !== route || location.hash !== hash || !loadingStage.isConnected) return;
      render({ focus });
    }, remaining + 16);
    return;
  }
  app.viewSequence = (app.viewSequence || 0) + 1;
  updateChrome();
  setShell(app.route.name);
  delete document.body.dataset.transition;
  const view = $('#view');
  if (!app.data) { view.innerHTML = ''; return; }
  let html = '';
  switch (app.route.name) {
    case 'groups': html = renderGroupsPage(); break;
    case 'group': html = renderGroupDetailPage(); break;
    case 'keys': html = renderKeysPage(); break;
    case 'logs': html = renderLogsPage(); break;
    case 'system': html = renderSystemPage(); break;
    case 'overview': html = renderHub(); break;
    default: html = renderHub();
  }
  if (focus && view.classList) view.classList.add('is-navigating');
  const currentStage = view.querySelector('.observatory');
  if (app.route.name === 'overview' && currentStage) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const nextStage = template.content.querySelector('.observatory');
    ['.observatory-heading', '.observatory-controls', '.observatory-register'].forEach(selector => {
      const section = currentStage.querySelector(selector);
      section.replaceChildren(...nextStage.querySelector(selector).children);
      section.inert = false;
    });
    currentStage.classList.remove('is-loading');
    currentStage.removeAttribute('aria-busy');
    const usage = template.content.querySelector('.observatory-usage');
    const previousUsage = view.querySelector('.observatory-usage');
    if (previousUsage) { usage.open = previousUsage.open; previousUsage.replaceWith(usage); }
    else view.append(usage);
  } else {
    stopEye();
    view.innerHTML = html;
  }
  if (app.route.name === 'overview') { mountHub(); void loadTokenUsage(); }
  else { cleanupOrbit(); stopEye(); standDownCrt(); }
  if (app.route.name === 'groups' || app.route.name === 'group') void loadGroupTokenUsage();
  if (app.route.name === 'logs') mountLogs();
  if (app.route.name === 'system' && app.route.tab === 'backups') void loadTokenBackups();
  applyKeyReveals();
  filterGroups();
  filterKeys();
  updateLiveStats();
  if (app.route.name === 'overview') setTimeout(() => renderTrafficChart(), 0);
  if (focus) {
    const target = view.querySelector('h1') || view;
    target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
  }
}
function renderLoading() {
  setShell('loading');
  const view = $('#view');
  if (!view) return;
  view.innerHTML = renderHub({ loading: true });
  mountHub();
}
function renderFatal(error) {
  clearTimeout(pendingEntry);
  stopEye();
  standDownCrt();
  setShell('console');
  const view = $('#view');
  if (!view) return;
  view.innerHTML = `
    <div class="card card-pad" style="margin-top:40px">
      <div class="empty-state">
        <div class="empty-icon">${icon('alert')}</div>
        <b>无法加载控制台数据</b>
        <p>${esc(error.message || '配置或服务出现异常。详细原因请查看服务端日志。')}</p>
        <button class="btn btn-primary" data-action="refresh">${icon('refresh')} 重新加载</button>
      </div>
    </div>`;
}
function showOffline(message) {
  app.offline = true;
  const banner = $('#offline-banner');
  if (banner) { banner.classList.remove('hidden'); $('#offline-text').textContent = message; }
  updateChrome();
}
function hideOffline() {
  app.offline = false;
  $('#offline-banner')?.classList.add('hidden');
}

export { parseRoute, navigate, navigateFromHub, render, renderLoading, renderFatal, showOffline, hideOffline };
