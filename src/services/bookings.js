'use strict';

const { HttpError } = require('../http');
const { withImmediate, nextCounter, audit, parseJson } = require('../db');
const {
  localDateTimeToUtc,
  diffDays,
  isValidDate,
  nowIso,
  utcToLocal,
  addDays,
} = require('../time');
const { buildSnapshot, createDocument } = require('./documents');

const STATUSES = ['reserved', 'issued', 'returned', 'closed', 'cancelled'];
const TRANSITIONS = {
  reserved: ['issued', 'cancelled'],
  issued: ['returned'],
  returned: ['closed'],
  closed: [],
  cancelled: [],
};

function assertTransition(from, to) {
  if (!TRANSITIONS[from] || !TRANSITIONS[from].includes(to)) {
    throw new HttpError(409, 'invalid_transition', `Недопустимый переход ${from} → ${to}`);
  }
}

function transitionError(from, to) {
  return new HttpError(409, 'invalid_transition', `Недопустимый переход ${from} → ${to}`);
}

function assertClientLocation(locationId, client, user) {
  if (!client) throw new HttpError(404, 'client_not_found', 'Клиент не найден');
  if (client.location_id != null) {
    if (Number(client.location_id) !== Number(locationId)) {
      throw new HttpError(404, 'client_not_found', 'Клиент не найден');
    }
    return;
  }
  if (!user || user.role !== 'owner') {
    throw new HttpError(404, 'client_not_found', 'Клиент не найден');
  }
}

function assertBookingHorizon(settings, timezone, startLocalDate, clock) {
  const horizon = Number(settings.booking_horizon_days);
  if (!Number.isFinite(horizon) || horizon <= 0) return;
  const today = utcToLocal(nowIso(clock), timezone).date;
  if (diffDays(today, startLocalDate) > horizon) {
    throw new HttpError(
      422,
      'booking_beyond_horizon',
      `Бронь можно создать не более чем за ${horizon} дней`,
    );
  }
}

function freshTransition(db, id, to) {
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
  assertTransition(booking.status, to);
  return booking;
}

function computeWindow({ start_date, end_date, start_time, end_time, timezone }) {
  if (!start_date || !end_date || !start_time || !end_time) {
    throw new HttpError(422, 'invalid_period', 'Нужны даты и время начала/возврата');
  }
  if (!isValidDate(start_date)) throw new HttpError(422, 'invalid_date', 'Некорректная дата начала');
  if (!isValidDate(end_date)) throw new HttpError(422, 'invalid_date', 'Некорректная дата возврата');
  const days = diffDays(start_date, end_date) + 1;
  if (days < 1) throw new HttpError(422, 'invalid_period', 'Дата возврата раньше даты начала');
  if (days > 366) throw new HttpError(422, 'period_too_long', 'Период не может быть больше 366 дней');
  if (start_date === end_date && end_time <= start_time) {
    throw new HttpError(422, 'invalid_period', 'Для брони на один день время возврата должно быть позже начала');
  }
  let start;
  let end;
  try {
    start = localDateTimeToUtc(start_date, start_time, timezone);
    end = localDateTimeToUtc(end_date, end_time, timezone);
  } catch (err) {
    if (err.status === 422) throw new HttpError(422, err.code, err.message);
    throw err;
  }
  if (Date.parse(end.utc) <= Date.parse(start.utc)) {
    throw new HttpError(422, 'invalid_period', 'Окончание должно быть позже начала');
  }
  return {
    start_at: start.utc,
    end_at: end.utc,
    start_local_date: start_date,
    end_local_date: end_date,
    start_local_time: start_time,
    end_local_time: end_time,
    days,
    warning: start.warning || end.warning,
  };
}

function shiftIso(iso, minutes) {
  const ms = Date.parse(iso) + minutes * 60_000;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function findConflicts(db, { unitIds, startAt, endAt, bufferMinutes = 0, excludeBookingId = null }) {
  if (!unitIds.length) return [];
  const placeholders = unitIds.map(() => '?').join(',');
  const thresholdStart = shiftIso(startAt, -bufferMinutes);
  const thresholdEnd = shiftIso(endAt, bufferMinutes);
  const params = [...unitIds, thresholdEnd, thresholdStart];
  let sql = `SELECT b.id, b.number, b.status, b.start_at, b.end_at, bu.unit_id
             FROM booking_units bu
             JOIN bookings b ON b.id = bu.booking_id
             WHERE bu.unit_id IN (${placeholders})
               AND b.status IN ('reserved','issued')
               AND b.start_at < ? AND b.end_at > ?`;
  if (excludeBookingId) {
    sql += ' AND b.id <> ?';
    params.push(excludeBookingId);
  }
  sql += ' ORDER BY b.start_at';
  return db.prepare(sql).all(...params);
}

function alternativesFor(db, { locationId, unitIds, startAt, endAt, bufferMinutes, excludeBookingId }) {
  const requested = new Set(unitIds.map(Number));
  const units = db
    .prepare(`SELECT * FROM units WHERE location_id=? AND status='available' ORDER BY model, inventory_no`)
    .all(locationId);
  const out = [];
  for (const u of units) {
    if (requested.has(u.id)) continue;
    if (
      findConflicts(db, {
        unitIds: [u.id],
        startAt,
        endAt,
        bufferMinutes,
        excludeBookingId,
      }).length
    ) {
      continue;
    }
    out.push({ id: u.id, inventory_no: u.inventory_no, model: u.model, category: u.category });
  }
  return out;
}

function validateChecklist(db, bookingId, checklist) {
  const rows = db
    .prepare(
      `SELECT bu.id AS booking_unit_id, bu.unit_id FROM booking_units bu WHERE bu.booking_id=?`,
    )
    .all(bookingId);
  const allowedConditions = new Set(['ok', 'minor', 'major', 'missing']);
  const byBookingUnit = new Map(rows.map((r) => [r.booking_unit_id, r]));
  const byUnit = new Map(rows.map((r) => [r.unit_id, r]));
  const out = new Map();
  for (const row of rows) out.set(row.booking_unit_id, { condition: 'ok', note: null, checklist: {} });
  if (checklist !== undefined && checklist !== null) {
    if (!Array.isArray(checklist)) throw new HttpError(422, 'invalid_checklist', 'Чек-лист должен быть массивом');
    for (const item of checklist) {
      if (!item || typeof item !== 'object') throw new HttpError(422, 'invalid_checklist', 'Элемент чек-листа некорректен');
      const ref = item.booking_unit_id
        ? byBookingUnit.get(Number(item.booking_unit_id))
        : byUnit.get(Number(item.unit_id));
      if (!ref) throw new HttpError(422, 'invalid_checklist', 'Единица не входит в бронь');
      const condition = item.condition || 'ok';
      if (!allowedConditions.has(condition)) {
        throw new HttpError(422, 'invalid_condition', 'Недопустимое состояние единицы');
      }
      out.set(ref.booking_unit_id, {
        condition,
        note: item.note ? String(item.note).slice(0, 1000) : null,
        checklist: item.checklist && typeof item.checklist === 'object' ? item.checklist : {},
      });
    }
  }
  return out;
}

function bookingUnits(db, bookingId) {
  const rows = db
    .prepare(
      `SELECT bu.*, u.inventory_no, u.model, u.category, u.serial_no, u.status AS unit_status
       FROM booking_units bu JOIN units u ON u.id = bu.unit_id
       WHERE bu.booking_id=? ORDER BY u.inventory_no`,
    )
    .all(bookingId);
  if (!rows.length) return rows;
  const comps = db
    .prepare(
      `SELECT unit_id, name, qty, required, sort FROM unit_components
       WHERE unit_id IN (${rows.map(() => '?').join(',')}) ORDER BY sort, id`,
    )
    .all(...rows.map((r) => r.unit_id));
  const byUnit = new Map();
  for (const c of comps) {
    if (!byUnit.has(c.unit_id)) byUnit.set(c.unit_id, []);
    byUnit.get(c.unit_id).push(c);
  }
  for (const r of rows) r.components = byUnit.get(r.unit_id) || [];
  return rows;
}

function depositInfo(db, bookingId) {
  const deposit = db.prepare('SELECT * FROM deposits WHERE booking_id=?').get(bookingId);
  if (!deposit) return null;
  const txs = db
    .prepare('SELECT * FROM deposit_transactions WHERE deposit_id=? ORDER BY id')
    .all(deposit.id);
  const sums = { hold: 0, release: 0, withhold: 0, adjust: 0 };
  for (const t of txs) sums[t.kind] += t.amount_cents;
  return { ...deposit, transactions: txs, sums, settled: sums.hold === sums.release + sums.withhold + sums.adjust };
}

function bookingFlags(db, booking, nowMs = Date.now()) {
  const units = db.prepare('SELECT unit_id FROM booking_units WHERE booking_id=?').all(booking.id);
  let atRisk = false;
  for (const { unit_id } of units) {
    const other = db
      .prepare(
        `SELECT b.id FROM booking_units bu JOIN bookings b ON b.id=bu.booking_id
         WHERE bu.unit_id=? AND b.status='issued' AND b.id<>? LIMIT 1`,
      )
      .get(unit_id, booking.id);
    if (other) {
      atRisk = true;
      break;
    }
  }
  return {
    overdue: booking.status === 'issued' && Date.parse(booking.end_at) < nowMs,
    late: Boolean(booking.actual_return_at && booking.actual_return_at > booking.end_at),
    at_risk: booking.status === 'reserved' && atRisk,
    due_today:
      booking.status === 'issued' &&
      utcToLocal(booking.end_at, booking.timezone).date === utcToLocal(nowIso(), booking.timezone).date,
  };
}

function getBooking(db, id) {
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) return null;
  const location = db.prepare('SELECT * FROM locations WHERE id=?').get(booking.location_id);
  const clientRow = db.prepare('SELECT * FROM clients WHERE id=?').get(booking.client_id);
  const clientMismatch =
    clientRow && clientRow.location_id != null && Number(clientRow.location_id) !== Number(booking.location_id);
  const client = clientMismatch ? null : clientRow;
  const units = bookingUnits(db, booking.id);
  const deposit = depositInfo(db, booking.id);
  const documents = db
    .prepare(
      'SELECT id, kind, number, version, status, content_hash, created_at, finalized_at FROM documents WHERE booking_id=? ORDER BY id',
    )
    .all(booking.id);
  const inspections = clientMismatch
    ? []
    : db.prepare('SELECT * FROM inspections WHERE booking_id=? ORDER BY id').all(booking.id);
  for (const ins of inspections) {
    ins.units = db.prepare('SELECT * FROM inspection_units WHERE inspection_id=?').all(ins.id);
    for (const u of ins.units) u.checklist = parseJson(u.checklist_json, {});
  }
  const damages = clientMismatch
    ? []
    : db.prepare('SELECT * FROM damages WHERE booking_id=? ORDER BY id').all(booking.id);
  return {
    ...booking,
    location,
    client,
    units,
    deposit,
    documents,
    inspections,
    damages,
    flags: bookingFlags(db, booking),
    start_local: `${booking.start_local_date} ${booking.start_local_time}`,
    end_local: `${booking.end_local_date} ${booking.end_local_time}`,
    rental_days: units.length ? units[0].days : null,
  };
}

function listBookings(db, { status, from, to, locationId, clientId, limit = 50 } = {}) {
  const clauses = [];
  const params = [];
  if (status) {
    clauses.push('status=?');
    params.push(status);
  }
  if (locationId) {
    clauses.push('location_id=?');
    params.push(locationId);
  }
  if (clientId) {
    clauses.push('client_id=?');
    params.push(clientId);
  }
  if (from) {
    clauses.push('end_local_date >= ?');
    params.push(from);
  }
  if (to) {
    clauses.push('start_local_date <= ?');
    params.push(to);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT b.*, c.name AS client_name, c.phone AS client_phone
       FROM bookings b LEFT JOIN clients c ON c.id=b.client_id
         AND (c.location_id IS NULL OR c.location_id=b.location_id)
       ${where.replace(/\b(status|location_id|client_id|end_local_date|start_local_date)\b/g, 'b.$1')}
       ORDER BY b.start_at DESC, b.id DESC LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map((r) => {
    const units = bookingUnits(db, r.id);
    return {
      ...r,
      units,
      start_local: `${r.start_local_date} ${r.start_local_time}`,
      end_local: `${r.end_local_date} ${r.end_local_time}`,
      flags: bookingFlags(db, r),
    };
  });
}

function createBooking(db, input) {
  const {
    user,
    locationId = 1,
    clientId,
    start_date,
    end_date,
    start_time,
    end_time,
    unit_ids: rawUnitIds,
    deposit_method = 'cash',
    comment = null,
    ip = null,
    clock,
  } = input;
  if (!clientId) throw new HttpError(422, 'client_required', 'Выберите клиента');
  const unitIds = [...new Set((rawUnitIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!unitIds.length) throw new HttpError(422, 'units_required', 'Выберите хотя бы одну единицу');
  if (!['cash', 'card_offline', 'transfer', 'none'].includes(deposit_method)) {
    throw new HttpError(422, 'invalid_deposit_method', 'Недопустимый способ залога');
  }
  const location = db.prepare('SELECT * FROM locations WHERE id=?').get(locationId);
  if (!location) throw new HttpError(404, 'location_not_found', 'Точка не найдена');
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(clientId);
  assertClientLocation(location.id, client, user);
  const window = computeWindow({
    start_date,
    end_date,
    start_time,
    end_time,
    timezone: location.timezone,
  });
  const placeholders = unitIds.map(() => '?').join(',');
  const units = db
    .prepare(`SELECT * FROM units WHERE id IN (${placeholders})`)
    .all(...unitIds);
  if (units.length !== unitIds.length) throw new HttpError(422, 'unit_not_found', 'Единица не найдена');
  for (const u of units) {
    if (u.location_id !== location.id) throw new HttpError(422, 'unit_wrong_location', 'Единица с другой точки');
    if (u.status !== 'available') {
      throw new HttpError(409, 'unit_unavailable', `Единица ${u.inventory_no} недоступна (${u.status})`);
    }
  }
  const settings = db.prepare('SELECT * FROM settings WHERE id=1').get();
  const buffer = settings.turnaround_minutes || 0;
  const nowMs = typeof clock === 'function' ? clock() : Date.now();
  if (Date.parse(window.start_at) < nowMs) {
    throw new HttpError(422, 'booking_in_past', 'Нельзя создать бронь с началом в прошлом');
  }
  if (Date.parse(window.end_at) <= nowMs) {
    throw new HttpError(422, 'booking_in_past', 'Нельзя создать бронь, которая уже закончилась');
  }
  assertBookingHorizon(settings, location.timezone, window.start_local_date, clock);

  return withImmediate(db, () => {
    const conflicts = findConflicts(db, {
      unitIds,
      startAt: window.start_at,
      endAt: window.end_at,
      bufferMinutes: buffer,
    });
    if (conflicts.length) {
      const conflictingUnitIds = [...new Set(conflicts.map((c) => c.unit_id))];
      throw new HttpError(409, 'booking_conflict', 'Единица занята на выбранный период', {
        conflicts: conflicts.map((c) => ({
          booking_id: c.id,
          number: c.number,
          unit_id: c.unit_id,
          start_at: c.start_at,
          end_at: c.end_at,
          status: c.status,
        })),
        alternatives: {
          unit_ids: alternativesFor(db, {
            locationId,
            unitIds: conflictingUnitIds,
            startAt: window.start_at,
            endAt: window.end_at,
            bufferMinutes: buffer,
          }),
        },
      });
    }
    const now = nowIso(clock);
    const year = String(Number(window.start_local_date.slice(0, 4)));
    const seq = nextCounter(db, 'booking', year);
    const number = `БР-${year}-${String(seq).padStart(6, '0')}`;
    let totalCents = 0;
    let depositCents = 0;
    for (const u of units) {
      totalCents += u.price_per_day_cents * window.days;
      depositCents += u.deposit_cents;
    }
    const info = db
      .prepare(
        `INSERT INTO bookings(number, location_id, client_id, status, start_at, end_at,
          start_local_date, end_local_date, start_local_time, end_local_time, timezone,
          total_cents, deposit_cents, comment, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        number,
        locationId,
        clientId,
        window.start_at,
        window.end_at,
        window.start_local_date,
        window.end_local_date,
        window.start_local_time,
        window.end_local_time,
        location.timezone,
        totalCents,
        depositCents,
        comment ? String(comment).slice(0, 2000) : null,
        user ? user.id : null,
        now,
        now,
      );
    const bookingId = Number(info.lastInsertRowid);
    const insertUnit = db.prepare(
      `INSERT INTO booking_units(booking_id, unit_id, price_per_day_cents, price_mode, days,
        line_total_cents, deposit_cents) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const u of units) {
      insertUnit.run(
        bookingId,
        u.id,
        u.price_per_day_cents,
        u.price_mode,
        window.days,
        u.price_per_day_cents * window.days,
        u.deposit_cents,
      );
    }
    db.prepare(
      `INSERT INTO deposits(booking_id, amount_cents, method, status, note)
       VALUES (?, ?, ?, 'planned', NULL)`,
    ).run(bookingId, depositCents, deposit_method);
    db.prepare(
      `INSERT INTO booking_status_history(booking_id, from_status, to_status, actor_id, at, reason, metadata_json)
       VALUES (?, NULL, 'reserved', ?, ?, 'create', ?)`,
    ).run(bookingId, user ? user.id : null, now, JSON.stringify({ number }));
    audit(db, {
      actorId: user ? user.id : null,
      action: 'booking.create',
      entityType: 'booking',
      entityId: bookingId,
      ip,
      at: now,
      details: { number, unit_ids: unitIds, total_cents: totalCents, deposit_cents: depositCents },
    });
    return { booking: getBooking(db, bookingId), warning: window.warning };
  });
}

function updateBooking(db, id, input) {
  const { user, start_date, end_date, start_time, end_time, unit_ids: rawUnitIds, comment, ip, clock } = input;
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
  if (booking.status !== 'reserved') {
    throw new HttpError(409, 'invalid_transition', 'Менять состав можно только до выдачи');
  }
  let unitIds;
  if (rawUnitIds !== undefined) {
    unitIds = [...new Set(rawUnitIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!unitIds.length) throw new HttpError(422, 'units_required', 'Выберите хотя бы одну единицу');
  } else {
    unitIds = db.prepare('SELECT unit_id FROM booking_units WHERE booking_id=?').all(id).map((r) => r.unit_id);
  }
  const placeholders = unitIds.map(() => '?').join(',');
  const units = db.prepare(`SELECT * FROM units WHERE id IN (${placeholders})`).all(...unitIds);
  if (units.length !== unitIds.length) throw new HttpError(422, 'unit_not_found', 'Единица не найдена');
  for (const u of units) {
    if (u.location_id !== booking.location_id) throw new HttpError(422, 'unit_wrong_location', 'Единица с другой точки');
    if (u.status !== 'available') throw new HttpError(409, 'unit_unavailable', `Единица ${u.inventory_no} недоступна`);
  }
  const settings = db.prepare('SELECT * FROM settings WHERE id=1').get();
  const buffer = settings.turnaround_minutes || 0;
  return withImmediate(db, () => {
    const fresh = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
    if (!fresh) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
    if (fresh.status !== 'reserved') {
      throw new HttpError(409, 'invalid_transition', 'Менять состав можно только до выдачи');
    }
    const window = computeWindow({
      start_date: start_date || fresh.start_local_date,
      end_date: end_date || fresh.end_local_date,
      start_time: start_time || fresh.start_local_time,
      end_time: end_time || fresh.end_local_time,
      timezone: fresh.timezone,
    });
    assertBookingHorizon(settings, fresh.timezone, window.start_local_date, clock);
    const nowMs = typeof clock === 'function' ? clock() : Date.now();
    if (Date.parse(window.start_at) < nowMs) {
      throw new HttpError(422, 'booking_in_past', 'Нельзя перенести начало брони в прошлое');
    }
    if (Date.parse(window.end_at) <= nowMs) {
      throw new HttpError(422, 'booking_in_past', 'Нельзя перенести бронь в прошлое');
    }
    const conflicts = findConflicts(db, {
      unitIds,
      startAt: window.start_at,
      endAt: window.end_at,
      bufferMinutes: buffer,
      excludeBookingId: id,
    });
    if (conflicts.length) {
      throw new HttpError(409, 'booking_conflict', 'Единица занята на выбранный период', {
        conflicts,
        alternatives: {
          unit_ids: alternativesFor(db, {
            locationId: fresh.location_id,
            unitIds: conflicts.map((c) => c.unit_id),
            startAt: window.start_at,
            endAt: window.end_at,
            bufferMinutes: buffer,
            excludeBookingId: id,
          }),
        },
      });
    }
    const now = nowIso(clock);
    let total = 0;
    let deposit = 0;
    for (const u of units) {
      total += u.price_per_day_cents * window.days;
      deposit += u.deposit_cents;
    }
    db.prepare('DELETE FROM booking_units WHERE booking_id=?').run(id);
    const insertUnit = db.prepare(
      `INSERT INTO booking_units(booking_id, unit_id, price_per_day_cents, price_mode, days,
        line_total_cents, deposit_cents) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const u of units) {
      insertUnit.run(
        id,
        u.id,
        u.price_per_day_cents,
        u.price_mode,
        window.days,
        u.price_per_day_cents * window.days,
        u.deposit_cents,
      );
    }
    const updated = db.prepare(
      `UPDATE bookings SET start_at=?, end_at=?, start_local_date=?, end_local_date=?,
        start_local_time=?, end_local_time=?, total_cents=?, deposit_cents=?, comment=?, updated_at=?
       WHERE id=? AND status='reserved'`,
    ).run(
      window.start_at,
      window.end_at,
      window.start_local_date,
      window.end_local_date,
      window.start_local_time,
      window.end_local_time,
      total,
      deposit,
      comment !== undefined ? (comment ? String(comment).slice(0, 2000) : null) : booking.comment,
      now,
      id,
    );
    if (updated.changes !== 1) throw transitionError('reserved', 'updated');
    db.prepare(`UPDATE deposits SET amount_cents=? WHERE booking_id=? AND status='planned'`).run(deposit, id);
    db.prepare(
      `INSERT INTO booking_status_history(booking_id, from_status, to_status, actor_id, at, reason, metadata_json)
       VALUES (?, 'reserved', 'reserved', ?, ?, 'update', ?)`,
    ).run(id, user ? user.id : null, now, JSON.stringify({ unit_ids: unitIds, total_cents: total }));
    audit(db, {
      actorId: user.id,
      action: 'booking.update',
      entityType: 'booking',
      entityId: id,
      ip,
      at: now,
      details: { unit_ids: unitIds, total_cents: total },
    });
    return { booking: getBooking(db, id), warning: window.warning };
  });
}

function cancelBooking(db, id, { user, reason = '', ip, clock }) {
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
  assertTransition(booking.status, 'cancelled');
  const now = nowIso(clock);
  return withImmediate(db, () => {
    const fresh = freshTransition(db, id, 'cancelled');
    const updated = db
      .prepare('UPDATE bookings SET status=?, cancelled_at=?, cancel_reason=?, updated_at=? WHERE id=? AND status=?')
      .run('cancelled', now, reason ? String(reason).slice(0, 1000) : null, now, id, fresh.status);
    if (updated.changes !== 1) throw transitionError(fresh.status, 'cancelled');
    db.prepare(`UPDATE deposits SET status='cancelled' WHERE booking_id=? AND status='planned'`).run(id);
    db.prepare(
      `INSERT INTO booking_status_history(booking_id, from_status, to_status, actor_id, at, reason)
       VALUES (?, ?, 'cancelled', ?, ?, ?)`,
    ).run(id, fresh.status, user ? user.id : null, now, reason || 'cancel');
    audit(db, {
      actorId: user ? user.id : null,
      action: 'booking.cancel',
      entityType: 'booking',
      entityId: id,
      ip,
      at: now,
      details: { reason },
    });
    return getBooking(db, id);
  });
}

function issueBooking(db, id, { user, checklist, signed_name, deposit_method, note, ip, clock }) {
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
  assertTransition(booking.status, 'issued');
  const nowMs = typeof clock === 'function' ? clock() : Date.now();
  const now = nowIso(clock);
  if (nowMs < Date.parse(booking.start_at)) {
    throw new HttpError(422, 'too_early', 'Выдача раньше начала брони. Сначала измените начало брони');
  }

  return withImmediate(db, () => {
    const freshBookingRow = freshTransition(db, id, 'issued');
    if (nowMs < Date.parse(freshBookingRow.start_at)) {
      throw new HttpError(422, 'too_early', 'Выдача раньше начала брони. Сначала измените начало брони');
    }
    const freshLocation = db.prepare('SELECT * FROM locations WHERE id=?').get(freshBookingRow.location_id);
    const freshClient = db.prepare('SELECT * FROM clients WHERE id=?').get(freshBookingRow.client_id);
    assertClientLocation(freshBookingRow.location_id, freshClient, user);
    const freshPackageRows = bookingUnits(db, id);
    const freshChecks = validateChecklist(db, id, checklist);
    for (const u of freshPackageRows) {
      const fresh = db.prepare('SELECT * FROM units WHERE id=?').get(u.unit_id);
      if (!fresh || fresh.status !== 'available') {
        throw new HttpError(409, 'unit_unavailable', `Единица ${u.inventory_no} недоступна для выдачи`);
      }
      const otherIssue = db
        .prepare(
          `SELECT b.id, b.number FROM booking_units bu JOIN bookings b ON b.id=bu.booking_id
           WHERE bu.unit_id=? AND b.status='issued' AND b.id<>? LIMIT 1`,
        )
        .get(u.unit_id, id);
      if (otherIssue) {
        throw new HttpError(409, 'unit_unavailable', `Единица ${u.inventory_no} уже выдана по брони ${otherIssue.number}`, {
          unit_id: u.unit_id,
          booking_id: otherIssue.id,
        });
      }
    }
    const inspectionInfo = db
      .prepare(
        `INSERT INTO inspections(booking_id, kind, at, actor_id, note, signed_name, signed_at, signed_ip, created_at)
         VALUES (?, 'issue', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, now, user.id, note || null, signed_name || null, signed_name ? now : null, ip, now);
    const inspectionId = Number(inspectionInfo.lastInsertRowid);
    const insertInspectionUnit = db.prepare(
      `INSERT INTO inspection_units(inspection_id, booking_unit_id, condition, checklist_json, note)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const u of freshPackageRows) {
      const c = freshChecks.get(u.id);
      insertInspectionUnit.run(
        inspectionId,
        u.id,
        c.condition,
        JSON.stringify(c.checklist),
        c.note,
      );
    }
    const deposit = db.prepare('SELECT * FROM deposits WHERE booking_id=?').get(id);
    const method = deposit_method || deposit.method || 'cash';
    if (!['cash', 'card_offline', 'transfer', 'none'].includes(method)) {
      throw new HttpError(422, 'invalid_deposit_method', 'Недопустимый способ залога');
    }
    const depositStatus = deposit.amount_cents > 0 ? 'held' : 'returned';
    db.prepare('UPDATE deposits SET method=?, status=?, held_at=?, note=? WHERE id=?').run(
      method,
      deposit.amount_cents > 0 ? 'held' : 'returned',
      now,
      note || deposit.note,
      deposit.id,
    );
    if (deposit.amount_cents > 0) {
      db.prepare(
        `INSERT INTO deposit_transactions(deposit_id, kind, amount_cents, at, actor_id, reason)
         VALUES (?, 'hold', ?, ?, ?, 'issue')`,
      ).run(deposit.id, deposit.amount_cents, now, user.id);
    }
    const issuedUpdate = db
      .prepare('UPDATE bookings SET status=?, updated_at=? WHERE id=? AND status=?')
      .run('issued', now, id, 'reserved');
    if (issuedUpdate.changes !== 1) throw transitionError('reserved', 'issued');
    const freshBooking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
    const settings = db.prepare('SELECT * FROM settings WHERE id=1').get();
    const snapshot = buildSnapshot(db, freshBooking, {
      kind: 'issue_act',
      settings,
      location: freshLocation,
      client: freshClient,
      units: freshPackageRows.map((u) => {
        const c = freshChecks.get(u.id);
        return { ...u, condition: c.condition, checklist: c.checklist, note: c.note };
      }),
      inspection: { id: inspectionId, kind: 'issue', at: now, note: note || null, signed_name: signed_name || null },
      actor: user,
      signedName: signed_name || null,
      now,
    });
    const doc = createDocument(db, { booking: freshBooking, kind: 'issue_act', snapshot, now });
    db.prepare('UPDATE inspections SET document_hash=? WHERE id=?').run(doc.content_hash, inspectionId);
    db.prepare(
      `INSERT INTO booking_status_history(booking_id, from_status, to_status, actor_id, at, reason, metadata_json)
       VALUES (?, 'reserved', 'issued', ?, ?, 'issue', ?)`,
    ).run(id, user.id, now, JSON.stringify({ document_id: doc.id, document_number: doc.number }));
    audit(db, {
      actorId: user.id,
      action: 'booking.issue',
      entityType: 'booking',
      entityId: id,
      ip,
      at: now,
      details: { document_id: doc.id, document_number: doc.number, deposit_status: depositStatus },
    });
    return { booking: getBooking(db, id), document: { id: doc.id, number: doc.number, content_hash: doc.content_hash }, warning: nowMs < Date.parse(booking.start_at) ? 'early' : undefined };
  });
}

function returnBooking(db, id, { user, checklist, damages, signed_name, note, units_to_repair, ip, clock }) {
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
  assertTransition(booking.status, 'returned');
  const nowMs = typeof clock === 'function' ? clock() : Date.now();
  const now = nowIso(clock);
  const location = db.prepare('SELECT * FROM locations WHERE id=?').get(booking.location_id);
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(booking.client_id);
  assertClientLocation(booking.location_id, client, user);
  const packageRows = bookingUnits(db, id);
  const checks = validateChecklist(db, id, checklist);
  const unitIds = new Set(packageRows.map((u) => u.unit_id));
  const damageRows = [];
  const repairSkipped = [];
  if (damages !== undefined && damages !== null) {
    if (!Array.isArray(damages)) throw new HttpError(422, 'invalid_damages', 'Повреждения должны быть массивом');
    for (const d of damages) {
      const unitId = Number(d && d.unit_id);
      if (!unitIds.has(unitId)) throw new HttpError(422, 'invalid_damages', 'Единица повреждения не входит в бронь');
      const amount = Number(d.amount_cents);
      if (!Number.isInteger(amount) || amount < 0) {
        throw new HttpError(422, 'invalid_amount', 'Сумма удержания должна быть целым неотрицательным числом копеек');
      }
      const description = String((d && d.description) || '').trim();
      if (!description) throw new HttpError(422, 'invalid_damages', 'Опишите повреждение или недостачу');
      damageRows.push({ unit_id: unitId, amount_cents: amount, description: description.slice(0, 1000) });
    }
  }

  return withImmediate(db, () => {
    freshTransition(db, id, 'returned');
    const deposit = db.prepare('SELECT * FROM deposits WHERE booking_id=?').get(id);
    const txs = db
      .prepare('SELECT kind, amount_cents FROM deposit_transactions WHERE deposit_id=?')
      .all(deposit.id);
    const alreadyReleased = txs
      .filter((t) => t.kind === 'release' || t.kind === 'withhold' || t.kind === 'adjust')
      .reduce((s, t) => s + t.amount_cents, 0);
    const available = deposit.amount_cents - alreadyReleased;
    const damageTotal = damageRows.reduce((s, d) => s + d.amount_cents, 0);
    if (damageTotal > available) {
      throw new HttpError(422, 'deposit_unbalanced', 'Удержание превышает доступный залог');
    }
    const withhold = damageTotal;
    const release = available - withhold;
    const inspectionInfo = db
      .prepare(
        `INSERT INTO inspections(booking_id, kind, at, actor_id, note, signed_name, signed_at, signed_ip, created_at)
         VALUES (?, 'return', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, now, user.id, note || null, signed_name || null, signed_name ? now : null, ip, now);
    const inspectionId = Number(inspectionInfo.lastInsertRowid);
    const insertInspectionUnit = db.prepare(
      `INSERT INTO inspection_units(inspection_id, booking_unit_id, condition, checklist_json, note)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const u of packageRows) {
      const c = checks.get(u.id);
      insertInspectionUnit.run(inspectionId, u.id, c.condition, JSON.stringify(c.checklist), c.note);
    }
    for (const d of damageRows) {
      db.prepare(
        `INSERT INTO damages(booking_id, unit_id, inspection_id, description, amount_cents,
          deposit_covered_cents, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'settled', ?)`,
      ).run(id, d.unit_id, inspectionId, d.description, d.amount_cents, d.amount_cents, now);
    }
    if (release > 0) {
      db.prepare(
        `INSERT INTO deposit_transactions(deposit_id, kind, amount_cents, at, actor_id, reason)
         VALUES (?, 'release', ?, ?, ?, 'return')`,
      ).run(deposit.id, release, now, user.id);
    }
    if (withhold > 0) {
      db.prepare(
        `INSERT INTO deposit_transactions(deposit_id, kind, amount_cents, at, actor_id, reason)
         VALUES (?, 'withhold', ?, ?, ?, 'damage')`,
      ).run(deposit.id, withhold, now, user.id);
    }
    let depositStatus;
    if (withhold === 0) depositStatus = 'returned';
    else if (release > 0) depositStatus = 'partially_returned';
    else depositStatus = 'withheld';
    db.prepare('UPDATE deposits SET status=?, settled_at=?, note=? WHERE id=?').run(
      depositStatus,
      now,
      note || deposit.note,
      deposit.id,
    );
    const returnedUpdate = db
      .prepare('UPDATE bookings SET status=?, actual_return_at=?, updated_at=? WHERE id=? AND status=?')
      .run('returned', now, now, id, 'issued');
    if (returnedUpdate.changes !== 1) throw transitionError('issued', 'returned');
    const freshBooking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
    const settings = db.prepare('SELECT * FROM settings WHERE id=1').get();
    const snapshot = buildSnapshot(db, freshBooking, {
      kind: 'return_act',
      settings,
      location,
      client,
      units: packageRows.map((u) => {
        const c = checks.get(u.id);
        return { ...u, condition: c.condition, checklist: c.checklist, note: c.note };
      }),
      inspection: { id: inspectionId, kind: 'return', at: now, note: note || null, signed_name: signed_name || null },
      actor: user,
      signedName: signed_name || null,
      now,
    });
    snapshot.deposit = {
      amount_cents: deposit.amount_cents,
      release_cents: release,
      withhold_cents: withhold,
      status: depositStatus,
      method: deposit.method,
    };
    snapshot.damages = damageRows;
    const doc = createDocument(db, { booking: freshBooking, kind: 'return_act', snapshot, now });
    db.prepare('UPDATE inspections SET document_hash=? WHERE id=?').run(doc.content_hash, inspectionId);
    db.prepare(
      `INSERT INTO booking_status_history(booking_id, from_status, to_status, actor_id, at, reason, metadata_json)
       VALUES (?, 'issued', 'returned', ?, ?, 'return', ?)`,
    ).run(id, user.id, now, JSON.stringify({ document_id: doc.id, document_number: doc.number, withhold, release }));
    if (Array.isArray(units_to_repair)) {
      for (const raw of units_to_repair) {
        const unitId = Number(raw);
        if (!unitIds.has(unitId)) continue;
        const active = db
          .prepare(
            `SELECT b.id, b.number FROM booking_units bu JOIN bookings b ON b.id=bu.booking_id
             WHERE bu.unit_id=? AND b.status IN ('reserved','issued') AND b.id<>? LIMIT 1`,
          )
          .get(unitId, id);
        if (active) {
          repairSkipped.push({ unit_id: unitId, booking_id: active.id, booking_number: active.number });
          continue;
        }
        const unit = db.prepare('SELECT * FROM units WHERE id=?').get(unitId);
        if (unit && unit.status === 'available') {
          db.prepare('UPDATE units SET status=?, updated_at=?, version=version+1 WHERE id=?').run('repair', now, unitId);
          db.prepare(
            `INSERT INTO unit_status_history(unit_id, from_status, to_status, actor_id, at, reason)
             VALUES (?, 'available', 'repair', ?, ?, 'damage_on_return')`,
          ).run(unitId, user.id, now);
        }
      }
    }
    audit(db, {
      actorId: user.id,
      action: 'booking.return',
      entityType: 'booking',
      entityId: id,
      ip,
      at: now,
      details: {
        document_id: doc.id,
        document_number: doc.number,
        deposit_status: depositStatus,
        release_cents: release,
        withhold_cents: withhold,
        late: nowMs > Date.parse(booking.end_at),
      },
    });
    return {
      booking: getBooking(db, id),
      document: { id: doc.id, number: doc.number, content_hash: doc.content_hash },
      late: nowMs > Date.parse(booking.end_at),
      repair_skipped: repairSkipped,
    };
  });
}

function closeBooking(db, id, { user, reason = '', ip, clock }) {
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
  assertTransition(booking.status, 'closed');
  const now = nowIso(clock);
  return withImmediate(db, () => {
    const fresh = freshTransition(db, id, 'closed');
    const deposit = depositInfo(db, id);
    if (deposit && !deposit.settled) {
      throw new HttpError(409, 'deposit_not_settled', 'Залог не урегулирован');
    }
    const updated = db
      .prepare('UPDATE bookings SET status=?, updated_at=? WHERE id=? AND status=?')
      .run('closed', now, id, fresh.status);
    if (updated.changes !== 1) throw transitionError(fresh.status, 'closed');
    db.prepare(
      `INSERT INTO booking_status_history(booking_id, from_status, to_status, actor_id, at, reason)
       VALUES (?, ?, 'closed', ?, ?, ?)`,
    ).run(id, fresh.status, user ? user.id : null, now, reason || 'close');
    audit(db, {
      actorId: user ? user.id : null,
      action: 'booking.close',
      entityType: 'booking',
      entityId: id,
      ip,
      at: now,
      details: { reason },
    });
    return getBooking(db, id);
  });
}

function extendBooking(db, id, { user, end_date, end_time, ip, clock }) {
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
  if (!['reserved', 'issued'].includes(booking.status)) {
    throw new HttpError(409, 'invalid_transition', 'Продлевать можно только до возврата');
  }
  const settings = db.prepare('SELECT * FROM settings WHERE id=1').get();
  const buffer = settings.turnaround_minutes || 0;
  return withImmediate(db, () => {
    const fresh = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
    if (!fresh) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
    if (!['reserved', 'issued'].includes(fresh.status)) {
      throw new HttpError(409, 'invalid_transition', 'Продлевать можно только до возврата');
    }
    const window = computeWindow({
      start_date: fresh.start_local_date,
      end_date: end_date || fresh.end_local_date,
      start_time: fresh.start_local_time,
      end_time: end_time || fresh.end_local_time,
      timezone: fresh.timezone,
    });
    if (Date.parse(window.end_at) <= Date.parse(fresh.end_at)) {
      throw new HttpError(422, 'invalid_period', 'Новое окончание должно быть позже текущего');
    }
    assertBookingHorizon(settings, fresh.timezone, window.end_local_date, clock);
    const unitIds = db.prepare('SELECT unit_id FROM booking_units WHERE booking_id=?').all(id).map((r) => r.unit_id);
    const conflicts = findConflicts(db, {
      unitIds,
      startAt: window.start_at,
      endAt: window.end_at,
      bufferMinutes: buffer,
      excludeBookingId: id,
    });
    if (conflicts.length) {
      throw new HttpError(409, 'booking_conflict', 'Продление конфликтует со следующей бронью', {
        conflicts,
      });
    }
    const now = nowIso(clock);
    db.prepare(
      `UPDATE booking_units SET days=?, line_total_cents=price_per_day_cents * ? WHERE booking_id=?`,
    ).run(window.days, window.days, id);
    const total = db
      .prepare('SELECT COALESCE(SUM(line_total_cents),0) AS t FROM booking_units WHERE booking_id=?')
      .get(id).t;
    const updated = db.prepare(
      `UPDATE bookings SET end_at=?, end_local_date=?, end_local_time=?, total_cents=?, updated_at=?
       WHERE id=? AND status=?`,
    ).run(window.end_at, window.end_local_date, window.end_local_time, total, now, id, fresh.status);
    if (updated.changes !== 1) throw transitionError(fresh.status, 'extended');
    db.prepare(
      `INSERT INTO booking_status_history(booking_id, from_status, to_status, actor_id, at, reason, metadata_json)
       VALUES (?, ?, ?, ?, ?, 'extend', ?)`,
    ).run(id, fresh.status, fresh.status, user.id, now, JSON.stringify({ end_at: window.end_at }));
    audit(db, {
      actorId: user.id,
      action: 'booking.extend',
      entityType: 'booking',
      entityId: id,
      ip,
      at: now,
      details: { previous_end_at: fresh.end_at, end_at: window.end_at },
    });
    return getBooking(db, id);
  });
}

function applyDepositOperation(db, id, { user, kind, amount_cents, reason, ip, clock }) {
  const booking = db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  if (!booking) throw new HttpError(404, 'booking_not_found', 'Бронь не найдена');
  if (!['release', 'withhold', 'adjust'].includes(kind)) {
    throw new HttpError(422, 'invalid_deposit_operation', 'Недопустимая операция залога');
  }
  const amount = Number(amount_cents);
  if (!Number.isInteger(amount) || amount < 0) {
    throw new HttpError(422, 'invalid_amount', 'Сумма должна быть целым неотрицательным числом копеек');
  }
  return withImmediate(db, () => {
    const deposit = db.prepare('SELECT * FROM deposits WHERE booking_id=?').get(id);
    if (!deposit) throw new HttpError(404, 'deposit_not_found', 'Залог не найден');
    if (!['held', 'partially_returned'].includes(deposit.status)) {
      throw new HttpError(409, 'deposit_not_settled', 'Залог уже урегулирован или ещё не удержан');
    }
    const txs = db
      .prepare('SELECT kind, amount_cents FROM deposit_transactions WHERE deposit_id=?')
      .all(deposit.id);
    const used = txs
      .filter((t) => t.kind !== 'hold')
      .reduce((s, t) => s + t.amount_cents, 0);
    if (used + amount > deposit.amount_cents) {
      throw new HttpError(422, 'deposit_unbalanced', 'Операция превышает остаток залога');
    }
    const now = nowIso(clock);
    db.prepare(
      `INSERT INTO deposit_transactions(deposit_id, kind, amount_cents, at, actor_id, reason)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(deposit.id, kind, amount, now, user.id, reason || null);
    const release = txs.filter((t) => t.kind === 'release' || t.kind === 'adjust').reduce((s, t) => s + t.amount_cents, 0);
    const withhold = txs.filter((t) => t.kind === 'withhold').reduce((s, t) => s + t.amount_cents, 0);
    const nextWithhold = withhold + (kind === 'withhold' ? amount : 0);
    const nextRelease = release + (kind !== 'withhold' ? amount : 0);
    let status = 'held';
    if (nextRelease + nextWithhold >= deposit.amount_cents) {
      if (nextWithhold > 0 && nextRelease > 0) status = 'partially_returned';
      else if (nextWithhold > 0) status = 'withheld';
      else status = 'returned';
    } else if (nextWithhold > 0) status = 'partially_returned';
    db.prepare('UPDATE deposits SET status=?, settled_at=? WHERE id=?').run(
      status,
      status === 'held' ? null : now,
      deposit.id,
    );
    audit(db, {
      actorId: user.id,
      action: 'deposit.operation',
      entityType: 'booking',
      entityId: id,
      ip,
      at: now,
      details: { kind, amount_cents: amount, status },
    });
    return { deposit: depositInfo(db, id), booking: getBooking(db, id) };
  });
}

function availability(db, { locationId = 1, startAt, endAt, unitIds = [] }) {
  const settings = db.prepare('SELECT * FROM settings WHERE id=1').get();
  const buffer = settings.turnaround_minutes || 0;
  const units = unitIds.length
    ? db
        .prepare(
          `SELECT * FROM units WHERE location_id=? AND id IN (${unitIds.map(() => '?').join(',')})`,
        )
        .all(locationId, ...unitIds)
    : db.prepare("SELECT * FROM units WHERE location_id=? AND status='available' ORDER BY model, inventory_no").all(locationId);
  return units.map((u) => {
    const conflicts =
      u.status === 'available'
        ? findConflicts(db, { unitIds: [u.id], startAt, endAt, bufferMinutes: buffer })
        : [];
    return {
      unit_id: u.id,
      inventory_no: u.inventory_no,
      model: u.model,
      category: u.category,
      status: u.status,
      available: u.status === 'available' && conflicts.length === 0,
      conflicts,
    };
  });
}

module.exports = {
  STATUSES,
  TRANSITIONS,
  assertTransition,
  computeWindow,
  findConflicts,
  alternativesFor,
  getBooking,
  listBookings,
  createBooking,
  updateBooking,
  cancelBooking,
  issueBooking,
  returnBooking,
  closeBooking,
  extendBooking,
  applyDepositOperation,
  availability,
  bookingUnits,
  depositInfo,
  bookingFlags,
};
