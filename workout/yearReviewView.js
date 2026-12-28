// Year in review — the full-screen story and its share image.
// Numbers come from yearReview.js; styles live in yearReview.css.
import { icon } from '../shared/icons.js';
import { countUpAll, motionOK } from './motion.js';
import { volumeComparison } from './yearReview.js';

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const num = n => Math.round(n).toLocaleString('en-GB');
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
const tonnes = kg => (kg >= 100_000 ? num(kg / 1000) : (kg / 1000).toFixed(1));
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const shortDate = iso => new Date(iso + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

const SLIDE_MS = 7000;
const TAP_MS = 300;      // a longer press is "hold to pause", not a tap
const SWIPE_PX = 50;

// ── Slides ── each returns { hue, html }, or null when the year has no data for it.
const headline = (eyebrow, big, unit = '') => `
  <p class="yr-eyebrow">${eyebrow}</p>
  <div class="yr-big"><span class="yr-count">${big}</span>${unit ? `<small>${unit}</small>` : ''}</div>`;

const row = (label, value, share) => `
  <div class="yr-row">
    <div class="yr-row-top"><span>${esc(label)}</span><b>${value}</b></div>
    <div class="yr-track"><i style="width:${Math.max(2, share * 100).toFixed(1)}%"></i></div>
  </div>`;

function introSlide(r) {
  return { hue: 'blue', html: `
    <p class="yr-eyebrow">ARC · Year in review</p>
    <div class="yr-year">${r.year}</div>
    <p class="yr-lede">${r.inProgress ? 'Your training year so far' : 'Your training year'}, in ${plural(r.workouts, 'workout')}.</p>
    <p class="yr-hint">Tap to move on. Hold to pause.</p>` };
}

function workoutsSlide(r) {
  const diff = r.prev ? r.workouts - r.prev.workouts : 0;
  const versus = !r.prev ? '' : `<p class="yr-note">${diff === 0 ? 'Exactly level with' : `${num(Math.abs(diff))} ${diff > 0 ? 'more' : 'fewer'} than`} ${r.inProgress ? `the same point in ${r.year - 1}` : r.year - 1}.</p>`;
  return { hue: 'blue', html: `
    ${headline('You turned up', num(r.workouts), r.workouts === 1 ? 'time' : 'times')}
    ${versus}
    <div class="yr-stats">
      <div><b class="yr-count">${num(r.secs / 3600)}</b><span>hours trained</span></div>
      <div><b class="yr-count">${num(r.sets)}</b><span>sets</span></div>
      <div><b class="yr-count">${num(r.reps)}</b><span>reps</span></div>
      <div><b class="yr-count">${num(r.cardio)}</b><span>workouts with cardio</span></div>
    </div>
    ${r.overlong ? `<p class="yr-foot">${plural(r.overlong, 'workout')} ran past 4 hours, so the timer was probably left on. Counted at your usual length.</p>` : ''}` };
}

function calendarSlide(r) {
  // One column per Monday week, one square per day.
  const start = new Date(r.year, 0, 1, 12), lead = (start.getDay() + 6) % 7;
  const days = Math.round((new Date(r.year, 11, 31, 12) - start) / 864e5) + 1;
  let cells = '';
  for (let i = 0; i < days; i++) {
    const d = new Date(r.year, 0, 1 + i, 12), at = i + lead;
    const iso = `${r.year}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    cells += `<rect x="${Math.floor(at / 7) * 6}" y="${(at % 7) * 6}" width="5" height="5" rx="1.2"${r.perDay[iso] ? ' class="on"' : iso > r.to ? ' class="future"' : ''}/>`;
  }
  const max = Math.max(...r.months);
  const bars = r.months.map((n, i) => `
    <div class="yr-col${i === r.topMonth ? ' top' : ''}"><em>${n || ''}</em><i style="--h:${(n / max).toFixed(3)}"></i><span>${MONTHS[i][0]}</span></div>`).join('');
  return { hue: 'teal', html: `
    ${headline('Your busiest month', MONTHS[r.topMonth])}
    <p class="yr-note">${plural(r.months[r.topMonth], 'workout')}${r.streak > 1 ? `. Your longest streak was ${r.streak} weeks in a row at ${r.target} or more.` : '.'}</p>
    <div class="yr-cols" role="img" aria-label="Workouts per month: ${r.months.map((n, i) => `${MONTHS[i]} ${n}`).join(', ')}">${bars}</div>
    <svg class="yr-heat" viewBox="0 0 ${Math.ceil((days + lead) / 7) * 6 - 1} 41" aria-hidden="true">${cells}</svg>
    <p class="yr-foot">Every square is a day. ${plural(r.days, 'day')} trained.</p>` };
}

function rhythmSlide(r) {
  if (!r.part) return null;
  const from = Math.max(0, r.hours.findIndex(n => n) - 1);
  const to = Math.min(23, r.hours.findLastIndex(n => n) + 1);
  const max = Math.max(...r.hours), dayMax = Math.max(...r.weekdays);
  const span = r.hours.slice(from, to + 1);
  const label = h => (h === 0 ? '12am' : h < 12 ? `${h}am` : h === 12 ? '12pm' : `${h - 12}pm`);
  const every = Math.ceil(span.length / 6);
  const bars = span.map((n, i) => `
    <div class="yr-col${n === max ? ' top' : ''}"><i style="--h:${(n / max).toFixed(3)}"></i><span>${i % every === 1 && i < span.length - 1 ? label(from + i) : ''}</span></div>`).join('');
  const days = r.weekdays.map((n, i) => `
    <div class="yr-col${i === r.topWeekday ? ' top' : ''}"><em>${n || ''}</em><i style="--h:${(n / dayMax).toFixed(3)}"></i><span>${WEEKDAYS[i].slice(0, 3)}</span></div>`).join('');
  return { hue: 'rose', html: `
    ${headline('Your day was', WEEKDAYS[r.topWeekday])}
    <div class="yr-cols short" role="img" aria-label="Workouts per weekday: ${r.weekdays.map((n, i) => `${WEEKDAYS[i]} ${n}`).join(', ')}">${days}</div>
    <p class="yr-note">${r.part.pct}% of your workouts started in the ${r.part.name === 'midday' ? 'middle of the day' : r.part.name}. The most common hour was ${label(r.hours.indexOf(max))}.</p>
    <div class="yr-cols short" role="img" aria-label="Workouts by start hour">${bars}</div>` };
}

function volumeSlide(r) {
  if (!r.volume) return null;
  const like = volumeComparison(r.volume);
  return { hue: 'orange', html: `
    ${headline('You lifted', tonnes(r.volume), 'tonnes')}
    ${like ? `<p class="yr-note">That is the weight of ${like}.</p>` : ''}
    ${r.biggest ? `<div class="yr-card">
      <span class="yr-card-lbl">Heaviest day</span>
      <b>${tonnes(r.biggest.volume)} t</b>
      <span>${esc(r.biggest.title)} · ${shortDate(r.biggest.date)}</span>
    </div>` : ''}` };
}

function liftsSlide(r) {
  if (!r.topLifts.length) return null;
  const [first] = r.topLifts;
  return { hue: 'blue', html: `
    <p class="yr-eyebrow">Your most-trained lift</p>
    <div class="yr-title">${esc(first.name)}</div>
    <p class="yr-note">In ${plural(first.n, 'workout')}, out of ${plural(r.liftCount, 'different lift')}.</p>
    <div class="yr-rows">${r.topLifts.map(l => row(l.name, num(l.n), l.n / first.n)).join('')}</div>` };
}

function musclesSlide(r) {
  if (r.muscles.length < 2) return null;
  const first = r.muscles[0], last = r.muscles[r.muscles.length - 1];
  return { hue: 'purple', html: `
    <p class="yr-eyebrow">Where the work went</p>
    <div class="yr-title">${esc(first.name)} led the year</div>
    <p class="yr-note">${num(first.sets)} sets, against ${num(last.sets)} for ${esc(last.name.toLowerCase())}.</p>
    <div class="yr-rows tight">${r.muscles.map(m => row(m.name, num(m.sets), m.sets / first.sets)).join('')}</div>
    <p class="yr-foot">Compound lifts count part of a set for each helping muscle.</p>` };
}

function pbSlide(r) {
  if (!r.pbs.total && !r.improved.length) return null;
  const set = t => `${+t.weight.toFixed(2)} kg × ${t.reps}`;
  return { hue: 'amber', html: `
    ${headline(`${icon('trophy', { size: 15 })} You beat your best`, num(r.pbs.total), r.pbs.total === 1 ? 'time' : 'times')}
    ${r.pbs.top ? `<p class="yr-note">${esc(r.pbs.top.name)} did it most, ${plural(r.pbs.top.n, 'time')}.</p>` : ''}
    ${r.improved.length ? `<p class="yr-sub">Most improved lifts</p>
    <div class="yr-gains">${r.improved.map(l => `
      <div class="yr-gain"><div><b>${esc(l.name)}</b><span>${set(l.from)} ${icon('arrow-right', { size: 12 })} ${set(l.to)}</span></div><strong>+${l.pct}%</strong></div>`).join('')}</div>
    <p class="yr-foot">Estimated one-rep max: your first three sessions of the year against your best since.</p>` : ''}` };
}

function finaleSlide(r) {
  return { hue: 'blue', last: true, html: `
    <p class="yr-eyebrow">Your ${r.year} in one line</p>
    <div class="yr-title big">${esc(r.persona)}</div>
    <div class="yr-stats">
      <div><b>${num(r.workouts)}</b><span>workouts</span></div>
      <div><b>${num(r.secs / 3600)}</b><span>hours</span></div>
      <div><b>${tonnes(r.volume)}</b><span>tonnes</span></div>
      <div><b>${num(r.pbs.total)}</b><span>personal bests</span></div>
    </div>
    <div class="yr-actions">
      <button class="yr-btn primary" data-act="share">${icon('upload', { size: 17 })} Share image</button>
      <button class="yr-btn" data-act="replay">${icon('repeat', { size: 17 })} Watch again</button>
    </div>
    <p class="yr-foot yr-share-msg" aria-live="polite"></p>` };
}

const SLIDES = [introSlide, workoutsSlide, calendarSlide, rhythmSlide, volumeSlide, liftsSlide, musclesSlide, pbSlide, finaleSlide];

// ── Player ────────────────────────────────────────────────────────────────────
let stop = null;   // tears down the open story

export function closeYearReview() { stop?.(); }

export function openYearReview(r) {
  closeYearReview();
  const root = document.getElementById('yearReview');
  const slides = SLIDES.map(f => f(r)).filter(Boolean);
  root.innerHTML = `
    <div class="yr-glow"></div>
    <div class="yr-bars">${slides.map(() => '<span><i></i></span>').join('')}</div>
    <button class="yr-close" data-act="close" aria-label="Close year in review">${icon('x', { size: 22 })}</button>
    <div class="yr-stage" aria-live="polite"></div>`;
  const stage = root.querySelector('.yr-stage');
  const bars = [...root.querySelectorAll('.yr-bars i')];
  let at = 0, timer = null;

  const show = i => {
    at = Math.max(0, Math.min(slides.length - 1, i));
    const s = slides[at];
    root.style.setProperty('--yr-rgb', `var(--${s.hue}-rgb)`);
    stage.innerHTML = `<div class="yr-slide">${s.html}</div>`;
    stage.scrollTop = 0;
    countUpAll(stage, '.yr-count');
    timer?.cancel();
    timer = null;
    bars.forEach((b, n) => { b.style.transform = `scaleX(${n <= at ? 1 : 0})`; });
    // The bar is the clock: it fills, then moves on. No auto-advance under Reduce
    // Motion or on the last slide.
    if (motionOK() && !s.last) {
      timer = bars[at].animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: SLIDE_MS });
      timer.onfinish = () => show(at + 1);
    }
  };
  const pause = () => timer?.pause();
  const resume = () => { if (timer?.playState === 'paused') timer.play(); };

  let down = null;
  const onDown = e => {
    if (e.target.closest('button')) return;
    down = { x: e.clientX, y: e.clientY, t: performance.now() };
    pause();
  };
  const onUp = e => {
    if (!down) return;
    const dx = e.clientX - down.x, dy = e.clientY - down.y, held = performance.now() - down.t;
    down = null;
    if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy)) return show(at + (dx < 0 ? 1 : -1));
    if (held < TAP_MS && Math.hypot(dx, dy) < 10) return show(at + (e.clientX < innerWidth / 3 ? -1 : 1));
    resume();
  };
  const onCancel = () => { down = null; resume(); };   // the browser took over to scroll
  const onKey = e => {
    if (e.key === 'Escape') stop();
    else if (e.key === 'ArrowRight') show(at + 1);
    else if (e.key === 'ArrowLeft') show(at - 1);
  };
  const onHidden = () => (document.hidden ? pause() : resume());
  const onClick = e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') stop();
    if (act === 'replay') show(0);
    if (act === 'share') shareReview(r, root.querySelector('.yr-share-msg'));
  };
  const on = [[root, 'pointerdown', onDown], [root, 'pointerup', onUp], [root, 'pointercancel', onCancel],
    [root, 'click', onClick], [document, 'keydown', onKey], [document, 'visibilitychange', onHidden]];
  on.forEach(([t, ev, fn]) => t.addEventListener(ev, fn));
  stop = () => {
    on.forEach(([t, ev, fn]) => t.removeEventListener(ev, fn));
    timer?.cancel();
    root.classList.remove('visible');
    stop = null;
  };
  root.classList.add('visible');
  show(0);
}

// ── Share image ── 1080×1920, drawn on a canvas so nothing leaves the phone
// unless the user picks somewhere to send it.
function drawShareImage(r) {
  const W = 1080, H = 1920, X = 96;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  const css = getComputedStyle(document.documentElement);
  const token = n => css.getPropertyValue(n).trim();
  const family = getComputedStyle(document.body).fontFamily;
  const text = (s, x, y, size, weight, colour, maxWidth = W - 2 * X) => {
    g.fillStyle = colour;
    do { g.font = `${weight} ${size}px ${family}`; size -= 2; } while (g.measureText(s).width > maxWidth && size > 20);
    g.fillText(s, x, y);
  };
  const ink = token('--text'), muted = token('--text-muted'), blue = token('--blue');

  g.fillStyle = token('--bg');
  g.fillRect(0, 0, W, H);
  for (const [x, y, rad, rgb, a] of [[180, 120, 1100, '--blue-rgb', 0.34], [1000, 1750, 900, '--teal-rgb', 0.2]]) {
    const glow = g.createRadialGradient(x, y, 0, x, y, rad);
    glow.addColorStop(0, `rgba(${token(rgb)},${a})`);
    glow.addColorStop(1, `rgba(${token(rgb)},0)`);
    g.fillStyle = glow;
    g.fillRect(0, 0, W, H);
  }
  text('ARC', X, 190, 64, 700, blue);
  text(r.inProgress ? 'My training year so far' : 'My training year', X, 330, 44, 500, muted);
  text(String(r.year), X - 10, 560, 260, 700, ink);
  text(r.persona, X, 680, 72, 700, blue);

  [[num(r.workouts), 'workouts'], [num(r.secs / 3600), 'hours'], [tonnes(r.volume), 'tonnes lifted'], [num(r.pbs.total), 'personal bests']]
    .forEach(([v, l], i) => {
      const x = X + (i % 2) * 460, y = 880 + Math.floor(i / 2) * 230;
      text(v, x, y, 120, 700, ink, 420);
      text(l, x, y + 56, 38, 400, muted, 420);
    });

  text('Most-trained lifts', X, 1330, 38, 500, muted);
  r.topLifts.slice(0, 3).forEach((l, i) => text(`${i + 1}  ${l.name}`, X, 1405 + i * 72, 50, 500, ink));
  if (r.improved[0]) {
    text('Most improved', X, 1690, 38, 500, muted);
    text(`${r.improved[0].name}  +${r.improved[0].pct}%`, X, 1765, 50, 700, token('--amber'));
  }
  return c;
}

async function shareReview(r, msg) {
  const say = t => { if (msg) msg.textContent = t; };
  try {
    const blob = await new Promise(res => drawShareImage(r).toBlob(res, 'image/png'));
    if (!blob) throw new Error('no image');
    const file = new File([blob], `arc-${r.year}.png`, { type: 'image/png' });
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }); return; }
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    say('Image saved.');
  } catch (e) {
    if (e?.name !== 'AbortError') say('The image could not be shared. Try again, or take a screenshot.');
  }
}

// ── Entry card ── top of Progress; also on Today around New Year.
export function yearReviewCardHTML(years, now = new Date()) {
  if (!years.length) return '';
  // In January the year just finished leads, not the one with a week in it.
  const last = now.getFullYear() - 1;
  const y = now.getMonth() === 0 && years.includes(last) ? last : years[0];
  const others = years.filter(o => o !== y);
  const soFar = y === now.getFullYear() && !(now.getMonth() === 11 && now.getDate() === 31);
  return `<div class="yr-entry">
    <button class="yr-entry-main" data-year="${y}">
      <span class="yr-entry-ico">${icon('play', { size: 18 })}</span>
      <span><b>Your ${y} in review</b><small>${soFar ? 'The year so far' : 'The full year'}, in about a minute</small></span>
      ${icon('chevron-right', { size: 18 })}
    </button>
    ${others.length ? `<div class="yr-entry-others">Other years ${others.map(o => `<button data-year="${o}">${o}</button>`).join('')}</div>` : ''}
  </div>`;
}
