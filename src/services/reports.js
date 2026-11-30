'use strict';

const { HttpError } = require('../http');
const { parseJson } = require('../db');
const { isValidDate, diffDays, enumerateDates, isoWeekday, utcToLocal, nowIso } = require('../time');

function validatePeriod(from, to) {
  if (!isValidDate(from) || !isValidDate(to)) {
    throw new HttpError(422, 'invalid_period', 'Нужны даты from и to в формате YYYY-MM-DD');
  }
  const days = diffDays(from, to);
  if (days < 0) throw new HttpError(422, 'invalid_period', 'Начало периода позже конца');
  if (days > 365) throw new HttpError(422, 'period_too_long', 'Период отчёта — не больше 366 дней');
  return days + 1;
}

function workingDates(db, { from, to, location }) {
  const hours = parseJson(location.working_hours_json, { days: [1, 2, 3, 4, 5, 6] });
  const allowedDays = Array.isArray(hours.days) && hours.days.length ? new Set(hours.days) : new Set([1, 2, 3, 4, 5, 6]);
  const holidays = new Set(
    db
      .prepare('SELECT date FROM holidays WHERE location_id IS NULL OR location_id=?')
      .all(location.id)
      .map((r) => r.date),
  );
  return enumerateDates(from, to).filter((d) => allowedDays.has(isoWeekday(d)) && !holidays.has(d));
}

function reportSummary(db, { from, to, locationId = 1, clock }) {
  const days = validatePeriod(from, to);
  const location = db.prepare('SELECT * FROM locations WHERE id=?').get(locationId);
  if (!location) throw new HttpError(404, 'location_not_found', 'Точка не найдена');
  const work = workingDates(db, { from, to, location });
  const workSet = new Set(work);
  const units = db.prepare('SELECT * FROM units WHERE location_id=?').all(locationId);
  const availableUnits = units.filter((u) => u.status === 'available');
  const availableUnitDays = availableUnits.length * work.length;

  const bookings = db
    .prepare(
      `SELECT * FROM bookings
       WHERE location_id=? AND status <> 'cancelled'
         AND start_local_date <= ? AND end_local_date >= ?`,
    )
    .all(locationId, to, from);
  const booked = new Set();
  for (const b of bookings) {
    const unitIds = db.prepare('SELECT unit_id FROM booking_units WHERE booking_id=?').all(b.id);
    const start = b.start_local_date > from ? b.start_local_date : from;
    const end = b.end_local_date < to ? b.end_local_date : to;
    for (const d of enumerateDates(start, end)) {
      if (!workSet.has(d)) continue;
      for (const u of unitIds) booked.add(`${u.unit_id}:${d}`);
    }
  }
  const bookedUnitDays = booked.size;
  const periodBookings = bookings.filter((b) => b.start_local_date >= from && b.start_local_date <= to);
  const bookingsTotal = periodBookings.reduce((s, b) => s + b.total_cents, 0);

  const now = nowIso(clock);
  const overdue = db
    .prepare(
      `SELECT COUNT(*) AS n FROM bookings
       WHERE location_id=? AND status='issued' AND end_at < ?`,
    )
    .get(locationId, now).n;

  const damageRows = db
    .prepare(
      `SELECT d.amount_cents, d.created_at FROM damages d
       JOIN bookings b ON b.id=d.booking_id WHERE b.location_id=?`,
    )
    .all(locationId)
    .filter((d) => {
      const localDate = utcToLocal(d.created_at, location.timezone).date;
      return localDate >= from && localDate <= to;
    });
  const damagesCents = damageRows.reduce((s, d) => s + d.amount_cents, 0);

  const depositRows = db
    .prepare(
      `SELECT d.id, d.amount_cents FROM deposits d
       JOIN bookings b ON b.id=d.booking_id
       WHERE b.location_id=? AND d.status IN ('held','partially_returned','returned','withheld')`,
    )
    .all(locationId);
  let depositsRemaining = 0;
  for (const dep of depositRows) {
    const txs = db
      .prepare('SELECT kind, amount_cents FROM deposit_transactions WHERE deposit_id=?')
      .all(dep.id);
    const used = txs
      .filter((t) => t.kind !== 'hold')
      .reduce((s, t) => s + t.amount_cents, 0);
    const remaining = dep.amount_cents - used;
    if (remaining > 0) depositsRemaining += remaining;
  }

  const lateReturns = db
    .prepare(
      `SELECT COUNT(*) AS n FROM bookings
       WHERE location_id=? AND actual_return_at IS NOT NULL AND actual_return_at > end_at
         AND actual_return_at >= ? AND actual_return_at < ?`,
    )
    .get(locationId, from, to).n;

  return {
    period: { from, to, days, timezone: location.timezone, working_days: work.length },
    location: { id: location.id, name: location.name },
    units: {
      total: units.length,
      available: availableUnits.length,
      repair: units.filter((u) => u.status === 'repair').length,
      retired: units.filter((u) => u.status === 'retired').length,
    },
    bookings: {
      count: periodBookings.length,
      total_cents: bookingsTotal,
      active: bookings.filter((b) => b.status === 'reserved' || b.status === 'issued').length,
    },
    utilization: {
      available_unit_days: availableUnitDays,
      booked_unit_days: bookedUnitDays,
      idle_unit_days: Math.max(0, availableUnitDays - bookedUnitDays),
      percent: availableUnitDays === 0 ? 0 : Math.round((bookedUnitDays / availableUnitDays) * 1000) / 10,
    },
    deposits_remaining_cents: depositsRemaining,
    overdue_count: Number(overdue),
    late_returns: Number(lateReturns),
    damages: { count: damageRows.length, amount_cents: damagesCents },
    generated_at: now,
  };
}

function csvEscape(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",;\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(headers, rows) {
  const lines = [headers.map(csvEscape).join(';')];
  for (const row of rows) lines.push(row.map(csvEscape).join(';'));
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}

function buildExport(db, { type = 'bookings', from, to, locationId = 1 }) {
  const location = db.prepare('SELECT * FROM locations WHERE id=?').get(locationId) || {
    id: locationId,
    timezone: 'Europe/Moscow',
  };
  if (type === 'bookings') {
    const rows = db
      .prepare(
        `SELECT b.*, c.name AS client_name, c.phone AS client_phone
         FROM bookings b LEFT JOIN clients c ON c.id=b.client_id
           AND (c.location_id IS NULL OR c.location_id=b.location_id)
         WHERE b.location_id=? ORDER BY b.start_at DESC`,
      )
      .all(locationId);
    const headers = [
      'id',
      'number',
      'status',
      'client',
      'phone',
      'start_at',
      'end_at',
      'start_local',
      'end_local',
      'units',
      'total_cents',
      'deposit_cents',
      'timezone',
    ];
    const out = rows.map((b) => {
      const units = db
        .prepare(
          `SELECT u.inventory_no FROM booking_units bu JOIN units u ON u.id=bu.unit_id WHERE bu.booking_id=?`,
        )
        .all(b.id)
        .map((u) => u.inventory_no)
        .join(', ');
      return [
        b.id,
        b.number,
        b.status,
        b.client_name,
        b.client_phone || '',
        b.start_at,
        b.end_at,
        `${b.start_local_date} ${b.start_local_time}`,
        `${b.end_local_date} ${b.end_local_time}`,
        units,
        b.total_cents,
        b.deposit_cents,
        b.timezone,
      ];
    });
    return { headers, rows: out, filename: `bookings-${locationId}.csv` };
  }
  if (type === 'clients') {
    const rows = db
      .prepare(
        'SELECT id, kind, name, phone, email, note, consent_at, archived_at, created_at FROM clients WHERE location_id=? ORDER BY id',
      )
      .all(locationId);
    const headers = ['id', 'kind', 'name', 'phone', 'email', 'note', 'consent_at', 'archived_at', 'created_at'];
    return {
      headers,
      rows: rows.map((r) => headers.map((h) => r[h] ?? '')),
      filename: 'clients.csv',
    };
  }
  if (type === 'units') {
    const rows = db
      .prepare('SELECT * FROM units WHERE location_id=? ORDER BY inventory_no')
      .all(locationId);
    const headers = [
      'id',
      'inventory_no',
      'model',
      'category',
      'serial_no',
      'status',
      'price_per_day_cents',
      'price_mode',
      'deposit_cents',
      'description',
    ];
    return {
      headers,
      rows: rows.map((r) => headers.map((h) => r[h] ?? '')),
      filename: 'units.csv',
    };
  }
  if (type === 'report') {
    if (!from || !to) throw new HttpError(422, 'invalid_period', 'Для отчёта нужны from и to');
    const s = reportSummary(db, { from, to, locationId });
    const headers = ['metric', 'value', 'unit'];
    const rows = [
      ['Период с', s.period.from, ''],
      ['Период по', s.period.to, ''],
      ['Рабочих дней', s.period.working_days, 'дней'],
      ['Броней', s.bookings.count, 'шт'],
      ['Сумма броней', s.bookings.total_cents, 'коп'],
      ['Доступные единице-дни', s.utilization.available_unit_days, 'дней'],
      ['Занятые единице-дни', s.utilization.booked_unit_days, 'дней'],
      ['Простой', s.utilization.idle_unit_days, 'дней'],
      ['Загрузка', s.utilization.percent, '%'],
      ['Остаток залогов', s.deposits_remaining_cents, 'коп'],
      ['Просрочки', s.overdue_count, 'шт'],
      ['Повреждения', s.damages.amount_cents, 'коп'],
    ];
    return { headers, rows, filename: `report-${from}-${to}.csv` };
  }
  throw new HttpError(422, 'invalid_export_type', 'Неизвестный тип экспорта');
}

module.exports = {
  validatePeriod,
  workingDates,
  reportSummary,
  toCsv,
  csvEscape,
  buildExport,
};
