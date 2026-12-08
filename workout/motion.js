// Motion helpers (paired with motion.css). Every helper is a no-op under
// prefers-reduced-motion, and only animates transform/opacity.
const rm = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
export const motionOK = () => !rm.matches;

// Run a one-shot CSS class animation and clean it up afterwards.
export function flash(el, cls) {
  if (!el || !motionOK()) return;
  el.classList.remove(cls);
  void el.offsetWidth;            // restart if already running
  el.classList.add(cls);
  el.addEventListener('animationend', () => el.classList.remove(cls), { once: true });
}

// Staggered rise for the on-screen items matching `sel` inside `root`.
// Off-screen items are left alone so nothing below the fold is delayed.
export function reveal(root, sel, { max = 12 } = {}) {
  if (!root || !motionOK()) return;
  const vh = innerHeight;
  let i = 0;
  for (const el of root.querySelectorAll(sel)) {
    if (i >= max) break;
    if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;
    const r = el.getBoundingClientRect();
    if (r.height === 0 || r.top > vh) continue;
    el.style.setProperty('--mi', i++);
    flash(el, 'm-rise');
  }
}

// Count a number up from 0, keeping any prefix/suffix ("1,240", "12.5", "3 wk").
const NUM = /^(\D*?)(\d[\d,]*(?:\.\d+)?)(.*)$/s;
export function countUp(el, dur = 650) {
  if (!el || !motionOK() || el.children.length) return;
  const m = (el.textContent || '').match(NUM);
  if (!m) return;
  const [, pre, raw, post] = m;
  if (/:/.test(post)) return;                    // times like 45:12 — leave as is
  const target = parseFloat(raw.replace(/,/g, ''));
  if (!isFinite(target) || target === 0) return;
  const dec = (raw.split('.')[1] || '').length, commas = raw.includes(',');
  const fmt = v => {
    const s = v.toFixed(dec);
    return commas ? Number(s).toLocaleString(undefined, { minimumFractionDigits: dec, maximumFractionDigits: dec }) : s;
  };
  const final = el.textContent, t0 = performance.now();
  let written = pre + fmt(0) + post;
  el.textContent = written;
  const step = now => {
    if (el.textContent !== written) return;          // re-rendered meanwhile — stop
    const p = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - p, 3);
    written = p < 1 ? pre + fmt(target * e) + post : final;
    el.textContent = written;
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
export function countUpAll(root, sel) {
  if (root) root.querySelectorAll(sel).forEach(el => countUp(el));
}

// Light celebration: a few coloured sparks thrown out from an element.
export function sparks(fromEl, n = 18) {
  if (!fromEl || !motionOK()) return;
  const r = fromEl.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const cols = ['var(--amber)', 'var(--blue)', 'var(--green)', 'var(--purple)'];
  for (let i = 0; i < n; i++) {
    const s = document.createElement('span');
    const a = (i / n) * Math.PI * 2 + Math.random() * 0.4, d = 50 + Math.random() * 60;
    s.className = 'm-spark';
    s.style.cssText = `left:${cx}px;top:${cy}px;background:${cols[i % cols.length]};--dx:${Math.cos(a) * d}px;--dy:${Math.sin(a) * d}px;animation-delay:${Math.random() * 80}ms`;
    document.body.appendChild(s);
    s.addEventListener('animationend', () => s.remove(), { once: true });
  }
}

// Stop entrance animations on freshly built nodes (e.g. a full re-render of
// content the user has already seen).
export function quiet(nodes) {
  for (const el of nodes) el.style.animation = 'none';
}
