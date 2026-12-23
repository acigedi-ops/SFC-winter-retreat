// Gives the planner page the same db and user calls it uses inside Claude, backed by this server.
{
  const docs = new Map(), subs = [], waiting = {}; let me = null, live, loaded = false, gotMe; const known = new Promise(r => gotMe = r);
  const snap = c => ({ docs: [...docs].filter(([p]) => p.startsWith(c + '/')).map(([p, d]) => ({ id: p.slice(c.length + 1), exists: true, data: () => d })), metadata: { fromCache: false } });
  const tell = c => { for (const s of subs) if (s.c === c) s.f(snap(c)); };
  const put = (p, d) => { d ? docs.set(p, d) : docs.delete(p); tell(p.split('/')[0]); };
  function connect() {
    live?.close(); live = new EventSource('/api/live');
    live.addEventListener('all', e => { const a = JSON.parse(e.data); me = a.me; gotMe(me); docs.clear(); for (const [p, d] of Object.entries(a.docs)) docs.set(p, d); loaded = true; ['people', 'cars', 'rooms', 'log'].forEach(tell); });
    live.addEventListener('one', e => { const { p, d } = JSON.parse(e.data); put(p, d); });
    // closed for good means the sign-in ran out or the server is waking up
    live.onerror = () => { if (live.readyState === 2) { clearTimeout(waiting.t); waiting.t = setTimeout(async () => { const r = await fetch('/api/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null); if (r?.status === 401) location.reload(); else connect(); }, 3000); } };
  }
  async function save(p, d) {
    let r; try { r = await fetch('/api/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ p, d }) }); } catch { throw { code: 'unavailable' }; }
    if (r.status === 401) { location.reload(); throw { code: 'revoked' }; }
    if (r.status >= 500) throw { code: 'unavailable' };
    if (!r.ok) throw { code: 'invalid_argument' };
  }
  const coll = c => { const q = { orderBy: () => q, limit: () => q, onSnapshot: f => { subs.push({ c, f }); if (loaded) f(snap(c)); } }; return q; };
  const kit = {
    db: { doc: p => ({ set: d => save(p, d), delete: () => save(p, null) }), collection: coll },
    user: { id: () => known, profiles: async ids => Object.fromEntries(ids.map(i => [i, { name: i }])) }
  };
  window.claude = { use: async n => kit[n] || null };
  connect();
  let hid = 0; document.addEventListener('visibilitychange', () => { if (document.hidden) hid = Date.now(); else if (Date.now() - hid > 15000 || live.readyState === 2) connect(); });
}
