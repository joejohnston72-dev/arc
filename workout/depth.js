// Depth layer hooks (see depth.css): body[data-sec] follows the active tab,
// body[data-tod] follows the time of day so the top glow warms and cools.
(() => {
  const b = document.body;
  const tod = () => {
    const h = new Date().getHours();
    b.dataset.tod = h >= 5 && h < 9 ? 'dawn' : h >= 9 && h < 17 ? 'day' : h >= 17 && h < 21 ? 'dusk' : 'night';
  };
  const sec = () => { b.dataset.sec = document.querySelector('.tab.active')?.dataset.tab || 'Dashboard'; };
  tod(); sec();
  setInterval(tod, 10 * 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tod(); });
  // Tab handlers (app.js) run on the button itself; this bubbles after them.
  document.addEventListener('click', e => { if (e.target.closest?.('.tab')) sec(); });
})();
