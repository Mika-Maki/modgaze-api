import { $, $$, icon, esc, PROTOCOLS, PROTOCOL_LABEL, PROTOCOL_AUTH, AUDIT_LABELS, app, nf, fmtNum, fmtMs, fmtBytes, fmtPercent, fmtDuration, fmtTime, timeAgo, statusClass, protoBadge, protoBadges, groupAccent, routerBase, routerV1, findGroup, findKey, groupRequestStats, summary, settings, runtime, api, applyTheme, toggleTheme, updateChrome, setUnauthorizedHandler, emptyState, toast, dismissToast, openModal, closeModal, confirmModal, showTestResult, setTestLoading, copyToClipboard, copyEndpoint, downloadText, applyKeyReveals } from "./core.js";
import { startPolling, stopPolling, loadState } from "./data.js";
import { standDownCrt, primeCrt } from "./crt.js";
import { stopEye } from "./eye.js";

const pendingKey = 'modgaze-logout-pending';
let logoutPending = globalThis.history?.state?.[pendingKey] === true;
try { logoutPending ||= localStorage.getItem(pendingKey) === '1'; } catch {}
let authGeneration = 0;
let logoutRequest = null;

function markLogout(pending) {
  logoutPending = pending;
  try {
    if (pending) localStorage.setItem(pendingKey, '1');
    else localStorage.removeItem(pendingKey);
    if (!globalThis.history?.state?.[pendingKey]) return;
  } catch {}
  // Retain the intent across reloads when the browser restricts Web Storage.
  try { history.replaceState({ ...history.state, [pendingKey]: pending }, ''); } catch {}
}

function showAuth(mode = 'login', options = {}) {
  authGeneration++;
  app.auth = null;
  app.authenticated = false;
  app.csrf = null;
  closeModal();
  app.data = null;
  app.stats = null;
  app.pendingImport = null;
  app.tokenBackups = null;
  app.tokenBackupsSession = null;
  app.backupErrors = null;
  app.search = '';
  app.keySearch = '';
  app.logFilters = null;
  app.reveals.clear();
  // Hidden DOM can still contain revealed credentials and password fields.
  stopEye();
  const notifications = $('#toast-root');
  if (notifications) notifications.replaceChildren();
  const view = $('#view');
  if (view) view.innerHTML = '';
  stopPolling();
  standDownCrt({ endSession: !options.network });
  $('#app').classList.add('hidden');
  const auth = $('#auth-screen');
  auth.classList.add('is-powered');
  auth.classList.remove('hidden');
  const card = $('#auth-card');
  card.querySelector('form')?.reset?.();
  const resetHint = $('#auth-reset-hint');
  // The reset command stays folded away until the operator asks for it.
  resetHint.classList.add('hidden');
  if (logoutPending) {
    card.innerHTML = `
      <h2 class="auth-title">退出状态待确认</h2>
      <p class="auth-sub" role="status">${esc(options.message || '正在确认服务器会话状态。')}</p>
      <button class="btn auth-submit" data-action="logout">${icon('refresh')} 重试退出</button>`;
  } else if (mode === 'setup') {
    card.innerHTML = `
      <div class="auth-kicker"><i></i>FIRST-RUN SETUP</div>
      <h2 class="auth-title">初始化控制台</h2>
      <p class="auth-sub">设置本机管理员密码，用于以后登录。</p>
      <form class="auth-form" data-form="auth-setup">
        <div class="field">
          <label for="auth-password"><span class="field-tag">PASSPHRASE</span>管理员密码 <span class="req">*</span></label>
          <div class="input-wrap">
            <span class="input-prompt" aria-hidden="true">&gt;</span>
            <input class="input" id="auth-password" name="password" type="password" autocomplete="new-password" minlength="10" required placeholder="至少 10 个字符，建议 16 位以上">
            <button class="icon-btn" type="button" data-action="toggle-password" data-target="auth-password" aria-label="显示密码">${icon('eye')}</button>
          </div>
          <div class="strength" id="strength-meter"><span></span><span></span><span></span><span></span></div>
          <div class="field-hint" id="strength-label">使用长密码或三组以上随机词。</div>
        </div>
        <div class="field">
          <label for="auth-confirm"><span class="field-tag">CONFIRM</span>确认密码 <span class="req">*</span></label>
          <div class="input-wrap">
            <span class="input-prompt" aria-hidden="true">&gt;</span>
            <input class="input" id="auth-confirm" name="confirm" type="password" autocomplete="new-password" minlength="10" required placeholder="再输入一次">
            <button class="icon-btn" type="button" data-action="toggle-password" data-target="auth-confirm" aria-label="显示密码">${icon('eye')}</button>
          </div>
        </div>
        <div class="form-error" role="alert"></div>
        <button class="btn auth-submit" type="submit">${icon('shield')} 启用控制台</button>
        <div class="auth-meta"><span>密码只用于本机登录，不会发送到任何上游。</span><span>LOCAL</span></div>
      </form>`;
  } else if (options.broken) {
    card.innerHTML = `
      <div class="auth-alert-icon">${icon('alert')}</div>
      <div class="auth-kicker"><i></i>AUTHENTICATION</div>
      <h2 class="auth-title">管理员密码文件异常</h2>
      <p class="auth-sub">${esc(options.message || '无法读取本地管理员密码文件。')}</p>
      <div class="info-box">${icon('terminal')}<span>在服务器终端运行 <code>npm run admin:password</code> 重新设置密码。该命令只写入加盐哈希，不会显示明文。</span></div>
    `;
  } else if (options.network) {
    card.innerHTML = `
      <div class="auth-alert-icon">${icon('alert')}</div>
      <div class="auth-kicker"><i></i>CONNECTION</div>
      <h2 class="auth-title">无法连接管理台</h2>
      <p class="auth-sub">${esc(options.message || '管理服务尚未启动或端口未开放。')}</p>
      <button class="btn auth-submit" data-action="retry-boot">${icon('refresh')} 重新连接</button>
    `;
  } else {
    card.innerHTML = `
      <div class="auth-kicker"><i></i>ACCESS TERMINAL</div>
      <h2 class="auth-title">登录控制台</h2>
      <form class="auth-form" data-form="auth-login">
        <div class="field">
          <label for="auth-password"><span class="field-tag">PASSPHRASE</span>管理员密码</label>
          <div class="input-wrap">
            <span class="input-prompt" aria-hidden="true">&gt;</span>
            <input class="input" id="auth-password" name="password" type="password" autocomplete="current-password" required autofocus placeholder="输入管理员密码">
            <button class="icon-btn" type="button" data-action="toggle-password" data-target="auth-password" aria-label="显示密码">${icon('eye')}</button>
          </div>
        </div>
        <div class="form-error${options.loginError ? ' show' : ''}" role="alert">${esc(options.loginError || '')}</div>
        <button class="btn auth-submit" type="submit">${icon('key')} 登录</button>
        <div class="auth-meta"><span>本地会话 · 12 小时绝对过期</span><button type="button" data-action="show-reset-help">忘记密码？</button></div>
      </form>`;
  }
  const focusTarget = card.querySelector('input') || card.querySelector('button') || card.querySelector('.auth-title');
  if (focusTarget) {
    if (focusTarget.matches('.auth-title')) focusTarget.tabIndex = -1;
    requestAnimationFrame(() => { if (!auth.classList.contains('hidden')) focusTarget.focus({ preventScroll: true }); });
  }
}
function sessionExpired() {
  if (!app.authenticated) return;
  showAuth('login');
  toast('登录状态已失效，请重新登录', 'info');
}
async function revokeSession(csrfToken) {
  let message = '请重试退出，以确认服务器会话状态。';
  try {
    let status;
    if (!csrfToken) {
      status = await api('/api/auth/status', { csrf: false });
      csrfToken = status.csrfToken;
    }
    if (csrfToken) {
      try { await api('/api/auth/logout', { method: 'POST', body: {}, csrfToken }); }
      catch (error) {
        if (error.status === 429) message = '请求较频繁，请在 ' + (error.retryAfter ?? 4) + ' 秒后重试退出。';
      }
      // A lost response can mean either a live session or a completed revocation.
      status = await api('/api/auth/status', { csrf: false });
    }
    if (status?.authenticated === false && !status.error) {
      markLogout(false);
      showAuth(status.configured === false ? 'setup' : 'login');
      toast('已退出登录', 'info');
      return;
    }
  } catch (error) {
    message = error.status === 429 ? '状态查询受限，请在 ' + (error.retryAfter ?? 4) + ' 秒后重试退出。' : '暂时无法确认服务器会话，请在连接恢复后重试退出。';
  }
  showAuth('login', { message });
}

function logout() {
  if (logoutRequest) return logoutRequest;
  const csrfToken = app.csrf;
  markLogout(true);
  showAuth();
  logoutRequest = revokeSession(csrfToken).finally(() => { logoutRequest = null; });
  return logoutRequest;
}

globalThis.addEventListener?.('online', () => { if (logoutPending) void logout(); });
globalThis.addEventListener?.('storage', event => {
  if (event.key !== pendingKey) return;
  if (event.newValue === '1') {
    logoutPending = true;
    showAuth();
  } else if (logoutPending && !logoutRequest) {
    logoutPending = false;
    showAuth();
  }
});

async function bootAuth() {
  if (logoutPending) return logout();
  const generation = ++authGeneration;
  $('#auth-screen')?.classList.remove('is-powered');
  try {
    const status = await api('/api/auth/status', { csrf: false });
    if (generation !== authGeneration) return;
    app.auth = status;
    if (status.error) { showAuth('login', { broken: true, message: status.error }); return; }
    if (!status.configured) { showAuth('setup'); return; }
    if (status.authenticated) { app.csrf = status.csrfToken; await enterApp({ generation }); }
    else { showAuth('login'); }
  } catch (error) {
    if (generation === authGeneration) showAuth('login', { network: true, message: error.message });
  }
}
async function enterApp({ verifySession = false, generation = ++authGeneration } = {}) {
  if (logoutPending || generation !== authGeneration) return;
  if (verifySession) {
    // A 200 login response only proves the password was accepted. Confirm that
    // the browser/proxy actually returned the HttpOnly session cookie before
    // showing the app or starting requests that would immediately return 401.
    let status;
    try { status = await api('/api/auth/status', { csrf: false }); }
    catch (error) {
      if (generation !== authGeneration) return;
      throw error;
    }
    if (generation !== authGeneration) return;
    if (!status?.authenticated) {
      app.csrf = null;
      const error = new Error('登录 Cookie 未能保存或随请求返回。请允许本站使用 Cookie，并检查浏览器或代理的 Cookie 过滤，重新加载后再登录。');
      error.code = 'session_cookie_missing';
      throw error;
    }
    app.auth = status;
    app.csrf = status.csrfToken;
  }
  const card = $('#auth-card');
  if (card) {
    card.querySelector('form')?.reset();
    card.replaceChildren();
  }
  app.authenticated = true;
  $('#auth-screen').classList.add('hidden');
  $('#auth-screen').classList.remove('is-powered');
  primeCrt({ newLogin: verifySession });
  $('#app').classList.remove('hidden');
  startPolling();
  try { await loadState(); }
  catch (error) {
    if (generation === authGeneration) throw error;
  }
}
export { showAuth, sessionExpired, bootAuth, enterApp, logout };
