/**
 * db.js — persistence layer. Uses Node 22's built-in SQLite (node:sqlite).
 *
 * Privacy design: we NEVER store email addresses. Users are identified by
 * userKey = HMAC-SHA256(email, PEPPER). Same email always yields the same
 * key (so bans stick), but the key cannot be reversed to an email, even by
 * the operator, even if the database file leaks.
 */
const { DatabaseSync } = require("node:sqlite");
const path = require("path");

const DB_PATH = process.env.DB_PATH || path.join(__dirname, "campus-chat.db");
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS users (
    user_key    TEXT PRIMARY KEY,
    created_at  INTEGER NOT NULL,
    last_seen   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bans (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_key    TEXT NOT NULL,
    reason      TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER,              -- NULL = permanent
    created_by  TEXT NOT NULL         -- 'auto' | 'admin'
  );
  CREATE INDEX IF NOT EXISTS idx_bans_user ON bans(user_key);

  CREATE TABLE IF NOT EXISTS reports (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_key TEXT NOT NULL,
    reported_key TEXT NOT NULL,
    evidence     TEXT NOT NULL,       -- JSON: last N messages of the session
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reports_reported ON reports(reported_key, created_at);

  -- One row per finished chat session. This is also the ML training log:
  -- duration + message_count are the implicit match-quality label.
  CREATE TABLE IF NOT EXISTS matches (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    key_a         TEXT NOT NULL,
    key_b         TEXT NOT NULL,
    shared_tags   TEXT NOT NULL,      -- JSON array of common interests
    started_at    INTEGER NOT NULL,
    ended_at      INTEGER NOT NULL,
    message_count INTEGER NOT NULL,
    ended_by      TEXT NOT NULL       -- 'next' | 'stop' | 'disconnect' | 'report'
  );
`);

const stmts = {
  upsertUser: db.prepare(`
    INSERT INTO users (user_key, created_at, last_seen) VALUES (?, ?, ?)
    ON CONFLICT(user_key) DO UPDATE SET last_seen = excluded.last_seen
  `),
  activeBan: db.prepare(`
    SELECT reason, expires_at FROM bans
    WHERE user_key = ? AND (expires_at IS NULL OR expires_at > ?)
    ORDER BY expires_at IS NULL DESC, expires_at DESC LIMIT 1
  `),
  insertBan: db.prepare(`
    INSERT INTO bans (user_key, reason, created_at, expires_at, created_by)
    VALUES (?, ?, ?, ?, ?)
  `),
  insertReport: db.prepare(`
    INSERT INTO reports (reporter_key, reported_key, evidence, created_at)
    VALUES (?, ?, ?, ?)
  `),
  distinctRecentReporters: db.prepare(`
    SELECT COUNT(DISTINCT reporter_key) AS n FROM reports
    WHERE reported_key = ? AND created_at > ?
  `),
  insertMatch: db.prepare(`
    INSERT INTO matches (key_a, key_b, shared_tags, started_at, ended_at, message_count, ended_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `),
};

module.exports = {
  touchUser(userKey) {
    const now = Date.now();
    stmts.upsertUser.run(userKey, now, now);
  },

  /** Returns { reason, expires_at } if the user is currently banned, else undefined. */
  getActiveBan(userKey) {
    return stmts.activeBan.get(userKey, Date.now());
  },

  banUser(userKey, reason, durationMs, createdBy = "auto") {
    const now = Date.now();
    stmts.insertBan.run(userKey, reason, now, durationMs ? now + durationMs : null, createdBy);
  },

  addReport(reporterKey, reportedKey, evidenceObj) {
    stmts.insertReport.run(reporterKey, reportedKey, JSON.stringify(evidenceObj), Date.now());
  },

  /** Distinct reporters against this user within the window (ms). */
  countRecentReporters(reportedKey, windowMs) {
    return stmts.distinctRecentReporters.get(reportedKey, Date.now() - windowMs).n;
  },

  logMatch({ keyA, keyB, sharedTags, startedAt, messageCount, endedBy }) {
    stmts.insertMatch.run(
      keyA, keyB, JSON.stringify(sharedTags), startedAt, Date.now(), messageCount, endedBy
    );
  },

  _db: db, // exposed for tests
};
