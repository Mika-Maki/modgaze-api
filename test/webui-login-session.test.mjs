import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function browserModule(path, bindings) {
  const source = await readFile(new URL('../public/assets/js/' + path, import.meta.url), 'utf8');
  const names = [...source.matchAll(/export\s*\{([^}]+)\};/g)].flatMap(match => match[1].split(',').map(name => name.trim()));
  const functions = [...source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map(match => match[1]);
  const script = source.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '')
    .replace(/export\s*\{[^}]+\};/g, '').replace(/export\s+(?=(?:async\s+)?function)/g, '');
  return vm.runInNewContext(script + '\n;({' + [...names, ...functions].join(',') + '});', bindings, { filename: path });
}
function classList(...initial) {
  const names = new Set(initial);
  return { add: (...values) => values.forEach(value => names.add(value)), remove: (...values) => values.forEach(value => names.delete(value)), contains: name => names.has(name), toggle(name, value) { if (value) names.add(name); else names.delete(name); } };
}
async function authHarness(status) {
  const app = { authenticated: false, csrf: 'login-response-csrf' };
  const nodes = { '#app': { classList: classList('hidden') }, '#auth-screen': { classList: classList() } };
  const requests = [], effects = [];
  const auth = await browserModule('auth.js', {
    app, $: selector => nodes[selector],
    api: async (path, options) => { requests.push({ path, options }); return typeof status === 'function' ? status() : status; },
    primeCrt() { effects.push('crt'); }, startPolling() { effects.push('polling'); }, loadState: async () => { effects.push('state'); },
  });
  return { ...auth, app, nodes, requests, effects };
}

test('login does not show the app or start polling when its cookie was not returned', async () => {
  const h = await authHarness({ authenticated: false, csrfToken: null });
  await assert.rejects(h.enterApp({ verifySession: true }), error => error.code === 'session_cookie_missing' && error.message.includes('Cookie'));
  assert.equal(h.app.authenticated, false);
  assert.equal(h.app.csrf, null);
  assert.ok(h.nodes['#app'].classList.contains('hidden'));
  assert.ok(!h.nodes['#auth-screen'].classList.contains('hidden'));
  assert.deepEqual(h.effects, []);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].path, '/api/auth/status');
  assert.equal(h.requests[0].options.csrf, false);
});

test('login waits for a real session round trip and uses its confirmed CSRF token', async () => {
  const h = await authHarness({ authenticated: true, csrfToken: 'confirmed-csrf' });
  await h.enterApp({ verifySession: true });
  assert.equal(h.app.authenticated, true);
  assert.equal(h.app.csrf, 'confirmed-csrf');
  assert.deepEqual(h.effects, ['crt', 'polling', 'state']);
  assert.ok(!h.nodes['#app'].classList.contains('hidden'));
  assert.ok(h.nodes['#auth-screen'].classList.contains('hidden'));
});

test('a failed session check does not grant a provisional authenticated state', async () => {
  const error = new Error('status request failed');
  const h = await authHarness(() => { throw error; });
  await assert.rejects(h.enterApp({ verifySession: true }), actual => actual === error);
  assert.equal(h.app.authenticated, false);
  assert.deepEqual(h.effects, []);
});

test('restoring an already confirmed session does not make a redundant auth request', async () => {
  const h = await authHarness({ authenticated: true });
  await h.enterApp();
  assert.equal(h.requests.length, 0);
  assert.equal(h.app.authenticated, true);
});

async function submitHarness(kind, { enterError, loginError } = {}) {
  const app = {};
  const fieldError = { textContent: '', classList: classList() };
  const button = { disabled: false, classList: classList() };
  const fields = kind === 'auth-setup' ? ['password', 'confirm'] : ['password'];
  const form = {
    dataset: { form: kind }, isConnected: true,
    elements: fields.map(name => ({ name, value: 'sample-password' })),
    reset() { for (const field of this.elements) field.value = ''; },
    remove() { this.isConnected = false; },
    querySelector: selector => selector === '.form-error' ? fieldError : selector === '[type="submit"]' ? button : null,
  };
  const calls = [], screens = [];
  const forms = await browserModule('forms.js', {
    readableError: error => error.message || String(error), app,
    FormData: class extends Map { constructor(form) { super(form.elements.map(field => [field.name, field.value])); } },
    api: async (_path, { body }) => {
      assert.equal(body.password, 'sample-password');
      if (loginError) throw loginError;
      return { csrfToken: 'login-response-csrf' };
    },
    enterApp: async options => {
      assert.equal(form.isConnected, false);
      assert.ok(form.elements.every(field => field.value === ''));
      calls.push(options);
      if (enterError) throw enterError;
    },
    showAuth: (mode, options) => screens.push({ mode, options }),
  });
  const submit = () => forms.handleSubmit({ target: { closest: () => form }, preventDefault() {} });
  return { submit, calls, screens, form, fieldError, button };
}
for (const kind of ['auth-login', 'auth-setup']) {
  test(kind + ' clears and removes credential fields before checking the cookie', async () => {
    const h = await submitHarness(kind);
    await h.submit();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]?.verifySession, true);
    assert.equal(h.button.disabled, false);
  });

  test(kind + ' retains a usable blank form after authentication fails', async () => {
    const h = await submitHarness(kind, { loginError: new Error('认证失败') });
    await h.submit();
    assert.equal(h.form.isConnected, true);
    assert.ok(h.form.elements.every(field => field.value === ''));
    assert.equal(h.button.disabled, false);
    assert.equal(h.fieldError.textContent, '认证失败');
    assert.equal(h.calls.length, 0);
  });
}

test('cookie verification failure creates a fresh login form with the reason', async () => {
  const h = await submitHarness('auth-setup', { enterError: new Error('请允许本站 Cookie 后重新登录') });
  await h.submit();
  assert.equal(h.screens.length, 1);
  assert.equal(h.screens[0].mode, 'login');
  assert.match(h.screens[0].options.loginError, /Cookie/);
});

test('entry build is remembered per tab after auth, with a fresh build on login and storage restrictions tolerated', async () => {
  const memory = new Map();
  const sessionStorage = {
    getItem: key => memory.get(key),
    setItem: (key, value) => memory.set(key, value),
    removeItem: key => memory.delete(key),
  };
  const document = { body: { classList: classList() }, querySelector: () => null };
  const first = await browserModule('crt.js', { document, sessionStorage, clearTimeout });
  assert.equal(first.primeCrt({ newLogin: true }), true);
  assert.deepEqual([...memory.values()], ['1']);
  const restored = await browserModule('crt.js', { document, sessionStorage, clearTimeout });
  assert.equal(restored.primeCrt(), false);
  assert.equal(restored.primeCrt({ newLogin: true }), true);
  restored.standDownCrt({ endSession: true });
  assert.equal(memory.size, 0);
  assert.equal(restored.primeCrt(), true);
  const restricted = await browserModule('crt.js', { document, clearTimeout });
  assert.equal(restricted.primeCrt(), true);
  assert.doesNotThrow(() => restricted.standDownCrt({ endSession: true }));
});

function storage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

async function logoutHarness(fetch, localStorage = storage(), history) {
  const nodes = Object.fromEntries(['#app', '#view', '#auth-card', '#modal-root', '#auth-reset-hint', '#auth-screen'].map(id => [id, {
    innerHTML: '', classList: classList(), querySelector: () => null,
    replaceChildren() { this.innerHTML = ''; },
  }]));
  const document = { body: { classList: classList() }, querySelector: id => nodes[id], querySelectorAll: () => [] };
  const notices = [], events = {}, effects = [];
  const core = await browserModule('core.js', { document, fetch });
  const auth = await browserModule('auth.js', {
    ...core, localStorage, history, addEventListener(name, fn) { events[name] = fn; },
    stopEye() {}, stopPolling() {}, standDownCrt() {}, toast: message => notices.push(message),
    primeCrt() {}, startPolling() { effects.push('polling'); }, loadState() { effects.push('load'); },
  });
  const actions = await browserModule('actions.js', { ...core, ...auth });
  const logoutButton = { dataset: { action: 'logout' } };
  const clickLogout = () => actions.handleClick({
    target: { closest: selector => selector === '[data-action]' ? logoutButton : null }, preventDefault() {},
  });
  const { app } = core;
  const signedIn = () => {
    Object.assign(app, {
      authenticated: true, csrf: 'sample-token', auth: { csrfToken: 'sample-token' },
      modalSecret: 'sample-secret', data: {}, pendingImport: { keys: [] }, stats: {},
    });
    app.reveals.add('sample');
    nodes['#view'].innerHTML = 'sample-private-view';
    nodes['#modal-root'].innerHTML = 'sample-private-modal';
  };
  const checkLocked = () => {
    assert.equal(app.authenticated, false);
    assert.ok(nodes['#app'].classList.contains('hidden'));
    for (const name of ['csrf', 'auth', 'data', 'stats', 'pendingImport', 'modalSecret']) assert.equal(app[name], null, name);
    assert.equal(app.reveals.size, 0);
    assert.equal(nodes['#view'].innerHTML, '');
    assert.equal(nodes['#modal-root'].innerHTML, '');
    assert.deepEqual(effects, []);
  };
  return { ...auth, nodes, events, notices, signedIn, clickLogout, checkLocked, localStorage };
}
const statusResponse = authenticated => Response.json({
  configured: true, authenticated, csrfToken: authenticated ? 'sample-token' : null,
});

test('429 logout clears local data immediately and remains locked across reload until retry confirms anonymous', async () => {
  const flight = Promise.withResolvers();
  let active = true, attempts = 0;
  const calls = [];
  const fetch = async (path, options) => {
    calls.push(path);
    if (path === '/api/auth/status') return statusResponse(active);
    assert.equal(path, '/api/auth/logout');
    assert.equal(options.headers['x-csrf-token'], 'sample-token');
    if (++attempts < 3) {
      await flight.promise;
      return Response.json({}, { status: 429, headers: { 'Retry-After': '9' } });
    }
    active = false;
    return Response.json({ ok: true });
  };
  const h = await logoutHarness(fetch);
  h.signedIn();
  const click = h.clickLogout();
  h.checkLocked();
  assert.match(h.nodes['#auth-card'].innerHTML, /退出状态待确认/);
  assert.deepEqual(calls, ['/api/auth/logout']);
  flight.resolve();
  await click;
  assert.match(h.nodes['#auth-card'].innerHTML, /9 秒后重试/);
  assert.deepEqual(h.notices, []);
  const fresh = await logoutHarness(fetch, h.localStorage);
  await fresh.bootAuth();
  await fresh.enterApp();
  fresh.checkLocked();
  assert.deepEqual(fresh.notices, []);
  assert.match(fresh.nodes['#auth-card'].innerHTML, /data-action="logout"/);
  await fresh.clickLogout();
  assert.deepEqual(fresh.notices, ['已退出登录']);
  assert.match(fresh.nodes['#auth-card'].innerHTML, /data-form="auth-login"/);
  assert.equal(fresh.localStorage.getItem('modgaze-logout-pending'), null);
});

test('offline logout retries on reconnection with Web Storage restricted', async () => {
  let offline = true, active = true;
  const history = { state: null, replaceState(value) { this.state = value; } };
  const restricted = { getItem() { throw Error('unavailable'); }, setItem() { throw Error('unavailable'); } };
  const fetch = async path => {
    if (offline) throw Error('offline');
    if (path === '/api/auth/status') return statusResponse(active);
    active = false;
    return Response.json({ ok: true });
  };
  const h = await logoutHarness(fetch, restricted, history);
  h.signedIn();
  await h.clickLogout();
  h.checkLocked();
  assert.deepEqual(h.notices, []);
  const fresh = await logoutHarness(fetch, restricted, history);
  await fresh.bootAuth();
  assert.match(fresh.nodes['#auth-card'].innerHTML, /退出状态待确认/);
  offline = false;
  fresh.events.online();
  await fresh.logout(); // Joins the request started by the online event.
  assert.deepEqual(fresh.notices, ['已退出登录']);
  assert.equal(active, false);
  assert.equal(history.state['modgaze-logout-pending'], false);
});

test('a lost logout response completes only after an affirmative anonymous status', async () => {
  const status = Promise.withResolvers();
  const h = await logoutHarness(async path => {
    if (path === '/api/auth/logout') throw Error('response lost');
    return status.promise;
  });
  h.signedIn();
  const click = h.clickLogout();
  await new Promise(resolve => setImmediate(resolve));
  h.checkLocked();
  assert.deepEqual(h.notices, []);
  status.resolve(statusResponse(false));
  await click;
  assert.deepEqual(h.notices, ['已退出登录']);
});

test('an incomplete auth status cannot confirm logout', async () => {
  const h = await logoutHarness(async () => Response.json({ ok: true }));
  h.signedIn();
  await h.clickLogout();
  h.checkLocked();
  assert.deepEqual(h.notices, []);
  assert.match(h.nodes['#auth-card'].innerHTML, /退出状态待确认/);
});

for (const operation of ['bootAuth', 'enterApp']) {
  test('a stale ' + operation + ' response arriving after confirmed logout cannot reopen the app', async () => {
    const original = Promise.withResolvers();
    let first = true;
    const h = await logoutHarness(async path => {
      if (path === '/api/auth/logout') return Response.json({ ok: true });
      if (first) { first = false; return original.promise; }
      return statusResponse(false);
    });
    h.signedIn();
    const pending = h[operation]({ verifySession: true });
    await h.clickLogout();
    original.resolve(statusResponse(true));
    await pending;
    h.checkLocked();
    assert.deepEqual(h.notices, ['已退出登录']);
  });
}

test('the password prompt wipes its input on submit and on dismissal', async () => {
  for (const submit of [true, false]) {
    const input = { value: 'sample-password' };
    let onSubmit, onClose, mounted = false;
    const form = { addEventListener(name, fn) { assert.equal(name, 'submit'); onSubmit = fn; } };
    const closeModal = () => { mounted = false; onClose(); };
    const { passwordPrompt } = await browserModule('dialogs.js', {
      $: selector => selector === '#prompt-password' ? input : form, icon: () => '', esc: value => value,
      openModal(options) { onClose = options.onClose; mounted = true; }, closeModal,
    });
    const result = passwordPrompt({});
    if (submit) onSubmit({ preventDefault() {} });
    else closeModal();
    assert.equal(await result, submit ? 'sample-password' : null);
    assert.equal(input.value, '');
    assert.equal(mounted, false);
  }
});

test('a late password change cannot put the rotated CSRF token back after logout', async () => {
  const request = Promise.withResolvers();
  const app = { csrf: 'sample-token' };
  const notices = [];
  const fields = ['currentPassword', 'newPassword', 'confirm'].map(name => ({ name, value: 'sample-password' }));
  const form = {
    dataset: { form: 'change-password' }, elements: fields, querySelector() { return null; },
    reset() { for (const field of fields) field.value = ''; },
  };
  const { handleSubmit } = await browserModule('forms.js', {
    app, api: () => request.promise, FormData: class extends Map { constructor(form) { super(form.elements.map(f => [f.name, f.value])); } },
    toast: message => notices.push(message),
  });
  const result = handleSubmit({ target: { closest: () => form }, preventDefault() {} });
  app.csrf = null;
  request.resolve({ csrfToken: 'rotated-token' });
  await result;
  assert.equal(app.csrf, null);
  assert.ok(fields.every(field => field.value === ''));
  assert.deepEqual(notices, []);
});
