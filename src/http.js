'use strict';

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function securityHeaders(res, { html = false } = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
      "script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; " +
      "form-action 'self'; connect-src 'self'",
  );
  res.setHeader('Cache-Control', html ? 'no-store' : 'no-store');
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function sendError(res, err) {
  const status = err.status || 500;
  const code = err.code || (status === 500 ? 'internal_error' : 'error');
  const payload = {
    ok: false,
    error: {
      code,
      message: status === 500 && !err.expose ? 'Внутренняя ошибка сервера' : err.message,
      fields: err.fields || {},
      ...err.extra,
    },
  };
  if (status === 500 && !err.expose) {
    payload.error.request_id = err.requestId || undefined;
  }
  sendJson(res, status, payload);
}

function sendOk(res, status, data = {}) {
  sendJson(res, status, { ok: true, ...data });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, 'payload_too_large', 'Тело запроса слишком большое'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!done) reject(e);
    });
  });
}

async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Некорректный JSON');
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && !(name in out)) {
      try {
        out[name] = decodeURIComponent(value);
      } catch {
        out[name] = value;
      }
    }
  }
  return out;
}

function serializeCookie(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${opts.path || '/'}`);
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
  if (opts.secure) parts.push('Secure');
  return parts.join('; ');
}

function clientIp(req) {
  return (req.socket && req.socket.remoteAddress) || '';
}

function isLoopbackHostname(hostname) {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(hostname).toLowerCase());
}

function originAllowed(req, config) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (config.origin) return origin === config.origin;
  const host = req.headers.host;
  if (!host) return false;
  try {
    const u = new URL(origin);
    if (!isLoopbackHostname(u.hostname)) return false;
    return u.host === host;
  } catch {
    return false;
  }
}

function escapeHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseLimit(query, def = 50, max = 200) {
  const raw = Number(query.get('limit'));
  if (!Number.isFinite(raw)) return def;
  return Math.max(1, Math.min(max, Math.trunc(raw)));
}

module.exports = {
  HttpError,
  securityHeaders,
  sendJson,
  sendError,
  sendOk,
  readBody,
  readJson,
  parseCookies,
  serializeCookie,
  clientIp,
  originAllowed,
  escapeHtml,
  parseLimit,
};
