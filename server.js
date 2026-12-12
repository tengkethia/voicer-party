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
