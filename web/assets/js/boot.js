/* Antiplex loading screen: the grey squares grid (no logo, no card). Squares twinkle while the app
   gets ready; as each part finishes, more of them settle into black / grey; when everything is
   ready the grid fades and the app is just there. */
window.AXBoot = (function () {
  let rects = [], settled = 0, target = 0, raf = 0, el = null;
  function mount() {
    el = document.getElementById('boot');
    if (!el) return;
    el.innerHTML = '';
    el.classList.add('ax-boot');
    const ns = 'http://www.w3.org/2000/svg', cols = 32, rows = 20;
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${cols} ${rows}`); svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
    svg.setAttribute('aria-hidden', 'true');
    rects = [];
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', x + 0.1); r.setAttribute('y', y + 0.1); r.setAttribute('width', 0.8); r.setAttribute('height', 0.8); r.setAttribute('rx', 0.15);
      r.style.animationDelay = `${(Math.random() * 3).toFixed(2)}s`; r.style.animationDuration = `${(2.4 + Math.random() * 3).toFixed(2)}s`;
      svg.append(r); rects.push(r);
    }
    // settle in a random order
    for (let i = rects.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [rects[i], rects[j]] = [rects[j], rects[i]]; }
    settled = 0; target = 0;
    el.append(svg);
    el.setAttribute('role', 'status'); el.setAttribute('aria-label', 'Loading Antiplex');
  }
  function step() {
    raf = 0;
    const want = Math.round(target * rects.length);
    const n = Math.min(want - settled, Math.max(6, Math.ceil(rects.length / 40)));
    for (let i = 0; i < n; i++) rects[settled++]?.classList.add('on');
    if (settled < want) raf = requestAnimationFrame(step);
  }
  // progress 0..1
  function set(p) { target = Math.max(target, Math.min(1, p)); if (!raf) raf = requestAnimationFrame(step); }
  // fill the rest, then resolve so the caller can fade the screen away
  function finish() {
    set(1);
    return new Promise((res) => {
      const t0 = Date.now();
      const wait = () => (settled >= rects.length || Date.now() - t0 > 900 ? setTimeout(res, 120) : setTimeout(wait, 40));
      wait();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
  return { mount, set, finish };
})();
