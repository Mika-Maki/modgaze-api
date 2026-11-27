/* One geometric build per authenticated session. Replaced DOM resumes time. */
let startedAt = 0;
let played = false;
let timers = [];
const classes = ['optic-build', 'optic-outline', 'optic-filled', 'optic-ready'];
const seenKey = 'modgaze:entry-seen';
function clearTimers() { timers.forEach(clearTimeout); timers = []; }
function primeCrt({ newLogin = false } = {}) {
  clearTimers();
  startedAt = 0;
  played = false;
  // This tab remembers only presentation state, after the server confirms its session.
  try {
    played = !newLogin && sessionStorage.getItem(seenKey) === '1';
    sessionStorage.setItem(seenKey, '1');
  } catch { /* Browsers with restricted storage can still play the entry sequence. */ }
  document.body.classList.remove('crt-init', 'crt-ui');
  return !played;
}
function standDownCrt({ endSession = false } = {}) {
  clearTimers();
  document.body.classList.remove('crt-init', 'crt-ui');
  document.querySelector('#hub-stage')?.classList.remove(...classes);
  if (startedAt) played = true;
  if (endSession) {
    try { sessionStorage.removeItem(seenKey); } catch {}
  }
}
function buildRemaining() { return played || !startedAt ? 0 : Math.max(0, 900 - (performance.now() - startedAt)); }
function beginCrt(stage) {
  clearTimers();
  document.body.classList.remove('crt-init', 'crt-ui');
  if (played || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { stage.classList.remove(...classes); played = true; return; }
  if (!startedAt) startedAt = performance.now();
  const elapsed = performance.now() - startedAt;
  if (elapsed >= 900) { stage.classList.remove(...classes); played = true; return; }
  stage.classList.add('optic-build');
  [[0, 'optic-outline'], [240, 'optic-filled'], [540, 'optic-ready']].forEach(([at, name]) => {
    if (elapsed >= at) stage.classList.add(name);
    else timers.push(setTimeout(() => stage.isConnected && stage.classList.add(name), at - elapsed));
  });
  timers.push(setTimeout(() => { stage.classList.remove(...classes); played = true; }, 900 - elapsed));
}
export { beginCrt, primeCrt, standDownCrt, buildRemaining };
