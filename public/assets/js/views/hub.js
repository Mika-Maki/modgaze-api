/* The central living instrument and its flat control rail. */
import { icon, esc, fmtNum, fmtPercent, app } from '../core.js';
import { eyeMarkup, initEye } from '../eye.js';
import { beginCrt } from '../crt.js';
import { renderTokenUsage } from './dashboard.js';

function renderHub({ loading = false } = {}) {
  const data = app.data || {};
  const stats = app.stats || data.stats || {};
  const groups = data.groups || [];
  const summary = data.summary || {};
  const port = data.runtime?.routerPort ?? data.settings?.port ?? 8787;
  const healthy = Boolean(data.service?.running) && !app.offline;
  const entries = [
    ['上游分组', '#/groups', `${groups.length} 组`],
    ['本地密钥', '#/keys', `${summary.virtualKeys || 0} 枚`],
    ['调用日志', '#/logs', '请求与计费'],
    ['系统设置', '#/system/general', '监听与路由'],
    ['配置备份', '#/system/backups', `${(data.backups || []).length} 份备份`],
  ];
  return `<section id="hub-stage" class="observatory${loading ? ' is-loading' : ''}" aria-label="模型控制中枢" ${loading ? 'aria-busy="true"' : ''}>
    <header class="observatory-heading"><h1>模型控制中枢</h1><span class="observatory-status">${loading ? '正在连接' : healthy ? '服务运行中' : '服务未运行'}</span></header>
    <div class="observatory-optic"><div class="observatory-meridian" aria-hidden="true"></div><div class="eye-shell">${eyeMarkup('observatory')}</div></div>
    <nav class="observatory-controls" aria-label="主功能" ${loading ? 'inert' : ''}>${entries.map(([title, href, detail]) => `<a href="${href}"><strong>${title}</strong><small>${loading ? '—' : esc(detail)}</small><span aria-hidden="true">↗</span></a>`).join('')}</nav>
    <div class="observatory-register" ${loading ? 'inert' : ''}><button id="endpoint-chip" data-action="copy-endpoint" title="复制本地 Base URL"><span class="endpoint-text">${loading ? '连接中' : `127.0.0.1:${esc(port)}`}</span>${icon('copy','tiny')}</button><span>请求 <b data-hub-requests>${loading ? '—' : fmtNum(stats.requests || 0)}</b></span><span>错误率 <b data-hub-errors>${loading ? '—' : fmtPercent(stats.errorRate || 0)}</b></span><span id="sidebar-version">${loading ? '' : `v${esc(data.version || '1.1.0')}`}</span></div>
  </section>${loading ? '' : `<details class="observatory-usage"><summary>查看用量与费用</summary><div data-token-usage>${renderTokenUsage()}</div></details>`}`;
}
function mountHub() {
  const stage = document.querySelector('#hub-stage');
  if (!stage) return;
  initEye();
  beginCrt(stage);
}
export { renderHub, mountHub };
