// Tap diagnostics (temporary). iOS sometimes draws the page in one place and reads
// taps in another after a return from another app, and it can't be reproduced off
// the phone. This records the numbers that would show it: layout figures plus which
// kind of element each tap reached. Never text, weights or anything typed.
//
// `inset` is where the web view starts on the glass (59 on Joe's phone when healthy).
// Kept to the last MAX rows under workout/tap-log and saved when the app is hidden.
// Remove this file, its import and the SKIP_KEYS entry once the fault is understood.
export const MAX = 150;

export function pushRow(rows, row, max = MAX) {
  rows.push(row);
  if (rows.length > max) rows.splice(0, rows.length - max);
  return rows;
}

export function describe(el) {
  if (!el?.tagName) return '';
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '';
  return el.tagName.toLowerCase() + (el.id ? '#' + el.id : cls ? '.' + cls : '');
}

export function startTapLog({ load, save, version }) {
  let rows = [], dirty = false;
  const loaded = Promise.resolve(load()).then(v => { if (Array.isArray(v)) rows = [...v, ...rows].slice(-MAX); }).catch(() => {});
  const figures = () => {
    const vv = window.visualViewport;
    return {
      scroll: Math.round(window.scrollY), inner: window.innerHeight, screen: window.screen.height,
      vvH: Math.round(vv?.height ?? 0), vvTop: Math.round(vv?.offsetTop ?? 0),
      locked: document.body.classList.contains('scroll-locked') ? 1 : 0,
      field: /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '') ? 1 : 0,
    };
  };
  const log = (event, extra) => {
    pushRow(rows, { t: new Date().toISOString(), v: version, event, ...figures(), ...extra });
    dirty = true;
  };
  document.addEventListener('touchstart', e => {
    const p = e.touches[0];
    if (p) log('tap', { x: Math.round(p.clientX), y: Math.round(p.clientY), inset: Math.round(p.screenY - p.clientY), on: describe(e.target) });
  }, { capture: true, passive: true });
  window.addEventListener('focus', () => log('focus'));
  document.addEventListener('visibilitychange', async () => {
    log(document.visibilityState);
    if (document.visibilityState !== 'hidden' || !dirty) return;
    dirty = false;
    await loaded;
    save(rows);
  });
  return log;
}
