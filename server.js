'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const POSES = 4;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 5000;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const MAX_STROKES = 2000;
const MAX_POINTS = 2000;
const HEX = /^#[0-9a-fA-F]{6}$/;

const sessions = new Map();   // id -> session
const sockets = new Map();    // id -> Set of { ws, role }
let versionCounter = 0;

const rand = (bytes) => crypto.randomBytes(bytes).toString('base64url');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function roleFor(s, token) {
  if (!token) return null;
  if (safeEqual(token, s.hostToken)) return 'host';
  if (safeEqual(token, s.inviteToken)) return 'guest';
  return null;
}

function publicState(s) {
  return {
    frameColor: s.frameColor,
    finished: s.finished,
    guestJoined: s.guestJoined,
    photos: { host: [...s.versions.host], guest: [...s.versions.guest] },
  };
}

function touch(s) {
  s.lastActive = Date.now();
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(s, msg) {
  for (const entry of sockets.get(s.id) || []) send(entry.ws, msg);
}

function validStroke(st) {
  return (
    st &&
    typeof st.color === 'string' && HEX.test(st.color) &&
    typeof st.width === 'number' && st.width >= 1 && st.width <= 60 &&
    Array.isArray(st.points) &&
    st.points.length >= 1 && st.points.length <= MAX_POINTS &&
    st.points.every(
      (p) =>
        Array.isArray(p) &&
        p.length === 2 &&
        p.every((n) => typeof n === 'number' && n >= 0 && n <= 1)
    )
  );
}

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// Create a session. The creator becomes the host.
app.post('/api/sessions', (req, res) => {
  if (sessions.size >= MAX_SESSIONS) {
    return res.status(503).json({ error: 'Too many sessions right now.' });
  }
  const s = {
    id: rand(24),
    hostToken: rand(32),
    inviteToken: rand(32),
    guestJoined: false,
    frameColor: '#f5f1e8',
    finished: false,
    photos: { host: Array(POSES).fill(null), guest: Array(POSES).fill(null) },
    versions: { host: Array(POSES).fill(0), guest: Array(POSES).fill(0) },
    strokes: [],
    lastActive: Date.now(),
  };
  sessions.set(s.id, s);
  res.json({ id: s.id, hostToken: s.hostToken, inviteToken: s.inviteToken });
});

// Upload one photo for your own side only. The role comes from the token, never from the URL.
app.post(
  '/api/sessions/:id/photos/:index',
  express.raw({ type: 'image/jpeg', limit: MAX_PHOTO_BYTES }),
  (req, res) => {
    const s = sessions.get(req.params.id);
    if (!s) return res.sendStatus(404);

    const role = roleFor(s, req.get('x-token'));
    if (!role) return res.sendStatus(403);

    const i = Number(req.params.index);
    if (!Number.isInteger(i) || i < 0 || i >= POSES) return res.sendStatus(400);
    if (s.finished) return res.status(409).json({ error: 'finished' });
    if (req.get('x-photo-approved') !== 'true') return res.sendStatus(412);

    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
      return res.sendStatus(400);
    }

    s.photos[role][i] = buf;
    s.versions[role][i] = ++versionCounter;
    touch(s);
    broadcast(s, { type: 'state', state: publicState(s) });
    res.json({ ok: true, version: s.versions[role][i] });
  }
);

// Read a photo. Both sides can read both sides.
app.get('/api/sessions/:id/photos/:role/:index', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.sendStatus(404);
  if (!roleFor(s, req.get('x-token'))) return res.sendStatus(403);

  const role = req.params.role;
  const i = Number(req.params.index);
  if (!['host', 'guest'].includes(role) || !Number.isInteger(i) || i < 0 || i >= POSES) {
    return res.sendStatus(400);
  }
  const buf = s.photos[role][i];
  if (!buf) return res.sendStatus(404);

  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' });
  res.send(buf);
});

app.get('/s/:id', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 });

wss.on('connection', (ws) => {
  let link = null; // { s, role, entry }

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hello') {
      if (link) return;
      const s = sessions.get(String(msg.sessionId));
      const role = s ? roleFor(s, msg.token) : null;
      if (!role) {
        send(ws, { type: 'error', code: 'FORBIDDEN', message: 'This session link is invalid or has expired.' });
        ws.close();
        return;
      }
      const entry = { ws, role };
      if (!sockets.has(s.id)) sockets.set(s.id, new Set());
      sockets.get(s.id).add(entry);
      link = { s, role, entry };
      touch(s);

      if (role === 'guest') s.guestJoined = true;

      send(ws, {
        type: 'init',
        role,
        inviteToken: role === 'host' ? s.inviteToken : undefined,
        state: publicState(s),
        strokes: s.strokes,
      });
      broadcast(s, { type: 'state', state: publicState(s) });
      return;
    }

    if (!link) {
      send(ws, { type: 'error', code: 'NOT_JOINED', message: 'Not connected to a session.' });
      return;
    }
    const { s, role } = link;
    touch(s);

    switch (msg.type) {
      case 'stroke': {
        if (!validStroke(msg.stroke)) return send(ws, { type: 'error', message: 'Invalid drawing.' });
        if (s.strokes.length >= MAX_STROKES) {
          return send(ws, { type: 'error', message: 'The drawing limit was reached.' });
        }
        const stroke = {
          id: rand(9),
          author: role,
          color: msg.stroke.color,
          width: msg.stroke.width,
          points: msg.stroke.points,
        };
        s.strokes.push(stroke);
        return broadcast(s, { type: 'stroke', stroke });
      }

      case 'undo': {
        // Removes the last stroke drawn by this same role.
        for (let i = s.strokes.length - 1; i >= 0; i--) {
          if (s.strokes[i].author === role) {
            const [removed] = s.strokes.splice(i, 1);
            return broadcast(s, { type: 'undo', id: removed.id });
          }
        }
        return;
      }

      case 'frame': {
        if (typeof msg.color !== 'string' || !HEX.test(msg.color)) return;
        s.frameColor = msg.color;
        return broadcast(s, { type: 'frame', color: msg.color });
      }

      case 'remake': {
        if (s.finished) return send(ws, { type: 'error', message: 'The strip is already finished.' });
        s.photos[role].fill(null);
        s.versions[role].fill(0);
        return broadcast(s, { type: 'state', state: publicState(s) });
      }

      case 'finish': {
        if (role !== 'guest') {
          return send(ws, { type: 'error', message: 'Only your friend can finish the strip.' });
        }
        if (s.finished) return;
        if (!s.versions.host.every(Boolean) || !s.versions.guest.every(Boolean)) {
          return send(ws, { type: 'error', message: `Both sides need ${POSES} photos before you finish.` });
        }
        s.finished = true;
        return broadcast(s, { type: 'state', state: publicState(s) });
      }

      default:
        return;
    }
  });

  ws.on('close', () => {
    if (link) sockets.get(link.s.id)?.delete(link.entry);
  });
});

// Remove sessions inactive for more than 24 hours.
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.lastActive > SESSION_TTL_MS) {
      for (const entry of sockets.get(id) || []) entry.ws.close();
      sockets.delete(id);
      sessions.delete(id);
    }
  }
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(`Photobooth running on http://localhost:${PORT}`);
});
