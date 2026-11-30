'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  startServer,
  http,
  login,
  createClient,
  createUnit,
  createBooking,
} = require('./helpers');

test('создание брони: дни, снимок цены и залога, номер', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, {
      inventory_no: 'PRICE-1',
      price_per_day_cents: 125000,
      deposit_cents: 400000,
    });
    const res = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-02',
      end_date: '2026-06-04',
      start_time: '09:00',
      end_time: '18:00',
      unit_ids: [u.id],
      deposit_method: 'cash',
      comment: 'Тест цены',
    });
    assert.equal(res.status, 201, res.text);
    const b = res.json.booking;
    assert.equal(b.status, 'reserved');
    assert.equal(b.rental_days, 3);
    assert.equal(b.total_cents, 375000);
    assert.equal(b.deposit_cents, 400000);
    assert.match(b.number, /^БР-2026-\d{6}$/);
    assert.equal(b.units[0].price_per_day_cents, 125000);
    assert.equal(b.units[0].days, 3);
    assert.equal(b.deposit.status, 'planned');
    assert.equal(b.start_at, '2026-06-02T06:00:00Z');
    assert.equal(b.end_at, '2026-06-04T15:00:00Z');
    const detail = await http(s.base, `/api/v1/bookings/${b.id}`, { cookie: owner.cookie });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.booking.number, b.number);
    assert.equal(detail.json.booking.timezone, 'Europe/Moscow');
  } finally {
    await s.close();
  }
});

test('бронь в прошлом запрещена', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner);
    const res = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-05-30',
      end_date: '2026-05-31',
      start_time: '09:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'booking_in_past');
  } finally {
    await s.close();
  }
});

test('конфликт брони: пересечение блокирует, альтернативы возвращаются', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u1 = await createUnit(s.base, owner, { inventory_no: 'CONF-1', model: 'Перфоратор X' });
    const u2 = await createUnit(s.base, owner, { inventory_no: 'CONF-2', model: 'Перфоратор X' });
    const first = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u1.id],
    });
    assert.equal(first.status, 201);

    const second = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '12:00',
      end_time: '16:00',
      unit_ids: [u1.id],
    });
    assert.equal(second.status, 409);
    assert.equal(second.json.error.code, 'booking_conflict');
    assert.equal(second.json.error.conflicts.length, 1);
    assert.ok(second.json.error.alternatives.unit_ids.some((a) => a.id === u2.id));
  } finally {
    await s.close();
  }
});

test('буфер подготовки: 15 минут конфликт, ровно 30 минут разрешено', async () => {
  const s = await startServer({ turnaroundMinutes: 30 });
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'BUF-1' });
    const a = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '10:00',
      end_time: '12:00',
      unit_ids: [u.id],
    });
    assert.equal(a.status, 201);

    const tooClose = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '12:15',
      end_time: '14:00',
      unit_ids: [u.id],
    });
    assert.equal(tooClose.status, 409);
    assert.equal(tooClose.json.error.code, 'booking_conflict');

    const exact = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '12:30',
      end_time: '14:00',
      unit_ids: [u.id],
    });
    assert.equal(exact.status, 201, exact.text);
  } finally {
    await s.close();
  }
});

test('многоединичная бронь атомарна: одна занята — нет частичных строк', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const free = await createUnit(s.base, owner, { inventory_no: 'ATOM-FREE' });
    const busy = await createUnit(s.base, owner, { inventory_no: 'ATOM-BUSY' });
    const first = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '09:00',
      end_time: '12:00',
      unit_ids: [busy.id],
    });
    assert.equal(first.status, 201);
    const before = s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n;
    const attempt = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '11:30',
      end_time: '18:00',
      unit_ids: [free.id, busy.id],
    });
    assert.equal(attempt.status, 409);
    const after = s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n;
    assert.equal(after, before);
    const freeRows = s.db
      .prepare('SELECT COUNT(*) AS n FROM booking_units WHERE unit_id=?')
      .get(free.id).n;
    assert.equal(freeRows, 0);
  } finally {
    await s.close();
  }
});

test('отмена освобождает интервал, отменённая бронь не блокирует', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'CANCEL-1' });
    const body = {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    };
    const first = await createBooking(s.base, owner, body);
    assert.equal(first.status, 201);
    const cancel = await http(s.base, `/api/v1/bookings/${first.json.booking.id}/cancel`, {
      method: 'POST',
      body: { reason: 'клиент передумал' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.booking.status, 'cancelled');
    const second = await createBooking(s.base, owner, body);
    assert.equal(second.status, 201, second.text);
  } finally {
    await s.close();
  }
});

test('редактирование брони атомарно и заново проверяет конфликты', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const e1 = await createUnit(s.base, owner, { inventory_no: 'EDIT-1' });
    const e2 = await createUnit(s.base, owner, { inventory_no: 'EDIT-2' });
    const a = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-10',
      end_date: '2026-06-10',
      start_time: '10:00',
      end_time: '12:00',
      unit_ids: [e1.id],
    });
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-10',
      end_date: '2026-06-10',
      start_time: '10:00',
      end_time: '12:00',
      unit_ids: [e2.id],
    });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);

    const conflict = await http(s.base, `/api/v1/bookings/${a.json.booking.id}`, {
      method: 'PATCH',
      body: {
        start_date: '2026-06-10',
        end_date: '2026-06-10',
        start_time: '10:00',
        end_time: '12:00',
        unit_ids: [e2.id],
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(conflict.status, 409);
    const unchanged = await http(s.base, `/api/v1/bookings/${a.json.booking.id}`, {
      cookie: owner.cookie,
    });
    assert.deepEqual(unchanged.json.booking.units.map((u) => u.unit_id), [e1.id]);

    const moved = await http(s.base, `/api/v1/bookings/${a.json.booking.id}`, {
      method: 'PATCH',
      body: {
        start_date: '2026-06-11',
        end_date: '2026-06-11',
        start_time: '10:00',
        end_time: '12:00',
        unit_ids: [e2.id],
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(moved.status, 200, moved.text);
    assert.deepEqual(moved.json.booking.units.map((u) => u.unit_id), [e2.id]);
    assert.equal(moved.json.booking.start_local_date, '2026-06-11');
  } finally {
    await s.close();
  }
});

test('availability и board показывают занятость в локальных датах', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u1 = await createUnit(s.base, owner, { inventory_no: 'AV-1' });
    const u2 = await createUnit(s.base, owner, { inventory_no: 'AV-2' });
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-10',
      end_date: '2026-06-10',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u1.id],
    });
    assert.equal(b.status, 201);

    const av = await http(
      s.base,
      `/api/v1/availability?location_id=1&start_date=2026-06-10&end_date=2026-06-10&start_time=12:00&end_time=14:00&unit_ids=${u1.id},${u2.id}`,
      { cookie: owner.cookie },
    );
    assert.equal(av.status, 200);
    const one = av.json.items.find((x) => x.unit_id === u1.id);
    const two = av.json.items.find((x) => x.unit_id === u2.id);
    assert.equal(one.available, false);
    assert.equal(one.conflicts.length, 1);
    assert.equal(two.available, true);

    const board = await http(s.base, '/api/v1/board?location_id=1&date=2026-06-10&days=1', {
      cookie: owner.cookie,
    });
    assert.equal(board.status, 200);
    assert.equal(board.json.today, '2026-06-01');
    assert.equal(board.json.bookings.length, 1);
    assert.equal(board.json.bookings[0].number, b.json.booking.number);
    assert.equal(board.json.bookings[0].start_local_date, '2026-06-10');
    assert.ok(board.json.units.length >= 2);
  } finally {
    await s.close();
  }
});
