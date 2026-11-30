'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  HttpError,
  securityHeaders,
  sendJson,
  sendError,
  sendOk,
  readJson,
  parseCookies,
  serializeCookie,
  clientIp,
  originAllowed,
  parseLimit,
} = require('./http');
const { nowIso, isValidTimeZone, isValidDate, localDateTimeToUtc, utcToLocal } = require('./time');
const auth = require('./auth');
const bookings = require('./services/bookings');
const reports = require('./services/reports');
const docs = require('./services/documents');
const { audit, parseJson, withImmediate } = require('./db');
const { backupDatabase, uploadsBackupDir } = require('./db');

const API = '/api/v1';

function createApp({ db, config, clock }) {
  const now = () => nowIso(clock);
  const csrfRate = new Map();

  function csrfRateLimited(ip) {
    const nowMs = Date.now();
    const windowMs = config.csrfWindowMs || 60 * 1000;
    const max = config.csrfMaxRequests || 20;
    const entry = csrfRate.get(ip);
    if (!entry || nowMs - entry.start >= windowMs) {
      csrfRate.set(ip, { start: nowMs, count: 1 });
      return false;
    }
    entry.count += 1;
    return entry.count > max;
  }

  function setSessionCookie(res, token, maxAgeSeconds) {
    res.setHeader(
      'Set-Cookie',
      serializeCookie(config.sessionCookie, token, {
        path: '/',
        httpOnly: true,
        sameSite: 'Strict',
        secure: config.cookieSecure,
        maxAge: maxAgeSeconds,
      }),
    );
  }

  function clearSessionCookie(res) {
    res.setHeader(
      'Set-Cookie',
      serializeCookie(config.sessionCookie, '', {
        path: '/',
        httpOnly: true,
        sameSite: 'Strict',
        secure: config.cookieSecure,
        maxAge: 0,
      }),
    );
  }

  function requireUser(ctx) {
    if (!ctx.user) throw new HttpError(401, 'unauthorized', 'Требуется вход');
    return ctx.user;
  }

  function requireRole(ctx, ...roles) {
    const user = requireUser(ctx);
    if (!roles.includes(user.role)) {
      throw new HttpError(403, 'forbidden', 'Недостаточно прав');
    }
    return user;
  }

  function requireWriter(ctx) {
    const user = requireUser(ctx);
    if (user.role === 'viewer') throw new HttpError(403, 'forbidden', 'Роль viewer не может изменять данные');
    return user;
  }

  function userLocations(user) {
    if (!user) return [];
    if (user.role === 'owner') return db.prepare('SELECT id, name, timezone FROM locations ORDER BY id').all();
    return db
      .prepare(
        `SELECT l.id, l.name, l.timezone FROM user_locations ul
         JOIN locations l ON l.id=ul.location_id WHERE ul.user_id=? ORDER BY l.id`,
      )
      .all(user.id);
  }

  function canAccessLocation(user, locationId) {
    if (!user) return false;
    if (user.role === 'owner') return true;
    const assigned = db.prepare('SELECT location_id FROM user_locations WHERE user_id=?').all(user.id);
    if (!assigned.length) return false;
    return assigned.some((r) => r.location_id === Number(locationId));
  }

  function accessibleLocationIds(user) {
    if (!user || user.role === 'owner') return null;
    return db
      .prepare('SELECT location_id FROM user_locations WHERE user_id=?')
      .all(user.id)
      .map((r) => r.location_id);
  }

  function assertLocation(user, locationId) {
    if (!canAccessLocation(user, locationId)) {
      throw new HttpError(404, 'not_found', 'Объект не найден');
    }
  }

  function settingsPublic() {
    const s = db.prepare('SELECT * FROM settings WHERE id=1').get();
    return {
      org_name: s.org_name,
      inn: s.inn,
      address: s.address,
      phone: s.phone,
      default_timezone: s.default_timezone,
      currency: s.currency,
      working_hours: parseJson(s.working_hours_json, {}),
      turnaround_minutes: s.turnaround_minutes,
      booking_horizon_days: s.booking_horizon_days,
      updated_at: s.updated_at,
    };
  }

  function clientRow(row) {
    return {
      ...row,
      id: Number(row.id),
      consent_at: row.consent_at || null,
      archived_at: row.archived_at || null,
    };
  }

  function unitRow(row) {
    return { ...row, id: Number(row.id), components_count: row.components_count ?? undefined };
  }

  function idempotency(ctx, endpoint, body, fn) {
    const key = ctx.req.headers['idempotency-key'];
    if (!key) {
      throw new HttpError(400, 'idempotency_key_required', 'Для этой операции нужен заголовок Idempotency-Key');
    }
    if (String(key).length > 200) throw new HttpError(422, 'invalid_idempotency_key', 'Слишком длинный Idempotency-Key');
    const requestHash = crypto
      .createHash('sha256')
      .update(endpoint + ':' + JSON.stringify(body || {}))
      .digest('hex');
    const row = db
      .prepare('SELECT * FROM idempotency_keys WHERE key=? AND user_id=? AND endpoint=?')
      .get(String(key), ctx.user.id, endpoint);
    if (row) {
      if (row.request_hash !== requestHash) {
        throw new HttpError(409, 'idempotency_conflict', 'Idempotency-Key уже использован с другим запросом');
      }
      const stored = JSON.parse(row.response_json);
      return {
        replay: stored && stored.ok === undefined ? { ok: true, ...stored } : stored,
        status: row.status_code,
      };
    }
    const result = fn();
    const response = { ok: true, ...result };
    db.prepare(
      `INSERT INTO idempotency_keys(key, user_id, endpoint, request_hash, status_code, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(String(key), ctx.user.id, endpoint, requestHash, 200, JSON.stringify(response), now());
    db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(
      new Date(Date.parse(now()) - 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    );
    return { replay: null, result };
  }

  function bookingOr404(id, user) {
    const booking = bookings.getBooking(db, Number(id));
    if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
    assertLocation(user, booking.location_id);
    return booking;
  }

  function unitOr404(id, user) {
    const unit = db.prepare('SELECT * FROM units WHERE id=?').get(Number(id));
    if (!unit) throw new HttpError(404, 'unit_not_found', 'Единица не найдена');
    assertLocation(user, unit.location_id);
    return unit;
  }

  function clientOr404(id, user) {
    const client = db.prepare('SELECT * FROM clients WHERE id=?').get(Number(id));
    if (!client) throw new HttpError(404, 'client_not_found', 'Клиент не найден');
    if (client.location_id == null) {
      if (user.role !== 'owner') throw new HttpError(404, 'not_found', 'Объект не найден');
    } else {
      assertLocation(user, client.location_id);
    }
    return client;
  }

  function clientHistory(clientId, user) {
    const rows = db
      .prepare('SELECT * FROM bookings WHERE client_id=? ORDER BY start_at DESC LIMIT 100')
      .all(clientId);
    return rows
      .filter((b) => canAccessLocation(user, b.location_id))
      .map((b) => ({
        ...b,
        start_local: `${b.start_local_date} ${b.start_local_time}`,
        end_local: `${b.end_local_date} ${b.end_local_time}`,
        flags: bookings.bookingFlags(db, b),
      }));
  }

  function requireActiveBookingForMutation(id, user) {
    const booking = bookingOr404(id, user);
    return booking;
  }

  async function handleAuth(ctx, method, pathname) {
    if (method === 'GET' && pathname === `${API}/auth/csrf`) {
      if (csrfRateLimited(clientIp(ctx.req))) {
        throw new HttpError(429, 'too_many_requests', 'Слишком много запросов. Попробуйте позже');
      }
      let state = ctx.state;
      if (!state) {
        const created = auth.createSession(db, config, {
          ip: clientIp(ctx.req),
          userAgent: ctx.req.headers['user-agent'],
          anonymous: true,
        });
        setSessionCookie(resOf(ctx), created.token, Math.floor(config.anonymousTimeoutMs / 1000));
        state = { session: { csrf_token: created.csrf, expires_at: null }, user: null };
      }
      return sendOk(ctx.res, 200, {
        csrf_token: state.session.csrf_token,
        user: state.user ? auth.publicUser(state.user) : null,
      });
    }
    if (method === 'POST' && pathname === `${API}/auth/login`) {
      const body = await readJson(ctx.req, config.maxBodyBytes);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const ip = clientIp(ctx.req);
      const failures = auth.recentFailedLogins(db, {
        username,
        ip,
        windowMs: config.loginWindowMs,
      });
      if (failures >= config.loginMaxAttempts) {
        throw new HttpError(429, 'too_many_attempts', 'Слишком много неудачных попыток. Попробуйте позже');
      }
      const row = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(username);
      const ok = row && auth.scryptVerify(password, row.password_hash);
      if (!ok) {
        auth.recordLoginAttempt(db, { username, ip, success: false });
        throw new HttpError(401, 'invalid_credentials', 'Неверный логин или пароль');
      }
      auth.clearFailedLogins(db, { username, ip });
      auth.recordLoginAttempt(db, { username, ip, success: true });
      auth.revokeSessionByToken(db, ctx.token);
      auth.revokeUserSessions(db, row.id);
      const created = auth.createSession(db, config, {
        userId: row.id,
        ip,
        userAgent: ctx.req.headers['user-agent'],
      });
      db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now(), row.id);
      setSessionCookie(resOf(ctx), created.token, Math.floor(config.absoluteTimeoutMs / 1000));
      audit(db, {
        actorId: row.id,
        action: 'auth.login',
        entityType: 'user',
        entityId: row.id,
        ip,
        at: now(),
      });
      auth.cleanupExpired(db);
      return sendOk(ctx.res, 200, {
        user: auth.publicUser({ ...row, active: 1 }),
        csrf_token: created.csrf,
      });
    }
    if (method === 'POST' && pathname === `${API}/auth/logout`) {
      const user = requireUser(ctx);
      auth.revokeSessionByToken(db, ctx.token);
      clearSessionCookie(resOf(ctx));
      audit(db, {
        actorId: user.id,
        action: 'auth.logout',
        entityType: 'user',
        entityId: user.id,
        ip: clientIp(ctx.req),
        at: now(),
      });
      return sendOk(ctx.res, 200, {});
    }
    if (method === 'GET' && pathname === `${API}/auth/me`) {
      const user = requireUser(ctx);
      return sendOk(ctx.res, 200, {
        user: auth.publicUser(user),
        csrf_token: ctx.state.session.csrf_token,
        settings: settingsPublic(),
        locations: userLocations(user),
      });
    }
    if (method === 'POST' && pathname === `${API}/auth/password`) {
      const user = requireUser(ctx);
      const body = await readJson(ctx.req, config.maxBodyBytes);
      const row = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
      if (!auth.scryptVerify(String(body.current_password || ''), row.password_hash)) {
        throw new HttpError(401, 'invalid_credentials', 'Текущий пароль неверен');
      }
      auth.setUserPassword(db, user.id, body.new_password);
      auth.revokeSessionByToken(db, ctx.token);
      const created = auth.createSession(db, config, {
        userId: user.id,
        ip: clientIp(ctx.req),
        userAgent: ctx.req.headers['user-agent'],
      });
      setSessionCookie(resOf(ctx), created.token, Math.floor(config.absoluteTimeoutMs / 1000));
      audit(db, {
        actorId: user.id,
        action: 'auth.password_change',
        entityType: 'user',
        entityId: user.id,
        ip: clientIp(ctx.req),
        at: now(),
      });
      return sendOk(ctx.res, 200, { csrf_token: created.csrf });
    }
    return null;
  }

  function resOf(ctx) {
    return ctx.res;
  }

  async function handleClients(ctx, method, pathname, query) {
    const user = requireUser(ctx);
    if (pathname === `${API}/clients` && method === 'GET') {
      const q = query.get('q');
      const limit = parseLimit(query);
      const scope = accessibleLocationIds(user);
      const clauses = [];
      const params = [];
      if (q) {
        clauses.push('(name LIKE ? OR phone LIKE ?)');
        params.push(`%${q}%`, `%${q}%`);
      }
      if (scope) {
        if (!scope.length) return sendOk(ctx.res, 200, { items: [] });
        clauses.push(`location_id IN (${scope.map(() => '?').join(',')})`);
        params.push(...scope);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT * FROM clients ${where} ORDER BY name LIMIT ?`)
        .all(...params, limit);
      return sendOk(ctx.res, 200, { items: rows.map(clientRow) });
    }
    if (pathname === `${API}/clients` && method === 'POST') {
      requireWriter(ctx);
      const body = await readJson(ctx.req, config.maxBodyBytes);
      const name = String(body.name || '').trim();
      if (!name) throw new HttpError(422, 'invalid_client', 'Укажите имя или название', { fields: { name: 'обязательно' } });
      let locationId;
      if (body.location_id !== undefined && body.location_id !== null) {
        locationId = Number(body.location_id);
        if (!Number.isInteger(locationId) || !db.prepare('SELECT id FROM locations WHERE id=?').get(locationId)) {
          throw new HttpError(422, 'location_not_found', 'Точка не найдена');
        }
        assertLocation(user, locationId);
      } else {
        const scope = accessibleLocationIds(user);
        if (!scope) locationId = 1;
        else if (!scope.length) throw new HttpError(404, 'location_not_found', 'Точка не найдена');
        else locationId = scope[0];
      }
      const kind = body.kind === 'company' ? 'company' : 'person';
      const info = db
        .prepare(
          `INSERT INTO clients(location_id, kind, name, phone, email, address, note, consent_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          locationId,
          kind,
          name.slice(0, 200),
          body.phone ? String(body.phone).slice(0, 50) : null,
          body.email ? String(body.email).slice(0, 200) : null,
          body.address ? String(body.address).slice(0, 500) : null,
          body.note ? String(body.note).slice(0, 2000) : null,
          body.consent ? now() : null,
          now(),
          now(),
        );
      const id = Number(info.lastInsertRowid);
      audit(db, {
        actorId: user.id,
        action: 'client.create',
        entityType: 'client',
        entityId: id,
        ip: clientIp(ctx.req),
        at: now(),
      });
      return sendOk(ctx.res, 201, { client: clientRow(db.prepare('SELECT * FROM clients WHERE id=?').get(id)) });
    }
    const m = new RegExp(`^${API}/clients/(\\d+)$`).exec(pathname);
    if (m) {
      const id = Number(m[1]);
      const client = clientOr404(id, user);
      if (method === 'GET') {
        return sendOk(ctx.res, 200, {
          client: clientRow(client),
          bookings: clientHistory(id, user),
        });
      }
      if (method === 'PATCH') {
        requireWriter(ctx);
        const body = await readJson(ctx.req, config.maxBodyBytes);
        const fields = [];
        const params = [];
        const map = { name: 200, phone: 50, email: 200, address: 500, note: 2000 };
        for (const [k, max] of Object.entries(map)) {
          if (body[k] !== undefined) {
            fields.push(`${k}=?`);
            params.push(body[k] === null || body[k] === '' ? null : String(body[k]).slice(0, max));
          }
        }
        if (body.kind !== undefined) {
          fields.push('kind=?');
          params.push(body.kind === 'company' ? 'company' : 'person');
        }
        if (body.consent !== undefined) {
          fields.push('consent_at=?');
          params.push(body.consent ? now() : null);
        }
        if (!fields.length) throw new HttpError(422, 'nothing_to_update', 'Нет полей для изменения');
        fields.push('updated_at=?');
        params.push(now(), id);
        db.prepare(`UPDATE clients SET ${fields.join(', ')} WHERE id=?`).run(...params);
        audit(db, {
          actorId: user.id,
          action: 'client.update',
          entityType: 'client',
          entityId: id,
          ip: clientIp(ctx.req),
          at: now(),
        });
        return sendOk(ctx.res, 200, { client: clientRow(db.prepare('SELECT * FROM clients WHERE id=?').get(id)) });
      }
    }
    return null;
  }

  async function handleUnits(ctx, method, pathname, query) {
    const user = requireUser(ctx);
    if (pathname === `${API}/units` && method === 'GET') {
      const q = query.get('q');
      const status = query.get('status');
      const loc = query.get('location_id');
      const limit = parseLimit(query);
      let rows;
      if (q) {
        rows = db
          .prepare(
            `SELECT * FROM units WHERE (inventory_no LIKE ? OR model LIKE ? OR serial_no LIKE ?)
             ORDER BY inventory_no LIMIT ?`,
          )
          .all(`%${q}%`, `%${q}%`, `%${q}%`, limit);
      } else if (status) {
        rows = db.prepare('SELECT * FROM units WHERE status=? ORDER BY inventory_no LIMIT ?').all(status, limit);
      } else {
        rows = db.prepare('SELECT * FROM units ORDER BY inventory_no LIMIT ?').all(limit);
      }
      rows = rows.filter((u) => canAccessLocation(user, u.location_id) && (!loc || u.location_id === Number(loc)));
      return sendOk(ctx.res, 200, { items: rows.map(unitRow) });
    }
    if (pathname === `${API}/units` && method === 'POST') {
      requireRole(ctx, 'owner');
      const body = await readJson(ctx.req, config.maxBodyBytes);
      const locationId = Number(body.location_id || 1);
      const location = db.prepare('SELECT * FROM locations WHERE id=?').get(locationId);
      if (!location) throw new HttpError(422, 'location_not_found', 'Точка не найдена');
      const inventoryNo = String(body.inventory_no || '').trim();
      const model = String(body.model || '').trim();
      if (!inventoryNo || !model) {
        throw new HttpError(422, 'invalid_unit', 'Нужны инвентарный номер и модель', {
          fields: { inventory_no: !inventoryNo ? 'обязательно' : undefined, model: !model ? 'обязательно' : undefined },
        });
      }
      const price = Number(body.price_per_day_cents);
      const deposit = Number(body.deposit_cents);
      if (!Number.isInteger(price) || price < 0 || !Number.isInteger(deposit) || deposit < 0) {
        throw new HttpError(422, 'invalid_money', 'Цены и залог — целые неотрицательные копейки');
      }
      const pm = body.price_mode === 'shift' ? 'shift' : 'day';
      let info;
      try {
        info = db
          .prepare(
            `INSERT INTO units(location_id, inventory_no, model, category, serial_no,
               price_per_day_cents, price_mode, deposit_cents, status, description, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?)`,
          )
          .run(
            locationId,
            inventoryNo.slice(0, 100),
            model.slice(0, 200),
            String(body.category || 'Прочее').slice(0, 100),
            body.serial_no ? String(body.serial_no).slice(0, 200) : null,
            price,
            pm,
            deposit,
            body.description ? String(body.description).slice(0, 2000) : null,
            now(),
            now(),
          );
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          throw new HttpError(409, 'unit_exists', 'Инвентарный номер уже существует на этой точке');
        }
        throw err;
      }
      const id = Number(info.lastInsertRowid);
      db.prepare(
        `INSERT INTO unit_status_history(unit_id, from_status, to_status, actor_id, at, reason)
         VALUES (?, NULL, 'available', ?, ?, 'create')`,
      ).run(id, user.id, now());
      audit(db, {
        actorId: user.id,
        action: 'unit.create',
        entityType: 'unit',
        entityId: id,
        ip: clientIp(ctx.req),
        at: now(),
      });
      return sendOk(ctx.res, 201, { unit: unitRow(db.prepare('SELECT * FROM units WHERE id=?').get(id)) });
    }
    const m = new RegExp(`^${API}/units/(\\d+)$`).exec(pathname);
    if (m) {
      const id = Number(m[1]);
      const unit = unitOr404(id, user);
      if (method === 'GET') {
        return sendOk(ctx.res, 200, {
          unit: unitRow(unit),
          components: db.prepare('SELECT * FROM unit_components WHERE unit_id=? ORDER BY sort, id').all(id),
          history: db
            .prepare(
              `SELECT h.*, u.username AS actor_username FROM unit_status_history h
               LEFT JOIN users u ON u.id=h.actor_id WHERE h.unit_id=? ORDER BY h.at DESC, h.id DESC`,
            )
            .all(id),
          bookings: bookings.listBookings(db, { locationId: unit.location_id, limit: 100 }).filter((b) =>
            b.units.some((x) => x.unit_id === id),
          ),
        });
      }
      if (method === 'PATCH') {
        requireWriter(ctx);
        const body = await readJson(ctx.req, config.maxBodyBytes);
        if (user.role === 'operator') {
          for (const key of ['price_per_day_cents', 'price_mode', 'deposit_cents', 'status']) {
            if (body[key] !== undefined) {
              throw new HttpError(403, 'forbidden', 'Оператор не может менять цены, залог и статус единицы');
            }
          }
        }
        const fields = [];
        const params = [];
        const text = { model: 200, category: 100, serial_no: 200, description: 2000, inventory_no: 100 };
        for (const [k, max] of Object.entries(text)) {
          if (body[k] !== undefined) {
            fields.push(`${k}=?`);
            params.push(body[k] === null || body[k] === '' ? null : String(body[k]).slice(0, max));
          }
        }
        for (const k of ['price_per_day_cents', 'deposit_cents']) {
          if (body[k] !== undefined) {
            const v = Number(body[k]);
            if (!Number.isInteger(v) || v < 0) throw new HttpError(422, 'invalid_money', 'Суммы — целые копейки >= 0');
            fields.push(`${k}=?`);
            params.push(v);
          }
        }
        if (body.price_mode !== undefined) {
          if (!['day', 'shift'].includes(body.price_mode)) throw new HttpError(422, 'invalid_price_mode', 'Недопустимый режим цены');
          fields.push('price_mode=?');
          params.push(body.price_mode);
        }
        if (!fields.length) throw new HttpError(422, 'nothing_to_update', 'Нет полей для изменения');
        fields.push('updated_at=?', 'version=version+1');
        params.push(now(), id);
        try {
          db.prepare(`UPDATE units SET ${fields.join(', ')} WHERE id=?`).run(...params);
        } catch (err) {
          if (String(err.message).includes('UNIQUE')) throw new HttpError(409, 'unit_exists', 'Инвентарный номер уже существует');
          throw err;
        }
        audit(db, {
          actorId: user.id,
          action: 'unit.update',
          entityType: 'unit',
          entityId: id,
          ip: clientIp(ctx.req),
          at: now(),
        });
        return sendOk(ctx.res, 200, { unit: unitRow(db.prepare('SELECT * FROM units WHERE id=?').get(id)) });
      }
    }
    const sm = new RegExp(`^${API}/units/(\\d+)/status$`).exec(pathname);
    if (sm && method === 'POST') {
      const id = Number(sm[1]);
      const unit = unitOr404(id, user);
      requireWriter(ctx);
      const body = await readJson(ctx.req, config.maxBodyBytes);
      const status = body.status;
      if (!['available', 'repair', 'retired'].includes(status)) {
        throw new HttpError(422, 'invalid_status', 'Недопустимый статус');
      }
      if (status === 'retired' && user.role !== 'owner') throw new HttpError(403, 'forbidden', 'Списать единицу может только owner');
      assertTransitionUnit(unit.status, status);
      if (status === 'repair' || status === 'retired') {
        const active = db
          .prepare(
            `SELECT b.id, b.number FROM booking_units bu JOIN bookings b ON b.id=bu.booking_id
             WHERE bu.unit_id=? AND b.status IN ('reserved','issued') ORDER BY b.start_at`,
          )
          .all(id);
        if (active.length) {
          throw new HttpError(409, 'unit_has_active_bookings', 'У единицы есть активные брони', { bookings: active });
        }
      }
      withImmediate(db, () => {
        db.prepare('UPDATE units SET status=?, updated_at=?, version=version+1 WHERE id=?').run(status, now(), id);
        db.prepare(
          `INSERT INTO unit_status_history(unit_id, from_status, to_status, actor_id, at, reason)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(id, unit.status, status, user.id, now(), body.reason ? String(body.reason).slice(0, 500) : null);
        audit(db, {
          actorId: user.id,
          action: 'unit.status',
          entityType: 'unit',
          entityId: id,
          ip: clientIp(ctx.req),
          at: now(),
          details: { from: unit.status, to: status },
        });
      });
      return sendOk(ctx.res, 200, { unit: unitRow(db.prepare('SELECT * FROM units WHERE id=?').get(id)) });
    }
    const cm = new RegExp(`^${API}/units/(\\d+)/components$`).exec(pathname);
    if (cm) {
      const id = Number(cm[1]);
      unitOr404(id, user);
      if (method === 'GET') {
        return sendOk(ctx.res, 200, {
          items: db.prepare('SELECT * FROM unit_components WHERE unit_id=? ORDER BY sort, id').all(id),
        });
      }
      if (method === 'POST') {
        requireWriter(ctx);
        const body = await readJson(ctx.req, config.maxBodyBytes);
        const name = String(body.name || '').trim();
        const qty = Number(body.qty || 1);
        if (!name || !Number.isInteger(qty) || qty <= 0) {
          throw new HttpError(422, 'invalid_component', 'Нужно название и количество > 0');
        }
        const info = db
          .prepare('INSERT INTO unit_components(unit_id, name, qty, required, sort) VALUES (?, ?, ?, ?, ?)')
          .run(id, name.slice(0, 200), qty, body.required === false ? 0 : 1, Number(body.sort) || 0);
        return sendOk(ctx.res, 201, {
          component: db.prepare('SELECT * FROM unit_components WHERE id=?').get(Number(info.lastInsertRowid)),
        });
      }
    }
    return null;
  }

  function assertTransitionUnit(from, to) {
    if (from === to) return;
    const allowed = {
      available: ['repair', 'retired'],
      repair: ['available', 'retired'],
      retired: [],
    };
    if (!allowed[from] || !allowed[from].includes(to)) {
      throw new HttpError(409, 'invalid_unit_transition', `Нельзя перевести единицу ${from} → ${to}`);
    }
  }

  async function handleBookings(ctx, method, pathname, query) {
    const user = requireUser(ctx);
    if (pathname === `${API}/bookings` && method === 'GET') {
      const status = query.get('status') || undefined;
      const from = query.get('from') || undefined;
      const to = query.get('to') || undefined;
      if (from && !isValidDate(from)) throw new HttpError(422, 'invalid_date', 'Некорректная дата from');
      if (to && !isValidDate(to)) throw new HttpError(422, 'invalid_date', 'Некорректная дата to');
      const loc = query.get('location_id') ? Number(query.get('location_id')) : undefined;
      if (loc) assertLocation(user, loc);
      const items = bookings
        .listBookings(db, {
          status,
          from,
          to,
          locationId: loc,
          clientId: query.get('client_id') ? Number(query.get('client_id')) : undefined,
          limit: parseLimit(query),
        })
        .filter((b) => canAccessLocation(user, b.location_id));
      return sendOk(ctx.res, 200, { items });
    }
    if (pathname === `${API}/bookings` && method === 'POST') {
      requireWriter(ctx);
      const body = await readJson(ctx.req, config.maxBodyBytes);
      const locationId = Number(body.location_id || 1);
      assertLocation(user, locationId);
      const result = bookings.createBooking(db, {
        user,
        locationId,
        clientId: Number(body.client_id),
        start_date: body.start_date,
        end_date: body.end_date,
        start_time: body.start_time,
        end_time: body.end_time,
        unit_ids: body.unit_ids,
        deposit_method: body.deposit_method,
        comment: body.comment,
        ip: clientIp(ctx.req),
        clock,
      });
      return sendOk(ctx.res, 201, { booking: result.booking, warning: result.warning });
    }
    const dm = new RegExp(`^${API}/bookings/(\\d+)/documents$`).exec(pathname);
    if (dm && method === 'GET') {
      const b = bookingOr404(dm[1], user);
      return sendOk(ctx.res, 200, { items: b.documents });
    }
    const am = new RegExp(`^${API}/bookings/(\\d+)/act$`).exec(pathname);
    if (am && method === 'GET') {
      const b = bookingOr404(am[1], user);
      const client = db.prepare('SELECT id, location_id FROM clients WHERE id=?').get(b.client_id);
      if (
        client &&
        client.location_id != null &&
        Number(client.location_id) !== Number(b.location_id)
      ) {
        throw new HttpError(404, 'document_not_found', 'Документ не найден');
      }
      const kind = query.get('kind') || 'issue';
      const documentId = query.get('document_id');
      let row;
      if (documentId) {
        row = docs.loadDocument(db, Number(documentId));
        if (row && row.booking_id !== b.id) row = null;
      } else {
        const kindMap = { issue: 'issue_act', return: 'return_act', contract: 'contract' };
        row = db
          .prepare('SELECT * FROM documents WHERE booking_id=? AND kind=? ORDER BY id DESC LIMIT 1')
          .get(b.id, kindMap[kind] || 'issue_act');
        if (row) row = docs.loadDocument(db, row.id);
      }
      if (!row) throw new HttpError(404, 'document_not_found', 'Документ не найден');
      const snapshotClient = row.snapshot && row.snapshot.client;
      let snapshotClientLocationId = snapshotClient ? snapshotClient.location_id : null;
      if (snapshotClient && snapshotClientLocationId == null && snapshotClient.id != null) {
        const snapshotClientRow = db
          .prepare('SELECT location_id FROM clients WHERE id=?')
          .get(snapshotClient.id);
        snapshotClientLocationId = snapshotClientRow ? snapshotClientRow.location_id : null;
      }
      if (
        snapshotClientLocationId != null &&
        Number(snapshotClientLocationId) !== Number(b.location_id)
      ) {
        throw new HttpError(404, 'document_not_found', 'Документ не найден');
      }
      const html = docs.actHtml(row);
      ctx.res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
      });
      ctx.res.end(html);
      return true;
    }
    const m = new RegExp(`^${API}/bookings/(\\d+)$`).exec(pathname);
    if (m) {
      const id = Number(m[1]);
      const booking = bookingOr404(id, user);
      if (method === 'GET') return sendOk(ctx.res, 200, { booking });
      if (method === 'PATCH') {
        requireWriter(ctx);
        const body = await readJson(ctx.req, config.maxBodyBytes);
        const result = bookings.updateBooking(db, id, {
          user,
          start_date: body.start_date,
          end_date: body.end_date,
          start_time: body.start_time,
          end_time: body.end_time,
          unit_ids: body.unit_ids,
          comment: body.comment,
          ip: clientIp(ctx.req),
          clock,
        });
        return sendOk(ctx.res, 200, { booking: result.booking, warning: result.warning });
      }
    }
    const action = new RegExp(`^${API}/bookings/(\\d+)/(cancel|issue|return|close|extend|deposit)$`).exec(pathname);
    if (action && method === 'POST') {
      const id = Number(action[1]);
      const name = action[2];
      requireWriter(ctx);
      bookingOr404(id, user);
      const body = await readJson(ctx.req, config.maxBodyBytes);
      if (name === 'cancel') {
        const b = bookings.cancelBooking(db, id, {
          user,
          reason: body.reason,
          ip: clientIp(ctx.req),
          clock,
        });
        return sendOk(ctx.res, 200, { booking: b });
      }
      const endpoint = `POST /bookings/:id/${name}`;
      const result = idempotency(ctx, endpoint, body, () => {
        if (name === 'issue') {
          return bookings.issueBooking(db, id, {
            user,
            checklist: body.checklist,
            signed_name: body.signed_name,
            deposit_method: body.deposit_method,
            note: body.note,
            ip: clientIp(ctx.req),
            clock,
          });
        }
        if (name === 'return') {
          return bookings.returnBooking(db, id, {
            user,
            checklist: body.checklist,
            damages: body.damages,
            signed_name: body.signed_name,
            note: body.note,
            units_to_repair: body.units_to_repair,
            ip: clientIp(ctx.req),
            clock,
          });
        }
        if (name === 'close') {
          return { booking: bookings.closeBooking(db, id, { user, reason: body.reason, ip: clientIp(ctx.req), clock }) };
        }
        if (name === 'extend') {
          return {
            booking: bookings.extendBooking(db, id, {
              user,
              end_date: body.end_date,
              end_time: body.end_time,
              ip: clientIp(ctx.req),
              clock,
            }),
          };
        }
        return bookings.applyDepositOperation(db, id, {
          user,
          kind: body.kind,
          amount_cents: body.amount_cents,
          reason: body.reason,
          ip: clientIp(ctx.req),
          clock,
        });
      });
      if (result.replay) return sendJson(ctx.res, result.status, result.replay);
      return sendOk(ctx.res, 200, result.result);
    }
    return null;
  }

  async function handleBoard(ctx, method, pathname, query) {
    const user = requireUser(ctx);
    if (pathname === `${API}/board` && method === 'GET') {
      const locationId = Number(query.get('location_id') || 1);
      assertLocation(user, locationId);
      const location = db.prepare('SELECT * FROM locations WHERE id=?').get(locationId);
      if (!location) throw new HttpError(404, 'location_not_found', 'Точка не найдена');
      const date = query.get('date') || utcToLocal(now(), location.timezone).date;
      if (!isValidDate(date)) throw new HttpError(422, 'invalid_date', 'Некорректная дата');
      const days = Math.max(1, Math.min(14, Number(query.get('days') || 1)));
      const endDate = require('./time').addDays(date, days - 1);
      const units = db
        .prepare("SELECT * FROM units WHERE location_id=? AND status <> 'retired' ORDER BY inventory_no")
        .all(locationId);
      const active = db
        .prepare(
          `SELECT b.*, c.name AS client_name FROM bookings b LEFT JOIN clients c ON c.id=b.client_id
             AND (c.location_id IS NULL OR c.location_id=b.location_id)
           WHERE b.location_id=? AND b.status IN ('reserved','issued')
             AND b.start_local_date <= ? AND b.end_local_date >= ?
           ORDER BY b.start_at`,
        )
        .all(locationId, endDate, date);
      const byBooking = new Map();
      if (active.length) {
        const rows = db
          .prepare(
            `SELECT bu.booking_id, bu.unit_id, u.inventory_no FROM booking_units bu
             JOIN units u ON u.id=bu.unit_id WHERE bu.booking_id IN (${active.map(() => '?').join(',')})`,
          )
          .all(...active.map((b) => b.id));
        for (const r of rows) {
          if (!byBooking.has(r.booking_id)) byBooking.set(r.booking_id, []);
          byBooking.get(r.booking_id).push(r);
        }
      }
      const nowMs = typeof clock === 'function' ? clock() : Date.now();
      const bookingsOut = active.map((b) => ({
        id: b.id,
        number: b.number,
        status: b.status,
        client_name: b.client_name,
        start_at: b.start_at,
        end_at: b.end_at,
        start_local_date: b.start_local_date,
        end_local_date: b.end_local_date,
        start_local_time: b.start_local_time,
        end_local_time: b.end_local_time,
        total_cents: b.total_cents,
        deposit_cents: b.deposit_cents,
        units: byBooking.get(b.id) || [],
        flags: bookings.bookingFlags(db, b, nowMs),
      }));
      return sendOk(ctx.res, 200, {
        location: { id: location.id, name: location.name, timezone: location.timezone },
        dates: require('./time').enumerateDates(date, endDate),
        units: units.map(unitRow),
        bookings: bookingsOut,
        today: utcToLocal(now(), location.timezone).date,
      });
    }
    if (pathname === `${API}/availability` && method === 'GET') {
      const locationId = Number(query.get('location_id') || 1);
      assertLocation(user, locationId);
      const location = db.prepare('SELECT * FROM locations WHERE id=?').get(locationId);
      if (!location) throw new HttpError(404, 'location_not_found', 'Точка не найдена');
      const startDate = query.get('start_date');
      const endDate = query.get('end_date') || startDate;
      const startTime = query.get('start_time') || '00:00';
      const endTime = query.get('end_time') || '23:59';
      let window;
      try {
        window = bookings.computeWindow({
          start_date: startDate,
          end_date: endDate,
          start_time: startTime,
          end_time: endTime,
          timezone: location.timezone,
        });
      } catch (err) {
        if (err.status === 422) throw err;
        throw new HttpError(422, 'invalid_period', 'Некорректный период');
      }
      const unitIds = (query.get('unit_ids') || '')
        .split(',')
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0);
      const items = bookings.availability(db, {
        locationId,
        startAt: window.start_at,
        endAt: window.end_at,
        unitIds,
      });
      return sendOk(ctx.res, 200, { window, items, warning: window.warning });
    }
    return null;
  }

  async function handleReports(ctx, method, pathname, query) {
    const user = requireUser(ctx);
    if (method !== 'GET') return null;
    if (pathname === `${API}/reports/summary` || pathname === `${API}/reports/utilization`) {
      const from = query.get('from');
      const to = query.get('to');
      const locationId = Number(query.get('location_id') || 1);
      assertLocation(user, locationId);
      const summary = reports.reportSummary(db, { from, to, locationId, clock });
      return sendOk(ctx.res, 200, { summary });
    }
    if (pathname === `${API}/reports/export.csv` || pathname === `${API}/export.csv`) {
      const type = query.get('type') || 'bookings';
      const locationId = Number(query.get('location_id') || 1);
      assertLocation(user, locationId);
      const data = reports.buildExport(db, {
        type,
        from: query.get('from'),
        to: query.get('to'),
        locationId,
      });
      const csv = reports.toCsv(data.headers, data.rows);
      ctx.res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${data.filename}"`,
        'Content-Length': Buffer.byteLength(csv),
      });
      ctx.res.end(csv);
      return true;
    }
    if (pathname === `${API}/reports/export.json` || pathname === `${API}/export.json`) {
      const type = query.get('type') || 'bookings';
      const locationId = Number(query.get('location_id') || 1);
      assertLocation(user, locationId);
      const data = reports.buildExport(db, {
        type,
        from: query.get('from'),
        to: query.get('to'),
        locationId,
      });
      const items = data.rows.map((r) => Object.fromEntries(data.headers.map((h, i) => [h, r[i]])));
      const json = JSON.stringify({ ok: true, type, generated_at: now(), items });
      ctx.res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${data.filename.replace(/\.csv$/, '.json')}"`,
        'Content-Length': Buffer.byteLength(json),
      });
      ctx.res.end(json);
      return true;
    }
    return null;
  }

  async function handleAdmin(ctx, method, pathname, query) {
    const user = requireUser(ctx);
    if (pathname === `${API}/settings` && method === 'GET') {
      requireRole(ctx, 'owner');
      return sendOk(ctx.res, 200, {
        settings: settingsPublic(),
        locations: db.prepare('SELECT * FROM locations ORDER BY id').all(),
        holidays: db.prepare('SELECT * FROM holidays ORDER BY date').all(),
      });
    }
    if (pathname === `${API}/settings` && method === 'PATCH') {
      requireRole(ctx, 'owner');
      const body = await readJson(ctx.req, config.maxBodyBytes);
      const current = db.prepare('SELECT * FROM settings WHERE id=1').get();
      const timezone = body.default_timezone || current.default_timezone;
      if (!isValidTimeZone(timezone)) throw new HttpError(422, 'invalid_timezone', 'Неизвестный часовой пояс');
      if (timezone !== current.default_timezone && body.confirm_timezone !== true) {
        throw new HttpError(409, 'timezone_confirmation_required', 'Смена часового пояса требует confirm_timezone=true');
      }
      const turnaround = body.turnaround_minutes !== undefined ? Number(body.turnaround_minutes) : current.turnaround_minutes;
      if (!Number.isInteger(turnaround) || turnaround < 0 || turnaround > 1440) {
        throw new HttpError(422, 'invalid_turnaround', 'Буфер — целое число минут от 0 до 1440');
      }
      if (body.working_hours !== undefined) {
        const wh = body.working_hours;
        if (!wh || typeof wh !== 'object' || !Array.isArray(wh.days)) {
          throw new HttpError(422, 'invalid_working_hours', 'Некорректные часы работы');
        }
      }
      db.prepare(
        `UPDATE settings SET org_name=?, inn=?, address=?, phone=?, default_timezone=?,
          working_hours_json=?, turnaround_minutes=?, booking_horizon_days=?, updated_at=? WHERE id=1`,
      ).run(
        body.org_name !== undefined ? String(body.org_name).slice(0, 200) : current.org_name,
        body.inn !== undefined ? (body.inn ? String(body.inn).slice(0, 30) : null) : current.inn,
        body.address !== undefined ? (body.address ? String(body.address).slice(0, 500) : null) : current.address,
        body.phone !== undefined ? (body.phone ? String(body.phone).slice(0, 50) : null) : current.phone,
        timezone,
        body.working_hours !== undefined ? JSON.stringify(body.working_hours) : current.working_hours_json,
        turnaround,
        body.booking_horizon_days !== undefined ? Number(body.booking_horizon_days) : current.booking_horizon_days,
        now(),
      );
      audit(db, {
        actorId: user.id,
        action: 'settings.update',
        entityType: 'settings',
        entityId: 1,
        ip: clientIp(ctx.req),
        at: now(),
        details: { timezone },
      });
      return sendOk(ctx.res, 200, { settings: settingsPublic() });
    }
    const lm = new RegExp(`^${API}/locations/(\\d+)$`).exec(pathname);
    if (lm && method === 'PATCH') {
      requireRole(ctx, 'owner');
      const id = Number(lm[1]);
      const location = db.prepare('SELECT * FROM locations WHERE id=?').get(id);
      if (!location) throw new HttpError(404, 'location_not_found', 'Точка не найдена');
      const body = await readJson(ctx.req, config.maxBodyBytes);
      const timezone = body.timezone || location.timezone;
      if (!isValidTimeZone(timezone)) throw new HttpError(422, 'invalid_timezone', 'Неизвестный часовой пояс');
      if (timezone !== location.timezone && body.confirm_timezone !== true) {
        throw new HttpError(409, 'timezone_confirmation_required', 'Смена часового пояса требует confirm_timezone=true');
      }
      db.prepare('UPDATE locations SET name=?, address=?, phone=?, timezone=? WHERE id=?').run(
        body.name !== undefined ? String(body.name).slice(0, 200) : location.name,
        body.address !== undefined ? (body.address ? String(body.address).slice(0, 500) : null) : location.address,
        body.phone !== undefined ? (body.phone ? String(body.phone).slice(0, 50) : null) : location.phone,
        timezone,
        id,
      );
      audit(db, {
        actorId: user.id,
        action: 'location.update',
        entityType: 'location',
        entityId: id,
        ip: clientIp(ctx.req),
        at: now(),
        details: { timezone },
      });
      return sendOk(ctx.res, 200, { location: db.prepare('SELECT * FROM locations WHERE id=?').get(id) });
    }
    if (pathname === `${API}/holidays` && method === 'GET') {
      const locationIds = accessibleLocationIds(user);
      let items;
      if (locationIds === null) {
        items = db.prepare('SELECT * FROM holidays ORDER BY date').all();
      } else if (!locationIds.length) {
        items = db.prepare('SELECT * FROM holidays WHERE location_id IS NULL ORDER BY date').all();
      } else {
        const placeholders = locationIds.map(() => '?').join(',');
        items = db
          .prepare(
            `SELECT * FROM holidays WHERE location_id IS NULL OR location_id IN (${placeholders}) ORDER BY date`,
          )
          .all(...locationIds);
      }
      return sendOk(ctx.res, 200, { items });
    }
    if (pathname === `${API}/holidays` && method === 'POST') {
      requireRole(ctx, 'owner');
      const body = await readJson(ctx.req, config.maxBodyBytes);
      if (!isValidDate(body.date)) throw new HttpError(422, 'invalid_date', 'Некорректная дата');
      const name = String(body.name || 'Праздник').slice(0, 200);
      const holidayLocationId =
        body.location_id !== undefined && body.location_id !== null ? Number(body.location_id) : null;
      if (
        holidayLocationId !== null &&
        (!Number.isInteger(holidayLocationId) ||
          !db.prepare('SELECT id FROM locations WHERE id=?').get(holidayLocationId))
      ) {
        throw new HttpError(422, 'location_not_found', 'Точка не найдена');
      }
      try {
        const info = db
          .prepare('INSERT INTO holidays(location_id, date, name) VALUES (?, ?, ?)')
          .run(holidayLocationId, body.date, name);
        return sendOk(ctx.res, 201, {
          holiday: db.prepare('SELECT * FROM holidays WHERE id=?').get(Number(info.lastInsertRowid)),
        });
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) throw new HttpError(409, 'holiday_exists', 'Праздник уже есть');
        throw err;
      }
    }
    if (pathname === `${API}/users` && method === 'GET') {
      requireRole(ctx, 'owner');
      const items = db
        .prepare('SELECT id, username, role, active, must_change_password, created_at, last_login_at FROM users ORDER BY id')
        .all();
      return sendOk(ctx.res, 200, { items });
    }
    if (pathname === `${API}/users` && method === 'POST') {
      requireRole(ctx, 'owner');
      const body = await readJson(ctx.req, config.maxBodyBytes);
      let locationIds = null;
      if (Array.isArray(body.location_ids)) {
        locationIds = [...new Set(body.location_ids.map(Number))];
        for (const lid of locationIds) {
          if (!Number.isInteger(lid) || !db.prepare('SELECT id FROM locations WHERE id=?').get(lid)) {
            throw new HttpError(422, 'location_not_found', 'Точка не найдена');
          }
        }
      }
      const created = auth.createUser(db, {
        username: body.username,
        password: body.password,
        role: body.role || 'operator',
        mustChangePassword: body.must_change_password ? 1 : 0,
      });
      if (locationIds) {
        const ins = db.prepare('INSERT OR IGNORE INTO user_locations(user_id, location_id) VALUES (?, ?)');
        for (const lid of locationIds) ins.run(created.id, lid);
      }
      audit(db, {
        actorId: user.id,
        action: 'user.create',
        entityType: 'user',
        entityId: created.id,
        ip: clientIp(ctx.req),
        at: now(),
        details: { role: created.role },
      });
      return sendOk(ctx.res, 201, { user: created });
    }
    const um = new RegExp(`^${API}/users/(\\d+)$`).exec(pathname);
    if (um && method === 'PATCH') {
      requireRole(ctx, 'owner');
      const id = Number(um[1]);
      const target = db.prepare('SELECT * FROM users WHERE id=?').get(id);
      if (!target) throw new HttpError(404, 'user_not_found', 'Пользователь не найден');
      const body = await readJson(ctx.req, config.maxBodyBytes);
      if (body.role !== undefined) {
        if (!['owner', 'operator', 'viewer'].includes(body.role)) throw new HttpError(422, 'invalid_role', 'Недопустимая роль');
        db.prepare('UPDATE users SET role=? WHERE id=?').run(body.role, id);
      }
      if (body.active !== undefined) {
        db.prepare('UPDATE users SET active=? WHERE id=?').run(body.active ? 1 : 0, id);
        if (!body.active) auth.revokeUserSessions(db, id);
      }
      if (body.password !== undefined) {
        auth.setUserPassword(db, id, body.password, { mustChange: 1 });
      }
      audit(db, {
        actorId: user.id,
        action: 'user.update',
        entityType: 'user',
        entityId: id,
        ip: clientIp(ctx.req),
        at: now(),
        details: { fields: Object.keys(body) },
      });
      return sendOk(ctx.res, 200, {
        user: db
          .prepare('SELECT id, username, role, active, must_change_password, created_at, last_login_at FROM users WHERE id=?')
          .get(id),
      });
    }
    if (pathname === `${API}/audit` && method === 'GET') {
      requireRole(ctx, 'owner');
      const items = db
        .prepare(
          `SELECT a.*, u.username AS actor_username FROM audit_log a
           LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT ?`,
        )
        .all(parseLimit(query, 100, 500));
      for (const it of items) it.details = parseJson(it.details_json, null);
      return sendOk(ctx.res, 200, { items });
    }
    if (pathname === `${API}/admin/backup` && method === 'POST') {
      requireRole(ctx, 'owner');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dir = path.join(config.dataDir, 'backups');
      const out = path.join(dir, `smena-${stamp}.db`);
      backupDatabase(db, config, out);
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        /* best effort */
      }
      const uploadsBackup = uploadsBackupDir(out);
      if (fs.existsSync(config.uploadsDir)) {
        fs.cpSync(config.uploadsDir, uploadsBackup, { recursive: true });
        try {
          fs.chmodSync(uploadsBackup, 0o700);
        } catch {
          /* best effort */
        }
      }
      audit(db, {
        actorId: user.id,
        action: 'backup.create',
        entityType: 'backup',
        entityId: out,
        ip: clientIp(ctx.req),
        at: now(),
      });
      return sendOk(ctx.res, 201, {
        file: path.basename(out),
        dir: 'backups',
        uploads: fs.existsSync(uploadsBackup) ? path.basename(uploadsBackup) : null,
      });
    }
    if (pathname === `${API}/admin/backups` && method === 'GET') {
      requireRole(ctx, 'owner');
      const dir = path.join(config.dataDir, 'backups');
      const items = fs.existsSync(dir)
        ? fs
            .readdirSync(dir)
            .filter((f) => f.endsWith('.db'))
            .map((f) => ({ file: f, bytes: fs.statSync(path.join(dir, f)).size }))
        : [];
      return sendOk(ctx.res, 200, { items });
    }
    return null;
  }

  async function handleStatic(ctx, method, pathname) {
    if (method !== 'GET' && method !== 'HEAD') return null;
    let file;
    if (pathname === '/' || pathname === '/index.html') file = path.join(config.publicDir, 'index.html');
    else if (pathname === '/login' || pathname === '/login.html') file = path.join(config.publicDir, 'login.html');
    else if (pathname === '/docs' || pathname === '/docs/' || pathname === '/about')
      file = path.join(__dirname, '..', 'docs', 'index.html');
    else if (pathname === '/favicon.ico') {
      ctx.res.writeHead(204);
      ctx.res.end();
      return true;
    } else {
      const rel = pathname.replace(/^\/+/, '');
      if (rel.includes('..')) return null;
      file = path.join(config.publicDir, rel);
    }
    const resolved = path.resolve(file);
    const allowed =
      resolved.startsWith(path.resolve(config.publicDir) + path.sep) ||
      resolved === path.resolve(__dirname, '..', 'docs', 'index.html');
    if (!allowed) return null;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
    const ext = path.extname(resolved).toLowerCase();
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.webp': 'image/webp',
      '.json': 'application/json; charset=utf-8',
    };
    const body = fs.readFileSync(resolved);
    ctx.res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Content-Length': body.length,
    });
    if (method === 'HEAD') ctx.res.end();
    else ctx.res.end(body);
    return true;
  }

  return async function app(req, res) {
    securityHeaders(res);
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      return sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'Некорректный URL' } });
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'Некорректный URL' } });
    }
    const method = req.method || 'GET';

    if (pathname === '/health') {
      let dbOk = 'ok';
      try {
        const row = db.prepare('PRAGMA quick_check').get();
        if (!row || row.quick_check !== 'ok') dbOk = 'degraded';
      } catch {
        dbOk = 'error';
      }
      return sendJson(res, 200, {
        ok: true,
        service: 'smena',
        version: require('../package.json').version,
        db: dbOk,
        server_time: now(),
      });
    }

    const cookies = parseCookies(req);
    const token = cookies[config.sessionCookie];
    const state = auth.getSession(db, token, config);
    const ctx = {
      req,
      res,
      url,
      state,
      token,
      user: state ? state.user : null,
    };

    if (pathname.startsWith(API)) {
      const mutation = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method);
      if (mutation) {
        if (!originAllowed(req, config)) {
          return sendError(res, new HttpError(403, 'origin_invalid', 'Недопустимый Origin'));
        }
        if (!state) {
          return sendError(res, new HttpError(403, 'csrf_invalid', 'Нет активной сессии для CSRF-проверки'));
        }
        const provided = req.headers['x-csrf-token'] || '';
        if (!auth.csrfMatches(state.session.csrf_token, provided)) {
          return sendError(res, new HttpError(403, 'csrf_invalid', 'Неверный CSRF-токен'));
        }
      }
      if (ctx.user && ctx.user.must_change_password) {
        const passwordChangeRoute =
          (method === 'GET' && pathname === `${API}/auth/me`) ||
          (method === 'GET' && pathname === `${API}/auth/csrf`) ||
          (method === 'POST' && pathname === `${API}/auth/password`) ||
          (method === 'POST' && pathname === `${API}/auth/logout`);
        if (!passwordChangeRoute) {
          return sendError(
            res,
            new HttpError(403, 'password_change_required', 'Требуется смена пароля'),
          );
        }
      }
      try {
        const query = url.searchParams;
        let handled = null;
        if (pathname.startsWith(`${API}/auth/`)) handled = await handleAuth(ctx, method, pathname);
        if (handled === null) handled = await handleClients(ctx, method, pathname, query);
        if (handled === null) handled = await handleUnits(ctx, method, pathname, query);
        if (handled === null) handled = await handleBookings(ctx, method, pathname, query);
        if (handled === null) handled = await handleBoard(ctx, method, pathname, query);
        if (handled === null) handled = await handleReports(ctx, method, pathname, query);
        if (handled === null) handled = await handleAdmin(ctx, method, pathname, query);
        if (handled === null) throw new HttpError(404, 'not_found', 'Маршрут не найден');
        return handled;
      } catch (err) {
        if (err instanceof HttpError) return sendError(res, err);
        // eslint-disable-next-line no-console
        console.error('[smena] request error:', err && err.stack ? err.stack : err);
        return sendError(res, new HttpError(500, 'internal_error', 'Внутренняя ошибка сервера'));
      }
    }

    try {
      const handled = await handleStatic(ctx, method, pathname);
      if (handled) return handled;
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Не найдено');
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[smena] static error:', err);
      res.writeHead(500);
      res.end('Ошибка');
    }
  };
}

module.exports = { createApp };
