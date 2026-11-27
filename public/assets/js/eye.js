/* Modgaze — the abyssal eye.
   Pure SVG geometry; JS only maps the pointer to a gaze vector.
   The same coordinates also drive the CRT build sequence (see crt.css):
   the wireframe, the material fill and the final eye all share one frame,
   so the eye is constructed in place instead of being swapped. */

const TAU = Math.PI * 2;
const EYE = { x: 500, y: 308, iris: 160, pupil: 58 };
const EYE_PATH = 'M 54 312 C 168 194 312 126 470 116 C 650 104 816 184 946 305 C 824 426 666 500 492 508 C 320 516 166 436 54 312 Z';
const LID_TOP_LEFT = 'M 54 312 C 168 194 312 126 470 116';
const LID_TOP_RIGHT = 'M 946 305 C 816 184 650 104 470 116';
const LID_BOTTOM_LEFT = 'M 54 312 C 166 436 320 516 492 508';
const LID_BOTTOM_RIGHT = 'M 946 305 C 824 426 666 500 492 508';
let eyeBound = false;
let eyeController = null;
let pointerFrame = 0;
let pendingPointer = null;

function noise(index, salt = 0) {
  const value = Math.sin(index * 127.1 + salt * 311.7) * 43758.5453123;
  return value - Math.floor(value);
}

function buildCollarette() {
  const points = [];
  const count = 72;
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * TAU;
    const radius = 82 + Math.sin(angle * 7) * 4 + (noise(index, 21) - 0.5) * 8;
    points.push((EYE.x + Math.cos(angle) * radius).toFixed(1) + ' ' + (EYE.y + Math.sin(angle) * radius).toFixed(1));
  }
  return 'M ' + points.join(' L ') + ' Z';
}

function buildPupil() {
  const points = [];
  const count = 64;
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * TAU;
    const radius = EYE.pupil + Math.sin(angle * 5 + 1.2) * 0.9 + (noise(index, 31) - 0.5) * 0.9;
    points.push((EYE.x + Math.cos(angle) * radius).toFixed(1) + ' ' + (EYE.y + Math.sin(angle) * radius).toFixed(1));
  }
  return 'M ' + points.join(' L ') + ' Z';
}

function initMarkup(id) {
  // Build pass: calibration dot, locator axes, concentric rings and eyelid edges.
  // Every coordinate is the final eye's own coordinate, so nothing moves later.
  const cx = EYE.x;
  const cy = EYE.y;
  return '<g class="eye-init" aria-hidden="true">' +
    '<g class="cv-cal">' +
      '<path class="cv-hair" d="M ' + (cx - 30) + ' ' + cy + ' H ' + (cx + 30) + ' M ' + cx + ' ' + (cy - 30) + ' V ' + (cy + 30) + '"/>' +
      '<path class="cv-hair cv-hair-corner" d="M ' + (cx - 13) + ' ' + (cy - 9) + ' h -7 v 7 M ' + (cx + 13) + ' ' + (cy - 9) + ' h 7 v 7 M ' + (cx - 13) + ' ' + (cy + 9) + ' h -7 v -7 M ' + (cx + 13) + ' ' + (cy + 9) + ' h 7 v -7"/>' +
      '<circle class="cv-core" cx="' + cx + '" cy="' + cy + '" r="2.6"/>' +
    '</g>' +
    '<g class="cv-axes">' +
      '<line class="cv-axis" x1="54" y1="312" x2="946" y2="305"/>' +
      '<line class="cv-axis" x1="500" y1="116" x2="500" y2="508"/>' +
    '</g>' +
    '<circle class="cv-ring cv-pupil-ring" cx="' + cx + '" cy="' + cy + '" r="' + EYE.pupil + '" pathLength="1"/>' +
    '<circle class="cv-ring cv-iris-ring" cx="' + cx + '" cy="' + cy + '" r="' + EYE.iris + '" pathLength="1"/>' +
    '<path class="cv-lid cv-lid-ul" d="' + LID_TOP_LEFT + '" pathLength="1"/>' +
    '<path class="cv-lid cv-lid-ur" d="' + LID_TOP_RIGHT + '" pathLength="1"/>' +
    '<path class="cv-lid cv-lid-ll" d="' + LID_BOTTOM_LEFT + '" pathLength="1"/>' +
    '<path class="cv-lid cv-lid-lr" d="' + LID_BOTTOM_RIGHT + '" pathLength="1"/>' +
    '<g clip-path="url(#' + id('eye-clip') + ')">' +
      '<rect class="cv-scan" x="30" y="-170" width="940" height="170" fill="url(#' + id('scan') + ')"/>' +
    '</g>' +
  '</g>';
}

// One bounded entry: repeated overview renders reuse the dense SVG geometry.
let lastEyeKey = '';
let lastEyeMarkup = '';
function eyeMarkup(prefix = 'core', options = {}) {
  const cacheKey = JSON.stringify([prefix, options.init !== false]);
  if (cacheKey === lastEyeKey) return lastEyeMarkup;
  const id = value => prefix + '-' + value;
  const build = options.init !== false;
  const fibers = [];
  const hatch = [];
  const folds = [];
  const point = (a, r) => `${(500 + Math.cos(a) * r).toFixed(2)} ${(308 + Math.sin(a) * r).toFixed(2)}`;
  for (let i = 0; i < 360; i++) {
    const a = i / 360 * TAU;
    const inner = 59 + noise(i, 2) * 20;
    const outer = 148 + noise(i, 3) * 12;
    const bend = (noise(i, 4) - .5) * .055;
    fibers.push(`<path d="M ${point(a, inner)} Q ${point(a + bend, 105)} ${point(a, outer)}" stroke="${i % 4 === 0 ? '#e6c7a7' : i % 3 === 0 ? '#9e7b65' : '#c09b7a'}" stroke-width="${(.35 + noise(i, 7) * .5).toFixed(2)}" opacity="${(.35 + noise(i, 8) * .5).toFixed(2)}"/>`);
  }
  for (let i = 0; i < 65; i++) {
    const y = 120 + i * 6;
    hatch.push(`<path d="M 45 ${y} Q 500 ${y - 48} 955 ${y + 3}"/>`);
  }
  for (let i = 0; i < 9; i++) {
    const d = i * 5;
    folds.push(`<path d="M ${64 + d} ${306 - d * .35} C 190 ${178 - d} 330 ${98 - d * .45} 470 ${102 - d * .35} C 650 ${92 - d * .35} 810 ${171 - d * .5} ${936 - d} ${298 - d * .3}" opacity="${(.46 - i * .035).toFixed(2)}"/>`);
    folds.push(`<path d="M ${78 + d} ${328 + d * .2} C 230 ${463 + d * .4} 370 ${523 + d * .45} 492 ${523 + d * .5} C 675 ${513 + d * .5} 820 ${421 + d * .5} ${928 - d} ${323 + d * .2}" opacity="${(.38 - i * .03).toFixed(2)}"/>`);
  }
  const markup = `<svg class="abyss-eye eye-etched ${build ? 'abyss-eye--built' : 'abyss-eye--final'}" viewBox="0 0 1000 620" preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false">
    <defs>
      <clipPath id="${id('eye-clip')}"><path d="${EYE_PATH}"/></clipPath>
      <linearGradient id="${id('gilding')}" x1="0%" y1="65%" x2="100%" y2="35%">
        <stop stop-color="var(--gilt-shadow)"/><stop offset=".28" stop-color="var(--gilt)"/>
        <stop offset=".43" stop-color="var(--gilt-light)"/><stop offset=".56" stop-color="var(--gilt-shadow)"/>
        <stop offset=".79" stop-color="var(--gilt)"/><stop offset="1" stop-color="var(--gilt-shadow)"/>
      </linearGradient>
      <linearGradient id="${id('scan')}" x2="0" y2="1"><stop stop-color="var(--accent)" stop-opacity="0"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".12"/></linearGradient>
    </defs>
    <g class="eye-tissue" fill="none" stroke="var(--accent)" stroke-width=".65">${folds.join('')}</g>
    <g class="eye-body" clip-path="url(#${id('eye-clip')})">
      <g class="eye-material">
        <g class="cv-sclera"><path d="${EYE_PATH}" fill="var(--bg-elev)"/><g fill="none" stroke="var(--text-soft)" stroke-width=".7" opacity=".42">${hatch.join('')}</g></g>
        <g class="eye-gaze">
          <circle class="cv-iris-base" cx="500" cy="308" r="162" fill="var(--field-bg)" stroke="var(--accent)" stroke-width="1.5"/>
          <g class="cv-fibers" fill="none">${Array.from({length:6},(_,i)=>`<g class="cv-fiber" style="--cv-shell:${i}">${fibers.filter((_,n)=>n%6===i).join('')}</g>`).join('')}</g>
          <g class="cv-iris-detail" fill="none">
            <circle cx="500" cy="308" r="155" stroke="var(--accent)" stroke-width=".6"/>
            <path d="${buildCollarette()}" stroke="#dcc18b" stroke-width=".85" opacity=".8"/>
            <circle cx="500" cy="308" r="149" stroke="url(#${id('gilding')})" stroke-width="1" stroke-dasharray="1 3 1 3 6 4"/>
          </g>
          <g class="eye-pupil"><g class="eye-pupil-core"><path d="${buildPupil()}" fill="#0c0506" stroke="#d5b77d" stroke-width="1.2"/><path class="cv-pupil-rim" d="${buildPupil()}" fill="none" stroke="#d5b77d" stroke-width=".6"/></g></g>
          <g class="eye-glints" fill="var(--text)"><ellipse cx="470" cy="265" rx="7" ry="3" transform="rotate(-35 470 265)" opacity=".8"/><circle cx="481" cy="254" r="1.8" opacity=".65"/></g>
          <circle class="iris-shock" cx="500" cy="308" r="177" fill="none" stroke="var(--accent)" stroke-width=".8"/>
          <circle class="eye-pupil-halo" cx="500" cy="308" r="70" fill="none" stroke="var(--accent)" stroke-width=".6"/>
        </g>
      </g>
    </g>
    ${build ? initMarkup(id) : ''}
    <g class="eye-lid-glow" fill="none">
      <path d="${EYE_PATH}" stroke="url(#${id('gilding')})" stroke-width="1.6"/>
      <path d="${LID_BOTTOM_LEFT}" stroke="var(--text)" stroke-width=".65" opacity=".65"/>
      <path d="${EYE_PATH}" transform="translate(500 308) scale(1.003 1.035) translate(-500 -308)" stroke="url(#${id('gilding')})" stroke-width=".9" stroke-dasharray="1 3 5 4 2 3" opacity=".68"/>
      <path class="lid-glint" d="${EYE_PATH}" pathLength="100" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="3 97"/>
    </g>
    <g class="eye-blink" clip-path="url(#${id('eye-clip')})" aria-hidden="true">
      <g class="blink-lid blink-lid--top"><rect x="-40" y="-330" width="1080" height="640" fill="var(--bg)"/><path d="M -20 309 Q 500 330 1020 309" fill="none" stroke="var(--accent)" stroke-width="1"/></g>
      <g class="blink-lid blink-lid--bottom"><rect x="-40" y="308" width="1080" height="640" fill="var(--bg)"/><path d="M -20 311 Q 500 290 1020 311" fill="none" stroke="var(--accent)" stroke-width="1"/></g>
    </g>
  </svg>`;
  lastEyeKey = cacheKey;
  lastEyeMarkup = markup;
  return markup;
}

function resetGaze() {
  const eye = document.querySelector('.abyss-eye');
  if (!eye) return;
  eye.style.setProperty('--gaze-x', '0px');
  eye.style.setProperty('--gaze-y', '0px');
  eye.style.setProperty('--pupil-x', '0px');
  eye.style.setProperty('--pupil-y', '0px');
  eye.style.setProperty('--gaze-angle', '0rad');
  eye.style.setProperty('--gaze-distance', '0');
}

function setGazeOffset(gazeX, gazeY, distance) {
  const eye = document.querySelector('.abyss-eye');
  if (!eye) return;
  const angle = Math.atan2(gazeY, gazeX);
  eye.style.setProperty('--gaze-x', gazeX.toFixed(2) + 'px');
  eye.style.setProperty('--gaze-y', gazeY.toFixed(2) + 'px');
  eye.style.setProperty('--pupil-x', (gazeX * 0.58).toFixed(2) + 'px');
  eye.style.setProperty('--pupil-y', (gazeY * 0.6).toFixed(2) + 'px');
  eye.style.setProperty('--gaze-angle', angle.toFixed(3) + 'rad');
  eye.style.setProperty('--gaze-distance', distance.toFixed(3));
}

function applyGaze(clientX, clientY) {
  const eye = document.querySelector('.abyss-eye');
  if (!eye) return;
  const rect = eye.getBoundingClientRect();
  if (!rect.width) return;
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  const dx = clientX - centerX;
  const dy = clientY - centerY;
  const angle = Math.atan2(dy, dx);
  const distance = Math.min(1, Math.hypot(dx, dy) / Math.max(280, rect.width * 0.58));
  setGazeOffset(Math.cos(angle) * 8.4 * distance, Math.sin(angle) * 6.4 * distance, distance);
  // Whole-stage parallax: the observatory leans a few pixels toward the pointer.
  const stage = document.querySelector('#hub-stage');
  if (stage && !motionQuery?.matches) {
    stage.style.setProperty('--px', ((clientX / window.innerWidth) * 2 - 1).toFixed(3));
    stage.style.setProperty('--py', ((clientY / window.innerHeight) * 2 - 1).toFixed(3));
  }
}

let lastPointerAt = Date.now();
let saccadeTimer = 0;
let blinkTimer = 0;
let doubleBlinkTimer = 0;
let motionQuery = null;

function idleMotion() {
  if (motionQuery?.matches) return;
  if (document.hidden) { saccadeTimer = window.setTimeout(idleMotion, 2000); return; }
  const eye = document.querySelector('.abyss-eye');
  if (!eye) return;
  if (Date.now() - lastPointerAt > 2300) {
    const angle = Math.random() * TAU;
    const reach = 0.18 + Math.random() * 0.42;
    setGazeOffset(Math.cos(angle) * 8.4 * reach, Math.sin(angle) * 6.4 * reach, reach);
  }
  saccadeTimer = window.setTimeout(idleMotion, 1800 + Math.random() * 2600);
}

function blinkOnce() {
  if (!eyeBound || motionQuery?.matches) return;
  clearTimeout(blinkTimer);
  if (document.hidden) { scheduleBlink(); return; }
  const eyes = document.querySelectorAll('.abyss-eye');
  eyes.forEach(function (eye) { eye.classList.add('is-blinking'); });
  window.setTimeout(function () {
    eyes.forEach(function (eye) { eye.classList.remove('is-blinking'); });
  }, 680);
  scheduleBlink();
}

function scheduleBlink() {
  blinkTimer = window.setTimeout(function () {
    blinkOnce();
    // Occasional double-blink keeps the rhythm from feeling metronomic.
    if (Math.random() < 0.22) doubleBlinkTimer = window.setTimeout(blinkOnce, 340);
  }, 4200 + Math.random() * 6800);
}

function updateGaze(event) {
  if (!event || event.pointerType === 'touch') return;
  lastPointerAt = Date.now();
  pendingPointer = event;
  if (pointerFrame) return;
  pointerFrame = requestAnimationFrame(function () {
    pointerFrame = 0;
    const pointer = pendingPointer;
    pendingPointer = null;
    if (pointer) applyGaze(pointer.clientX, pointer.clientY);
  });
}

function strikePupil() {
  if (motionQuery?.matches) return;
  const eye = document.querySelector('.abyss-eye');
  if (!eye) return;
  const pupil = eye.querySelector('.eye-pupil-core');
  if (!pupil) return;
  eye.classList.remove('is-striking');
  // Reflow so the shock ring restarts even on a rapid second click.
  void eye.getBoundingClientRect();
  eye.classList.add('is-striking');
  window.setTimeout(function () { eye.classList.remove('is-striking'); }, 760);
  pupil.getAnimations().forEach(function (animation) { animation.cancel(); });
  // Set the contracted frame synchronously; the spring-back is the animation.
  pupil.style.transform = 'scale(0.53)';
  const spring = pupil.animate([
    { transform: 'scale(0.53)', offset: 0 },
    { transform: 'scale(0.57)', offset: 0.15 },
    { transform: 'scale(0.82)', offset: 0.42 },
    { transform: 'scale(0.64)', offset: 0.66 },
    { transform: 'scale(1)', offset: 1 },
  ], {
    duration: 620,
    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    fill: 'none',
  });
  spring.onfinish = function () { pupil.style.transform = ''; };
  spring.oncancel = function () { pupil.style.transform = ''; };
}

function stopEye() {
  if (!eyeBound) return;
  eyeController?.abort();
  eyeController = null;
  eyeBound = false;
  clearTimeout(saccadeTimer);
  clearTimeout(blinkTimer);
  clearTimeout(doubleBlinkTimer);
  cancelAnimationFrame(pointerFrame);
  pointerFrame = 0;
  pendingPointer = null;
  document.querySelectorAll('.abyss-eye').forEach(eye => {
    eye.classList.remove('is-blinking', 'is-striking');
    eye.querySelectorAll('*').forEach(node => node.getAnimations().forEach(animation => animation.cancel()));
  });
  resetGaze();
}
function initEye() {
  const stage = document.querySelector('.observatory');
  if (!stage || eyeBound) return;
  eyeBound = true;
  eyeController = new AbortController();
  const signal = eyeController.signal;
  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const focusedInput = () => document.activeElement?.matches('input,textarea,select,[contenteditable="true"]');
  stage.addEventListener('pointermove', event => {
    if (!motionQuery.matches && !focusedInput()) updateGaze(event);
  }, { passive: true, signal });
  stage.addEventListener('pointerleave', resetGaze, { passive: true, signal });
  stage.addEventListener('pointerdown', event => {
    if (motionQuery.matches || focusedInput() || !event.target.closest('.eye-shell')) return;
    lastPointerAt = Date.now();
    applyGaze(event.clientX, event.clientY);
    strikePupil();
  }, { passive: true, signal });
  const schedule = () => {
    clearTimeout(saccadeTimer);
    clearTimeout(blinkTimer);
    clearTimeout(doubleBlinkTimer);
    resetGaze();
    document.querySelectorAll('.abyss-eye').forEach(eye => eye.classList.remove('is-blinking'));
    if (!motionQuery.matches) {
      saccadeTimer = window.setTimeout(idleMotion, 2600);
      blinkTimer = window.setTimeout(blinkOnce, 3600);
    }
  };
  motionQuery.addEventListener('change', schedule, { signal });
  schedule();
}
export { eyeMarkup, initEye, resetGaze, stopEye };
