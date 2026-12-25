// Star ratings for the app list and the app itself. Real visitors only: with none yet, it says so. Needs no account; each browser has one rating and can change it.
(() => {
  const API = new URL(document.currentScript.src).origin, NS = 'http://www.w3.org/2000/svg';
  const SHAPE = 'M12 2.6l2.9 6 6.5.9-4.7 4.6 1.1 6.5L12 17.500l-5.800 3.100 1.100-6.500L2.600 9.500l6.500-.900z';
  function star(id) {
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const add = (tag, at, to = svg) => { const e = document.createElementNS(NS, tag); for (const k in at) e.setAttribute(k, at[k]); to.append(e); return e; };
    const part = add('rect', { x: 0, y: 0, width: 0, height: 24 }, add('clipPath', { id }));
    add('path', { d: SHAPE, class: 'off' }); add('path', { d: SHAPE, class: 'on', 'clip-path': `url(#${id})` });
    return { svg, fill: n => part.setAttribute('width', 24 * Math.max(0, Math.min(1, n))) };
  }
  function card(box, now) {
    const app = box.dataset.app, group = document.createElement('div'), say = document.createElement('p');
    group.className = 'stars'; group.setAttribute('role', 'group'); group.setAttribute('aria-label', 'Rate ' + box.dataset.name); say.setAttribute('role', 'status');
    const stars = [1, 2, 3, 4, 5].map(n => {
      const b = document.createElement('button'), s = star(`${app}-${n}`); b.type = 'button'; b.append(s.svg); b.ariaLabel = n + (n > 1 ? ' stars' : ' star');
      b.onpointerenter = e => e.pointerType === 'mouse' && paint(n); b.onclick = () => send(n);
      group.append(b); return { b, s };
    });
    const paint = v => stars.forEach(({ s }, i) => s.fill(v - i));
    const show = () => {
      paint(now.average || 0); stars.forEach(({ b }, i) => b.setAttribute('aria-pressed', i + 1 === now.mine));
      say.textContent = !now.count ? 'No ratings yet. Be the first.' : `${now.average.toFixed(1)} from ${now.count} rating${now.count > 1 ? 's' : ''}${now.mine ? `. You\u00a0gave\u00a0${now.mine}.` : ''}`;
    };
    group.onpointerleave = () => paint(now.average || 0);
    const send = async n => {
      stars.forEach(({ b }) => b.disabled = true);
      try {
        const r = await fetch(API + '/rate', { method: 'POST', credentials: 'include', body: JSON.stringify({ app, stars: n }) }), d = await r.json();
        if (!r.ok) throw Error(d.error);
        now = d; show();
      } catch (e) { show(); say.textContent = e instanceof TypeError ? "Your rating wasn't saved. Check your connection and try again." : e.message; }
      stars.forEach(({ b }) => b.disabled = false); stars[n - 1].b.focus({ preventScroll: true });
    };
    box.append(group, say); box.hidden = false; show();
  }
  // If ratings can't be loaded, the cards simply go without them.
  fetch(API + '/ratings', { credentials: 'include' }).then(r => r.ok ? r.json() : {}).then(all => document.querySelectorAll('.rate').forEach(b => all[b.dataset.app] && card(b, all[b.dataset.app])), () => {});
})();
