// Live wheel of names. No dependencies: run `node server.js`.
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const SPIN_MS = 6500;      // how long the wheel turns
const GRACE_MS = 3000;     // a page reload within this time keeps your place
const SILENT_MS = 75000;   // no ping for this long (phone asleep, wifi gone) = left
const MAX_PLAYERS = 100;

// The host key is kept in a file so the host link survives a restart.
const KEY_FILE = path.join(__dirname, '.host-key');
let HOST_KEY = process.env.HOST_KEY;
if (!HOST_KEY) {
  try { HOST_KEY = fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch {}
  if (!HOST_KEY) fs.writeFileSync(KEY_FILE, HOST_KEY = crypto.randomBytes(6).toString('hex'));
}

const players = new Map(); // secret id -> { pid, name, dev, net, res, seen, out, timer }
const streams = new Map(); // every open page -> { host, p }

// Prize mode: one spin per device, kept after the player leaves.
// The host page holds a copy of this and restores it after a server restart.
let mode = 'players', oneEach = false, epoch = null; // epoch null = nothing set since start
let prizes = ['Grand prize', 'Gift card', 'T-shirt', 'Sticker pack', 'Free coffee', 'Better luck next time'];
const records = new Map(); // device -> { rid, name, prize, at, dev, net }
const touch = () => { epoch ||= crypto.randomUUID(); };

// Device token: random id signed by us, kept by the browser in a cookie and in localStorage.
const sign = v => crypto.createHmac('sha256', HOST_KEY).update(v).digest('hex').slice(0, 32);
const readToken = t => { const [id, mac] = String(t || '').split('.'); return id && mac === sign('dev:' + id) ? id : null; };
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(/; */).map(c => c.split('=')));
const setCookie = (req, name, value) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34000000` + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
function deviceOf(req, stored) {
  const known = [readToken(cookies(req).dev), readToken(stored)].filter(Boolean);
  return known.find(d => records.has(d)) || known[0] || crypto.randomUUID();
}
// Same network and same browser build. Only a hint for the host: two identical phones on one Wi-Fi match too.
const networkOf = req => sign('net:' + (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim() + '|' + req.headers['user-agent']);
const hostHere = () => [...streams.values()].some(m => m.host);
function prizesLeft() {
  const left = [...prizes];
  if (oneEach) for (const x of records.values()) { const i = left.indexOf(x.prize); if (i >= 0) left.splice(i, 1); }
  return left;
}
const clean = (v, n) => [...String(v ?? '').replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, n).join('').trim();
const cleanPrizes = a => (Array.isArray(a) ? a : []).map(x => clean(x, 24)).filter(Boolean).slice(0, 60);
let spin = null, lastWinner = null, sitOut = false;

const lanIp = () => {
  const all = Object.entries(os.networkInterfaces()).flatMap(([n, a]) => a.map(x => ({ n, ...x })))
    .filter(x => x.family === 'IPv4' && !x.internal && !x.address.startsWith('169.254'));
  return (all.find(x => !/vEthernet|virtual|vmware|wsl|docker|vpn|tailscale/i.test(x.n)) || all[0])?.address || 'localhost';
};
const send = (res, event, data) => !res.writableEnded && res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const active = () => [...players.values()].filter(p => p.live);
const state = () => ({
  players: active().map(p => ({ pid: p.pid, name: p.name, out: p.out })),
  spin: spin && { id: spin.id, names: spin.names, index: spin.index, jitter: spin.jitter, by: spin.by, rid: spin.rid, ms: SPIN_MS, elapsed: Date.now() - spin.at },
  lastWinner, sitOut, mode, prizes: prizesLeft(), hostHere: hostHere(), spins: records.size,
  records: [...records.values()].slice(-30).map(x => ({ rid: x.rid, name: x.name, prize: x.prize }))
});
// What one page may see on top of the shared state.
const personal = m => {
  const x = m.p && records.get(m.p.dev);
  return { mine: x ? { rid: x.rid, name: x.name, prize: x.prize } : null,
    host: m.host ? { epoch, mode, prizes, oneEach, records: [...records.values()] } : undefined };
};
const sendState = (res, m, s = state()) => send(res, 'state', { ...s, ...personal(m) });
const broadcast = () => { const s = state(); for (const [r, m] of streams) sendState(r, m, s); };

function drop(id) {
  const p = players.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  players.delete(id);
  streams.delete(p.res);
  p.res?.end();
  if (p.live) broadcast();
}
function uniqueName(raw) {
  const base = clean(raw, 18);
  if (!base) return '';
  const used = new Set([...players.values()].map(p => p.name.toLowerCase()));
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} ${n}`;
  return name;
}
function startSpin() {
  const on = active().filter(p => !p.out);
  if (spin || on.length < 2) return false;
  const index = crypto.randomInt(on.length), winner = on[index];
  spin = { id: crypto.randomUUID(), at: Date.now(), names: on.map(p => p.name), index, jitter: 0.15 + Math.random() * 0.7 };
  lastWinner = null;
  broadcast();
  setTimeout(() => {
    spin = null;
    lastWinner = { name: winner.name, pid: winner.pid, left: !active().includes(winner) };
    if (sitOut) winner.out = true;
    broadcast();
  }, SPIN_MS);
  return true;
}

// Returns why the spin is refused, or nothing when it started.
function prizeSpin(p) {
  const left = prizesLeft();
  if (mode !== 'prizes') return 'Prizes are not on the wheel right now.';
  if (!p?.live) return 'Join first, then spin.';
  if (records.has(p.dev)) return 'This device has already had its spin.';
  if (spin) return 'Wait for this spin to finish.';
  if (!left.length) return 'All the prizes are gone.';
  if (!hostHere()) return 'The host needs to have their page open.';
  const index = crypto.randomInt(left.length), rid = crypto.randomUUID();
  // Recorded before the wheel moves, so leaving mid-spin changes nothing.
  records.set(p.dev, { rid, name: p.name, prize: left[index], at: Date.now(), dev: p.dev, net: p.net });
  touch();
  spin = { id: crypto.randomUUID(), at: Date.now(), names: left, index, jitter: 0.15 + Math.random() * 0.7, by: p.name, rid };
  lastWinner = null;
  broadcast();
  setTimeout(() => {
    spin = null;
    lastWinner = { name: p.name, pid: p.pid, prize: left[index] };
    broadcast();
  }, SPIN_MS);
}

const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = (req, max) => new Promise((ok, bad) => {
  let s = '';
  req.on('data', c => { s += c; if (s.length > max) { bad(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(s || '{}') || {}); } catch (e) { bad(e); } });
  req.on('error', bad);
});

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    return fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const id = url.searchParams.get('id'), p = id && players.get(id);
    if (id && !p) { send(res, 'gone', {}); return res.end(); }
    const meta = { p, host: url.searchParams.has('host') && cookies(req).host === sign('host') };
    const hostArrived = meta.host && !hostHere();
    streams.set(res, meta);
    res.on('error', () => {});
    let arrived = false;
    if (p) {
      clearTimeout(p.timer);
      const old = p.res;
      p.res = res; p.seen = Date.now();
      arrived = !p.live; p.live = true;
      streams.delete(old);
      old?.end();
    }
    req.on('close', () => {
      streams.delete(res);
      if (meta.host && !hostHere()) broadcast();
      if (p && p.res === res) p.timer = setTimeout(() => drop(id), GRACE_MS);
    });
    return arrived || hostArrived ? broadcast() : sendState(res, meta);
  }
  if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });

  const b = await readBody(req, url.pathname === '/restore' ? 2e6 : 8000);
  switch (url.pathname) {
    case '/join': {
      if (players.size >= MAX_PLAYERS) return json(res, 409, { error: 'The wheel is full.' });
      const name = uniqueName(b.name);
      if (!name) return json(res, 400, { error: 'Type a name first.' });
      const id = crypto.randomUUID(), pid = crypto.randomBytes(4).toString('hex');
      // Goes on the wheel once the page's live connection opens.
      const dev = deviceOf(req, b.dev), token = `${dev}.${sign('dev:' + dev)}`;
      players.set(id, { pid, name, dev, net: networkOf(req), live: false, out: false, seen: Date.now(), timer: setTimeout(() => drop(id), 10000) });
      res.setHeader('Set-Cookie', setCookie(req, 'dev', token));
      return json(res, 200, { id, pid, name, dev: token });
    }
    case '/ping': { const p = players.get(b.id); if (p) p.seen = Date.now(); return json(res, 200, { ok: !!p }); }
    case '/prize-spin': { const why = prizeSpin(players.get(b.id)); return why ? json(res, 409, { error: why }) : json(res, 200, { ok: true }); }
    case '/leave': drop(b.id); return json(res, 200, { ok: true });
  }
  if (b.host !== HOST_KEY) return json(res, 403, { error: 'Only the host can do that.' });
  switch (url.pathname) {
    case '/host': res.setHeader('Set-Cookie', setCookie(req, 'host', sign('host'))); return json(res, 200, { join: `http://${lanIp()}:${PORT}/` });
    case '/mode':
      if (spin) return json(res, 409, { error: 'Wait for this spin to finish.' });
      mode = b.mode === 'prizes' ? 'prizes' : 'players'; lastWinner = null; touch(); broadcast();
      return json(res, 200, { ok: true });
    case '/prizes': {
      if (spin) return json(res, 409, { error: 'Wait for this spin to finish.' });
      const list = cleanPrizes(b.prizes);
      if (!list.length) return json(res, 400, { error: 'Add at least one prize.' });
      prizes = list; oneEach = !!b.oneEach; lastWinner = null; touch(); broadcast();
      return json(res, 200, { ok: true });
    }
    case '/respin': case '/clear':
      if (spin) return json(res, 409, { error: 'Wait for this spin to finish.' });
      for (const [d, x] of records) if (url.pathname === '/clear' || x.rid === b.rid) records.delete(d);
      lastWinner = null; touch(); broadcast();
      return json(res, 200, { ok: true });
    case '/restore': {
      const list = cleanPrizes(b.prizes);
      if (!epoch && b.epoch) { // just restarted: take everything back
        epoch = clean(b.epoch, 40); mode = b.mode === 'prizes' ? 'prizes' : 'players'; oneEach = !!b.oneEach;
        if (list.length) prizes = list;
      }
      for (const x of Array.isArray(b.records) ? b.records : [])
        if (x?.dev && !records.has(x.dev)) records.set(String(x.dev), { rid: String(x.rid), name: clean(x.name, 24), prize: clean(x.prize, 24), at: +x.at || 0, dev: String(x.dev), net: String(x.net) });
      touch(); broadcast();
      return json(res, 200, { epoch });
    }
    case '/spin': if (mode === 'prizes') return json(res, 409, { error: 'Players spin for themselves in this mode.' }); return startSpin() ? json(res, 200, { ok: true }) : json(res, 409, { error: 'Two or more names are needed.' });
    case '/sitout': sitOut = !!b.on; if (!sitOut) players.forEach(p => p.out = false); broadcast(); return json(res, 200, { ok: true });
    case '/reset': players.forEach(p => p.out = false); broadcast(); return json(res, 200, { ok: true });
    case '/kick': {
      for (const [id, p] of players) if (p.pid === b.pid) { if (p.res) send(p.res, 'kicked', {}); drop(id); }
      return json(res, 200, { ok: true });
    }
  }
  json(res, 404, { error: 'Not found' });
}

setInterval(() => {
  for (const r of streams.keys()) if (!r.writableEnded) r.write(': keep-alive\n\n');
  for (const [id, p] of players) if (p.live && Date.now() - p.seen > SILENT_MS) drop(id);
}, 10000);

http.createServer((req, res) => handle(req, res).catch(() => { if (!res.headersSent) json(res, 400, { error: 'Bad request' }); }))
  .listen(PORT, () => console.log(`\nWheel is running.\n  You (host): http://localhost:${PORT}/#host-${encodeURIComponent(HOST_KEY)}\n  Players:    http://${lanIp()}:${PORT}/\n`));
