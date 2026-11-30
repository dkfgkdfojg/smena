'use strict';

const crypto = require('node:crypto');
const { nowIso } = require('./time');

const SCRYPT_N = 2 ** 14;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const MIN_PASSWORD_LENGTH = 12;

function scryptHash(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function scryptVerify(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    const actual = crypto.scryptSync(String(password), salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: 128 * 1024 * 1024,
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    const err = new Error(`Пароль должен быть не короче ${MIN_PASSWORD_LENGTH} символов`);
    err.status = 422;
    err.code = 'weak_password';
    return err;
  }
  return null;
}

function createUser(db, { username, password, role = 'operator', mustChangePassword = 0 }) {
  const uname = String(username || '').trim();
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(uname)) {
    const err = new Error('Имя пользователя: 3–40 символов, латиница, цифры, . _ -');
    err.status = 422;
    err.code = 'invalid_username';
    throw err;
  }
  if (!['owner', 'operator', 'viewer'].includes(role)) {
    const err = new Error('Неизвестная роль');
    err.status = 422;
    err.code = 'invalid_role';
    throw err;
  }
  const weak = validatePassword(password);
  if (weak) throw weak;
  const exists = db.prepare('SELECT id FROM users WHERE username=?').get(uname);
  if (exists) {
    const err = new Error('Пользователь уже существует');
    err.status = 409;
    err.code = 'user_exists';
    throw err;
  }
  const now = nowIso();
  const info = db
    .prepare(
      `INSERT INTO users(username, password_hash, role, active, must_change_password, created_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .run(uname, scryptHash(password), role, mustChangePassword ? 1 : 0, now);
  return db.prepare('SELECT id, username, role, active, must_change_password, created_at FROM users WHERE id=?').get(info.lastInsertRowid);
}

function setUserPassword(db, userId, password, { mustChange = 0 } = {}) {
  const weak = validatePassword(password);
  if (weak) throw weak;
  db.prepare('UPDATE users SET password_hash=?, must_change_password=? WHERE id=?').run(
    scryptHash(password),
    mustChange ? 1 : 0,
    userId,
  );
  revokeUserSessions(db, userId);
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    active: Boolean(user.active),
    must_change_password: Boolean(user.must_change_password),
    last_login_at: user.last_login_at || null,
  };
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function createSession(db, config, { userId = null, ip = null, userAgent = null, anonymous = false } = {}) {
  const token = newToken();
  const csrf = newToken();
  const nowMs = Date.now();
  const idle = anonymous ? config.anonymousTimeoutMs : config.idleTimeoutMs;
  const absolute = anonymous ? config.anonymousTimeoutMs : config.absoluteTimeoutMs;
  const now = nowIso();
  const info = db
    .prepare(
      `INSERT INTO sessions(token_hash, csrf_token, user_id, created_at, last_seen_at,
        expires_at, absolute_expires_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sha256(token),
      csrf,
      userId,
      now,
      now,
      new Date(nowMs + idle).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      new Date(nowMs + absolute).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      ip,
      userAgent ? String(userAgent).slice(0, 500) : null,
    );
  return {
    id: Number(info.lastInsertRowid),
    token,
    csrf,
    tokenHash: sha256(token),
  };
}

function revokeSessionByToken(db, token) {
  if (!token) return;
  db.prepare('UPDATE sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL').run(
    nowIso(),
    sha256(token),
  );
}

function revokeSessionById(db, id) {
  db.prepare('UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(nowIso(), id);
}

function revokeUserSessions(db, userId) {
  db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(nowIso(), userId);
}

function getSession(db, token, config = {}) {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.*, u.username, u.role AS user_role, u.active AS user_active,
              u.must_change_password, u.last_login_at
       FROM sessions s LEFT JOIN users u ON u.id = s.user_id
       WHERE s.token_hash=?`,
    )
    .get(sha256(token));
  if (!row) return null;
  const now = Date.now();
  const expires = Date.parse(row.expires_at);
  const absolute = Date.parse(row.absolute_expires_at);
  if (row.revoked_at || now >= expires || now >= absolute) {
    if (!row.revoked_at) revokeSessionById(db, row.id);
    return null;
  }
  const idleMs =
    row.user_id == null
      ? config.anonymousTimeoutMs ?? 10 * 60 * 1000
      : config.idleTimeoutMs ?? 12 * 60 * 60 * 1000;
  const nextExpires = Math.min(now + idleMs, absolute);
  const nextExpiresIso = new Date(nextExpires).toISOString().replace(/\.\d{3}Z$/, 'Z');
  if (nextExpires > expires || now - Date.parse(row.last_seen_at) > 60_000) {
    db.prepare('UPDATE sessions SET last_seen_at=?, expires_at=? WHERE id=?').run(nowIso(), nextExpiresIso, row.id);
  }
  let user = null;
  if (row.user_id) {
    if (!row.user_active) return null;
    user = {
      id: row.user_id,
      username: row.username,
      role: row.user_role,
      active: Boolean(row.user_active),
      must_change_password: Boolean(row.must_change_password),
      last_login_at: row.last_login_at,
    };
  }
  return {
    session: {
      id: row.id,
      user_id: row.user_id,
      csrf_token: row.csrf_token,
      created_at: row.created_at,
      expires_at: nextExpiresIso,
      absolute_expires_at: row.absolute_expires_at,
      ip: row.ip,
    },
    user,
  };
}

function csrfMatches(expected, provided) {
  if (!expected || !provided || typeof provided !== 'string') return false;
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(provided));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function recordLoginAttempt(db, { username, ip, success }) {
  db.prepare('INSERT INTO login_attempts(username, ip, at, success) VALUES (?, ?, ?, ?)').run(
    String(username || '').slice(0, 200),
    String(ip || ''),
    nowIso(),
    success ? 1 : 0,
  );
}

function recentFailedLogins(db, { username, ip, windowMs }) {
  const since = new Date(Date.now() - windowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM login_attempts
       WHERE username=? AND ip=? AND success=0 AND at > ?`,
    )
    .get(String(username || '').slice(0, 200), String(ip || ''), since);
  return Number(row.n);
}

function clearFailedLogins(db, { username, ip }) {
  db.prepare('DELETE FROM login_attempts WHERE username=? AND ip=? AND success=0').run(
    String(username || '').slice(0, 200),
    String(ip || ''),
  );
}

function cleanupExpired(db) {
  const now = nowIso();
  db.prepare('DELETE FROM sessions WHERE absolute_expires_at < ?').run(now);
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  db.prepare('DELETE FROM login_attempts WHERE at < ?').run(old);
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  scryptHash,
  scryptVerify,
  validatePassword,
  createUser,
  setUserPassword,
  publicUser,
  sha256,
  newToken,
  createSession,
  getSession,
  revokeSessionByToken,
  revokeUserSessions,
  csrfMatches,
  recordLoginAttempt,
  recentFailedLogins,
  clearFailedLogins,
  cleanupExpired,
};
