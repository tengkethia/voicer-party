// Voicer Party game server: serves the game page and passes messages between players in a room.
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const fs = require('fs');
const app = express();
// The game page can be in the "public" folder or right next to this file.
const GAME_FILE = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f));
app.get(['/', '/index.html'], (req, res) => {
  if (GAME_FILE) res.sendFile(GAME_FILE);
  else res.status(404).send('Game file missing: upload index.html next to server.js');
});
app.get('/health', (req, res) => res.send('ok'));

/* ================= Public clips (stored in Supabase Storage) =================
   Needs these Render environment variables:
     SUPABASE_URL         https://xxxx.supabase.co
     SUPABASE_SECRET_KEY  the secret key (sb_secret_...) or the legacy service_role key
     ADMIN_PASSWORD       your password for deleting clips
   The secret key stays on this server. Players never see it. */
const crypto = require('crypto');
const { Readable } = require('stream');
const SB_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SB_KEY = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_KEY || '').trim();
const ADMIN_PW = String(process.env.ADMIN_PASSWORD || '');
const BUCKET = 'voicer-clips';
const MAX_BYTES = 50 * 1024 * 1024;      // Supabase free plan: 50 MB per file
const MAX_TOTAL = 950 * 1024 * 1024;     // Supabase free plan: 1 GB in total
const MAX_CLIPS = 600;
const HIDE_AT = 3;                       // reports from different people before a clip is hidden
const PUB = { on: !!(SB_URL && SB_KEY), ready: false, err: '', clips: new Map(), pending: new Map() };

app.set('trust proxy', 1);
const ipOf = req => String(req.ip || req.socket.remoteAddress || '?');
const hits = new Map();   // simple per-person limits: key -> [timestamps]
function limited(key, max, ms) {
  const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < ms);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(now); hits.set(key, a);
  if (hits.size > 20000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 3600e3) hits.delete(k);
  return false;
}
function sbHeaders(extra) {
  const h = { apikey: SB_KEY, ...(extra || {}) };
  if (SB_KEY.startsWith('eyJ')) h.Authorization = 'Bearer ' + SB_KEY;   // legacy service_role key is a JWT
  return h;
}
const sb = (method, p, opt = {}) => fetch(SB_URL + '/storage/v1/' + p, { method, headers: sbHeaders(opt.headers), body: opt.body });
const okId = id => typeof id === 'string' && /^[a-z0-9]{10,32}$/.test(id);
const totalBytes = () => { let n = 0; for (const c of PUB.clips.values()) n += c.size || 0; for (const p of PUB.pending.values()) n += p.meta.size || 0; return n; };

function isAdmin(req) {
  const pw = String(req.get('x-admin') || '');
  if (!ADMIN_PW || !pw) return false;
  const key = 'admin-fail:' + ipOf(req), now = Date.now();
  const fails = (hits.get(key) || []).filter(t => now - t < 15 * 60e3);
  if (fails.length >= 10) return false;            // too many wrong passwords: wait 15 minutes
  const x = crypto.createHash('sha256').update(pw).digest(), y = crypto.createHash('sha256').update(ADMIN_PW).digest();
  const ok = crypto.timingSafeEqual(x, y);
  if (ok) hits.delete(key); else { fails.push(now); hits.set(key, fails); }
  return ok;
}
const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const num = (v, lo, hi) => { const x = Number(v); return Number.isFinite(x) && x >= lo && x <= hi ? x : null; };
function cleanMeta(m) {
  if (!m || typeof m !== 'object') return null;
  const title = str(m.title, 60); if (!title) return null;
  const cues = (Array.isArray(m.cues) ? m.cues : []).slice(0, 400).map(q => {
    const s = num(q && q.s, 0, 36000), e = num(q && q.e, 0, 36000);
    if (s == null || e == null || e <= s) return null;
    const o = { s: +s.toFixed(3), e: +e.toFixed(3), t: str(q.t, 300) }; const w = str(q.who, 24); if (w) o.who = w; return o;
  }).filter(Boolean);
  const type = /^(video|audio)\/[a-z0-9.+-]{1,40}$/i.test(String(m.type || '')) ? String(m.type).toLowerCase() : 'video/webm';
  const thumb = typeof m.thumb === 'string' && m.thumb.length < 120000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(m.thumb) ? m.thumb : '';
  const dur = num(m.dur, 0, 36000) || 0, start = num(m.start, 0, 36000) || 0, endv = num(m.end, 0, 36000);
  const size = num(m.size, 1, MAX_BYTES);
  if (size == null) return null;
  return { title, by: str(m.by, 24) || 'Someone', type, thumb, dur, start, end: endv != null && endv > start ? endv : null, cues, size };
}
// what everyone can see (no thumbnail data in the list, to keep it small)
const pubView = (c, admin) => ({ id: c.id, title: c.title, by: c.by, type: c.type, dur: c.dur, start: c.start, end: c.end, cues: c.cues, size: c.size, created: c.created,
  ...(admin ? { reports: c.reports || 0, hidden: !!c.hidden } : {}) });
// first bytes of the file must look like real audio or video
function looksLikeMedia(b) {
  if (!b || b.length < 12) return false;
  const h = b.subarray(0, 12), at = (i, s) => h.toString('latin1', i, i + s.length) === s;
  return (h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) || at(4, 'ftyp') || at(0, 'OggS') || at(0, 'ID3') ||
    (at(0, 'RIFF') && at(8, 'WAVE')) || (h[0] === 0xff && (h[1] & 0xe0) === 0xe0) || at(0, 'fLaC');
}
async function saveMeta(c) {
  const r = await sb('POST', `object/${BUCKET}/m/${c.id}.json`, { headers: { 'content-type': 'application/json', 'x-upsert': 'true' }, body: JSON.stringify(c) });
  if (!r.ok) throw new Error('meta save ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
async function pubInit() {
  if (!PUB.on) { PUB.err = 'not set up'; return; }
  try {
    let r = await sb('GET', 'bucket/' + BUCKET);
    if (!r.ok) {
      r = await sb('POST', 'bucket', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false, file_size_limit: MAX_BYTES }) });
      if (!r.ok) { const t = await r.text(); if (!/exist/i.test(t)) throw new Error('bucket ' + r.status + ' ' + t.slice(0, 200)); }
    }
    const names = [];
    for (let off = 0; off < 10000; off += 1000) {
      const l = await sb('POST', 'object/list/' + BUCKET, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefix: 'm', limit: 1000, offset: off, sortBy: { column: 'name', order: 'asc' } }) });
      if (!l.ok) throw new Error('list ' + l.status + ' ' + (await l.text()).slice(0, 200));
      const a = await l.json(); for (const o of a) if (o && /\.json$/.test(o.name)) names.push(o.name);
      if (a.length < 1000) break;
    }
    for (let i = 0; i < names.length; i += 8) {
      await Promise.all(names.slice(i, i + 8).map(async n => {
        try { const g = await sb('GET', `object/${BUCKET}/m/${n}`); if (!g.ok) return; const c = await g.json(); if (c && okId(c.id)) PUB.clips.set(c.id, c); } catch (e) {}
      }));
    }
    PUB.ready = true; PUB.err = '';
    console.log('Public clips ready: ' + PUB.clips.size + ' clips');
  } catch (e) {
    PUB.err = 'storage error'; console.error('Public clips could not start:', e.message);
    setTimeout(pubInit, 60e3);   // try again in a minute
  }
}
pubInit();

// same rule as the game uses for the captions file, so the video and captions keep matching names
const fileBase = t => String(t || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 50) || 'clip';
const notReady = res => res.status(503).json({ ok: false, err: PUB.on ? 'starting' : 'off' });
app.get('/api/clips', (req, res) => {
  const admin = isAdmin(req);
  const list = [...PUB.clips.values()].filter(c => admin || !c.hidden).sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, MAX_CLIPS).map(c => pubView(c, admin));
  res.set('cache-control', 'no-store').json({ ok: true, on: PUB.on, ready: PUB.ready, admin, adminSet: !!ADMIN_PW, full: totalBytes() > MAX_TOTAL, clips: list });
});
app.post('/api/admin/check', (req, res) => {
  if (!ADMIN_PW) return res.json({ ok: false, err: 'noadmin' });
  if (limited('admin-try:' + ipOf(req), 12, 15 * 60e3)) return res.status(429).json({ ok: false, err: 'slow' });
  res.json({ ok: isAdmin(req) });
});
// step 1: send the clip details, get an upload ticket
app.post('/api/clips', express.json({ limit: '400kb' }), (req, res) => {
  if (!PUB.ready) return notReady(res);
  if (limited('pub:' + ipOf(req), 8, 3600e3)) return res.status(429).json({ ok: false, err: 'slow' });
  const meta = cleanMeta(req.body);
  if (!meta) return res.status(400).json({ ok: false, err: 'bad' });
  if (PUB.clips.size + PUB.pending.size >= MAX_CLIPS || totalBytes() + meta.size > MAX_TOTAL) return res.status(507).json({ ok: false, err: 'full' });
  const now = Date.now(); for (const [k, p] of PUB.pending) if (now - p.t > 15 * 60e3) PUB.pending.delete(k);
  const id = crypto.randomBytes(8).toString('hex'), token = crypto.randomBytes(16).toString('hex');
  PUB.pending.set(id, { meta, token, t: now });
  res.json({ ok: true, id, token });
});
// step 2: send the video itself
app.put('/api/clips/:id/video', express.raw({ type: () => true, limit: MAX_BYTES + 1024 }), async (req, res) => {
  const id = req.params.id, p = PUB.pending.get(id);
  if (!okId(id) || !p || String(req.query.token || '') !== p.token) return res.status(403).json({ ok: false, err: 'ticket' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length || buf.length > MAX_BYTES || !looksLikeMedia(buf)) { PUB.pending.delete(id); return res.status(400).json({ ok: false, err: 'file' }); }
  PUB.pending.delete(id);
  const c = { id, ...p.meta, size: buf.length, created: Date.now(), reports: 0, hidden: false };
  try {
    const up = await sb('POST', `object/${BUCKET}/v/${id}`, { headers: { 'content-type': c.type, 'x-upsert': 'true' }, body: buf });
    if (!up.ok) throw new Error('video ' + up.status + ' ' + (await up.text()).slice(0, 200));
    await saveMeta(c);
    PUB.clips.set(id, c);
    res.json({ ok: true, id });
  } catch (e) { console.error('publish failed:', e.message); res.status(502).json({ ok: false, err: 'storage' }); }
});
// the video, streamed through this server (so the secret key never leaves it)
app.get('/api/clips/:id/video', async (req, res) => {
  const c = PUB.clips.get(req.params.id);
  if (!c || (c.hidden && !isAdmin(req))) return res.status(404).end();
  try {
    const h = {}; if (req.get('range')) h.range = req.get('range');
    const r = await sb('GET', `object/${BUCKET}/v/${c.id}`, { headers: h });
    if (!r.ok && r.status !== 206) return res.status(r.status === 416 ? 416 : 502).end();
    res.status(r.status);
    for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) { const v = r.headers.get(k); if (v) res.set(k, v); }
    if (!r.headers.get('accept-ranges')) res.set('accept-ranges', 'bytes');
    if (req.query.dl) {
      const ext = (c.type.split('/')[1] || 'webm').replace('quicktime', 'mov').replace('mpeg', 'mp3').replace(/[^a-z0-9]/g, '').slice(0, 5) || 'webm';
      const base = fileBase(c.title), ascii = base.replace(/[^A-Za-z0-9 _-]+/g, '').trim() || 'clip';
      res.set('content-disposition', `attachment; filename="${ascii}.${ext}"; filename*=UTF-8''${encodeURIComponent(base + '.' + ext)}`);
    }
    res.set('cache-control', 'private, max-age=3600');
    if (!r.body) return res.end();
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
  } catch (e) { res.status(502).end(); }
});
app.get('/api/clips/:id/thumb', (req, res) => {
  const c = PUB.clips.get(req.params.id);
  if (!c || (c.hidden && !isAdmin(req)) || !c.thumb) return res.status(404).end();
  const m = c.thumb.match(/^data:(image\/[a-z]+);base64,(.*)$/);
  if (!m) return res.status(404).end();
  res.set('content-type', m[1]).set('cache-control', 'public, max-age=86400').send(Buffer.from(m[2], 'base64'));
});
app.post('/api/clips/:id/report', express.json({ limit: '4kb' }), async (req, res) => {
  const c = PUB.clips.get(req.params.id);
  if (!c) return res.status(404).json({ ok: false });
  if (limited('rep:' + ipOf(req), 20, 3600e3)) return res.status(429).json({ ok: false, err: 'slow' });
  const who = crypto.createHash('sha256').update(ipOf(req) + '|' + c.id).digest('hex').slice(0, 16);
  c.reporters = Array.isArray(c.reporters) ? c.reporters : [];
  if (!c.reporters.includes(who)) {
    c.reporters.push(who); c.reporters = c.reporters.slice(-50);
    c.reports = (c.reports || 0) + 1; if (c.reports >= HIDE_AT) c.hidden = true;
    try { await saveMeta(c); } catch (e) { console.error(e.message); }
  }
  res.json({ ok: true, hidden: !!c.hidden });
});
app.post('/api/clips/:id/unhide', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ ok: false });
  const c = PUB.clips.get(req.params.id); if (!c) return res.status(404).json({ ok: false });
  c.hidden = false; c.reports = 0; c.reporters = [];
  saveMeta(c).then(() => res.json({ ok: true }), () => res.status(502).json({ ok: false }));
});
app.delete('/api/clips/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ ok: false });
  const c = PUB.clips.get(req.params.id); if (!c) return res.status(404).json({ ok: false });
  try {
    const r = await sb('DELETE', 'object/' + BUCKET, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: [`v/${c.id}`, `m/${c.id}.json`] }) });
    if (!r.ok) throw new Error('delete ' + r.status);
    PUB.clips.delete(c.id); res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(502).json({ ok: false }); }
});

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 25e6,      // clip pieces and recordings
  pingInterval: 10000,
  pingTimeout: 20000,
});

const GRACE_MS = 30000;          // how long a player can drop out (switching apps) and come back
const QUEUE_MAX = 400;           // messages kept for a player while they are reconnecting
const rooms = new Map();         // code -> { host: clientId, members: Set<clientId> }
const clients = new Map();       // clientId -> { socket, room, role, leaveTimer, queue }
const CODE_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
  for (let n = 0; n < 1000; n++) {
    let c = '';
    for (let i = 0; i < 5; i++) c += CODE_CH[Math.floor(Math.random() * CODE_CH.length)];
    if (!rooms.has(c)) return c;
  }
  throw new Error('no free code');
}

function sendTo(cid, ev, payload) {
  const c = clients.get(cid);
  if (!c) return;
  if (c.socket && c.socket.connected) c.socket.emit(ev, payload);
  else if (c.queue.length < QUEUE_MAX) c.queue.push([ev, payload]);
}

function leaveRoom(cid) {
  const c = clients.get(cid);
  if (!c || !c.room) return;
  const code = c.room, role = c.role, r = rooms.get(code);
  c.room = null; c.role = null;
  if (!r) return;
  if (role === 'host') {
    for (const m of r.members) {
      const mc = clients.get(m);
      if (mc) { mc.room = null; mc.role = null; }
      sendTo(m, 'room-closed', {});
    }
    rooms.delete(code);
  } else {
    r.members.delete(cid);
    sendTo(r.host, 'peer-leave', { id: cid });
  }
}

io.on('connection', (sock) => {
  const raw = sock.handshake.auth && sock.handshake.auth.cid;
  const cid = typeof raw === 'string' && /^[A-Za-z0-9_-]{6,60}$/.test(raw) ? raw : 'x' + sock.id;
  let c = clients.get(cid);
  if (c) {
    clearTimeout(c.leaveTimer);
    if (c.socket && c.socket !== sock) c.socket.disconnect(true);
    c.socket = sock;
    const q = c.queue; c.queue = [];
    for (const [ev, payload] of q) sock.emit(ev, payload);
  } else {
    c = { socket: sock, room: null, role: null, leaveTimer: null, queue: [] };
    clients.set(cid, c);
  }

  sock.on('host', (_a, ack) => {
    leaveRoom(cid);
    let code;
    try { code = newCode(); } catch (e) { return ack && ack({ ok: false }); }
    rooms.set(code, { host: cid, members: new Set() });
    c.room = code; c.role = 'host';
    ack && ack({ ok: true, code });
  });

  sock.on('join', (a, ack) => {
    const code = String((a && a.code) || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    const r = rooms.get(code);
    if (!r) return ack && ack({ ok: false, err: 'noroom' });
    if (r.host === cid) return ack && ack({ ok: false, err: 'self' });
    leaveRoom(cid);
    r.members.add(cid);
    c.room = code; c.role = 'guest';
    ack && ack({ ok: true });
    sendTo(r.host, 'peer-join', { id: cid });
  });

  sock.on('msg', (m, ack) => {
    const r = c.room && rooms.get(c.room);
    if (!r || !m) { if (typeof ack === 'function') ack(false); return; }
    if (c.role === 'guest') sendTo(r.host, 'msg', { from: cid, data: m.data });
    else if (c.role === 'host' && r.members.has(m.to)) sendTo(m.to, 'msg', { from: 'host', data: m.data });
    if (typeof ack === 'function') ack(true);
  });

  sock.on('check', (_a, ack) => { if (typeof ack === 'function') ack({ room: c.room, role: c.role }); });
  sock.on('leave', () => leaveRoom(cid));

  sock.on('disconnect', () => {
    if (c.socket !== sock) return;
    c.socket = null;
    c.leaveTimer = setTimeout(() => { leaveRoom(cid); clients.delete(cid); }, GRACE_MS);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Voicer Party server running on port ' + PORT));
