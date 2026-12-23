// The car and room planner on its own link: one shared password, saved in Postgres, live for everyone who has it open.
// No names of people belong in this folder. The starting list comes from the SEED setting, once, when the database is empty.
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const { DATABASE_URL, PLANNER_PASSWORD, SESSION_SECRET, SEED, PORT = 3000 } = process.env;
if (!DATABASE_URL || !PLANNER_PASSWORD || !SESSION_SECRET) { console.error('Set DATABASE_URL, PLANNER_PASSWORD and SESSION_SECRET.'); process.exit(1); }

const file = n => readFileSync(new URL(n, import.meta.url), 'utf8');
const PAGE = file('page.html').replace('</title>', '</title>\n<meta name="robots" content="noindex">\n<script src="/client.js"></script>');
const LOGIN = file('login.html'), CLIENT = file('client.js');
const PATH = /^(people|cars|rooms|log)\/[\w-]{1,80}$/, DAYS = 90;

const db = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
db.on('error', e => console.error('database', e.message));

async function setup() {
  await db.query('create table if not exists docs (path text primary key, data jsonb not null, at timestamptz not null default now())');
  await db.query('create table if not exists meta (key text primary key)');
  if (!SEED) return;
  const c = await db.connect();
  try {
    await c.query('begin');
    // the marker means a later restart never brings back anything that was deleted
    const first = await c.query("insert into meta values ('seeded') on conflict do nothing");
    if (first.rowCount) for (const [path, data] of Object.entries(JSON.parse(SEED))) { if (!PATH.test(path)) throw new Error('bad path in SEED'); await c.query('insert into docs (path, data) values ($1, $2) on conflict do nothing', [path, data]); }
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}

/* ---- signing in: a signed cookie that holds the name the person typed ---- */
const mac = s => crypto.createHmac('sha256', SESSION_SECRET + PLANNER_PASSWORD).update(s).digest('base64url');
const equal = (a, b) => { const h = x => crypto.createHash('sha256').update(String(x)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
function who(req) {
  const t = /(?:^|;\s*)planner=([^;]+)/.exec(req.headers.cookie || '')?.[1]; if (!t) return null;
  const [body, sig] = t.split('.'); if (!sig || !equal(sig, mac(body))) return null;
  try { const { n, x } = JSON.parse(Buffer.from(body, 'base64url')); return x > Date.now() ? n : null; } catch { return null; }
}
const tries = new Map();
const ip = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function blocked(key) { const t = tries.get(key); if (t && t.until < Date.now()) tries.delete(key); return (tries.get(key)?.n || 0) >= 10; }
function failed(key) { const t = tries.get(key) || { n: 0 }; t.n++; t.until = Date.now() + 15 * 60e3; tries.set(key, t); if (tries.size > 5000) tries.delete(tries.keys().next().value); }

/* ---- live updates ---- */
const open = new Set();
const send = (res, ev, d) => res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`);
setInterval(() => { for (const r of open) r.write(': still here\n\n'); }, 25e3).unref();
const everything = async () => {
  const { rows } = await db.query("select path, data from docs where path not like 'log/%' union all (select path, data from docs where path like 'log/%' order by (data->>'at')::numeric desc limit 150)");
  return Object.fromEntries(rows.map(r => [r.path, r.data]));
};
let line = Promise.resolve();               // one at a time, so everyone sees changes in the order they were saved
const inOrder = f => { const p = line.then(f); line = p.catch(() => {}); return p; };

const body = (req, max) => new Promise((ok, no) => { let s = '', n = 0; req.setEncoding('utf8'); req.on('data', d => { n += Buffer.byteLength(d); if (n > max) { no(Object.assign(new Error('too big'), { status: 413 })); req.destroy(); } else s += d; }); req.on('end', () => ok(s)); req.on('error', no); });
const reply = (res, status, text = '', type = 'text/plain', more = {}) => { res.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store', ...more }); res.end(text); };
const loginPage = (res, status, msg = '') => reply(res, status, LOGIN.replace('<!--msg-->', msg), 'text/html');

async function handle(req, res) {
  const url = new URL(req.url, 'http://x').pathname, me = who(req);
  if (url === '/healthz') return reply(res, 200, 'ok');
  if (url === '/robots.txt') return reply(res, 200, 'User-agent: *\nDisallow: /\n');
  if (url === '/client.js') return reply(res, 200, CLIENT, 'text/javascript');
  if (url === '/login' && req.method === 'POST') {
    const key = ip(req); if (blocked(key) || (tries.get('all')?.n || 0) >= 300 && tries.get('all').until > Date.now()) return loginPage(res, 429, 'Too many tries. Wait 15 minutes.');
    const f = new URLSearchParams(await body(req, 4000)), n = (f.get('name') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!equal((f.get('password') || '').trim().toLowerCase(), PLANNER_PASSWORD.toLowerCase())) { failed(key); failed('all'); return loginPage(res, 401, 'That password isn’t right. Try again.'); }
    if (!n) return loginPage(res, 400, 'Type your name too.');
    tries.delete(key);
    const b = Buffer.from(JSON.stringify({ n, x: Date.now() + DAYS * 864e5 })).toString('base64url');
    return reply(res, 303, '', 'text/plain', { location: '/', 'set-cookie': `planner=${b}.${mac(b)}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; SameSite=Lax${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}` });
  }
  if (url === '/' && req.method === 'GET') return me ? reply(res, 200, PAGE, 'text/html') : loginPage(res, 200);
  if (!url.startsWith('/api/')) return reply(res, 404, 'Not found');
  if (!me) return reply(res, 401, 'Sign in');
  if (url === '/api/live' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    req.on('close', () => open.delete(res));
    return inOrder(async () => { send(res, 'all', { me, docs: await everything() }); if (!req.destroyed) open.add(res); });
  }
  if (url === '/api/save' && req.method === 'POST') {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return reply(res, 415);
    let p, d; try { ({ p, d } = JSON.parse(await body(req, 40000))); } catch (e) { return reply(res, e.status || 400, 'Bad request'); }
    const log = String(p).startsWith('log/');
    if (typeof p !== 'string' || !PATH.test(p) || (d !== null && (typeof d !== 'object' || Array.isArray(d))) || (log && !d)) return reply(res, 400, 'Bad request');
    if (log) d = { ...d, by: me, at: Date.now() };      // history can be added to but not edited, and is always signed
    await inOrder(async () => {
      if (d === null) await db.query('delete from docs where path = $1', [p]);
      else await db.query(`insert into docs (path, data) values ($1, $2) on conflict (path) do ${log ? 'nothing' : 'update set data = excluded.data, at = now()'}`, [p, d]);
      for (const r of open) send(r, 'one', { p, d });
    });
    return reply(res, 200, JSON.stringify({ d }), 'application/json');
  }
  reply(res, 404, 'Not found');
}

await setup();
const server = http.createServer((req, res) => {
  res.setHeader('x-robots-tag', 'noindex, nofollow'); res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('x-frame-options', 'DENY'); res.setHeader('referrer-policy', 'no-referrer');
  handle(req, res).catch(e => { console.error(req.method, req.url, e.message); if (!res.headersSent) reply(res, e.status || 503, 'Try again'); else res.end(); });
});
server.listen(PORT, () => console.log('planner ready on', PORT));
process.on('SIGTERM', () => { for (const r of open) r.end(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
