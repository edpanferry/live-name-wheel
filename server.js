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

const players = new Map(); // secret id -> { pid, name, res, seen, out, timer }
const streams = new Set(); // every open page, players and spectators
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
  spin: spin && { id: spin.id, names: spin.names, index: spin.index, jitter: spin.jitter, ms: SPIN_MS, elapsed: Date.now() - spin.at },
  lastWinner, sitOut
});
const broadcast = () => { const s = state(); for (const r of streams) send(r, 'state', s); };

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
  const base = [...String(raw ?? '').replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 18).join('').trim();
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

const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = req => new Promise((ok, bad) => {
  let s = '';
  req.on('data', c => { s += c; if (s.length > 2000) { bad(new Error('too big')); req.destroy(); } });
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
    streams.add(res);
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
      if (p && p.res === res) p.timer = setTimeout(() => drop(id), GRACE_MS);
    });
    return arrived ? broadcast() : send(res, 'state', state());
  }
  if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });

  const b = await readBody(req);
  switch (url.pathname) {
    case '/join': {
      if (players.size >= MAX_PLAYERS) return json(res, 409, { error: 'The wheel is full.' });
      const name = uniqueName(b.name);
      if (!name) return json(res, 400, { error: 'Type a name first.' });
      const id = crypto.randomUUID(), pid = crypto.randomBytes(4).toString('hex');
      // Goes on the wheel once the page's live connection opens.
      players.set(id, { pid, name, live: false, out: false, seen: Date.now(), timer: setTimeout(() => drop(id), 10000) });
      return json(res, 200, { id, pid, name });
    }
    case '/ping': { const p = players.get(b.id); if (p) p.seen = Date.now(); return json(res, 200, { ok: !!p }); }
    case '/leave': drop(b.id); return json(res, 200, { ok: true });
  }
  if (b.host !== HOST_KEY) return json(res, 403, { error: 'Only the host can do that.' });
  switch (url.pathname) {
    case '/host': return json(res, 200, { join: `http://${lanIp()}:${PORT}/` });
    case '/spin': return startSpin() ? json(res, 200, { ok: true }) : json(res, 409, { error: 'Two or more names are needed.' });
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
  for (const r of streams) if (!r.writableEnded) r.write(': keep-alive\n\n');
  for (const [id, p] of players) if (p.live && Date.now() - p.seen > SILENT_MS) drop(id);
}, 10000);

http.createServer((req, res) => handle(req, res).catch(() => { if (!res.headersSent) json(res, 400, { error: 'Bad request' }); }))
  .listen(PORT, () => console.log(`\nWheel is running.\n  You (host): http://localhost:${PORT}/#host-${encodeURIComponent(HOST_KEY)}\n  Players:    http://${lanIp()}:${PORT}/\n`));
