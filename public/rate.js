// Star ratings. Pages that list the app show its score in `.rate`; the app itself asks for one with `askRating()`, in a small pop-up.
// Real visitors only, and no account needed: each browser has one rating.
(() => {
  const API = new URL(document.currentScript.src).origin, NS = 'http://www.w3.org/2000/svg', APP = 'names-on-wheel';
  const SHAPE = 'M12 2.6l2.9 6 6.5.9-4.7 4.6 1.1 6.5L12 17.500l-5.800 3.100 1.100-6.500L2.600 9.500l6.500-.900z';
  const make = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
  let made = 0;
  function star() {
    const id = 'star' + ++made, svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const add = (tag, at, to = svg) => { const e = document.createElementNS(NS, tag); for (const k in at) e.setAttribute(k, at[k]); to.append(e); return e; };
    const part = add('rect', { x: 0, y: 0, width: 0, height: 24 }, add('clipPath', { id }));
    add('path', { d: SHAPE, class: 'off' }); add('path', { d: SHAPE, class: 'on', 'clip-path': `url(#${id})` });
    return { svg, fill: n => part.setAttribute('width', 24 * Math.max(0, Math.min(1, n))) };
  }
  const load = () => fetch(API + '/ratings').then(r => r.ok ? r.json() : {});

  // The score only, for reading.
  function score(box, now) {
    const stars = [0, 1, 2, 3, 4].map(i => { const s = star(); s.fill((now.average || 0) - i); return s.svg; });
    box.append(make('span', { className: 'stars', ariaHidden: 'true' }, ...stars), make('p', { textContent: now.count ? `${now.average.toFixed(1)} out of 5, from ${now.count} rating${now.count > 1 ? 's' : ''}` : 'No ratings yet' }));
    box.hidden = false;
  }
  const boxes = document.querySelectorAll('.rate');
  if (boxes.length) load().then(all => boxes.forEach(b => all[b.dataset.app] && score(b, all[b.dataset.app])), () => {}); // without ratings, the cards simply go without them

  // The pop-up shows once ever in a browser, whether it's used, closed or ignored.
  const asked = () => { try { return !!localStorage.rateAsked; } catch { return true; } };
  let busy = false;
  window.askRating = async free => {
    if (busy || asked()) return;
    busy = true;
    try {
      const now = (await load())[APP];
      if (now && !now.mine && free()) popUp();
    } catch {}
    busy = false;
  };
  function popUp() {
    try { localStorage.rateAsked = Date.now(); } catch {}
    const say = make('p', { textContent: 'Tap a star to rate it.' }), group = make('div', { className: 'stars', role: 'group', ariaLabel: 'Your rating' });
    const close = make('button', { type: 'button', className: 'shut', ariaLabel: 'Close', textContent: '×' });
    const box = make('section', { id: 'ratePop', ariaLabel: 'Rate Names on Wheel' }, make('div', { className: 'row' }, make('h2', { textContent: 'Enjoying Names on Wheel?' }), close), group, say);
    say.setAttribute('role', 'status');
    let timer, chosen = 0;
    const end = () => { clearTimeout(timer); removeEventListener('keydown', esc); box.remove(); }, esc = e => e.key === 'Escape' && end();
    const wait = ms => { clearTimeout(timer); timer = setTimeout(() => box.matches(':hover, :focus-within') && !chosen ? wait(5000) : end(), ms); }; // leaves by itself
    const paint = v => stars.forEach(({ s }, i) => s.fill(v - i));
    const stars = [1, 2, 3, 4, 5].map(n => {
      const s = star(), b = make('button', { type: 'button', ariaLabel: n + (n > 1 ? ' stars' : ' star') }, s.svg);
      b.onpointerenter = e => e.pointerType === 'mouse' && !b.disabled && paint(n); b.onclick = () => send(n);
      group.append(b); return { b, s };
    });
    group.onpointerleave = () => paint(chosen);
    const send = async n => {
      clearTimeout(timer); paint(n); stars.forEach(({ b }) => b.disabled = true);
      try {
        const r = await fetch(API + '/rate', { method: 'POST', body: JSON.stringify({ app: APP, stars: n }) }), d = await r.json();
        if (!r.ok) throw Error(d.error);
        chosen = n; say.textContent = 'Thanks for rating!'; wait(4000);
      } catch (e) { paint(chosen); say.textContent = e instanceof TypeError ? "Your rating wasn't saved. Check your connection and try again." : e.message; wait(15000); }
      stars.forEach(({ b }) => b.disabled = false);
    };
    close.onclick = end; addEventListener('keydown', esc);
    document.body.append(box); wait(20000);
  }
})();
