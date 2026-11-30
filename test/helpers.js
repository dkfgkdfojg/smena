'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSmenaServer } = require('../src/server');
const auth = require('../src/auth');
const { utcToLocal } = require('../src/time');

const OWNER_PASSWORD = 'owner-password-123';
let seq = 0;

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `smena-test-${process.pid}-${seq++}-`));
}

async function startServer(opts = {}) {
  const dir = opts.dir || makeTempDir();
  const clock = opts.clock || (() => Date.parse('2026-06-01T06:00:00Z'));
  const srv = createSmenaServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    quiet: true,
    clock,
  });
  let owner = srv.db
    .prepare("SELECT id, username, role FROM users WHERE username=?")
    .get(opts.ownerUsername || 'owner');
  if (!owner) {
    owner = auth.createUser(srv.db, {
      username: opts.ownerUsername || 'owner',
      password: opts.ownerPassword || OWNER_PASSWORD,
      role: 'owner',
    });
  }
  srv.db
    .prepare('UPDATE locations SET timezone=? WHERE id=1')
    .run(opts.timezone || 'Europe/Moscow');
  srv.db
    .prepare('UPDATE settings SET default_timezone=?, turnaround_minutes=? WHERE id=1')
    .run(opts.timezone || 'Europe/Moscow', opts.turnaroundMinutes || 0);
  await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  return {
    srv,
    db: srv.db,
    dir,
    base,
    owner,
    clock,
    async close() {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function http(base, pathname, options = {}) {
  const {
    method = 'GET',
    body,
    cookie,
    csrf,
    origin,
    idempotencyKey,
    headers = {},
  } = options;
  const h = { Accept: 'application/json', ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  if (csrf) h['X-CSRF-Token'] = csrf;
  if (idempotencyKey) h['Idempotency-Key'] = idempotencyKey;
  const mutation = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method);
  if (mutation && origin !== null) h.Origin = origin || base;
  const res = await fetch(base + pathname, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  if ((res.headers.get('content-type') || '').includes('application/json') && text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const setCookie =
    setCookies[0] || (res.headers.get('set-cookie') ? res.headers.get('set-cookie') : null);
  return { status: res.status, json, text, headers: res.headers, setCookie };
}

function cookieFromSetCookie(setCookie) {
  if (!setCookie) return null;
  return setCookie.split(';')[0];
}

async function getCsrf(base) {
  const res = await http(base, '/api/v1/auth/csrf');
  return {
    cookie: cookieFromSetCookie(res.setCookie),
    csrf: res.json ? res.json.csrf_token : null,
    res,
  };
}

async function login(base, username, password) {
  const pre = await getCsrf(base);
  const res = await http(base, '/api/v1/auth/login', {
    method: 'POST',
    body: { username, password },
    cookie: pre.cookie,
    csrf: pre.csrf,
  });
  if (res.status !== 200) {
    return { ...pre, res, ok: false };
  }
  return {
    cookie: cookieFromSetCookie(res.setCookie) || pre.cookie,
    csrf: res.json.csrf_token,
    user: res.json.user,
    res,
    ok: true,
  };
}

async function createClient(base, session, name = 'Клиент Тестовый', extra = {}) {
  const res = await http(base, '/api/v1/clients', {
    method: 'POST',
    body: { name, kind: 'person', phone: '+7 900 000-00-00', consent: true, ...extra },
    cookie: session.cookie,
    csrf: session.csrf,
  });
  if (res.status !== 201) throw new Error(`createClient failed: ${res.status} ${res.text}`);
  return res.json.client;
}

async function createUnit(base, session, overrides = {}) {
  const body = {
    location_id: 1,
    inventory_no: overrides.inventory_no || `ИНВ-${seq++}`,
    model: overrides.model || 'Перфоратор Тест',
    category: overrides.category || 'Электроинструмент',
    serial_no: overrides.serial_no || `SN-${seq++}`,
    price_per_day_cents: overrides.price_per_day_cents ?? 100000,
    deposit_cents: overrides.deposit_cents ?? 500000,
    ...overrides,
  };
  const res = await http(base, '/api/v1/units', {
    method: 'POST',
    body,
    cookie: session.cookie,
    csrf: session.csrf,
  });
  if (res.status !== 201) throw new Error(`createUnit failed: ${res.status} ${res.text}`);
  return res.json.unit;
}

async function createBooking(base, session, body) {
  return http(base, '/api/v1/bookings', {
    method: 'POST',
    body,
    cookie: session.cookie,
    csrf: session.csrf,
  });
}

function localDate(clockMs, tz = 'Europe/Moscow') {
  return utcToLocal(new Date(clockMs).toISOString(), tz).date;
}

module.exports = {
  OWNER_PASSWORD,
  makeTempDir,
  startServer,
  http,
  login,
  getCsrf,
  cookieFromSetCookie,
  createClient,
  createUnit,
  createBooking,
  localDate,
};
