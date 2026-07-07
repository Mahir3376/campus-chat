/**
 * server.js — campus-restricted anonymous text chat.
 *
 * Identity: OAuth-verified, stored only as an irreversible HMAC key.
 * Anonymity: strangers never see each other's identity; the server never
 *            stores emails; messages exist only in RAM unless reported.
 *
 * Run: node server.js  (Node 22+ required for built-in node:sqlite)
 */
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const db = require("./db");
const auth = require("./auth");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === "production";

// ---------------------------------------------------------------------------
// Tunables (env-overridable so tests can tighten them)
// ---------------------------------------------------------------------------
const RECENT_PARTNER_MEMORY = intEnv("RECENT_PARTNER_MEMORY", 5);
const MSG_BURST = intEnv("MSG_BURST", 5);            // messages allowed…
const MSG_WINDOW_MS = intEnv("MSG_WINDOW_MS", 3000); // …per this window
const FIND_LIMIT = intEnv("FIND_LIMIT", 10);         // find calls allowed…
const FIND_WINDOW_MS = intEnv("FIND_WINDOW_MS", 60000);
const REPORT_THRESHOLD = intEnv("REPORT_THRESHOLD", 3); // distinct reporters…
const REPORT_WINDOW_MS = intEnv("REPORT_WINDOW_MS", 24 * 3600 * 1000);
const AUTO_BAN_MS = intEnv("AUTO_BAN_MS", 24 * 3600 * 1000);
const EVIDENCE_MESSAGES = 20;

function intEnv(name, fallback) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : fallback;
}

// ---------------------------------------------------------------------------
// Auth endpoints
// ---------------------------------------------------------------------------

app.get("/config", (_req, res) => {
  res.json({ googleClientId: auth.GOOGLE_CLIENT_ID, domain: auth.ALLOWED_DOMAIN });
});

app.get("/me", (req, res) => {
  const userKey = auth.userKeyFromRequest(req);
  if (!userKey) return res.status(401).json({ authenticated: false });
  const ban = db.getActiveBan(userKey);
  if (ban) return res.status(403).json({ authenticated: false, banned: true, until: ban.expires_at });
  res.json({ authenticated: true });
});

app.post("/auth/google", async (req, res) => {
  try {
    const { userKey } = await auth.verifyGoogleCredential(req.body.credential);
    finishLogin(res, userKey);
  } catch (err) {
    res.status(401).json({ error: err.message });
  }
});

/**
 * Dev-only login bypass so the app and tests can run without Google
 * credentials. HARD-DISABLED unless ALLOW_DEV_LOGIN=1 — never set that
 * in production. Domain restriction is still enforced.
 */
app.post("/auth/dev", (req, res) => {
  if (process.env.ALLOW_DEV_LOGIN !== "1") return res.status(404).end();
  const email = String(req.body.email || "");
  if (auth.domainOf(email) !== auth.ALLOWED_DOMAIN) {
    return res.status(401).json({ error: `Only ${auth.ALLOWED_DOMAIN} accounts can use this app.` });
  }
  finishLogin(res, auth.userKeyFromEmail(email));
});

function finishLogin(res, userKey) {
  const ban = db.getActiveBan(userKey);
  if (ban) {
    return res.status(403).json({
      error: "This account is banned.",
      until: ban.expires_at, // null = permanent
    });
  }
  db.touchUser(userKey);
  const token = auth.issueSessionToken(userKey);
  res.setHeader(
    "Set-Cookie",
    `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${auth.SESSION_DAYS * 86400}` +
      (IS_PROD ? "; Secure" : "")
  );
  res.json({ ok: true });
}

// ---------------------------------------------------------------------------
// Socket auth middleware — no valid session, no socket.
// ---------------------------------------------------------------------------
io.use((socket, next) => {
  const userKey = auth.userKeyFromRequest(socket.request);
  if (!userKey) return next(new Error("unauthorized"));
  const ban = db.getActiveBan(userKey);
  if (ban) return next(new Error("banned"));
  socket.data.userKey = userKey;
  next();
});

// ---------------------------------------------------------------------------
// In-memory chat state (deliberately not persisted)
// ---------------------------------------------------------------------------
const queue = [];                 // [{ socketId, userKey, interests, joinedAt }]
const partners = new Map();       // socketId -> socketId
const pairState = new Map();      // pairId -> { startedAt, sharedTags, messageCount, buffer: [...] }
const recentPartners = new Map(); // userKey -> [userKey,...] last N chat partners

function pairIdFor(a, b) {
  return [a, b].sort().join("|");
}

function rememberPartner(userKey, partnerKey) {
  const list = recentPartners.get(userKey) || [];
  list.unshift(partnerKey);
  recentPartners.set(userKey, list.slice(0, RECENT_PARTNER_MEMORY));
}

function isRecentPair(keyA, keyB) {
  return (
    (recentPartners.get(keyA) || []).includes(keyB) ||
    (recentPartners.get(keyB) || []).includes(keyA)
  );
}

function normalizeInterests(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw.map((s) => String(s).trim().toLowerCase()).filter((s) => s && s.length <= 30)
  )].slice(0, 10);
}

function commonInterests(a, b) {
  return a.filter((i) => b.includes(i));
}

/**
 * Queue scan: prefer a shared-interest partner, fall back to anyone —
 * but always skip anyone we chatted with in the last N sessions, and
 * skip other sockets belonging to the same person (two tabs).
 */
function pickPartnerIndex(seeker) {
  const eligible = (w) =>
    w.userKey !== seeker.userKey && !isRecentPair(w.userKey, seeker.userKey);

  if (seeker.interests.length > 0) {
    const i = queue.findIndex(
      (w) => eligible(w) && commonInterests(w.interests, seeker.interests).length > 0
    );
    if (i !== -1) return i;
  }
  return queue.findIndex(eligible);
}

function removeFromQueue(socketId) {
  const i = queue.findIndex((w) => w.socketId === socketId);
  if (i !== -1) queue.splice(i, 1);
}

function endPair(socket, endedBy) {
  const partnerId = partners.get(socket.id);
  if (!partnerId) return;

  const pid = pairIdFor(socket.id, partnerId);
  const state = pairState.get(pid);
  const partnerSocket = io.sockets.sockets.get(partnerId);

  partners.delete(socket.id);
  partners.delete(partnerId);
  pairState.delete(pid);

  if (state) {
    db.logMatch({
      keyA: socket.data.userKey,
      keyB: partnerSocket ? partnerSocket.data.userKey : "unknown",
      sharedTags: state.sharedTags,
      startedAt: state.startedAt,
      messageCount: state.messageCount,
      endedBy,
    });
  }
  if (partnerSocket) partnerSocket.emit("partner-left");
}

// Sliding-window rate limiter, per socket per action.
function makeLimiter(limit, windowMs) {
  const hits = [];
  return () => {
    const now = Date.now();
    while (hits.length && hits[0] <= now - windowMs) hits.shift();
    if (hits.length >= limit) return false;
    hits.push(now);
    return true;
  };
}

// ---------------------------------------------------------------------------
// Socket wiring
// ---------------------------------------------------------------------------
io.on("connection", (socket) => {
  io.emit("online-count", io.engine.clientsCount);

  const allowMessage = makeLimiter(MSG_BURST, MSG_WINDOW_MS);
  const allowFind = makeLimiter(FIND_LIMIT, FIND_WINDOW_MS);

  socket.on("find", (payload = {}) => {
    if (!allowFind()) return socket.emit("rate-limited", "Slow down — too many searches.");

    removeFromQueue(socket.id);
    endPair(socket, "next");

    const seeker = {
      socketId: socket.id,
      userKey: socket.data.userKey,
      interests: normalizeInterests(payload.interests),
      joinedAt: Date.now(),
    };

    const idx = pickPartnerIndex(seeker);
    if (idx === -1) {
      queue.push(seeker);
      return socket.emit("waiting");
    }

    const waiting = queue.splice(idx, 1)[0];
    const partnerSocket = io.sockets.sockets.get(waiting.socketId);
    if (!partnerSocket || !partnerSocket.connected) {
      queue.push(seeker);
      return socket.emit("waiting");
    }

    const shared = commonInterests(waiting.interests, seeker.interests);
    partners.set(socket.id, waiting.socketId);
    partners.set(waiting.socketId, socket.id);
    pairState.set(pairIdFor(socket.id, waiting.socketId), {
      startedAt: Date.now(),
      sharedTags: shared,
      messageCount: 0,
      buffer: [], // rolling evidence buffer, RAM only, dies with the pair
    });
    rememberPartner(seeker.userKey, waiting.userKey);
    rememberPartner(waiting.userKey, seeker.userKey);

    partnerSocket.emit("matched", { commonInterests: shared });
    socket.emit("matched", { commonInterests: shared });
  });

  socket.on("message", (text) => {
    const partnerId = partners.get(socket.id);
    if (!partnerId) return;
    if (!allowMessage()) return socket.emit("rate-limited", "You're sending messages too fast.");

    const clean = String(text).slice(0, 2000);
    const state = pairState.get(pairIdFor(socket.id, partnerId));
    if (state) {
      state.messageCount++;
      state.buffer.push({ from: socket.data.userKey.slice(0, 8), text: clean, ts: Date.now() });
      if (state.buffer.length > EVIDENCE_MESSAGES) state.buffer.shift();
    }
    io.to(partnerId).emit("message", clean);
  });

  socket.on("typing", (isTyping) => {
    const partnerId = partners.get(socket.id);
    if (partnerId) io.to(partnerId).emit("typing", !!isTyping);
  });

  socket.on("report", () => {
    const partnerId = partners.get(socket.id);
    if (!partnerId) return;
    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (!partnerSocket) return;

    const reportedKey = partnerSocket.data.userKey;
    const state = pairState.get(pairIdFor(socket.id, partnerId));

    db.addReport(socket.data.userKey, reportedKey, {
      messages: state ? state.buffer : [],
      reportedPrefix: reportedKey.slice(0, 8),
    });

    const n = db.countRecentReporters(reportedKey, REPORT_WINDOW_MS);
    if (n >= REPORT_THRESHOLD && !db.getActiveBan(reportedKey)) {
      db.banUser(reportedKey, `auto: ${n} distinct reports in window`, AUTO_BAN_MS);
      partnerSocket.emit("banned");
      partnerSocket.disconnect(true);
    }
    endPair(socket, "report");
  });

  socket.on("next", () => {
    endPair(socket, "next");
    removeFromQueue(socket.id);
  });

  socket.on("stop", () => {
    endPair(socket, "stop");
    removeFromQueue(socket.id);
  });

  socket.on("disconnect", () => {
    endPair(socket, "disconnect");
    removeFromQueue(socket.id);
    io.emit("online-count", io.engine.clientsCount);
  });
});

server.listen(PORT, () => {
  console.log(`campus-chat on http://localhost:${PORT} (domain: ${auth.ALLOWED_DOMAIN})`);
});

module.exports = { server }; // for tests
