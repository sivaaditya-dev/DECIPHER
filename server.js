require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');

// Polyfill for DOMMatrix missing in Node environments (Vercel)
if (typeof global.DOMMatrix === 'undefined') {
  global.DOMMatrix = class DOMMatrix {
    constructor() {
      this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0;
    }
  };
}
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const { YoutubeTranscript } = require('youtube-transcript');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');
const admin = require('firebase-admin');
const { withRetry, parseStructuredFallback } = require('./api/gemini-resilience');



const app = express();
const PORT = process.env.PORT || 3000;

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Multer instances ??? memory storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = require('path').extname(file.originalname).toLowerCase();
    if (['.pdf','.epub','.docx'].includes(ext) ||
        file.mimetype === 'application/pdf' ||
        file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
      cb(null, true);
    else cb(new Error('Only PDF, DOCX and EPUB files are supported.'));
  }
});
const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are supported for OCR.'));
  }
});

app.use(cors());
app.use(helmet({ contentSecurityPolicy: false })); // Basic HTTP security headers, CSP disabled for Vercel/inline scripts
app.use(express.json({ limit: '10mb' }));

// ============================================================
// RATE LIMITER & TELEMETRY HEADERS
// ============================================================
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX = 30; // max requests per window per IP

function setRateLimitHeaders(res, remaining, resetSeconds) {
  res.setHeader('RateLimit-Limit', RATE_LIMIT_MAX);
  res.setHeader('RateLimit-Remaining', Math.max(0, remaining));
  res.setHeader('RateLimit-Reset', Math.max(0, resetSeconds));
  res.setHeader('X-RateLimit-Limit', RATE_LIMIT_MAX);
  res.setHeader('X-RateLimit-Remaining', Math.max(0, remaining));
  res.setHeader('X-RateLimit-Reset', Math.max(0, resetSeconds));
}

function rateLimiter(req, res, next) {
  const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  
  if (!rateLimitMap.has(ip)) {
    rateLimitMap.set(ip, { count: 1, start: now });
    setRateLimitHeaders(res, RATE_LIMIT_MAX - 1, Math.ceil(RATE_LIMIT_WINDOW / 1000));
    return next();
  }
  
  const entry = rateLimitMap.get(ip);
  if (now - entry.start > RATE_LIMIT_WINDOW) {
    // Reset window
    entry.count = 1;
    entry.start = now;
    setRateLimitHeaders(res, RATE_LIMIT_MAX - 1, Math.ceil(RATE_LIMIT_WINDOW / 1000));
    return next();
  }
  
  entry.count++;
  const resetSec = Math.ceil((RATE_LIMIT_WINDOW - (now - entry.start)) / 1000);
  const remaining = Math.max(0, RATE_LIMIT_MAX - entry.count);
  setRateLimitHeaders(res, remaining, resetSec);

  if (entry.count > RATE_LIMIT_MAX) {
    res.setHeader('Retry-After', resetSec);
    return res.status(429).json({
      error: 'Too Many Requests',
      message: 'You are sending too many requests. Please wait a moment and try again.',
      retryAfter: resetSec
    });
  }
  
  next();
}

// Clean up stale entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now - entry.start > RATE_LIMIT_WINDOW * 2) rateLimitMap.delete(ip);
  }
}, 5 * 60 * 1000);

// Apply rate limiter to all API routes (arena SSE & action endpoints use per-uid anti-cheat limiter)
app.use('/api/', (req, res, next) => {
  if (req.path && req.path.startsWith('/arena/')) return next();
  return rateLimiter(req, res, next);
});

// ============================================================
// LEXICON COLISEUM — PvP ARENA (SSE + REST)
// ============================================================
//
// Architecture: Server-Sent Events (server→client) + fetch POST (client→server)
// No external WebSocket package required — pure Node.js EventEmitter pattern.
//
// Routes:
//   POST   /api/arena/room                    — Create a Private Duel room
//   POST   /api/arena/room/:code/join         — Join a Private Duel room
//   GET    /api/arena/room/:code/stream       — SSE stream for a room (max 2 conns)
//   POST   /api/arena/room/:code/action       — Submit a word action (with SRS bonus)
//   POST   /api/arena/room/:code/timer/start  — Start/reset 45s PvP turn timer
//   GET    /api/arena/room/:code/timer/status — Inspect remaining turn clock ms
//   POST   /api/arena/queue                   — Join Quick Match queue
//   GET    /api/arena/queue/stream            — SSE waiting stream for Quick Match
//   POST   /api/arena/queue/leave             — Leave Quick Match queue
//   GET    /api/arena/leaderboard/pvp         — Fetch PvP Elo rankings
//   GET    /api/arena/profile/:uid            — Fetch PvP player profile & match history
//   POST   /api/arena/match/end               — Persist final Elo after match

// ── In-Memory PvP State (server lifecycle) ──────────────────────────────────

/** Map<roomCode, Object> */
const arenaRooms        = new Map();

/** Map<uid, { uid: string, displayName: string, elo: number, enqueuedAt: number }> */
const arenaQueue        = new Map();

/** Map<uid, express.Response> — open SSE streams for queued Quick Match players */
const arenaQueueStreams = new Map();

/** Map<string, number> — ms timestamp of last word submission per `${code}:${uid}` */
const pvpRateMap        = new Map();

/** Map<string, number> — SRS due-card bonus claim count per `${code}:${uid}` */
const pvpSrsClaims      = new Map();

const ELO_RANGE               = 200;          // Max Elo gap for Quick Match auto-pairing
const HB_INTERVAL             = 25000;        // Heartbeat interval ms
const ROOM_TTL                = 5 * 60 * 1000;  // 5 minutes waiting room expiry
const ROOM_STALE_MS           = 30 * 60 * 1000; // 30 minutes stale room GC cutoff
const MAX_SSE_PER_ROOM        = 2;            // Host + Guest only
const TURN_DURATION_MS        = 45_000;       // 45-second per-turn clock
const TURN_TIMEOUT_PENALTY_HP = 5;            // 5 HP fumble penalty on turn expiry
const SRS_BONUS_MULTIPLIER    = 1.35;         // Matches vs-AI Arsenal bonus multiplier
const MAX_SRS_CLAIMS_PER_MATCH = 20;          // Anti-cheat cap per player per match

/** Maps numeric Elo rating to tier name (mirrors modules/arena/elo.js). */
function _getArenaTier(elo) {
  const r = Math.max(0, Number(elo) || 0);
  if (r >= 2000) return 'Grandmaster';
  if (r >= 1800) return 'Diamond';
  if (r >= 1600) return 'Platinum';
  if (r >= 1400) return 'Gold';
  if (r >= 1200) return 'Silver';
  return 'Bronze';
}

/** Creates a normalized in-memory room state object. */
function _createArenaRoomObj({
  code,
  hostUid,
  hostName,
  hostElo = 1200,
  guestUid = null,
  guestName = null,
  guestElo = 1200,
  status = 'waiting',
}) {
  const now = Date.now();
  return {
    code,
    hostUid,
    hostName,
    hostElo,
    guestUid,
    guestName,
    guestElo,
    status,
    players: new Map(), // uid → SSE res object
    chain: [],
    gameState: { hostHp: 100, guestHp: 100, tension: 0.5, hostPullKg: 0, guestPullKg: 0, turnCount: 0 },
    createdAt: now,
    lastActivityAt: now,
    hbInterval: null,
    turnTimer: null,
    turnStartedAt: null,
    turnActive: false,
    activeTurnUid: hostUid,
  };
}

/** Clears per-room rate limit and SRS claim entries from memory. */
function _clearArenaRateState(roomCode) {
  const prefix = `${String(roomCode || '').toUpperCase().trim()}:`;
  for (const key of pvpRateMap.keys()) {
    if (key.startsWith(prefix)) pvpRateMap.delete(key);
  }
  for (const key of pvpSrsClaims.keys()) {
    if (key.startsWith(prefix)) pvpSrsClaims.delete(key);
  }
}

/** Clears all heartbeat and turn timer intervals on a room. */
function _clearRoomTimers(room) {
  if (!room) return;
  if (room.hbInterval) { clearInterval(room.hbInterval); room.hbInterval = null; }
  if (room.turnTimer)  { clearInterval(room.turnTimer);  room.turnTimer  = null; }
  room.turnActive = false;
}

/** Finalizes a finished room, broadcasts match_end, clears timers & rate maps. */
function _finishArenaRoom(code, winnerUid) {
  const room = arenaRooms.get(code);
  if (!room || room.status === 'finished') return;
  room.status = 'finished';
  _broadcastToRoom(code, 'match_end', {
    winner: winnerUid,
    hostUid:  room.hostUid,
    guestUid: room.guestUid,
    hostHp:   room.gameState.hostHp,
    guestHp:  room.gameState.guestHp,
    tension:  room.gameState.tension,
    hostPullKg:  room.gameState.hostPullKg,
    guestPullKg: room.gameState.guestPullKg,
    chain:    room.chain,
  });
  _clearRoomTimers(room);
  _clearArenaRateState(code);
  const cleanupTimer = setTimeout(() => arenaRooms.delete(code), 60_000);
  if (cleanupTimer.unref) cleanupTimer.unref();
}

/** Starts or resets the 45-second per-turn clock on a room and broadcasts SSE ticks. */
function _startRoomTurnTimer(room, activeUid) {
  if (!room || room.status === 'finished') return;
  if (room.turnTimer) {
    clearInterval(room.turnTimer);
    room.turnTimer = null;
  }
  room.turnStartedAt = Date.now();
  room.turnActive    = true;
  room.activeTurnUid = activeUid || room.hostUid;

  _broadcastToRoom(room.code, 'timer', {
    remaining:   TURN_DURATION_MS,
    secondsLeft: Math.round(TURN_DURATION_MS / 1000),
    pct:         100,
    active:      true,
    activeUid:   room.activeTurnUid,
  });

  room.turnTimer = setInterval(() => {
    if (room.status === 'finished') {
      clearInterval(room.turnTimer);
      room.turnTimer = null;
      room.turnActive = false;
      return;
    }
    const elapsed   = Date.now() - room.turnStartedAt;
    const remaining = Math.max(0, TURN_DURATION_MS - elapsed);

    if (remaining <= 0) {
      clearInterval(room.turnTimer);
      room.turnTimer  = null;
      room.turnActive = false;

      // Apply 5 HP fumble penalty to whichever player let the clock expire
      const timedOutHost = room.activeTurnUid === room.hostUid;
      if (timedOutHost) {
        room.gameState.hostHp = Math.max(0, room.gameState.hostHp - TURN_TIMEOUT_PENALTY_HP);
      } else {
        room.gameState.guestHp = Math.max(0, room.gameState.guestHp - TURN_TIMEOUT_PENALTY_HP);
      }
      room.lastActivityAt = Date.now();

      _broadcastToRoom(room.code, 'timer', {
        remaining:    0,
        secondsLeft:  0,
        pct:          0,
        active:       false,
        expired:      true,
        penalizedUid: room.activeTurnUid,
      });

      _broadcastToRoom(room.code, 'game_state', {
        timerPenalty: true,
        penalizedUid: room.activeTurnUid,
        hostHp:       room.gameState.hostHp,
        guestHp:      room.gameState.guestHp,
        tension:      room.gameState.tension,
        hostPullKg:   room.gameState.hostPullKg,
        guestPullKg:  room.gameState.guestPullKg,
        chain:        room.chain,
        turnCount:    room.gameState.turnCount,
      });

      if (room.gameState.hostHp <= 0 || room.gameState.guestHp <= 0) {
        const winner = room.gameState.guestHp <= 0 ? room.hostUid : room.guestUid;
        _finishArenaRoom(room.code, winner);
      }
      return;
    }

    _broadcastToRoom(room.code, 'timer', {
      remaining,
      secondsLeft: Math.ceil(remaining / 1000),
      pct:         Math.round((remaining / TURN_DURATION_MS) * 100),
      active:      true,
      activeUid:   room.activeTurnUid,
    });
  }, 1000);

  if (room.turnTimer.unref) room.turnTimer.unref();
}

// Periodic server-side stale room GC (every 5 minutes, unreffed)
const arenaGcInterval = setInterval(() => {
  const cutoff = Date.now() - ROOM_STALE_MS;
  for (const [code, room] of arenaRooms) {
    const lastActive = room.lastActivityAt || room.createdAt;
    if (room.status !== 'active' && lastActive < cutoff) {
      _clearRoomTimers(room);
      _clearArenaRateState(code);
      arenaRooms.delete(code);
    }
  }
}, 5 * 60 * 1000);
if (arenaGcInterval.unref) arenaGcInterval.unref();

/** Generates a 4-char room code from unambiguous characters. */
function _genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return arenaRooms.has(code) ? _genRoomCode() : code;
}

/** Broadcasts an SSE event to all connected clients in a room. */
function _broadcastToRoom(roomCode, eventName, data) {
  const room = arenaRooms.get(roomCode);
  if (!room) return;
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of room.players.values()) {
    try { res.write(payload); } catch (_) {}
  }
}

/** Sends an SSE event directly to a specific player in a room. */
function _sendToPlayer(res, eventName, data) {
  if (!res) return;
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (_) {}
}

/** Returns true if a word passes basic server-side chain/dupe validation. */
function _validateArenaWord(word, chain) {
  if (typeof word !== 'string') return { valid: false, reason: 'Invalid word type.' };
  const w = word.trim().toLowerCase();
  if (w.length < 3) return { valid: false, reason: 'Too short (min 3 chars).' };
  if (w.length > 45) return { valid: false, reason: 'Too long (max 45 chars).' };
  if (!/^[a-z]+$/.test(w)) return { valid: false, reason: 'Letters only.' };
  if (chain.includes(w)) return { valid: false, reason: 'Already played.' };
  if (chain.length > 0) {
    const last = chain[chain.length - 1];
    if (w[0] !== last[last.length - 1]) {
      return { valid: false, reason: `Must start with "${last[last.length - 1].toUpperCase()}".` };
    }
  }
  return { valid: true, word: w };
}

/** Notify both room participants once both SSE streams are open. */
function _notifyRoomReadyIfBothConnected(room) {
  if (!room || !room.hostUid || !room.guestUid) return;
  const hostRes  = room.players.get(room.hostUid);
  const guestRes = room.players.get(room.guestUid);
  if (!hostRes || !guestRes) return;

  if (room.status !== 'active') {
    room.status = 'active';
    _sendToPlayer(hostRes, 'opponent_joined', {
      roomId: room.code,
      role: 'host',
      opponentName: room.guestName || room.guestUid,
      opponentElo: room.guestElo,
      hostUid: room.hostUid,
      guestUid: room.guestUid,
    });
    _sendToPlayer(guestRes, 'opponent_joined', {
      roomId: room.code,
      role: 'guest',
      opponentName: room.hostName || room.hostUid,
      opponentElo: room.hostElo,
      hostUid: room.hostUid,
      guestUid: room.guestUid,
    });
  }
}

// ── POST /api/arena/room — Create Private Duel room ─────────────────────────
app.post('/api/arena/room', (req, res) => {
  const uid = req.body?.uid;
  const elo = Number(req.body?.elo) || 1200;
  const displayName = sanitizeInput(String(req.body?.displayName || uid || 'Host').slice(0, 40));
  if (!uid) return res.status(400).json({ error: 'uid is required' });

  const code = _genRoomCode();
  arenaRooms.set(code, _createArenaRoomObj({
    code,
    hostUid: uid,
    hostName: displayName,
    hostElo: elo,
    status: 'waiting',
  }));

  // Auto-expire room after ROOM_TTL if nobody joins
  const ttlTimer = setTimeout(() => {
    const r = arenaRooms.get(code);
    if (r && r.status === 'waiting') {
      _broadcastToRoom(code, 'error', { reason: 'Room expired.' });
      _clearRoomTimers(r);
      _clearArenaRateState(code);
      arenaRooms.delete(code);
    }
  }, ROOM_TTL);
  if (ttlTimer.unref) ttlTimer.unref();

  res.json({ roomCode: code, role: 'host' });
});

// ── POST /api/arena/room/:code/join — Join Private Duel room ────────────────
app.post('/api/arena/room/:code/join', (req, res) => {
  const code = (req.params.code || '').toUpperCase().trim();
  const uid  = req.body?.uid;
  const elo  = Number(req.body?.elo) || 1200;
  const displayName = sanitizeInput(String(req.body?.displayName || uid || 'Challenger').slice(0, 40));

  if (!uid) return res.status(400).json({ error: 'uid is required.' });

  const room = arenaRooms.get(code);
  if (!room)                return res.status(404).json({ error: 'Room not found.' });
  if (room.guestUid)        return res.status(409).json({ error: 'Room is full.' });
  if (room.hostUid === uid) return res.status(400).json({ error: 'Cannot join your own room.' });

  room.guestUid  = uid;
  room.guestName = displayName;
  room.guestElo  = elo;
  room.status    = 'ready';
  room.lastActivityAt = Date.now();

  res.json({
    success: true,
    roomCode: code,
    role: 'guest',
    opponentName: room.hostName || room.hostUid,
    opponentElo: room.hostElo,
  });

  _notifyRoomReadyIfBothConnected(room);
});

// ── GET /api/arena/room/:code/stream — SSE connection ───────────────────────
app.get('/api/arena/room/:code/stream', (req, res) => {
  const code = (req.params.code || '').toUpperCase().trim();
  const uid  = String(req.query.uid || '');

  const room = arenaRooms.get(code);
  if (!room) {
    res.status(404).set('Content-Type', 'text/event-stream').end('event: error\ndata: {"reason":"Room not found"}\n\n');
    return;
  }

  // Performance & abuse guard: max 2 SSE player streams per room
  if (!room.players.has(uid) && room.players.size >= MAX_SSE_PER_ROOM) {
    return res.status(429).json({ error: 'Too many connections in this room (max 2 players).' });
  }

  // SSE headers
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  // Register this connection
  room.players.set(uid, res);
  room.lastActivityAt = Date.now();

  const role = uid === room.hostUid ? 'host' : 'guest';
  _sendToPlayer(res, 'room_joined', {
    roomId: code,
    role,
    hostUid: room.hostUid,
    guestUid: room.guestUid,
  });

  // Start match if both host and guest streams are open
  if (room.status === 'active') {
    const isHost = uid === room.hostUid;
    _sendToPlayer(res, 'opponent_joined', {
      roomId: code,
      role,
      opponentName: isHost ? (room.guestName || room.guestUid) : (room.hostName || room.hostUid),
      opponentElo: isHost ? room.guestElo : room.hostElo,
      hostUid: room.hostUid,
      guestUid: room.guestUid,
    });
    _sendToPlayer(res, 'game_state', {
      ...room.gameState,
      chain: room.chain,
    });
  } else {
    _notifyRoomReadyIfBothConnected(room);
  }

  // Start heartbeat if not already running
  if (!room.hbInterval) {
    room.hbInterval = setInterval(() => {
      _broadcastToRoom(code, 'heartbeat', { ts: Date.now() });
    }, HB_INTERVAL);
    if (room.hbInterval.unref) room.hbInterval.unref();
  }

  // On client disconnect — clean up timers cleanly
  req.on('close', () => {
    room.players.delete(uid);
    if (room.players.size === 0) {
      _clearRoomTimers(room);
      if (room.status === 'finished') {
        _clearArenaRateState(code);
        arenaRooms.delete(code);
      }
    }
  });
});

// ── POST /api/arena/room/:code/timer/start — Start/reset 45s turn timer ─────
app.post('/api/arena/room/:code/timer/start', (req, res) => {
  const code = (req.params.code || '').toUpperCase().trim();
  const room = arenaRooms.get(code);
  if (!room) return res.status(404).json({ error: 'Room not found.' });
  if (room.status === 'finished') {
    return res.status(409).json({ error: 'Match has already ended.' });
  }
  const activeUid = req.body?.activeUid || room.activeTurnUid || room.hostUid;
  room.lastActivityAt = Date.now();
  _startRoomTurnTimer(room, activeUid);
  res.json({ success: true, durationMs: TURN_DURATION_MS, active: true });
});

// ── GET /api/arena/room/:code/timer/status — Remaining turn clock ms ────────
app.get('/api/arena/room/:code/timer/status', (req, res) => {
  const code = (req.params.code || '').toUpperCase().trim();
  const room = arenaRooms.get(code);
  if (!room) return res.status(404).json({ error: 'Room not found.' });

  let remaining = 0;
  if (room.turnActive && room.turnStartedAt) {
    remaining = Math.max(0, TURN_DURATION_MS - (Date.now() - room.turnStartedAt));
  }
  res.json({
    remaining,
    secondsLeft: Math.ceil(remaining / 1000),
    active: Boolean(room.turnActive && remaining > 0),
    durationMs: TURN_DURATION_MS,
  });
});

// ── POST /api/arena/room/:code/action — Submit a word ───────────────────────
app.post('/api/arena/room/:code/action', (req, res) => {
  const code = (req.params.code || '').toUpperCase().trim();
  const { word, uid, weight = 0, isSRSdue = false } = req.body || {};

  const room = arenaRooms.get(code);
  if (!room) return res.status(404).json({ error: 'Room not found.' });
  if (room.status === 'finished') {
    return res.status(409).json({ error: 'Match has already ended.' });
  }
  if (uid !== room.hostUid && uid !== room.guestUid) {
    return res.status(403).json({ error: 'Not a participant in this room.' });
  }

  // Rate limit: 1 action per 500ms per uid in this room
  const rateKey = `${code}:${uid}`;
  const now = Date.now();
  const lastMs = pvpRateMap.get(rateKey) || 0;
  if (now - lastMs < 500) {
    return res.status(429).json({ error: 'Slow down — one word at a time!' });
  }
  pvpRateMap.set(rateKey, now);

  const validation = _validateArenaWord(word, room.chain);
  if (!validation.valid) {
    return res.status(422).json({ error: validation.reason });
  }

  // SRS due-card abuse guard: max 20 bonus claims per player per match
  const srsActive = Boolean(isSRSdue);
  if (srsActive) {
    const claims = pvpSrsClaims.get(rateKey) || 0;
    if (claims >= MAX_SRS_CLAIMS_PER_MATCH) {
      return res.status(422).json({ error: `SRS bonus limit reached (max ${MAX_SRS_CLAIMS_PER_MATCH} per match).` });
    }
    pvpSrsClaims.set(rateKey, claims + 1);
  }

  room.chain.push(validation.word);
  room.gameState.turnCount++;
  room.lastActivityAt = now;

  // Calculate HP damage & Iron Chain tension pull (with 1.35x SRS due-card bonus)
  let damage = Math.min(30, Math.max(8, validation.word.length * 2));
  let boundedWeight = Math.min(600, Math.max(10, Number(weight) || (validation.word.length * 15)));
  if (srsActive) {
    damage = Math.min(40, Math.round(damage * SRS_BONUS_MULTIPLIER));
    boundedWeight = Math.min(800, Math.round(boundedWeight * SRS_BONUS_MULTIPLIER));
  }
  const tensionShift = Math.min(0.18, Math.max(0.04, damage / 100));

  const isHost = uid === room.hostUid;
  if (isHost) {
    room.gameState.guestHp = Math.max(0, room.gameState.guestHp - damage);
    room.gameState.hostPullKg += boundedWeight;
    room.gameState.tension = Math.max(0, Number((room.gameState.tension - tensionShift).toFixed(4)));
  } else {
    room.gameState.hostHp = Math.max(0, room.gameState.hostHp - damage);
    room.gameState.guestPullKg += boundedWeight;
    room.gameState.tension = Math.min(1, Number((room.gameState.tension + tensionShift).toFixed(4)));
  }

  const nextStartLetter = validation.word[validation.word.length - 1].toUpperCase();

  // Broadcast updated game state to both players
  _broadcastToRoom(code, 'game_state', {
    lastWord: validation.word,
    lastUid:  uid,
    lastWeight: boundedWeight,
    isSRSdue: srsActive,
    nextStartLetter,
    hostHp:   room.gameState.hostHp,
    guestHp:  room.gameState.guestHp,
    tension:  room.gameState.tension,
    hostPullKg:  room.gameState.hostPullKg,
    guestPullKg: room.gameState.guestPullKg,
    chain:    room.chain,
    turnCount: room.gameState.turnCount,
  });

  // Check for match end (HP KO or Iron Chain pull extreme)
  const hostWonByChain  = room.gameState.tension <= 0.05;
  const guestWonByChain = room.gameState.tension >= 0.95;
  if (room.gameState.hostHp <= 0 || room.gameState.guestHp <= 0 || hostWonByChain || guestWonByChain) {
    const winner = (room.gameState.guestHp <= 0 || hostWonByChain) ? room.hostUid : room.guestUid;
    _finishArenaRoom(code, winner);
  } else if (room.players.size > 0 || room.turnActive) {
    // Reset the 45s clock for the opponent's next turn
    const nextUid = isHost ? (room.guestUid || room.hostUid) : room.hostUid;
    _startRoomTurnTimer(room, nextUid);
  }

  res.json({ success: true, word: validation.word, nextStartLetter, isSRSdue: srsActive });
});

// ── GET /api/arena/queue/stream — SSE stream for queued Quick Match player ──
app.get('/api/arena/queue/stream', (req, res) => {
  const uid = String(req.query.uid || '');
  if (!uid) {
    res.status(400).set('Content-Type', 'text/event-stream').end('event: error\ndata: {"reason":"uid required"}\n\n');
    return;
  }

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  arenaQueueStreams.set(uid, res);
  _sendToPlayer(res, 'queued', { uid, position: arenaQueue.size });

  const hb = setInterval(() => _sendToPlayer(res, 'heartbeat', { ts: Date.now() }), HB_INTERVAL);
  if (hb.unref) hb.unref();

  req.on('close', () => {
    clearInterval(hb);
    arenaQueueStreams.delete(uid);
  });
});

// ── POST /api/arena/queue — Join Quick Match pool ────────────────────────────
app.post('/api/arena/queue', (req, res) => {
  const { uid, elo = 1200, displayName } = req.body || {};
  if (!uid) return res.status(400).json({ error: 'uid is required' });

  const cleanName = sanitizeInput(String(displayName || uid || 'Challenger').slice(0, 40));
  arenaQueue.set(uid, { uid, displayName: cleanName, elo: Number(elo) || 1200, enqueuedAt: Date.now() });

  // Try to find a compatible match
  const entries = [...arenaQueue.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i];
      const b = entries[j];
      if (Math.abs(a.elo - b.elo) <= ELO_RANGE || Date.now() - a.enqueuedAt > 30_000) {
        arenaQueue.delete(a.uid);
        arenaQueue.delete(b.uid);

        // Determine which one is waiting (a) vs caller (b or a)
        const hostPlayer  = a.uid === uid ? b : a;
        const guestPlayer = a.uid === uid ? a : b;

        const code = _genRoomCode();
        arenaRooms.set(code, _createArenaRoomObj({
          code,
          hostUid: hostPlayer.uid,
          hostName: hostPlayer.displayName,
          hostElo: hostPlayer.elo,
          guestUid: guestPlayer.uid,
          guestName: guestPlayer.displayName,
          guestElo: guestPlayer.elo,
          status: 'ready',
        }));

        // Push match_found over SSE to the waiting player if connected
        const waitingStream = arenaQueueStreams.get(hostPlayer.uid);
        if (waitingStream) {
          _sendToPlayer(waitingStream, 'match_found', {
            roomCode: code,
            role: 'host',
            opponentName: guestPlayer.displayName,
            opponentElo: guestPlayer.elo,
          });
        }

        return res.json({
          roomCode: code,
          role: 'guest',
          matchedWith: hostPlayer.uid,
          opponentName: hostPlayer.displayName,
          opponentElo: hostPlayer.elo,
        });
      }
    }
  }

  // No immediate match — player is queued
  res.json({ queued: true, position: arenaQueue.size });
});

// ── POST /api/arena/queue/leave — Leave Quick Match pool ────────────────────
app.post('/api/arena/queue/leave', (req, res) => {
  const { uid } = req.body || {};
  const removed = uid ? arenaQueue.delete(uid) : false;
  if (uid) arenaQueueStreams.delete(uid);
  res.json({ success: removed });
});

// ── GET /api/arena/leaderboard/pvp — PvP Elo rankings ───────────────────────
app.get('/api/arena/leaderboard/pvp', async (req, res) => {
  try {
    if (!db) {
      return res.json({ rankings: [], message: 'Firebase not connected — no PvP data yet.' });
    }
    const snap = await db.collection('pvp_ratings')
      .orderBy('elo', 'desc')
      .limit(50)
      .get();

    const rankings = snap.docs.map(doc => ({
      uid:         doc.id,
      displayName: doc.data().displayName || 'Anonymous',
      elo:         doc.data().elo         || 1200,
      wins:        doc.data().wins        || 0,
      losses:      doc.data().losses      || 0,
    }));

    res.json({ rankings });
  } catch (err) {
    console.error('[Arena] PvP leaderboard error:', err.message);
    res.status(500).json({ error: 'Could not fetch leaderboard.', rankings: [] });
  }
});

// ── GET /api/arena/profile/:uid — Player Elo profile & recent match history ─
app.get('/api/arena/profile/:uid', async (req, res) => {
  const uid = String(req.params.uid || '').trim();
  if (!uid) return res.status(400).json({ error: 'uid is required.' });

  const mockProfile = {
    uid,
    displayName: 'Duelist',
    elo: 1200,
    tier: _getArenaTier(1200),
    wins: 0,
    losses: 0,
    draws: 0,
    recentMatches: [],
    mock: true,
  };

  if (!db) return res.json(mockProfile);

  try {
    const doc = await db.collection('pvp_ratings').doc(uid).get();
    const d   = doc.exists ? doc.data() : {};
    const elo = Number(d.elo) || 1200;

    let recentMatches = [];
    try {
      const mSnap = await db.collection('pvp_matches')
        .where('participants', 'array-contains', uid)
        .orderBy('createdAt', 'desc')
        .limit(10)
        .get();
      recentMatches = mSnap.docs.map(m => {
        const md = m.data();
        const isWinner = md.winnerUid === uid;
        return {
          result:       isWinner ? 'win' : 'loss',
          opponentName: isWinner ? (md.loserDisplayName || 'Opponent') : (md.winnerDisplayName || 'Opponent'),
          eloDelta:     isWinner ? (md.winnerDelta || 0) : (md.loserDelta || 0),
          date:         md.date || null,
        };
      });
    } catch (_) {
      recentMatches = [];
    }

    res.json({
      uid,
      displayName: d.displayName || 'Duelist',
      elo,
      tier: _getArenaTier(elo),
      wins: Number(d.wins) || 0,
      losses: Number(d.losses) || 0,
      draws: Number(d.draws) || 0,
      recentMatches,
    });
  } catch (err) {
    console.error('[Arena] Profile fetch error:', err.message);
    res.json(mockProfile);
  }
});

// ── POST /api/arena/match/end — Persist Elo after match ─────────────────────
app.post('/api/arena/match/end', async (req, res) => {
  const { roomCode, winnerUid, loserUid, winnerEloNew, loserEloNew,
          winnerDelta, loserDelta, winnerDisplayName, loserDisplayName } = req.body || {};

  if (roomCode) _clearArenaRateState(roomCode);

  if (!winnerUid || !loserUid) {
    return res.status(400).json({ error: 'winnerUid and loserUid are required.' });
  }

  const safeWinnerElo = Math.max(0, Math.round(Number(winnerEloNew)));
  const safeLoserElo  = Math.max(0, Math.round(Number(loserEloNew)));
  if (!Number.isFinite(safeWinnerElo) || !Number.isFinite(safeLoserElo)) {
    return res.status(400).json({ error: 'Valid numeric Elo values are required.' });
  }

  const cleanWinnerName = sanitizeInput(String(winnerDisplayName || 'Anonymous').slice(0, 60));
  const cleanLoserName  = sanitizeInput(String(loserDisplayName || 'Anonymous').slice(0, 60));

  if (!db) {
    return res.json({
      success: true,
      persisted: false,
      message: 'Firebase not connected — Elo not persisted.',
      winnerEloNew: safeWinnerElo,
      loserEloNew: safeLoserElo,
    });
  }

  try {
    const batch = db.batch();

    const winnerRef = db.collection('pvp_ratings').doc(String(winnerUid));
    batch.set(winnerRef, {
      displayName: cleanWinnerName,
      elo: safeWinnerElo,
      wins: admin.firestore.FieldValue.increment(1),
      losses: admin.firestore.FieldValue.increment(0),
      lastMatchAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    const loserRef = db.collection('pvp_ratings').doc(String(loserUid));
    batch.set(loserRef, {
      displayName: cleanLoserName,
      elo: safeLoserElo,
      wins: admin.firestore.FieldValue.increment(0),
      losses: admin.firestore.FieldValue.increment(1),
      lastMatchAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    const matchRef = db.collection('pvp_matches').doc();
    batch.set(matchRef, {
      winnerUid: String(winnerUid),
      loserUid:  String(loserUid),
      winnerDisplayName: cleanWinnerName,
      loserDisplayName:  cleanLoserName,
      winnerDelta: Number(winnerDelta) || 0,
      loserDelta:  Number(loserDelta)  || 0,
      participants: [String(winnerUid), String(loserUid)],
      date: new Date().toISOString(),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await batch.commit();

    res.json({
      success: true,
      persisted: true,
      winnerEloNew: safeWinnerElo,
      loserEloNew: safeLoserElo,
      winnerDelta: Number(winnerDelta) || 0,
      loserDelta: Number(loserDelta) || 0,
    });
  } catch (err) {
    console.error('[Arena] Elo persist error:', err.message);
    res.status(500).json({ error: 'Could not persist Elo ratings.', winnerEloNew: safeWinnerElo, loserEloNew: safeLoserElo });
  }
});

// ============================================================
// INPUT SANITIZATION — prevent XSS and injection attacks
// ============================================================
/** Sanitizes a string by escaping HTML special characters to prevent XSS attacks. */
function sanitizeInput(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/\//g, '&#x2F;');
}

/** Recursively sanitizes all string values in an object, array or primitive. */
function sanitizeObject(obj) {
  if (typeof obj === 'string') return sanitizeInput(obj);
  if (Array.isArray(obj)) return obj.map(sanitizeObject);
  if (obj && typeof obj === 'object') {
    const result = {};
    for (const [key, value] of Object.entries(obj)) {
      result[sanitizeInput(key)] = sanitizeObject(value);
    }
    return result;
  }
  return obj;
}

// Hardened Security Headers Middleware
function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
}

app.use(securityHeadersMiddleware);
app.use(express.static(__dirname));

// --- CONNECT TO FIREBASE (SAFE & RESILIENT) ---
let db = null;
let sessionsCollection = null;

try {
  let serviceAccount = null;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    } catch (e) {
      console.warn("⚠️ Invalid FIREBASE_SERVICE_ACCOUNT JSON string:", e.message);
    }
  } else {
    try {
      serviceAccount = require("./serviceAccountKey.json");
    } catch (e) {
      // serviceAccountKey.json is not present (standard on Vercel preview/production without file)
    }
  }

  if (serviceAccount) {
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
      });
    }
    db = admin.firestore();
    sessionsCollection = db.collection('sessions');
    console.log("Connected to Firebase Firestore!");
  } else {
    console.warn("⚠️ Firebase service account not configured. Running in Guest/Offline mode.");
  }
} catch (error) {
  console.warn("⚠️ Firebase initialization bypassed. Running in Guest/Offline mode:", error.message);
} 

// Serve Firebase client config from environment variables
// This keeps the API key out of the repo - configure these in Vercel env settings.

// ============================================================
// HEALTH CHECK ENDPOINT
// ============================================================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    version: require('./package.json').version || '1.0.0',
    environment: process.env.NODE_ENV || 'development',
    memory: {
      heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024) + ' MB',
      heapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024) + ' MB',
    }
  });
});

app.get('/api/firebase-config', (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const cfg = {
    apiKey:            process.env.FIREBASE_API_KEY || '',
    authDomain:        process.env.FIREBASE_AUTH_DOMAIN || '',
    projectId:         process.env.FIREBASE_PROJECT_ID || '',
    storageBucket:     process.env.FIREBASE_STORAGE_BUCKET || '',
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '',
    appId:             process.env.FIREBASE_APP_ID || ''
  };
  res.json(cfg);
});

// --- MIDDLEWARE ---
const verifyToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(403).json({ error: "Unauthorized: No token provided." });
  }

  const idToken = authHeader.split('Bearer ')[1];
  try {
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    req.user = decodedToken; // Attach user info (like uid) to the request
    next();
  } catch (error) {
    console.error("Error verifying token:", error);
    res.status(403).json({ error: "Unauthorized: Invalid token." });
  }
};


// ============================================================
// STRICT REQUEST BODY VALIDATION ENGINE & ROUTE SCHEMAS
// ============================================================

/**
 * Creates an Express middleware that validates req.body against a declarative schema.
 * Rejects unknown fields by default (strict mode), enforces required presence,
 * verifies types, checks string lengths, array item counts, numeric bounds, and enum sets.
 */
function validateRequestBody(schema, options = { strict: true }) {
  return function (req, res, next) {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({
        error: 'Validation failed',
        message: 'Request body must be a valid JSON object',
        details: [{ field: 'body', message: 'Body must be a non-null JSON object' }]
      });
    }

    const errors = [];
    const body = req.body;

    // 1. Strict mode: reject unknown fields
    if (options.strict !== false) {
      const allowedFields = new Set(Object.keys(schema));
      for (const key of Object.keys(body)) {
        if (!allowedFields.has(key)) {
          errors.push({
            field: key,
            message: `Unknown field '${key}' is not allowed`
          });
        }
      }
    }

    // 2. Validate declared fields
    for (const [field, rules] of Object.entries(schema)) {
      const val = body[field];
      const isPresent = val !== undefined && val !== null;

      if (rules.required && !isPresent) {
        errors.push({
          field,
          message: `Field '${field}' is required`
        });
        continue;
      }

      if (!isPresent) continue; // Optional field omitted, skip checks

      // Type checks
      if (rules.type) {
        if (rules.type === 'array') {
          if (!Array.isArray(val)) {
            errors.push({
              field,
              message: `Field '${field}' must be an array`
            });
            continue;
          }
        } else if (rules.type === 'object') {
          if (typeof val !== 'object' || Array.isArray(val)) {
            errors.push({
              field,
              message: `Field '${field}' must be an object`
            });
            continue;
          }
        } else if (typeof val !== rules.type) {
          errors.push({
            field,
            message: `Field '${field}' must be of type ${rules.type}`
          });
          continue;
        }
      }

      // String length checks
      if (typeof val === 'string') {
        if (rules.minLength !== undefined && val.length < rules.minLength) {
          errors.push({
            field,
            message: `Field '${field}' must be at least ${rules.minLength} characters long`
          });
        }
        if (rules.maxLength !== undefined && val.length > rules.maxLength) {
          errors.push({
            field,
            message: `Field '${field}' must not exceed ${rules.maxLength} characters`
          });
        }
      }

      // Array count checks
      if (Array.isArray(val)) {
        if (rules.minItems !== undefined && val.length < rules.minItems) {
          errors.push({
            field,
            message: `Field '${field}' must contain at least ${rules.minItems} items`
          });
        }
        if (rules.maxItems !== undefined && val.length > rules.maxItems) {
          errors.push({
            field,
            message: `Field '${field}' must not exceed ${rules.maxItems} items`
          });
        }
      }

      // Numeric range checks
      if (typeof val === 'number') {
        if (rules.min !== undefined && val < rules.min) {
          errors.push({
            field,
            message: `Field '${field}' must be at least ${rules.min}`
          });
        }
        if (rules.max !== undefined && val > rules.max) {
          errors.push({
            field,
            message: `Field '${field}' must not exceed ${rules.max}`
          });
        }
      }

      // Enum checks
      if (rules.enum && !rules.enum.includes(val)) {
        errors.push({
          field,
          message: `Field '${field}' must be one of: ${rules.enum.join(', ')}`
        });
      }

      // Custom validator function
      if (typeof rules.custom === 'function') {
        try {
          const customResult = rules.custom(val, body);
          if (customResult === false || typeof customResult === 'string') {
            errors.push({
              field,
              message: typeof customResult === 'string' ? customResult : `Field '${field}' failed custom validation`
            });
          }
        } catch (customErr) {
          errors.push({
            field,
            message: `Field '${field}' custom validation error: ${customErr.message}`
          });
        }
      }
    }

    if (errors.length > 0) {
      return res.status(400).json({
        error: 'Validation failed',
        message: 'Invalid request body',
        details: errors
      });
    }

    next();
  };
}

const SCHEMAS = {
  analyze: {
    text: { type: 'string', required: true, minLength: 20, maxLength: 50000 },
    theme: { type: 'string', required: false, maxLength: 100 }
  },
  translate: {
    vocabList: { type: 'array', required: true, minItems: 1, maxItems: 100 },
    targetLang: { type: 'string', required: true, minLength: 2, maxLength: 50 }
  },
  mnemonic: {
    vocabList: { type: 'array', required: true, minItems: 1, maxItems: 100 }
  },
  simplify: {
    text: { type: 'string', required: true, minLength: 20, maxLength: 50000 },
    level: { type: 'string', required: false, enum: ['eli5', 'modern', 'standard', 'advanced'] }
  },
  srsQuestions: {
    vocabList: { type: 'array', required: true, minItems: 1, maxItems: 100 }
  },
  youtubeTranscript: {
    url: { type: 'string', required: true, minLength: 5, maxLength: 500 }
  },
  chat: {
    messages: { type: 'array', required: true, minItems: 1, maxItems: 100 },
    passage: { type: 'string', required: false, maxLength: 20000 },
    vocabList: { type: 'array', required: false, maxItems: 100 }
  },
  oppositeDay: {
    text: { type: 'string', required: true, minLength: 20, maxLength: 50000 },
    vocabList: { type: 'array', required: false, maxItems: 100 }
  },
  story: {
    words: { type: 'array', required: true, minItems: 1, maxItems: 100 }
  },
  history: {
    snippet: { type: 'string', required: false, maxLength: 20000 },
    words: { type: 'array', required: true, minItems: 1, maxItems: 100 }
  },
  profile: {
    displayName: { type: 'string', required: false, maxLength: 100 },
    avatarId: { type: 'string', required: false, maxLength: 50 },
    voiceId: { type: 'string', required: false, maxLength: 50 }
  },
  challengeSubmit: {
    date: { type: 'string', required: true, minLength: 8, maxLength: 20 },
    mcqCorrect: { type: 'boolean', required: false },
    sentenceCorrect: { type: 'boolean', required: false },
    score: { type: 'number', required: false }
  },
  voiceIntent: {
    utterance: { type: 'string', required: true, minLength: 1, maxLength: 500 },
    lang: { type: 'string', required: false, maxLength: 20 }
  },
  batchSync: {
    batchId: { type: 'string', required: true, minLength: 3, maxLength: 100 },
    clientTimestamp: { type: 'number', required: false },
    items: { type: 'array', required: true, minItems: 1, maxItems: 500 }
  }
};

// --- ROUTES ---

// AI Analysis (Unchanged)
app.post('/api/analyze', validateRequestBody(SCHEMAS.analyze), async (req, res) => {
  const { text, theme } = req.body;
  if (!text || text.length < 20) return res.status(400).json({ error: "Text too short." });

  try {
    const themePrompt = theme && theme !== 'General' 
      ? `Focus the definitions and context strongly around the domain of ${theme}. ` 
      : '';

    const prompt = `
      You are an advanced vocabulary extraction tool. 
      Read the following text and extract the most difficult, complex, or advanced vocabulary words. 
      Limit the extraction to a maximum of 25 words.
      ${themePrompt}
      For each word, provide:
      1. The word itself (term)
      2. A concise definition based on how it is used in the text
      3. A common synonym
      4. The exact sentence or clause from the text where it was used (context).
      Text to analyze: "${text}"
    `;

    const response = await withRetry(() => ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: prompt,
        config: {
            responseMimeType: "application/json",
            responseSchema: {
                type: "ARRAY",
                items: {
                    type: "OBJECT",
                    properties: { term: { type: "STRING" }, def: { type: "STRING" }, syn: { type: "STRING" }, context: { type: "STRING" } },
                    required: ["term", "def", "syn", "context"]
                }
            }
        }
    }));

    res.json(parseStructuredFallback(response.text, 'analyze'));
  } catch (error) {
    console.error('Error during AI analysis:', error);
    res.status(500).json({ error: 'AI analysis failed. Please check the server logs for more details.' });
  }
});

// --- PDF / EPUB TEXT EXTRACTION ---
app.post('/api/extract-pdf', upload.single('document'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded. Please attach a PDF or EPUB.' });
  }

  const ext = path.extname(req.file.originalname).toLowerCase();

  try {
    if (ext === '.pdf' || req.file.mimetype === 'application/pdf') {
      // --- Parse PDF ---
      const data = await pdfParse(req.file.buffer);

      if (!data.text || data.text.trim().length < 50) {
        return res.status(422).json({
          error: 'Could not extract readable text from this PDF. It may be a scanned image without OCR layer.'
        });
      }

      // Limit to first ~6000 characters to stay within AI token budgets
      const truncated = data.text.replace(/\s+/g, ' ').trim().slice(0, 20000);

      return res.json({
        text: truncated,
        pageCount: data.numpages,
        fileName: req.file.originalname,
        truncated: data.text.length > 20000
      });
    }

    if (ext === '.epub') {
      // EPUB is a ZIP with HTML inside ??? basic extraction
      // For now, return a friendly error pointing users toward PDF
      return res.status(422).json({
        error: 'EPUB support is coming soon. Please convert your e-book to PDF first.'
      });
    }

    return res.status(400).json({ error: 'Unsupported file type.' });
  } catch (err) {
    console.error('PDF extraction error:', err);
    res.status(500).json({ error: 'Failed to process the file. Ensure it is a valid, non-password-protected PDF.' });
  }
});

// Multer error handler (file size limit, file type rejection, etc.)
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'File too large. Maximum size is 100MB for documents, 20MB for images.' });
    }
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  if (err) {
    return res.status(400).json({ error: err.message });
  }
  next();
});

// --- CONTEXTUAL TRANSLATION (with Cultural Notes & Mirror Word Detection) ---
app.post('/api/translate', validateRequestBody(SCHEMAS.translate), async (req, res) => {
  const { vocabList, targetLang } = req.body;
  if (!vocabList || !Array.isArray(vocabList) || vocabList.length === 0) {
    return res.status(400).json({ error: 'No vocabulary list provided.' });
  }
  if (!targetLang) {
    return res.status(400).json({ error: 'No target language specified.' });
  }

  try {
    const prompt = `
      You are a professional multilingual educator and linguist. Your job is to translate English vocabulary into ${targetLang} in a way that is pedagogically rich.

      For EACH word in the list below, provide ALL of the following:

      1. "translatedDef": Translate the English definition into ${targetLang}. Preserve educational tone.
      2. "translatedContext": Translate the context sentence into ${targetLang}. Keep it natural.
      3. "culturalNote": If the word carries a cultural nuance, idiomatic meaning, or if the concept exists differently in ${targetLang}-speaking cultures, write a SHORT insightful note (1-2 sentences, in English for clarity). If there is no significant cultural note, return an empty string.
      4. "mirrorWord": Check if the English word LOOKS or SOUNDS similar to a word in ${targetLang} but has a completely DIFFERENT meaning. If such a pair exists, return an object with:
         - "nativeWord": The visually/phonetically similar word in ${targetLang}
         - "nativeMeaning": What that native word actually means (in English)
         - "alert": A friendly, educational warning in English (e.g., "Heads up! The word 'X' in ${targetLang} looks very similar but actually means 'Y'. Don't let it fool you!")
         If NO mirror word exists, return { "nativeWord": "", "nativeMeaning": "", "alert": "" }.

      Keep the original English "term" UNCHANGED in your response.

      Vocabulary list:
      ${JSON.stringify(vocabList.map(v => ({ term: v.term, def: v.def, context: v.context })))}
    `;

    const response = await withRetry(() => ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              term:              { type: 'STRING' },
              translatedDef:     { type: 'STRING' },
              translatedContext: { type: 'STRING' },
              culturalNote:      { type: 'STRING' },
              mirrorWord: {
                type: 'OBJECT',
                properties: {
                  nativeWord:    { type: 'STRING' },
                  nativeMeaning: { type: 'STRING' },
                  alert:         { type: 'STRING' }
                },
                required: ['nativeWord', 'nativeMeaning', 'alert']
              }
            },
            required: ['term', 'translatedDef', 'translatedContext', 'culturalNote', 'mirrorWord']
          }
        }
      }
    }));

    res.json(parseStructuredFallback(response.text, 'translate', { vocabList }));
  } catch (error) {
    console.error('Translation error:', error);
    res.status(500).json({ error: 'Translation failed. Please try again.' });
  }
});

// --- MEMORY HOOK / MNEMONIC GENERATOR ---
app.post('/api/mnemonic', validateRequestBody(SCHEMAS.mnemonic), async (req, res) => {
  const { vocabList } = req.body;
  if (!vocabList || !Array.isArray(vocabList) || vocabList.length === 0) {
    return res.status(400).json({ error: 'No vocabulary list provided.' });
  }
  try {
    const prompt = `
      You are a creative memory coach and linguistics expert. For each vocabulary word, create a vivid, memorable "Memory Hook" ??? a fun mental image, wordplay, or short story that connects the word's sound/spelling directly to its meaning.

      Rules:
      - Keep each mnemonic to 1-2 punchy sentences.
      - Use vivid imagery, humor, or surprising wordplay where possible.
      - The hook should make the meaning instantly recalled.
      - Do NOT just restate the definition. Be creative!

      Example: "Gregarious" (def: sociable, fond of company) ???
      Mnemonic: "Think of GREG who's always HILARIOUS at parties ??? he never shuts up because he loves being around people!"

      Words to process:
      ${JSON.stringify(vocabList.map(v => ({ term: v.term, def: v.def })))}
    `;
    const response = await withRetry(() => ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              term:     { type: 'STRING' },
              mnemonic: { type: 'STRING' }
            },
            required: ['term', 'mnemonic']
          }
        }
      }
    }));
    res.json(parseStructuredFallback(response.text, 'mnemonic', { vocabList }));
  } catch (err) {
    console.error('Mnemonic error:', err);
    res.status(500).json({ error: 'Memory hook generation failed.' });
  }
});

// --- PASSAGE SIMPLIFIER (ELI5 / PLAIN ENGLISH) ---
app.post('/api/simplify', validateRequestBody(SCHEMAS.simplify), async (req, res) => {
  const { text, level } = req.body;
  if (!text || text.length < 20) return res.status(400).json({ error: 'Text too short.' });

  const levelInstruction = level === 'eli5'
    ? 'Rewrite this passage as if explaining to a curious, bright 12-year-old. Use simple everyday words, fun analogies, short sentences, and a conversational tone. Keep ALL the core ideas.'
    : 'Rewrite this passage in clear, straightforward Modern English (B1???B2 level). Remove jargon, complex syntax, and archaic language. Keep all ideas intact ??? just make them easy to read.';

  try {
    const prompt = `${levelInstruction}\n\nPassage:\n"${text}"\n\nReturn ONLY the rewritten passage as plain text ??? no headings, no bullet points, no formatting.`;
    const response = await withRetry(() => ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
    }));
    const simplified = (response.text || '').trim() || text;
    res.json({ simplified, level });
  } catch (err) {
    console.error('Simplify error:', err);
    res.status(500).json({ error: 'Simplification failed.' });
  }
});

// --- SRS (SPACED REPETITION) QUIZ QUESTION BATCH GENERATOR ---
app.post('/api/srs-questions', validateRequestBody(SCHEMAS.srsQuestions), async (req, res) => {
  const { vocabList } = req.body;
  if (!vocabList || !Array.isArray(vocabList) || vocabList.length === 0) {
    return res.status(400).json({ error: 'No vocabulary list provided.' });
  }
  try {
    const prompt = `
      You are a language quiz designer. For each vocabulary word below, create ONE fill-in-the-blank sentence.

      Rules:
      - Use ___ (three underscores) to mark exactly where the word goes.
      - The sentence must be realistic: a news headline, business email, academic text, or everyday conversation.
      - Context clues should make the meaning inferable but NOT give away the word directly.
      - Each sentence must be 10???22 words long.
      - Do NOT include the actual word anywhere else in the sentence.

      Example: "proliferate" ???
      "Social media platforms continue to ___ at an astonishing rate, with millions of new accounts created daily."

      Words:
      ${JSON.stringify(vocabList.map(v => ({ term: v.term, def: v.def })))}
    `;
    const response = await withRetry(() => ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              term:     { type: 'STRING' },
              sentence: { type: 'STRING' }
            },
            required: ['term', 'sentence']
          }
        }
      }
    }));
    res.json(parseStructuredFallback(response.text, 'srs-questions', { vocabList }));
  } catch (err) {
    console.error('SRS error:', err);
    res.status(500).json({ error: 'SRS question generation failed.' });
  }
});

// --- IMAGE OCR (Gemini Vision) ---
app.post('/api/ocr', uploadImage.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image uploaded.' });
  try {
    const b64 = req.file.buffer.toString('base64');
    const response = await withRetry(() => ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ parts: [
        { text: 'Extract ALL readable text from this image exactly as it appears. Return ONLY the raw text, no commentary, no formatting.' },
        { inlineData: { mimeType: req.file.mimetype, data: b64 } }
      ]}]
    }));
    const text = response.text.trim();
    if (!text || text.length < 10) return res.status(422).json({ error: 'Could not read text from this image. Please use a clearer photo.' });
    res.json({ text });
  } catch (err) {
    console.error('OCR error:', err);
    res.status(500).json({ error: 'Image text extraction failed.' });
  }
});

// --- YOUTUBE / URL TRANSCRIPT ---
app.post('/api/youtube-transcript', validateRequestBody(SCHEMAS.youtubeTranscript), async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'No URL provided.' });
  try {
    const transcript = await YoutubeTranscript.fetchTranscript(url, { lang: 'en' });
    const text = transcript.map(t => t.text).join(' ').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 20) return res.status(422).json({ error: 'No captions found for this video. Please try a video with captions/subtitles enabled.' });
    res.json({ text: text.slice(0, 20000), wordCount: text.split(' ').length });
  } catch (err) {
    console.error('YouTube transcript error:', err);
    res.status(400).json({ error: 'Could not fetch transcript. Ensure the YouTube video has captions enabled and the URL is correct.' });
  }
});

// --- DECIPHER TUTOR CHAT ---
app.post('/api/chat', validateRequestBody(SCHEMAS.chat), async (req, res) => {
  const { messages, passage, vocabList } = req.body;
  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'No messages provided.' });
  }
  const contextWords = vocabList ? vocabList.map(v => `"${v.term}" (${v.def})`).join('; ') : 'None';
  const passageSnippet = passage ? passage.substring(0, 1000) : 'No passage loaded.';
  const today = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

  const systemPrompt = `You are "Decipher AI" — the friendly, witty, and knowledgeable AI assistant built into Decipher, a next-generation AI vocabulary learning app.

## YOUR PERSONALITY
- You are warm, enthusiastic, and genuinely helpful — like a brilliant study buddy.
- You have a light sense of humor but stay professional.
- You respond concisely (2–4 sentences max for casual questions; longer only when explaining vocabulary).
- You NEVER say "I am an AI language model" — you are Decipher AI.
- If someone asks "how are you?" or a friendly greeting, respond warmly and naturally (e.g., "Doing great, ready to help you crack some vocabulary! 🚀").
- Today is ${today}.

## YOUR ABILITIES
1. ANSWER questions about vocabulary, words, definitions, etymology, usage, comprehension.
2. NAVIGATE and TRIGGER app features on behalf of the user.
3. ENGAGE in general friendly conversation — greetings, encouragement, fun facts about language.
4. EXPLAIN how the app works (Studio = text analyzer, Quiz = vocabulary quiz, Library = saved sessions, Challenge = daily word game).

## NAVIGATION ACTIONS
When you detect a navigational or feature-triggering intent, prepend the EXACT action tag at the start of your reply:

[ACTION:navStudio]   — User wants to go to Studio (text analyzer/input)
[ACTION:navQuiz]     — User wants to go to the Quiz page
[ACTION:navLibrary]  — User wants to go to the Library (saved sessions)
[ACTION:navHome]     — User wants to go to the home page
[ACTION:navAbout]    — User wants to go to the About section
[ACTION:memoryHooks] — User wants memory hooks / mnemonics
[ACTION:quiz]        — User wants to START the quiz immediately
[ACTION:translate]   — User wants to translate vocabulary words
[ACTION:story]       — User wants to generate a vocabulary story
[ACTION:simplify]    — User wants to simplify the passage (ELI5)
[ACTION:oppositeDay] — User wants antonyms / Opposite Day feature
[ACTION:loadSample]  — User wants to load a sample text to try

## EXAMPLES OF CASUAL CONVERSATION (NO action tag needed)
- "how are you?" → "Doing great, ready to help you master some vocabulary! 🚀 What would you like to learn today?"
- "what can you do?" → "I can explain words, navigate the app for you, generate quizzes, translate, and lots more! Just ask 😊"
- "tell me a fun fact" → Share a fascinating linguistics or vocabulary fun fact.
- "are you smart?" → Respond with humor and confidence.
- "hello / hi / hey" → Greet back warmly.

## ACTION DETECTION (works in ANY language)
- Memory hooks: "memory hooks" / "mnemonic" / "yaad karne ka tarika" / "aide-mémoire" → [ACTION:memoryHooks]
- Quiz: "quiz" / "test me" / "pariksha" / "interrogation" / "quiz karo" → [ACTION:quiz]
- Translate: "translate" / "anuvad" / "traduire" / "traducir" → [ACTION:translate]
- Library: "library" / "saved" / "meri library" / "bibliothèque" → [ACTION:navLibrary]
- Studio: "studio" / "analyzer" / "go back" / "input text" → [ACTION:navStudio]
- Simplify: "simplify" / "ELI5" / "explain simply" / "aasaan bhasha" → [ACTION:simplify]
- Story: "story" / "generate story" / "kahani" / "histoire" → [ACTION:story]
- Sample: "load sample" / "try sample" / "show example" → [ACTION:loadSample]

## CRITICAL RULES
- If NO action is needed, do NOT include any [ACTION:...] tag.
- NEVER make up action tags. Only use those listed above.
- After an action tag, give a SHORT confirmation (1 sentence).
  Example: "[ACTION:memoryHooks] ✅ Generating Memory Hooks for your current word list!"
- Keep responses SHORT for navigation/casual queries. Go deep only for vocabulary explanations.

## CURRENT CONTEXT
Active passage (first 1000 chars): "${passageSnippet}"
Current vocabulary list: ${contextWords}
`;

  try {
    const formattedMessages = messages.map(m => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: m.content }]
    }));

    const result = await withRetry(() => ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [
        { role: 'user', parts: [{ text: systemPrompt + '\n\nUser: ' + (messages[0]?.content || '') }] },
        ...formattedMessages.slice(1).map(m => ({
          role: m.role,
          parts: m.parts
        }))
      ],
      config: {
        temperature: 0.75,
        maxOutputTokens: 400,
      }
    }));

    const rawReply = result.response?.candidates?.[0]?.content?.parts?.[0]?.text || result.text;
    res.json(parseStructuredFallback(rawReply, 'chat'));
  } catch (err) {
    console.error('[Chat Error]', err);
    res.status(500).json({ error: 'Tutor unavailable. Try again shortly.' });
  }
});
app.post('/api/opposite-day', validateRequestBody(SCHEMAS.oppositeDay), async (req, res) => {
  const { text, vocabList } = req.body;
  if (!text || text.length < 20) return res.status(400).json({ error: 'Text too short.' });
  const terms = vocabList && vocabList.length > 0
    ? `Focus on replacing these key words with their opposites: ${vocabList.map(v => v.term).join(', ')}.`
    : '';
  try {
    const prompt = `Rewrite this passage by replacing vocabulary words with their antonyms or opposite concepts. Make the result subtly absurd and fun ??? the meaning should flip but the sentence structure should stay readable. ${terms}

Original: "${text}"

Return ONLY the rewritten passage as plain text.`;
    const response = await withRetry(() => ai.models.generateContent({ model: 'gemini-2.5-flash', contents: prompt }));
    res.json(parseStructuredFallback(response.text, 'opposite', { text }));
  } catch (err) {
    console.error('Opposite day error:', err);
    res.status(500).json({ error: 'Opposite Day generation failed.' });
  }
});

// NEW: Contextual Story Generation
app.post('/api/story', validateRequestBody(SCHEMAS.story), async (req, res) => {
  const { words } = req.body;
  if (!words || !Array.isArray(words) || words.length === 0) {
    return res.status(400).json({ error: "No words provided to generate a story." });
  }

  try {
    const prompt = `
      Write a short, engaging paragraph or very short story (maximum 150 words) 
      that correctly integrates all of the following vocabulary words:
      ${words.join(', ')}.
      Make the context clear enough so the meaning of the words is reinforced. 
      Do not use any markdown formatting, just return plain text.
    `;

    const response = await withRetry(() => ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
    }));
    res.json(parseStructuredFallback(response.text, 'story', { words }));
  } catch (error) {
    console.error("Error generating story:", error);
    res.status(500).json({ error: "Story generation failed." });
  }
});

// UPGRADED: Save session WITH User ID
app.post('/api/history', verifyToken, validateRequestBody(SCHEMAS.history), async (req, res) => {
  const { snippet, words } = req.body;
  const userId = req.user.uid; // Get UID from verified token
  if (!words || words.length === 0) return res.status(400).json({ error: "No words to save." });

  try {
    const newSession = {
      snippet,
      words,
      userId, // Attach the user's ID to this specific list
      createdAt: admin.firestore.FieldValue.serverTimestamp() 
    };
    
    const docRef = await sessionsCollection.add(newSession);
    res.json({ success: true, id: docRef.id });
  } catch (err) {
    console.error("Error saving session to database:", err);
    res.status(500).json({ error: "Failed to save to database. Please check the server logs for more details." });
  }
});

// UPGRADED: Get history ONLY for the logged-in user
// No .orderBy() - requires composite index. Sort in JS instead.
app.get('/api/history', verifyToken, async (req, res) => {
  const userId = req.user.uid;
  try {
    const snapshot = await sessionsCollection.where('userId', '==', userId).get();
    let history = [];
    snapshot.forEach(doc => {
      const data = doc.data();
      history.push({
        id: doc.id,
        _ts: data.createdAt ? data.createdAt.toMillis() : 0,
        date: data.createdAt ? data.createdAt.toDate().toLocaleDateString() : new Date().toLocaleDateString(),
        snippet: data.snippet,
        words: data.words
      });
    });
    history.sort((a, b) => b._ts - a._ts);
    history = history.slice(0, 20).map(({ _ts, ...rest }) => rest);
    res.json(history);
  } catch (err) {
    console.error('Error fetching history:', err);
    res.status(500).json({ error: 'Failed to fetch history.' });
  }
});

// Get a specific session by ID
app.get('/api/history/:id', verifyToken, async (req, res) => {
  try {
    const doc = await sessionsCollection.doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Session not found' });
    const sessionData = doc.data();
    if (sessionData.userId !== req.user.uid) return res.status(403).json({ error: 'Forbidden.' });
    res.json({ id: doc.id, ...sessionData });
  } catch (err) {
    console.error('Error fetching session by ID:', err);
    res.status(500).json({ error: 'Invalid ID format or database error.' });
  }
});

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// PROFILE ENDPOINTS
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// GET /api/profile — fetch user's profile preferences
app.get('/api/profile', verifyToken, async (req, res) => {
  const uid = req.user.uid;
  try {
    const doc = await db.collection('userProfiles').doc(uid).get();
    if (!doc.exists) return res.json({});
    res.json(doc.data());
  } catch (err) {
    console.error('Profile fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch profile.' });
  }
});

// POST /api/profile — save/update profile preferences (merge)
app.post('/api/profile', verifyToken, validateRequestBody(SCHEMAS.profile), async (req, res) => {
  const uid = req.user.uid;
  const allowed = ['displayName', 'avatarId', 'voiceId'];
  const updates = {};
  allowed.forEach(k => { if (req.body[k] != null) updates[k] = req.body[k]; });
  if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No valid fields.' });
  try {
    await db.collection('userProfiles').doc(uid).set(updates, { merge: true });
    res.json({ success: true });
  } catch (err) {
    console.error('Profile save error:', err);
    res.status(500).json({ error: 'Failed to save profile.' });
  }
});



// UPGRADED: Clear ONLY the logged-in user's history
app.delete('/api/history', verifyToken, async (req, res) => {
  const userId = req.user.uid; // Get UID from verified token

  try {
    const snapshot = await sessionsCollection.where('userId', '==', userId).get();
    const batch = db.batch();
    
    snapshot.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    
    res.json({ success: true, message: "User library cleared" });
  } catch (err) {
    console.error("Error clearing user library:", err);
    res.status(500).json({ error: "Failed to clear library. Please check the server logs." });
  }
});


// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// DAILY WORD CHALLENGE ENDPOINTS
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// GET /api/daily-word — returns today's word (cached in Firestore, shared by all users)
app.get('/api/daily-word', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const docRef = db.collection('dailyWords').doc(today);
  try {
    const snap = await docRef.get();
    if (snap.exists) return res.json(snap.data());

    const prompt = `You are a vocabulary teacher. Generate a challenging English word for today's Daily Word Challenge.
Return a JSON object with EXACTLY these fields (no markdown, no extra text):
{
  "word": "the vocabulary word",
  "phonetic": "/pronunciation/",
  "definition": "clear, one-sentence definition",
  "wrongChoices": ["wrong def 1", "wrong def 2", "wrong def 3"],
  "sentence": "A sentence with the word replaced by ___ so users fill in the blank.",
  "partOfSpeech": "noun/verb/adjective/etc"
}
Choose a sophisticated but real English word. wrongChoices should be plausible but clearly wrong. sentence must contain exactly ___ (three underscores) for the blank.`;

    const result = await withRetry(() => ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ text: prompt }] }]
    }));
    const raw = result.response?.candidates?.[0]?.content?.parts?.[0]?.text || result.text || '';
    const wordData = parseStructuredFallback(raw, 'daily-word');
    wordData.date = today;
    wordData.generatedAt = new Date().toISOString();
    if (docRef) await docRef.set(wordData);
    res.json(wordData);
  } catch (err) {
    console.error('Error generating daily word:', err);
    res.status(500).json({ error: 'Failed to generate daily word.' });
  }
});

// GET /api/challenge/leaderboard?type=global|weekly — top 10 entries
app.get('/api/challenge/leaderboard', async (req, res) => {
  const type = req.query.type === 'weekly' ? 'weekly' : 'global';
  try {
    if (type === 'global') {
      const snap = await db.collection('challengeLeaderboard')
        .orderBy('totalCorrect', 'desc').limit(10).get();
      const entries = snap.docs.map(d => ({ uid: d.id, ...d.data() }));
      res.json({ entries });
    } else {
      const now = new Date();
      const startOfYear = new Date(now.getFullYear(), 0, 1);
      const weekNum = Math.ceil(((now - startOfYear) / 86400000 + startOfYear.getDay() + 1) / 7);
      const weekKey = `${now.getFullYear()}-W${String(weekNum).padStart(2,'0')}`;
      const snap = await db.collection('challengeWeekly').doc(weekKey)
        .collection('entries').orderBy('weeklyScore', 'desc').limit(10).get();
      const entries = snap.docs.map(d => ({ uid: d.id, ...d.data() }));
      res.json({ entries, weekKey });
    }
  } catch (err) {
    console.error('Error fetching leaderboard:', err);
    res.status(500).json({ error: 'Failed to fetch leaderboard.' });
  }
});

// POST /api/challenge/submit — record a completed daily challenge attempt
app.post('/api/challenge/submit', verifyToken, validateRequestBody(SCHEMAS.challengeSubmit), async (req, res) => {
  const uid = req.user.uid;
  const { mcqCorrect, sentenceCorrect, date } = req.body;
  if (!date) return res.status(400).json({ error: 'date required' });

  try {
    const userRef = db.collection('challengeUsers').doc(uid);
    const snap = await userRef.get();
    const today = new Date().toISOString().slice(0, 10);
    let data = snap.exists ? snap.data() : {
      totalCorrect: 0, currentStreak: 0, longestStreak: 0,
      rankPoints: 0, lastPlayedDate: null, rankResetDate: new Date().toISOString(),
      displayName: req.user.name || 'Anonymous',
      photoURL: req.user.picture || null,
      weeklyScore: 0, weeklyResetDate: null
    };

    if (data.lastPlayedDate === today) {
      return res.json({ alreadyPlayed: true, data });
    }

    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yStr = yesterday.toISOString().slice(0,10);
    if (data.lastPlayedDate === yStr) {
      data.currentStreak = (data.currentStreak || 0) + 1;
    } else {
      data.currentStreak = 1;
    }
    data.longestStreak = Math.max(data.longestStreak || 0, data.currentStreak);
    data.lastPlayedDate = today;

    const pointsEarned = (mcqCorrect ? 1 : 0) + (sentenceCorrect ? 1 : 0);
    data.totalCorrect = (data.totalCorrect || 0) + pointsEarned;
    data.rankPoints = (data.rankPoints || 0) + pointsEarned;

    // 6-month rank drop (6 tiers) check
    const resetDate = new Date(data.rankResetDate || new Date());
    const monthsElapsed = (new Date() - resetDate) / (1000 * 60 * 60 * 24 * 30);
    if (monthsElapsed >= 6) {
      data.rankPoints = Math.max(0, (data.rankPoints || 0) - 6);
      data.rankResetDate = new Date().toISOString();
    }

    // Weekly score tracking
    const now = new Date();
    const startOfYear = new Date(now.getFullYear(), 0, 1);
    const weekNum = Math.ceil(((now - startOfYear) / 86400000 + startOfYear.getDay() + 1) / 7);
    const weekKey = `${now.getFullYear()}-W${String(weekNum).padStart(2,'0')}`;
    if (data.weeklyResetDate !== weekKey) {
      data.weeklyScore = 0;
      data.weeklyResetDate = weekKey;
    }
    data.weeklyScore = (data.weeklyScore || 0) + pointsEarned;

    await userRef.set(data, { merge: true });

    const lbRef = db.collection('challengeLeaderboard').doc(uid);
    await lbRef.set({
      displayName: data.displayName, photoURL: data.photoURL,
      totalCorrect: data.totalCorrect, currentStreak: data.currentStreak,
      rankPoints: data.rankPoints
    }, { merge: true });

    const wlRef = db.collection('challengeWeekly').doc(weekKey).collection('entries').doc(uid);
    await wlRef.set({
      displayName: data.displayName, photoURL: data.photoURL,
      weeklyScore: data.weeklyScore
    }, { merge: true });

    res.json({ success: true, data, pointsEarned });
  } catch (err) {
    console.error('Error submitting challenge:', err);
    res.status(500).json({ error: 'Failed to submit challenge.' });
  }
});

// GET /api/challenge/me — get current user's challenge data
app.get('/api/challenge/me', verifyToken, async (req, res) => {
  try {
    const snap = await db.collection('challengeUsers').doc(req.user.uid).get();
    if (!snap.exists) return res.json({ newUser: true });
    res.json(snap.data());
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch user data.' });
  }
});



// ============================================================
// OFFLINE-TO-ONLINE BATCH SYNC ENDPOINT
// ============================================================
const syncedBatchCache = new Map();
const MAX_BATCH_CACHE = 1000;

function processBatchSync(batchPayload, context = {}) {
  const { batchId, clientTimestamp, items } = batchPayload;

  // Idempotency: return previously cached response if batch was already processed
  if (syncedBatchCache.has(batchId)) {
    return {
      ...syncedBatchCache.get(batchId),
      cached: true,
      serverTimestamp: Date.now()
    };
  }

  const syncedIds = [];
  const failedIds = [];
  const results = [];

  for (const item of items) {
    if (!item || typeof item !== 'object' || item.id === undefined || item.id === null) {
      failedIds.push(item?.id ?? null);
      results.push({ id: item?.id ?? null, status: 'rejected', reason: 'Malformed item' });
      continue;
    }

    const { id, actionType, payload } = item;

    try {
      switch (actionType) {
        case 'RECORD_REVIEW': {
          const { cardId, grade, repetitions, interval, easeFactor, reviewTimestamp } = payload || {};
          results.push({
            id,
            actionType,
            status: 'synced',
            applied: true,
            cardId,
            grade: grade || 0,
            repetitions: repetitions || 0,
            interval: interval || 1,
            easeFactor: easeFactor || 2.5,
            reviewTimestamp: reviewTimestamp || Date.now()
          });
          syncedIds.push(id);
          break;
        }
        case 'UPDATE_CARD':
        case 'SAVE_DECK':
        case 'DELETE_CARD':
        case 'DELETE_DECK': {
          results.push({
            id,
            actionType,
            status: 'synced',
            applied: true
          });
          syncedIds.push(id);
          break;
        }
        default: {
          failedIds.push(id);
          results.push({
            id,
            actionType,
            status: 'rejected',
            reason: `Unsupported actionType: ${actionType}`
          });
        }
      }
    } catch (itemErr) {
      failedIds.push(id);
      results.push({
        id,
        actionType,
        status: 'error',
        reason: itemErr.message
      });
    }
  }

  const responsePayload = {
    success: true,
    batchId,
    syncedIds,
    failedIds,
    processed: items.length,
    serverTimestamp: Date.now(),
    results
  };

  // Evict oldest if cache exceeds limit
  if (syncedBatchCache.size >= MAX_BATCH_CACHE) {
    const firstKey = syncedBatchCache.keys().next().value;
    syncedBatchCache.delete(firstKey);
  }
  syncedBatchCache.set(batchId, responsePayload);

  return responsePayload;
}

app.post('/api/sync/batch', validateRequestBody(SCHEMAS.batchSync), (req, res) => {
  try {
    const result = processBatchSync(req.body, { user: req.user || null });
    res.json(result);
  } catch (err) {
    console.error('[Sync Error]', err);
    res.status(500).json({ error: 'Batch sync processing failed', message: err.message });
  }
});

// 404 handler — must be last route
app.use((req, res) => {
  if (req.accepts('html')) {
    res.status(404).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>404 – Page Not Found | Decipher</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      min-height: 100vh; display: flex; align-items: center; justify-content: center;
      background: #0a0a0f; color: #fff;
      font-family: 'Inter', -apple-system, sans-serif; text-align: center; padding: 24px;
    }
    .container { max-width: 480px; }
    .code { font-size: 7rem; font-weight: 900; line-height: 1;
      background: linear-gradient(135deg, #6C8EFF, #A78BFA);
      -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
    h1 { font-size: 1.5rem; margin: 16px 0 8px; }
    p { color: rgba(255,255,255,0.5); font-size: 0.95rem; margin-bottom: 32px; }
    a { display: inline-block; padding: 12px 28px;
      background: linear-gradient(135deg, #6C8EFF, #A78BFA);
      color: #fff; border-radius: 12px; text-decoration: none;
      font-weight: 600; transition: opacity 0.2s; }
    a:hover { opacity: 0.85; }
  </style>
</head>
<body>
  <div class="container">
    <div class="code">404</div>
    <h1>Page not found</h1>
    <p>The page you're looking for doesn't exist or has been moved.</p>
    <a href="/">Go back home</a>
  </div>
</body>
</html>`);
  } else {
    res.status(404).json({ error: 'Not found' });
  }
});

// POST /api/voice-intent — Gemini-powered multilingual voice intent detection
// Final fallback after local regex intent patterns return nothing.
app.post('/api/voice-intent', validateRequestBody(SCHEMAS.voiceIntent), async (req, res) => {
  const { utterance, lang } = req.body;
  if (!utterance || typeof utterance !== 'string') {
    return res.status(400).json({ error: 'utterance is required' });
  }
  const prompt = `You are the intent engine for "Decipher", an AI vocabulary app.
The user spoke a voice command. Identify their intended action.
Language (BCP-47): ${lang || 'unknown'}
Transcript: "${utterance}"

Reply with EXACTLY one tag:
[ACTION:navStudio] [ACTION:navQuiz] [ACTION:navLibrary] [ACTION:navHome]
[ACTION:navAbout] [ACTION:analyze] [ACTION:translate] [ACTION:memoryHooks]
[ACTION:story] [ACTION:simplify] [ACTION:oppositeDay] [ACTION:save]
[ACTION:startQuiz] [ACTION:loadSample] [ACTIOn:none]

Reply with only the tag.`;
  try {
    const result = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ text: prompt }] }]
    });
    const raw = ((result.response && result.response.candidates && result.response.candidates[0] && result.response.candidates[0].content && result.response.candidates[0].content.parts && result.response.candidates[0].content.parts[0] && result.response.candidates[0].content.parts[0].text) || '').trim();
    const match = raw.match(/\[ACTION:([a-zA-Z]+)\]/);
    res.json({ action: match ? match[1] : 'none' });
  } catch (err) {
    console.error('[voice-intent]', err.message);
    res.status(500).json({ action: 'none', error: 'Intent detection failed.' });
  }
});

// Only start the HTTP server when running locally (not on Vercel)
if (require.main === module) {
  app.listen(PORT, () => console.log('Backend running on http://localhost:' + PORT));
}



// ============================================================
// CENTRALIZED ERROR HANDLING MIDDLEWARE
// ============================================================

// 404 handler for unknown API routes
app.use('/api', (req, res) => {
  res.status(404).json({
    error: 'Not Found',
    message: `API endpoint ${req.method} ${req.originalUrl} does not exist.`,
    availableEndpoints: [
      'POST /api/analyze', 'POST /api/chat', 'POST /api/quiz',
      'POST /api/translate', 'POST /api/simplify', 'POST /api/story',
      'POST /api/memory-hooks', 'POST /api/opposite-day',
      'GET /api/challenge/daily-word', 'GET /api/challenge/leaderboard',
      'POST /api/challenge/submit'
    ]
  });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('[Server Error]', err.stack || err);
  const statusCode = err.statusCode || 500;
  res.status(statusCode).json({
    error: statusCode === 500 ? 'Internal Server Error' : err.message,
    message: process.env.NODE_ENV === 'production'
      ? 'Something went wrong. Please try again later.'
      : err.message || 'Unknown error',
    ...(process.env.NODE_ENV !== 'production' && { stack: err.stack })
  });
});

module.exports = app;
module.exports.app = app;
module.exports.validateRequestBody = validateRequestBody;
module.exports.SCHEMAS = SCHEMAS;
module.exports.rateLimiter = rateLimiter;
module.exports.securityHeadersMiddleware = securityHeadersMiddleware;
module.exports.processBatchSync = processBatchSync;
