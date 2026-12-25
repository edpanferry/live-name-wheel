// Names on a wheel: live games with a host, players, prizes, chat and reactions.
// No dependencies: run `node server.js`.
//   PORT      port to listen on (default 3000)
//   HOST_KEY  server secret; made and kept in .host-key when not set. Never share it.
//   DB_FILE   SQLite file (Node 24+). Without it, games live in memory and the host's page keeps the copy.
//   LIVE=poll pages check in every second instead of holding a connection open.
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const POLL = process.env.LIVE === 'poll';
const SPIN_MS = 6500;      // how long the wheel turns, unless the host sets it
const GRACE_MS = 3000;     // a page reload within this time keeps your place
const SILENT_MS = 90000;   // nothing heard for this long (phone asleep, wifi gone) = left
const CHAT_KEEP = 100, MAX_GAMES = 5000;
const MAX_LIST = 200000;   // characters in one saved list of names or prizes: thousands of them, but no flood
const KEEP_DAYS = 60;      // unused games are deleted after this
const NUMBER_MS = 7 * 864e5; // GCash numbers are deleted this long after the spin
const OVER = 'This game has ended.';
const REACTIONS = ['👏', '😂', '😮', '❤️', '🔥', '🎉'];
const EXAMPLES = ['Grand prize', 'Gift card', 'T-shirt', 'Sticker pack', 'Free coffee', 'Better luck next time'];
const LETTERS = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'; // nothing that looks like something else

process.umask(0o077); // the secret and database are readable by this account only
let SECRET = process.env.HOST_KEY;
if (!SECRET) {
  const file = path.join(__dirname, '.host-key');
  try { SECRET = fs.readFileSync(file, 'utf8').trim(); } catch {}
  if (!SECRET) fs.writeFileSync(file, SECRET = crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
}

// ---- helpers
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex').slice(0, 32);
const same = (a, b) => { // compares without leaking how much matched
  const h = v => crypto.createHash('sha256').update(String(v ?? '')).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
const keyOf = code => sign('host:' + code).slice(0, 24); // each game's host key follows from its code and our secret
// Optional host password: only a salted scrypt hash is kept. Typing it once gives that browser tab a pass for a day.
const scrypt = (pw, salt) => new Promise((ok, bad) => crypto.scrypt(pw.normalize('NFKC'), salt, 32, (e, k) => e ? bad(e) : ok(k.toString('hex'))));
const hashPassword = async pw => { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${await scrypt(pw, salt)}`; };
const PASS_MS = 864e5;
const clean = (v, n) => [...String(v ?? '').replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, n).join('').trim();
// Names the host types. The same name twice means two slices.
const cleanNames = a => (Array.isArray(a) ? a : []).map(x => clean(x, 24)).filter(Boolean);
const cleanPrizes = a => (Array.isArray(a) ? a : []).map(x => clean(x, 24)).filter(Boolean);
// A Philippine mobile number as 09XXXXXXXXX, however it was typed; '' when it isn't one.
const cleanGcash = v => { const m = /^(?:\+?63|0)?(9\d{9})$/.exec(typeof v === 'string' ? v.slice(0, 40).replace(/[\s().-]/g, '') : ''); return m ? '0' + m[1] : ''; };
// When a game ends, in milliseconds. null = never. undefined = not a usable time.
const cleanEnd = v => v === undefined || v === null || v === '' ? null : Number.isFinite(v) && v > Date.now() && v < Date.now() + 366 * 864e5 ? Math.floor(v) : undefined;
// The host's own spin length in milliseconds, 2 to 30 seconds. null = the usual one.
const cleanSpin = v => Number.isFinite(v) && v >= 2000 && v <= 30000 ? Math.round(v) : null;
// The end time in link previews is written in the host's own time zone, always with its name.
const cleanZone = z => { try { return typeof z === 'string' && z.length <= 64 && new Intl.DateTimeFormat('en-US', { timeZone: z }).resolvedOptions().timeZone || null; } catch { return null; } };
const endText = (t, zone) => new Intl.DateTimeFormat('en-US', { timeZone: zone || 'Asia/Manila', weekday: 'short', month: 'short', day: 'numeric', year: t - Date.now() > 300 * 864e5 ? 'numeric' : undefined, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(t).replace(/\u202f/g, ' ');
const cleanLimit = v => v === null || v === undefined || v === '' ? null : Number.isInteger(v) && v >= 1 && v <= 1e6 ? v : undefined; // the host's own limit of people; without one there's no maximum
const cleanTimes = v => Number.isInteger(v) && v >= 1 && v <= 20 ? v : null; // how often each name is on the players' wheel
const cleanTurns = v => Number.isInteger(v) && v >= 1 && v <= 999 ? v : null; // prize spins per player
const BAD_END = 'Pick an end time from now up to a year ahead.';
const TAKEN = 'This GCash number is already used in this game. Type your own number, or ask the host.';
const NEED_GCASH = 'Type your GCash number, like 0917 123 4567.';
const cleanCode = v => { const c = String(v ?? '').toUpperCase(); return /^[A-Z0-9]{5}$/.test(c) ? c : ''; };
const send = (res, event, data) => {
  if (res.writableEnded) return;
  if (res.writableLength > 1e6) return res.destroy(); // a page that stopped reading
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

// A bucket holds `burst` actions and refills at `perSec`; returns false when it is empty.
const buckets = new Map();
function allow(key, burst, perSec) {
  const now = Date.now(), b = buckets.get(key) || { left: burst, at: now };
  b.left = Math.min(burst, b.left + (now - b.at) / 1000 * perSec); b.at = now;
  buckets.set(key, b);
  if (b.left < 1) return false;
  b.left--;
  return true;
}

// ---- requests: who is asking
const ipOf = req => String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const isHttps = req => req.headers['x-forwarded-proto'] === 'https' || !!req.headers['x-https'] || /https/.test(req.headers['cf-visitor']) || process.env.HTTPS_ONLY === '1';
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(/; */).map(c => c.split('=')));
const setCookie = (req, name, value) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34000000` + (isHttps(req) ? '; Secure' : '');
// Device token: random id signed by us, kept by the browser in a cookie and in localStorage.
const readToken = t => { const [id, mac] = String(t || '').split('.'); return id && same(mac, sign('dev:' + id)) ? id : null; };
// Same network and same browser build. Only a hint for the host: two identical phones on one Wi-Fi match too.
const networkOf = req => sign('net:' + ipOf(req) + '|' + req.headers['user-agent']);

// ---- GCash numbers: encrypted in the database with a key kept in its own file
let numberKey = null;
function loadNumberKey() {
  const file = path.join(__dirname, '.number-key');
  if (!process.env.NUMBER_KEY) try { fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  numberKey = Buffer.from((process.env.NUMBER_KEY || fs.readFileSync(file, 'utf8')).trim(), 'hex');
  if (numberKey.length !== 32) throw new Error('The key for GCash numbers must be 64 hex characters.');
}
// Each number is tied to its game, device and result, so scrambled text copied to another row can't be opened.
const numberTag = (game, x) => Buffer.from(JSON.stringify([game, x.dev, x.rid]));
function lock(game, x) {
  if (!x.gcash) return null;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', numberKey, iv).setAAD(numberTag(game, x));
  const text = Buffer.concat([c.update(x.gcash, 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), text]).toString('base64');
}
function unlock(game, x) {
  if (!x.gcash) return '';
  try {
    const b = Buffer.from(x.gcash.slice(3), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', numberKey, b.subarray(0, 12), { authTagLength: 16 }).setAAD(numberTag(game, x)).setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { console.error('A saved GCash number could not be opened with the current key.'); return ''; }
}
const numberOld = x => Date.now() - x.at >= NUMBER_MS;

// ---- database
let db = null;
if (process.env.DB_FILE) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(process.env.DB_FILE), { recursive: true, mode: 0o700 });
  db = new DatabaseSync(process.env.DB_FILE);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS games (code TEXT PRIMARY KEY, epoch TEXT, mode TEXT NOT NULL, one_each INTEGER NOT NULL, sit_out INTEGER NOT NULL, prizes TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER NOT NULL, ask_gcash INTEGER NOT NULL DEFAULT 1, pass TEXT);
    CREATE TABLE IF NOT EXISTS spins (game TEXT NOT NULL REFERENCES games(code) ON DELETE CASCADE, dev TEXT NOT NULL, rid TEXT NOT NULL, name TEXT NOT NULL, prize TEXT NOT NULL, at INTEGER NOT NULL, net TEXT, gcash TEXT, PRIMARY KEY (game, dev, rid));
    CREATE TABLE IF NOT EXISTS chat (id TEXT PRIMARY KEY, game TEXT NOT NULL REFERENCES games(code) ON DELETE CASCADE, pid TEXT, name TEXT NOT NULL, host INTEGER NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ended (code TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ratings (app TEXT NOT NULL, dev TEXT NOT NULL, stars INTEGER NOT NULL, net TEXT, at INTEGER NOT NULL, PRIMARY KEY (app, dev));
    CREATE INDEX IF NOT EXISTS chat_game ON chat (game, at);`);
  if (!db.prepare('PRAGMA table_info(spins)').all().some(c => c.name === 'gcash')) db.exec('ALTER TABLE spins ADD COLUMN gcash TEXT');
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'ask_gcash')) db.exec('ALTER TABLE games ADD COLUMN ask_gcash INTEGER NOT NULL DEFAULT 1');
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'pass')) db.exec('ALTER TABLE games ADD COLUMN pass TEXT');
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'ends_at')) db.exec('ALTER TABLE games ADD COLUMN ends_at INTEGER'); // empty = never ends
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'names')) db.exec('ALTER TABLE games ADD COLUMN names TEXT'); // what the host typed
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'by_hand')) db.exec('ALTER TABLE games ADD COLUMN by_hand INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'spin_ms')) db.exec('ALTER TABLE games ADD COLUMN spin_ms INTEGER'); // empty = the usual length
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'ends_tz')) db.exec('ALTER TABLE games ADD COLUMN ends_tz TEXT'); // the host's time zone
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'max_people')) db.exec('ALTER TABLE games ADD COLUMN max_people INTEGER'); // empty = the usual maximum
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'spins_each')) db.exec('ALTER TABLE games ADD COLUMN spins_each INTEGER'); // empty = one spin per player
  if (!db.prepare('PRAGMA table_info(spins)').all().some(c => c.name === 'rid' && c.pk)) { // the first version of this table held one spin per device
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE spins_new (game TEXT NOT NULL REFERENCES games(code) ON DELETE CASCADE, dev TEXT NOT NULL, rid TEXT NOT NULL, name TEXT NOT NULL, prize TEXT NOT NULL, at INTEGER NOT NULL, net TEXT, gcash TEXT, PRIMARY KEY (game, dev, rid));
        INSERT INTO spins_new (game, dev, rid, name, prize, at, net, gcash) SELECT game, dev, rid, name, prize, at, net, gcash FROM spins ORDER BY rowid;
        DROP TABLE spins; ALTER TABLE spins_new RENAME TO spins;`);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'again')) db.exec('ALTER TABLE games ADD COLUMN again TEXT'); // prizes that give another spin
  if (!db.prepare('PRAGMA table_info(spins)').all().some(c => c.name === 'free')) db.exec('ALTER TABLE spins ADD COLUMN free INTEGER'); // 1 = landed on such a prize, so it used up no spin
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'keep_one')) db.exec('ALTER TABLE games ADD COLUMN keep_one INTEGER'); // 1 = players end up with one prize
  if (!db.prepare('PRAGMA table_info(spins)').all().some(c => c.name === 'fate')) db.exec('ALTER TABLE spins ADD COLUMN fate TEXT'); // empty = won outright
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'grand')) db.exec('ALTER TABLE games ADD COLUMN grand TEXT'); // the prize that sets off confetti
  if (!db.prepare('PRAGMA table_info(games)').all().some(c => c.name === 'name_times')) db.exec('ALTER TABLE games ADD COLUMN name_times INTEGER'); // empty = once
  loadNumberKey();
  for (const x of db.prepare("SELECT game, dev, rid, gcash FROM spins WHERE gcash IS NOT NULL AND gcash NOT LIKE 'v1:%'").all()) // saved before numbers were encrypted
    db.prepare('UPDATE spins SET gcash = ? WHERE game = ? AND dev = ? AND rid = ?').run(lock(x.game, x), x.game, x.dev, x.rid);
}
const run = (sql, ...v) => db?.prepare(sql).run(...v);

// ---- one game
const notHost = b => b.locked ? { locked: true, error: 'This game needs its host password.' } : { error: 'Only the host can do that.' };
function makeGame(code, pass = null, endsAt = null, zone = null) { // pass: the host password's hash, or null when the game has none
  const players = new Map(); // secret id -> { pid, name, dev, net, res, seen, live, out, timer }
  const streams = new Map(); // open connections -> { host, p, ip }
  const records = new Map(); // device + rid -> { rid, name, prize, at, dev, net, gcash }: every prize spin, kept after leaving
  const byDev = new Map(); // device -> its spins, oldest first
  const recKey = x => x.dev + '\n' + x.rid;
  const keep = x => { records.set(recKey(x), x); byDev.has(x.dev) ? byDev.get(x.dev).push(x) : byDev.set(x.dev, [x]); };
  // When players keep only one prize, each prize has a fate: 'held' (theirs, unless they spin again), 'kept' (they stopped there) or 'gone' (given up).
  const turnsLeft = dev => { const own = byDev.get(dev) || []; return keepOne && own.some(x => x.fate === 'kept') ? 0 : Math.max(0, spinsEach - own.filter(x => !x.free).length); };
  const heldBy = dev => (byDev.get(dev) || []).find(x => x.fate === 'held');
  const deciding = x => keepOne && x?.fate === 'held' && spin?.rid !== x.rid && !over() && turnsLeft(x.dev) > 0;
  const setFate = (x, fate) => { x.fate = fate; run('UPDATE spins SET fate = ? WHERE game = ? AND dev = ? AND rid = ?', fate, code, x.dev, x.rid); };
  const cleanAgain = a => [...new Set(cleanPrizes(a))].filter(x => prizes.includes(x));
  const cleanGrand = x => cleanPrizes([x]).find(y => prizes.includes(y)) || null;
  const kicked = new Set();
  let spinMs = null, limit = null, spinsEach = 1, again = [], keepOne = false, times = 1, grand = 'Grand prize', closed = false; // new games start with an example prize of that name
  let byHand = false, names = []; // players mode: the host's typed names [{ name, out, dev? }] instead of whoever has joined
  let mode = 'players', prizes = [...EXAMPLES], oneEach = false, sitOut = false, askGcash = false, epoch = null; // epoch null = nothing set yet
  let spin = null, lastWinner = null, chat = [], hostSeen = 0, usedAt = Date.now(), toldOver = false;
  const over = () => endsAt !== null && Date.now() >= endsAt; // nothing is deleted: the host can still look, and reopen it

  const saved = db?.prepare('SELECT * FROM games WHERE code = ?').get(code);
  if (saved) {
    ({ mode, epoch } = saved); oneEach = !!saved.one_each; sitOut = !!saved.sit_out; askGcash = !!saved.ask_gcash; pass = saved.pass || null; endsAt = saved.ends_at ?? null; zone = saved.ends_tz || null; prizes = JSON.parse(saved.prizes); byHand = !!saved.by_hand; spinMs = cleanSpin(saved.spin_ms); limit = cleanLimit(saved.max_people) || null; spinsEach = cleanTurns(saved.spins_each) || 1; again = JSON.parse(saved.again || '[]'); keepOne = !!saved.keep_one; grand = saved.grand || null; times = cleanTimes(saved.name_times) || 1; names = JSON.parse(saved.names || '[]');
    for (const q of db.prepare('SELECT rid, name, prize, at, dev, net, gcash, free, fate FROM spins WHERE game = ? ORDER BY at').all(code)) keep({ ...q, free: !!q.free, gcash: numberOld(q) ? '' : unlock(code, q) });
    chat = db.prepare('SELECT id, pid, name, host, text, at FROM chat WHERE game = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(code, CHAT_KEEP).reverse().map(q => ({ ...q, host: !!q.host }));
    run('UPDATE games SET used_at = ? WHERE code = ?', usedAt, code);
  } else run('INSERT INTO games (code, epoch, mode, one_each, sit_out, prizes, created_at, used_at, pass, ends_at, ends_tz, ask_gcash, grand) VALUES (?, NULL, ?, 0, 0, ?, ?, ?, ?, ?, ?, 0, ?)', code, mode, JSON.stringify(prizes), usedAt, usedAt, pass, endsAt, zone, grand);

  const save = () => {
    epoch ||= crypto.randomUUID();
    run('UPDATE games SET epoch = ?, mode = ?, one_each = ?, sit_out = ?, prizes = ?, used_at = ?, ask_gcash = ?, ends_at = ?, by_hand = ?, names = ?, spin_ms = ?, ends_tz = ?, max_people = ?, spins_each = ?, again = ?, keep_one = ?, grand = ?, name_times = ? WHERE code = ?', epoch, mode, +oneEach, +sitOut, JSON.stringify(prizes), Date.now(), +askGcash, endsAt, +byHand, JSON.stringify(names), spinMs, zone, limit, spinsEach === 1 ? null : spinsEach, again.length ? JSON.stringify(again) : null, keepOne ? 1 : null, grand, times === 1 ? null : times, code);
  };
  function addRecord(x) {
    // Game and device are the primary key, so the database itself refuses a second spin.
    run('INSERT INTO spins (game, dev, rid, name, prize, at, net, gcash, free, fate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', code, x.dev, x.rid, x.name, x.prize, x.at, x.net, db && lock(code, x), x.free ? 1 : null, x.fate || null);
    keep(x);
  }
  const removeRecord = x => {
    run('DELETE FROM spins WHERE game = ? AND dev = ? AND rid = ?', code, x.dev, x.rid); records.delete(recKey(x));
    const rest = (byDev.get(x.dev) || []).filter(q => q !== x);
    rest.length ? byDev.set(x.dev, rest) : byDev.delete(x.dev);
  };

  const active = () => [...players.values()].filter(p => p.live);
  const onWheel = () => (byHand ? names : active()).filter(p => !p.out);
  // Every name appears equally often, so the chances stay equal. A huge crowd gets fewer repeats, to keep the wheel light.
  const timesNow = count => Math.max(1, Math.min(times, Math.floor(5000 / Math.max(1, count))));
  const hostOpen = () => Date.now() - hostSeen < 12000 || [...streams.values()].some(m => m.host);
  function prizesLeft() {
    const left = [...prizes];
    if (oneEach) for (const x of records.values()) { if (x.fate === 'gone') continue; const i = left.indexOf(x.prize); if (i >= 0) left.splice(i, 1); }
    // Spread the copies of each prize around the wheel instead of side by side.
    const total = {}, used = {};
    for (const x of left) total['=' + x] = (total['=' + x] || 0) + 1;
    return left.map((x, i) => { const k = '=' + x, n = used[k] = (used[k] || 0) + 1; return { x, i, at: (n - .5) / total[k] }; })
      .sort((a, b) => a.at - b.at || a.i - b.i).map(o => o.x);
  }

  // What everyone sees, and what one page may see on top of it.
  let nowN = -1, nowList; // worked out once per change, however many pages ask
  const prizesNow = () => { if (nowN !== n) { nowN = n; nowList = prizesLeft(); } return nowList; };
  const state = () => ({
    players: active().map(p => ({ pid: p.pid, name: p.name, out: p.out })),
    spin: spin && { id: spin.id, names: spin.names, index: spin.index, jitter: spin.jitter, by: spin.by, rid: spin.rid, ms: spin.ms, elapsed: Date.now() - spin.at },
    lastWinner, sitOut, askGcash, endsAt, endsIn: endsAt && Math.max(0, endsAt - Date.now()), over: over(), mode, byHand, spinMs: spinMs || SPIN_MS, limit, spinsEach, keepOne, grand, times: timesNow(onWheel().length), names: byHand && mode === 'players' ? names.map(x => ({ name: x.name, out: x.out })) : [], prizes: prizesNow(), hostHere: !!db || hostOpen(), spins: records.size,
    records: [...records.values()].slice(-30).map(x => ({ rid: x.rid, name: x.name, prize: x.prize, free: x.free || undefined, gone: x.fate === 'gone' || undefined, deciding: deciding(x) || undefined }))
  });
  // A typed-names wheel: players ask to go on it, and the host accepts or ignores. `dev` ties an accepted name to its player and never leaves the server.
  const asking = () => byHand && mode === 'players';
  const onList = p => names.some(x => x.dev === p.dev);
  function addToWheel(p) {
    p.ask = null;
    if (!onList(p)) names.push({ name: p.name, out: false, dev: p.dev });
    save(); broadcast();
  }
  function askIn(p, isHost) {
    if (over()) return OVER;
    if (!asking()) return 'You can only ask when the host chooses the names.';
    if (!p?.live) return 'Join first, then ask.';
    if (onList(p)) return "You're already on the wheel.";
    if (isHost) return addToWheel(p);
    if (p.ask === 'waiting') return;
    if (!allow('ask:' + code + p.dev, 3, 1 / 60)) return 'You just asked. Try again in a minute.';
    p.ask = 'waiting'; broadcast();
  }
  const personal = m => {
    const x = m.p && byDev.get(m.p.dev)?.at(-1), turning = x?.free && spin?.rid === x.rid, // until it lands, a free spin still counts, or the page would give the prize away
      left = m.p ? Math.max(0, turnsLeft(m.p.dev) - (turning ? 1 : 0)) : 0;
    // GCash numbers leave the server only inside `host`.
    return { asked: m.p && asking() ? onList(m.p) ? 'in' : m.p.ask || 'can' : null, listedAs: m.p && asking() ? names.find(x => x.dev === m.p.dev)?.name : undefined, needGcash: askGcash && left > 0 && !m.p.gcash, left, choose: !!m.p && deciding(heldBy(m.p.dev)), mine: x ? { rid: x.rid, name: x.name, prize: x.prize, free: x.free || undefined, fate: x.fate || undefined } : null,
      host: m.host ? { saved: !!db, guarded: !!pass, epoch, mode, prizes, oneEach, askGcash, endsAt, byHand, spinMs, limit, spinsEach, keepOne, again, grand, times, names: names.map(x => x.name), asks: asking() ? active().filter(p => p.ask === 'waiting').map(p => ({ pid: p.pid, name: p.name })) : [], records: [...records.values()].map(q => ({ ...q, gcash: q.gcash && numberOld(q) ? '' : q.gcash, deciding: deciding(q) || undefined })) } : undefined };
  };

  // What happened lately, for pages that check in. `n` numbers every change.
  const boot = crypto.randomUUID(), feed = []; // [n, event]
  let n = 0, stateN = 0, feedLost = 0;
  const note = x => { n++; if (x && feed.push([n, x]) > 200) feedLost = feed.shift()[0]; };
  // Who came, left or sat out lately, so a big game's whole list isn't sent again for every change.
  const shown = new Map(), moves = []; // pid -> out; [n, person]
  let movesLost = 0;
  function noteMoves() {
    const now = active(), here = new Set(now.map(p => p.pid)), add = x => { if (moves.push([n, x]) > 3000) movesLost = moves.shift()[0]; };
    for (const pid of shown.keys()) if (!here.has(pid)) { shown.delete(pid); add({ pid, gone: true }); }
    for (const p of now) if (shown.get(p.pid) !== p.out) { shown.set(p.pid, p.out); add({ pid: p.pid, name: p.name, out: p.out }); }
  }
  const tell = (event, data) => { note([event, data]); for (const r of streams.keys()) send(r, event, data); };
  const broadcast = () => { note(null); stateN = n; noteMoves(); noteLists(); if (!streams.size) return; const s = state(); for (const [r, m] of streams) send(r, 'state', { ...s, ...personal(m) }); };

  function arrive(id, p) { // a player's page is here; true when that is news
    clearTimeout(p.timer); p.seen = Date.now();
    if (p.live) return false;
    players.delete(id); players.set(id, p); // the list is in order of arrival
    return p.live = true;
  }
  function drop(id) {
    const p = players.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    players.delete(id); streams.delete(p.res); p.res?.end();
    if (p.live) broadcast();
  }
  const dropSoon = id => { const p = players.get(id); if (p) { clearTimeout(p.timer); p.timer = setTimeout(() => drop(id), GRACE_MS); } };

  // Long lists of names and prizes are sent again only after they changed.
  let listsN = 0, listsWere = '';
  function noteLists() {
    const now = names.length + prizes.length + (spin?.names.length || 0) > 200 ? JSON.stringify([mode, byHand, names.map(x => [x.name, x.out]), prizes, prizesNow(), spin?.id]) : '';
    if (now !== listsWere || !now) { listsWere = now; listsN = n; }
  }
  function checkIn(b, isHost) {
    const p = b.id ? players.get(b.id) : null;
    if (b.id && !p) return { events: [[kicked.has(b.id) ? 'kicked' : 'gone', {}]] };
    if (isHost) { const news = !hostOpen(); hostSeen = Date.now(); if (news) broadcast(); }
    if (p && arrive(b.id, p)) broadcast();
    const since = b.boot === boot && Number.isInteger(b.n) ? b.n : -1;
    const whole = since < 0 || since > n || since < feedLost; // new here, or away too long
    const events = whole ? [['chats', chat]] : feed.filter(([k]) => k > since).map(([, x]) => x);
    if (whole || stateN > since) {
      const s = { ...state(), ...personal({ p, host: isHost }) }, news = whole || since < movesLost ? null : moves.filter(([k]) => k > since);
      if (news && news.length < s.players.length / 2) { delete s.players; s.moves = news.map(([, x]) => x); }
      if (!whole && listsN <= since) {
        s.same = true; delete s.names; delete s.prizes;
        if (s.spin) delete s.spin.names;
        if (s.host) { delete s.host.names; delete s.host.prizes; }
      }
      events.unshift(['state', s]);
    }
    return { boot, n, events, locked: b.locked || undefined };
  }
  function stream(req, res, id, isHost, ip) {
    const p = id ? players.get(id) : null;
    if (id && !p) { send(res, kicked.has(id) ? 'kicked' : 'gone', {}); return res.end(); }
    const meta = { p, ip, host: isHost }, hostArrived = isHost && !hostOpen();
    streams.set(res, meta);
    let news = false;
    if (p) { news = arrive(id, p); const old = p.res; p.res = res; streams.delete(old); old?.end(); }
    req.on('close', () => {
      streams.delete(res);
      if (meta.host && !hostOpen()) broadcast();
      if (p && p.res === res) dropSoon(id);
    });
    send(res, 'chats', chat);
    if (news || hostArrived) broadcast(); else send(res, 'state', { ...state(), ...personal(meta) });
  }

  function land(names, index, extra, done) { // turn the wheel, then settle the result
    spin = { id: crypto.randomUUID(), at: Date.now(), ms: Math.max(spinMs || SPIN_MS, POLL && players.size > 200 ? sizeWait(players.size) + 2500 : 0), names, index, jitter: 0.15 + Math.random() * 0.7, ...extra };
    lastWinner = null;
    broadcast();
    // In a huge game the spin above lasts long enough for every page to hear of it before it lands.
    setTimeout(() => { if (closed) return; spin = null; lastWinner = done(); broadcast(); }, spin.ms);
  }
  // Each of these returns why it was refused, or nothing when it worked.
  function spinPlayers() {
    const on = onWheel(), typed = byHand;
    if (over()) return OVER;
    if (mode === 'prizes') return 'Players spin for themselves in this mode.';
    if (spin || on.length < 2) return 'Two or more names are needed.';
    const list = on.map(p => p.name), all = Array(timesNow(on.length)).fill(list).flat(); // the whole list again and again, so copies sit apart
    const index = crypto.randomInt(all.length), winner = on[index % on.length];
    land(all, index, {}, () => {
      if (sitOut) { winner.out = true; if (typed) save(); }
      return typed ? { name: winner.name, pid: winner.dev && active().find(p => p.dev === winner.dev)?.pid } : { name: winner.name, pid: winner.pid, left: !active().includes(winner) };
    });
  }
  // One number, one device per game. A device that already spun with a number keeps it.
  const taken = (number, dev) => !(byDev.get(dev) || []).some(x => x.gcash === number)
    && [...records.values(), ...players.values()].some(x => x.gcash === number && x.dev !== dev);
  function spinPrize(p, number, giveUp) {
    const held = p && heldBy(p.dev), left = prizesLeft();
    if (over()) return OVER;
    if (mode !== 'prizes') return 'Prizes are not on the wheel right now.';
    if (!p?.live) return 'Join first, then spin.';
    if (!turnsLeft(p.dev)) return spinsEach === 1 ? 'This device has already had its spin.' : 'This device has used all its spins.';
    if (askGcash && !p.gcash) { // the host changed the mode after they joined
      const typed = cleanGcash(number);
      if (!typed) return NEED_GCASH;
      if (!allow('number:' + p.dev, 10, 1 / 10)) return 'Too many tries. Wait a minute, then try again.';
      if (taken(typed, p.dev)) return TAKEN;
      p.gcash = typed;
    }
    if (spin) return 'Wait for this spin to finish.';
    if (!left.length) return 'All the prizes are gone.';
    if (!db && !hostOpen()) return 'The host needs to have their page open.';
    // The page names the prize it gives up, so a double tap or an old page can't throw one away by accident.
    if (keepOne && held && giveUp !== held.rid) return 'Choose first: keep your prize, or give it up and spin again. Reload the page if you see no choice.';
    const index = crypto.randomInt(left.length), rid = crypto.randomUUID(), free = again.includes(left[index]);
    // Recorded before the wheel moves, so leaving mid-spin changes nothing.
    if (held) setFate(held, keepOne ? 'gone' : null); // won outright if the host has since let players keep every prize
    addRecord({ rid, name: p.name, prize: left[index], at: Date.now(), dev: p.dev, net: p.net, gcash: askGcash ? p.gcash : '', free, fate: keepOne && !free ? 'held' : null });
    save();
    land(left, index, { by: p.name, rid }, () => ({ name: p.name, pid: p.pid, prize: left[index], rid, grand: left[index] === grand || undefined, free: free || undefined, choose: deciding(heldBy(p.dev)) || undefined }));
  }
  function keepPrize(p, rid) {
    const held = p?.live && heldBy(p.dev);
    if (over()) return OVER;
    if (!held || held.rid !== rid || !deciding(held)) return 'There is no prize to decide on right now.';
    setFate(held, 'kept');
    if (!spin && lastWinner?.rid === rid) lastWinner = { ...lastWinner, choose: undefined, kept: true };
    save(); broadcast();
  }
  function say(p, isHost, raw) {
    const text = clean(raw, 300);
    if (!isHost && over()) return OVER;
    if (!isHost && !p?.live) return 'Join first, then chat.';
    if (!text) return 'Type a message first.';
    // Counted per device, so rejoining doesn't reset it.
    if (!isHost && !allow('chat:' + p.dev, 5, .5)) return 'Slow down a little, then try again.';
    const m = { id: crypto.randomUUID(), pid: p?.pid || null, name: p?.name || 'Host', host: isHost, text, at: Date.now() };
    chat.push(m);
    run('INSERT INTO chat (id, game, pid, name, host, text, at) VALUES (?, ?, ?, ?, ?, ?, ?)', m.id, code, m.pid, m.name, +m.host, m.text, m.at);
    while (chat.length > CHAT_KEEP) run('DELETE FROM chat WHERE id = ?', chat.shift().id);
    tell('chat', m);
  }
  // Reactions are collected and sent out together, so a busy crowd stays light.
  let waiting = [];
  function react(p, isHost, emoji, tag) {
    if (!isHost && over()) return OVER;
    if (!isHost && !p?.live) return 'Join first, then react.';
    if (!REACTIONS.includes(emoji)) return 'Unknown reaction.';
    if (!allow('react:' + (p?.dev || 'host' + code), 10, 3)) return 'slow';
    if (!waiting.length) setTimeout(() => { tell('reacts', waiting); waiting = []; }, 200);
    if (waiting.length < 40) waiting.push([emoji, clean(tag, 12)]);
  }
  function join(req, res, b) {
    if (over()) return json(res, 409, { error: OVER });
    if (limit && players.size >= limit) return json(res, 409, { error: 'This game is full.' });
    const base = clean(b.name, 18);
    if (!base) return json(res, 400, { error: 'Type a name first.' });
    const used = new Set(['host', ...[...players.values()].map(p => p.name.toLowerCase())]); // nobody can pose as the host
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base} ${i}`;
    const known = [readToken(cookies(req).dev), readToken(b.dev)].filter(Boolean);
    const dev = known.find(d => byDev.has(d)) || known[0] || crypto.randomUUID(), token = `${dev}.${sign('dev:' + dev)}`;
    const ask = askGcash && mode === 'prizes'; let gcash = ask ? cleanGcash(b.gcash) : ''; // only asked for when there is something to send
    if (ask && !gcash && turnsLeft(dev)) return json(res, 400, { error: NEED_GCASH });
    if (gcash && taken(gcash, dev)) {
      if (turnsLeft(dev)) return json(res, 409, { error: TAKEN });
      gcash = ''; // nothing left to spin for, so they can still watch
    }
    const id = crypto.randomUUID(), pid = crypto.randomBytes(4).toString('hex');
    // Goes on the wheel once the page's live updates start.
    players.set(id, { pid, name, dev, gcash, ask: b.ask === true && asking() && !names.some(x => x.dev === dev) && allow('ask:' + code + dev, 3, 1 / 60) ? 'waiting' : null, net: networkOf(req), live: false, out: false, seen: Date.now(), timer: setTimeout(() => drop(id), 10000) });
    res.setHeader('Set-Cookie', setCookie(req, 'dev', token));
    json(res, 200, { id, pid, name, dev: token });
  }

  const reply = (res, why, code = 409) => why ? json(res, code, { error: why }) : json(res, 200, { ok: true });
  const anyone = {
    '/poll': (b, res, isHost) => json(res, 200, checkIn(b, isHost)),
    '/join': (b, res, isHost, req) => join(req, res, b),
    '/bye': (b, res) => { dropSoon(b.id); reply(res); }, // the page is closing or reloading
    '/leave': (b, res) => { drop(b.id); reply(res); },
    '/ping': (b, res) => { const p = players.get(b.id); if (p) p.seen = Date.now(); reply(res); },
    '/prize-spin': (b, res) => reply(res, spinPrize(players.get(b.id), b.gcash, b.giveUp)),
    '/keep': (b, res) => reply(res, keepPrize(players.get(b.id), b.rid)),
    '/chat': (b, res, isHost) => reply(res, say(players.get(b.id), isHost, b.text)),
    '/ask': (b, res, isHost) => reply(res, askIn(players.get(b.id), isHost)),
    '/react': (b, res, isHost) => { const why = react(players.get(b.id), isHost, b.emoji, b.tag); reply(res, why, why === 'slow' ? 429 : 409); }
  };
  const allBack = () => { for (const p of [...players.values(), ...names]) p.out = false; };
  const settle = (res, change) => { // changes that must not happen under a turning wheel
    if (spin) return reply(res, 'Wait for this spin to finish.');
    const why = change();
    if (why) return reply(res, why, 400);
    lastWinner = null; save(); broadcast(); reply(res);
  };
  const hostOnly = {
    '/host': (b, res, _, req) => { res.setHeader('Set-Cookie', setCookie(req, 'host' + code, keyOf(code) + (pass ? '.' + b.pass : ''))); json(res, 200, { guarded: !!pass, join: `http://${lanIp()}:${PORT}/g/${code}` }); },
    '/spin': (b, res) => reply(res, spinPlayers()),
    '/mode': (b, res) => settle(res, () => { mode = b.mode === 'prizes' ? 'prizes' : 'players'; }),
    '/prizes': (b, res) => settle(res, () => {
      const list = cleanPrizes(b.prizes);
      if (!list.length) return 'Add at least one prize.';
      prizes = list; oneEach = !!b.oneEach; again = cleanAgain(Array.isArray(b.again) ? b.again : again); grand = cleanGrand(b.grand === undefined ? grand : b.grand);
    }),
    '/source': (b, res) => settle(res, () => { byHand = !!b.byHand; for (const p of players.values()) p.ask = null; }),
    '/answer': (b, res) => {
      const p = asking() && active().find(p => p.pid === b.pid && p.ask === 'waiting');
      if (!p) return reply(res, 'That request is no longer there.');
      if (b.ok === true) return reply(res, addToWheel(p));
      p.ask = 'no'; broadcast(); reply(res);
    },
    '/names': (b, res) => settle(res, () => {
      const list = cleanNames(b.names), was = new Map();
      for (const x of [...names].sort((a, b) => a.out - b.out)) was.has(x.name) ? was.get(x.name).push(x) : was.set(x.name, [x]);
      // Winners sitting out stay out when the list is edited, and accepted players stay tied to their name.
      names = list.map(name => was.get(name)?.pop() || { name, out: false });
    }),
    '/respin': (b, res) => settle(res, () => { // one result, or several at once
      const rids = new Set(Array.isArray(b.rids) ? b.rids : [b.rid]), gone = new Set([...records.values()].filter(x => rids.has(x.rid)));
      if (!gone.size) return 'Those results are no longer there.';
      for (const x of [...gone]) if (x.fate) for (const y of byDev.get(x.dev)) if (y.fate === 'gone') gone.add(y); // a fresh start, with the prizes given up on the way cleared too
      db?.exec('BEGIN'); try { gone.forEach(removeRecord); } finally { db?.exec('COMMIT'); }
    }),
    '/clear': (b, res) => settle(res, () => { for (const x of [...records.values()]) removeRecord(x); }),
    '/restore': (b, res) => { // the host's page hands back its copy after a restart
      const list = cleanPrizes(b.prizes);
      if (!epoch && b.epoch) {
        epoch = clean(b.epoch, 40); mode = b.mode === 'prizes' ? 'prizes' : 'players'; oneEach = !!b.oneEach; askGcash = b.askGcash !== false; // copies from before this was a choice had it on
        if (Number.isFinite(b.endsAt)) endsAt = b.endsAt;
        if (list.length) prizes = list;
        again = cleanAgain(b.again); grand = cleanGrand(b.grand);
        keepOne = b.keepOne === true; times = cleanTimes(b.times) || 1; limit = cleanLimit(b.limit) || null; spinsEach = cleanTurns(b.spinsEach) || 1; spinMs = cleanSpin(b.spinMs); byHand = !!b.byHand; names = cleanNames(b.names).map(name => ({ name, out: false }));
      }
      for (const x of Array.isArray(b.records) ? b.records : [])
        if (x?.dev && !records.has(recKey({ dev: String(x.dev), rid: String(x.rid) }))) addRecord({ rid: String(x.rid), name: clean(x.name, 24), prize: clean(x.prize, 24), at: Math.min(+x.at || 0, Date.now()), dev: String(x.dev), net: String(x.net), free: x.free === true, fate: ['held', 'kept', 'gone'].includes(x.fate) ? x.fate : null, gcash: numberOld({ at: +x.at || 0 }) ? '' : cleanGcash(x.gcash) });
      save(); broadcast(); json(res, 200, { epoch });
    },
    '/ask-gcash': (b, res) => { askGcash = !!b.on; save(); broadcast(); reply(res); },
    '/spin-time': (b, res) => { // a wheel already turning keeps its length
      const ms = cleanSpin(b.ms);
      if (!ms) return reply(res, 'Pick 2 to 30 seconds.', 400);
      spinMs = ms; save(); broadcast(); reply(res);
    },
    '/keep-one': (b, res) => { keepOne = b.on === true; save(); broadcast(); reply(res); },
    '/times': (b, res) => settle(res, () => {
      const n = cleanTimes(b.n);
      if (!n) return 'Pick 1 to 20 times.';
      times = n;
    }),
    '/spins-each': (b, res) => { // results so far count towards the new number
      const n = cleanTurns(b.n);
      if (!n) return reply(res, 'Pick 1 to 999 spins.', 400);
      spinsEach = n; save(); broadcast(); reply(res);
    },
    '/limit': (b, res) => { // nobody already here is removed
      const n = cleanLimit(b.max);
      if (n === undefined) return reply(res, 'Type how many people can join, from 1 up.', 400);
      limit = n; save(); broadcast(); reply(res);
    },
    '/ends': (b, res) => {
      const at = cleanEnd(b.at);
      if (at === undefined) return reply(res, BAD_END, 400);
      endsAt = at; zone = cleanZone(b.zone); toldOver = false; save(); broadcast(); reply(res);
    },
    '/sitout': (b, res) => { sitOut = !!b.on; if (!sitOut) allBack(); save(); broadcast(); reply(res); },
    '/reset': (b, res) => { allBack(); save(); broadcast(); reply(res); },
    '/chat-delete': (b, res) => { chat = chat.filter(m => m.id !== b.mid); run('DELETE FROM chat WHERE id = ? AND game = ?', String(b.mid), code); tell('chats', chat); reply(res); },
    '/chat-clear': (b, res) => { chat = []; run('DELETE FROM chat WHERE game = ?', code); tell('chats', chat); reply(res); },
    '/kick': (b, res) => {
      for (const [id, p] of players) if (p.pid === b.pid) { if (names.some(x => x.dev === p.dev)) { names = names.filter(x => x.dev !== p.dev); save(); } if (p.res) send(p.res, 'kicked', {}); kicked.add(id); setTimeout(() => kicked.delete(id), 120000); drop(id); }
      reply(res);
    }
  };

  const passMac = exp => sign(`pass:${code}:${pass}:${exp}`);
  return {
    streams, stream,
    // Has this browser typed the password lately? Always true for a game without one.
    unlocked(t) { const [exp, mac] = String(t || '').split('.'); return !pass || (+exp > Date.now() && same(mac, passMac(exp))); },
    end: () => ({ at: endsAt, zone }),
    size: () => players.size,
    guarded: !!pass,
    close() { // the host ended the game for good
      closed = true;
      for (const p of players.values()) clearTimeout(p.timer);
      for (const r of streams.keys()) { send(r, 'ended', {}); r.end(); }
      players.clear(); streams.clear(); records.clear(); byDev.clear(); chat = []; names = []; prizes = [];
    },
    newPass() { const exp = Date.now() + PASS_MS; return pass ? `${exp}.${passMac(exp)}` : ''; },
    async checkPassword(pw) { const [salt, hash] = pass.split(':'); return same(await scrypt(pw, salt), hash); },
    handle(route, b, req, res, isHost) {
      usedAt = Date.now();
      if (Object.hasOwn(anyone, route)) return anyone[route](b, res, isHost, req);
      if (!Object.hasOwn(hostOnly, route)) return json(res, 404, { error: 'Not found' });
      if (!isHost) return json(res, 403, notHost(b));
      hostOnly[route](b, res, isHost, req);
    },
    forgetNumbers() { // the saved copy is deleted by cleanUp
      let news = false;
      for (const x of records.values()) if (x.gcash && numberOld(x)) { x.gcash = ''; news = true; }
      if (news) broadcast();
    },
    tidy() { // true when nobody needs this game in memory
      if (over() && !toldOver) { toldOver = true; broadcast(); }
      for (const r of streams.keys()) if (!r.writableEnded) r.write(': keep-alive\n\n');
      for (const [id, p] of players) if (p.live && Date.now() - p.seen > SILENT_MS) drop(id);
      return !players.size && !streams.size && !spin && Date.now() - usedAt > (db ? 6e5 : 864e5);
    }
  };
}

// ---- star ratings, shown on the page that lists the apps
const HOME_SITE = process.env.HOME_SITE || 'https://appsbyedpanferry.duckdns.org';
const RATED_APPS = ['names-on-wheel'], NEW_PER_NET = 5; // new ratings a day from one network
const myRating = (app, dev) => dev && db.prepare('SELECT stars FROM ratings WHERE app = ? AND dev = ?').get(app, dev)?.stars || null;
const ratingOf = app => { const x = db.prepare('SELECT COUNT(*) count, AVG(stars) average FROM ratings WHERE app = ?').get(app); return { count: x.count, average: x.count ? Math.round(x.average * 10) / 10 : null }; };
const raterOf = req => readToken(cookies(req).rater);
function rate(b, req, res) { // one rating per browser, which it can change
  if (!RATED_APPS.includes(b.app) || !Number.isInteger(b.stars) || b.stars < 1 || b.stars > 5) return [400, { error: 'Pick 1 to 5 stars.' }];
  const known = raterOf(req), dev = known || crypto.randomUUID(), net = sign('rate:' + ipOf(req)), now = Date.now();
  const had = known && db.prepare('SELECT 1 FROM ratings WHERE app = ? AND dev = ?').get(b.app, dev);
  if (!had && db.prepare('SELECT COUNT(*) c FROM ratings WHERE app = ? AND net = ? AND at > ?').get(b.app, net, now - 864e5).c >= NEW_PER_NET) return [429, { error: 'Too many ratings from this network today. Try again tomorrow.' }];
  if (had) run('UPDATE ratings SET stars = ? WHERE app = ? AND dev = ?', b.stars, b.app, dev);
  else run('INSERT INTO ratings (app, dev, stars, net, at) VALUES (?, ?, ?, ?, ?)', b.app, dev, b.stars, net, now);
  res.setHeader('Set-Cookie', setCookie(req, 'rater', `${dev}.${sign('dev:' + dev)}`));
  return [200, { ...ratingOf(b.app), mine: b.stars }];
}

// ---- all games
const games = new Map();
const stored = code => !!db?.prepare('SELECT 1 FROM games WHERE code = ?').get(code);
// For link previews: only looks, so opening a link never starts or changes a game.
const endOf = code => games.get(code)?.end() || db?.prepare('SELECT ends_at at, ends_tz zone FROM games WHERE code = ?').get(code);
// Games their host deleted. Only the code is kept, so an old link or saved copy can't bring one back.
const endedNow = new Map(); // code -> when; the only record on a server without a database
const endedAt = code => endedNow.get(code) || db?.prepare('SELECT at FROM ended WHERE code = ?').get(code)?.at || 0;
function deleteGame(code) {
  const at = Date.now();
  if (db) {
    db.exec('BEGIN IMMEDIATE');
    try {
      run('INSERT OR IGNORE INTO ended (code, at) VALUES (?, ?)', code, at);
      for (const t of ['spins', 'chat']) run(`DELETE FROM ${t} WHERE game = ?`, code);
      run('DELETE FROM games WHERE code = ?', code);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  } else endedNow.set(code, at);
  games.get(code)?.close(); games.delete(code);
  db?.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); // nothing left in the database's side file
}
function findGame(code, isHost) {
  if (!code || !games.has(code) && endedAt(code)) return null;
  // The host's key proves the game was real, so their page can bring it back after a restart.
  if (!games.has(code) && (stored(code) || isHost)) games.set(code, makeGame(code));
  return games.get(code) || null;
}
function newGame(pass, endsAt, zone) {
  if ((db ? db.prepare('SELECT COUNT(*) c FROM games').get().c : games.size) >= MAX_GAMES) return null;
  let code;
  do code = Array.from({ length: 5 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join(''); while (games.has(code) || stored(code) || endedAt(code));
  games.set(code, makeGame(code, pass, endsAt, zone));
  return code;
}

// Some hosts slow down an address that asks too often, so pages sharing one take turns.
const sharing = new Map(); // address -> Map(page -> last seen)
const sizeWait = size => Math.min(15000, size * 5); // pages of a very big game ask less often: about 200 times a second in all
function waitFor(ip, page, size) {
  const now = Date.now(), m = sharing.get(ip) || new Map();
  sharing.set(ip, m); m.set(page, now);
  for (const [k, t] of m) if (now - t > 12000) m.delete(k);
  return Math.max(1000, Math.min(8000, m.size * 150), sizeWait(size));
}

const lanIp = () => {
  const all = Object.entries(os.networkInterfaces()).flatMap(([n, a]) => a.map(x => ({ n, ...x })))
    .filter(x => x.family === 'IPv4' && !x.internal && !x.address.startsWith('169.254'));
  return (all.find(x => !/vEthernet|virtual|vmware|wsl|docker|vpn|tailscale/i.test(x.n)) || all[0])?.address || 'localhost';
};
const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = (req, max) => new Promise((ok, bad) => {
  let s = '';
  req.on('data', c => { s += c; if (s.length > max) { bad(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(s || '{}') || {}); } catch (e) { bad(e); } });
  req.on('error', bad);
});

const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').replace('content="stream"', `content="${POLL ? 'poll' : 'stream'}"`).replace('data-db="no"', `data-db="${db ? 'yes' : 'no'}"`);
// Pictures: the one shown when a link is posted, and the tab and home screen icons.
const PICTURES = Object.fromEntries(['share.png', 'icon.svg', 'icon-32.png', 'icon-180.png', 'rate.js'].map(f => ['/' + f, { type: f.endsWith('.js') ? 'text/javascript; charset=utf-8' : f.endsWith('.svg') ? 'image/svg+xml' : 'image/png', data: fs.readFileSync(path.join(__dirname, 'public', f)) }]));
function securityHeaders(req, res) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const h = {
    // Only scripts carrying this response's nonce run, so injected ones do nothing.
    'Content-Security-Policy': `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Permissions-Policy': 'camera=(self), microphone=(), geolocation=(), payment=()', 'Cache-Control': 'no-store'
  };
  if (isHttps(req)) h['Strict-Transport-Security'] = 'max-age=2592000';
  for (const k in h) res.setHeader(k, h[k]);
  return nonce;
}

// What search engines and AI tools read. Only the main page is listed: games are private to the people who have the link.
const ABOUT = "Free live wheel of names for groups, classes and giveaways. Everyone joins from their phone, their name lands on the wheel, and all see the same spin.";
const seoTags = site => `<link rel="canonical" href="${site}/">\n<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'WebApplication', '@id': site + '/#app', name: 'Names on Wheel', url: site + '/', description: ABOUT, image: site + '/share.png', applicationCategory: 'GameApplication', operatingSystem: 'Any', browserRequirements: 'Needs a modern web browser with JavaScript', inLanguage: 'en', isAccessibleForFree: true, offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' }, author: { '@type': 'Person', '@id': 'https://edpanferry.com/#ferry', name: 'Ferry Edpan', url: 'https://edpanferry.com/' } })}</script>`;
const CRAWL = {
  '/robots.txt': ['text/plain', site => `User-agent: *\nAllow: /\n\nSitemap: ${site}/sitemap.xml\n`],
  '/sitemap.xml': ['application/xml', site => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${site}/</loc></url>\n</urlset>\n`],
  '/llms.txt': ['text/plain', site => `# Names on Wheel\n\n> ${ABOUT}\n\n- Create a game at ${site}/ and share its link or QR code. Players only type a name.\n- Players mode: names appear when people join and drop off when they leave, or the host types the names.\n- Prizes mode: one recorded spin per device unless the host allows more. With more, the host can let players keep every prize or only one, chosen by keeping a prize or giving it up to spin again, and each prize can appear several times.\n- Live chat, emoji reactions and an optional host password.\n- No maximum number of players, unless the host sets a limit. A wheel of typed names or prizes can hold thousands.\n- Free, with no account or download.\n\nMade by Ferry Edpan, a full-stack web developer in the Philippines: https://edpanferry.com/\nMore apps: https://appsbyedpanferry.duckdns.org/\n`]
};

async function handle(req, res) {
  const nonce = securityHeaders(req, res), ip = ipOf(req), url = new URL(req.url, 'http://x'), route = url.pathname, reading = req.method === 'GET' || req.method === 'HEAD';
  if (POLL) res.setHeader('Connection', 'close');
  if (POLL && process.env.NODE_ENV === 'production' && reading && !isHttps(req)) { // never play over plain http
    res.writeHead(301, { Location: `https://${req.headers.host}${req.url}` });
    return res.end();
  }
  // Link previews and search engines need full addresses. The name in the request is only used when it looks like one.
  const name = /^[a-z0-9.-]+(:\d+)?$/i.test(req.headers.host || '') ? req.headers.host : 'localhost', site = (isHttps(req) ? 'https://' : 'http://') + name;
  if (reading && Object.hasOwn(CRAWL, route)) {
    const [type, text] = CRAWL[route];
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
    return res.end(text(site));
  }
  if (reading && (route === '/' || /^\/g\/[A-Za-z0-9]{5}$/.test(route))) {
    const home = route === '/';
    if (!home) res.setHeader('X-Robots-Tag', 'noindex');  // keep games out of search results
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const code = home ? null : route.slice(3).toUpperCase(), end = code && allow('end:' + ip, 300, 5) ? endedAt(code) ? { at: endedAt(code) } : endOf(code) : null, done = !!end?.at && end.at <= Date.now(), when = end?.at ? endText(end.at, end.zone) : '';
    const title = home ? 'Names on Wheel' : done ? `Wheel game ${code} has ended` : `Join wheel game ${code}${when && ` (ends ${when})`}`;
    const about = done ? `This game ended ${when}.` : `${when && `Ends ${when}. `}Join with your name and watch the wheel spin live, with prizes, chat and reactions.`;
    const fill = { site, body: home ? 'home' : '', path: route, title, about, tab: home ? 'Names on Wheel: free live wheel of names spinner' : 'Names on Wheel', seo: home ? seoTags(site) : '' };
    return res.end(PAGE.replace(/\{\{(site|path|title|about|tab|seo|body)\}\}/g, (_, k) => fill[k]).replaceAll('<script', `<script nonce="${nonce}"`));
  }
  if (reading && Object.hasOwn(PICTURES, route)) {
    const { type, data } = PICTURES[route];
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'public, max-age=86400' });
    return res.end(data);
  }
  if (req.method === 'GET' && route === '/events' && !POLL) {
    const open = [...games.values()].flatMap(g => [...g.streams.values()]);
    if (open.length >= 1000 || open.filter(m => m.ip === ip).length >= 200) return json(res, 503, { error: 'Too many open pages.' });
    const code = cleanCode(url.searchParams.get('game'));
    const [key, ...rest] = (cookies(req)['host' + code] || '').split('.'), hasKey = !!code && url.searchParams.has('host') && same(key, keyOf(code));
    const game = findGame(code, hasKey), isHost = hasKey && !!game?.unlocked(rest.join('.'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    res.on('error', () => {});
    if (!game) { send(res, endedAt(code) ? 'ended' : 'missing', {}); return res.end(); }
    return game.stream(req, res, url.searchParams.get('id'), isHost, ip);
  }
  if (route === '/ratings' || route === '/rate') { // the app list may read the score from its own address; rating is only done here
    if (!db) return json(res, 404, { error: 'Not found' });
    res.setHeader('Vary', 'Origin');
    if (req.headers.origin === HOME_SITE) res.setHeader('Access-Control-Allow-Origin', HOME_SITE);
    if (route === '/rate' && req.headers.origin && req.headers.origin !== site) return json(res, 403, { error: 'Not allowed from another site.' });
    if (!allow('rate:' + ip, 60, 1)) return json(res, 429, { error: 'Too many requests. Try again in a moment.' });
    if (route === '/ratings' && req.method === 'GET') return json(res, 200, Object.fromEntries(RATED_APPS.map(a => [a, { ...ratingOf(a), mine: myRating(a, raterOf(req)) }])));
  }
  if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });
  if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: 'Not allowed from another site.' });
  // Generous, because a whole room can share one Wi-Fi address.
  if (!(route === '/poll' ? allow('poll:' + ip, 600, 250) : allow('post:' + ip, 600, 60))) return json(res, 429, { error: 'Too many requests. Try again in a moment.' });

  const b = await readBody(req, route === '/restore' ? 4e6 : route === '/prizes' || route === '/names' || route === '/respin' ? MAX_LIST : 8000);
  if (route === '/rate') return json(res, ...rate(b, req, res));
  if (route === '/create') {
    if (!allow('create:' + ip, 10, 1 / 60)) return json(res, 429, { error: 'Too many new games. Try again in a minute.' });
    const pw = typeof b.password === 'string' ? b.password : '';
    if (pw && (pw.length < 6 || pw.length > 100)) return json(res, 400, { error: 'Use at least 6 characters for the password, or leave it empty.' });
    if (pw && !db) return json(res, 400, { error: 'Passwords need a database on this server.' }); // without one a restart would forget it
    const endsAt = cleanEnd(b.endsAt);
    if (endsAt === undefined) return json(res, 400, { error: BAD_END });
    const code = newGame(pw ? await hashPassword(pw) : null, endsAt, cleanZone(b.zone));
    return code ? json(res, 200, { game: code, key: keyOf(code), pass: games.get(code).newPass() }) : json(res, 503, { error: 'No room for more games right now.' });
  }
  if (route === '/join' && !allow('join:' + ip, 120, 2)) return json(res, 429, { error: 'Too many people joining at once. Try again in a moment.' });
  const code = cleanCode(b.game), hasKey = !!code && typeof b.host === 'string' && same(b.host, keyOf(code)), game = findGame(code, hasKey);
  // The link alone is not enough when the game has a password.
  const isHost = hasKey && !!game?.unlocked(b.pass); b.locked = hasKey && !!game && !isHost;
  if (route === '/poll') {
    const wait = waitFor(ip, clean(b.id || b.tag, 40), isHost ? 0 : game?.size() || 0);
    if (!game) return json(res, 200, { events: [[endedAt(code) ? 'ended' : 'missing', {}]], wait });
    res.setHeader('X-Wait', wait);
  }
  if (route === '/exists') return json(res, 200, { exists: !!game, ended: !game && !!endedAt(code) });
  if (!game && endedAt(code)) return json(res, 410, { error: 'This game has ended.' });
  if (!game) return json(res, 404, { error: "There's no game with that code." });
  if (route === '/unlock') {
    if (!hasKey) return json(res, 403, { error: 'Only the host can do that.' });
    if (!b.locked) return json(res, 200, { pass: game.newPass() });
    if (!allow('unlock:' + ip, 8, 1 / 30) || !allow('unlock:' + code, 20, 1 / 20)) return json(res, 429, { error: 'Too many tries. Wait a minute, then try again.' });
    const ok = typeof b.password === 'string' && b.password.length <= 100 && await game.checkPassword(b.password);
    return ok ? json(res, 200, { pass: game.newPass() }) : json(res, 403, { error: "That password isn't right." });
  }
  if (route === '/end-game') {
    if (!isHost) return json(res, 403, notHost(b));
    if (b.sure !== code) return json(res, 400, { error: 'Confirm that you want to end this game.' });
    if (game.guarded) { // typed again every time, even in a tab that is already let in
      if (!allow('unlock:' + ip, 8, 1 / 30) || !allow('unlock:' + code, 20, 1 / 20)) return json(res, 429, { error: 'Too many tries. Wait a minute, then try again.' });
      if (typeof b.password !== 'string' || !b.password || b.password.length > 100 || !await game.checkPassword(b.password)) return json(res, 403, { error: "That password isn't right." });
    }
    if (games.get(code) === game) deleteGame(code);
    return json(res, 200, { ok: true });
  }
  game.handle(route, b, req, res, isHost);
}

setInterval(() => {
  for (const [code, g] of games) if (g.tidy()) games.delete(code);
  for (const [k, b] of buckets) if (Date.now() - b.at > 9e5) buckets.delete(k);
  for (const [ip, m] of sharing) if (![...m.values()].some(t => Date.now() - t < 12000)) sharing.delete(ip);
}, 10000);
const cleanUp = () => { // games in use have a recent used_at
  for (const code of games.keys()) run('UPDATE games SET used_at = ? WHERE code = ?', Date.now(), code);
  run('DELETE FROM games WHERE used_at < ? AND (ends_at IS NULL OR ends_at < ?)', Date.now() - KEEP_DAYS * 864e5, Date.now()); // never before its end time
  run('UPDATE spins SET gcash = NULL WHERE gcash IS NOT NULL AND at <= ?', Date.now() - NUMBER_MS);
  run('UPDATE ratings SET net = NULL WHERE net IS NOT NULL AND at <= ?', Date.now() - 864e5); // only needed for the daily limit
  games.forEach(g => g.forgetNumbers());
  db?.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); // so deleted numbers don't linger in the database's side file
};
cleanUp(); setInterval(cleanUp, 36e5);

const server = http.createServer((req, res) => handle(req, res).catch(() => { if (!res.headersSent) json(res, 400, { error: 'Bad request' }); }));
server.headersTimeout = 15000;  // drop connections that never finish asking
server.requestTimeout = 20000;
server.listen(PORT, () => console.log(`\nWheel is running at http://localhost:${PORT}/ and, on your Wi-Fi, http://${lanIp()}:${PORT}/\n`));
