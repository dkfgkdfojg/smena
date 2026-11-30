'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  localDateTimeToUtc,
  utcToLocal,
  addDays,
  diffDays,
  localDayBounds,
  isoWeekday,
  isValidTimeZone,
  LocalTimeError,
} = require('../src/time');
const { computeWindow } = require('../src/services/bookings');

test('Europe/Moscow без перехода: 10:00 = 07:00Z', () => {
  const r = localDateTimeToUtc('2026-06-01', '10:00', 'Europe/Moscow');
  assert.equal(r.utc, '2026-06-01T07:00:00Z');
  assert.equal(r.warning, undefined);
  assert.deepEqual(utcToLocal(r.utc, 'Europe/Moscow'), {
    date: '2026-06-01',
    time: '10:00',
    epochMs: r.epochMs,
  });
});

test('Asia/Yekaterinburg UTC+5', () => {
  const r = localDateTimeToUtc('2026-12-01', '09:00', 'Asia/Yekaterinburg');
  assert.equal(r.utc, '2026-12-01T04:00:00Z');
});

test('Berlin: несуществующее время 2026-03-29 02:30 отклоняется', () => {
  assert.throws(
    () => localDateTimeToUtc('2026-03-29', '02:30', 'Europe/Berlin'),
    (err) => err instanceof LocalTimeError && err.code === 'invalid_local_time' && err.status === 422,
  );
});

test('Berlin: неоднозначное время 2026-10-25 02:30 — fold=0 и предупреждение', () => {
  const r = localDateTimeToUtc('2026-10-25', '02:30', 'Europe/Berlin');
  assert.equal(r.warning, 'ambiguous_local_time');
  assert.equal(r.utc, '2026-10-25T00:30:00Z');
});

test('New York: весенний пропуск и осенняя неоднозначность', () => {
  assert.throws(
    () => localDateTimeToUtc('2026-03-08', '02:30', 'America/New_York'),
    (err) => err.code === 'invalid_local_time',
  );
  const r = localDateTimeToUtc('2026-11-01', '01:30', 'America/New_York');
  assert.equal(r.warning, 'ambiguous_local_time');
  assert.equal(r.utc, '2026-11-01T05:30:00Z');
});

test('DST-день: локальные 00:00–00:00 следующего дня дают 23 часа', () => {
  const b = localDayBounds('2026-03-29', 'Europe/Berlin');
  assert.equal((b.endEpoch - b.startEpoch) / 3600000, 23);
  const b2 = localDayBounds('2026-10-25', 'Europe/Berlin');
  assert.equal((b2.endEpoch - b2.startEpoch) / 3600000, 25);
});

test('календарная арифметика дат', () => {
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(diffDays('2026-12-01', '2026-12-03'), 2);
  assert.equal(isoWeekday('2026-06-01'), 1);
  assert.equal(isValidTimeZone('Europe/Moscow'), true);
  assert.equal(isValidTimeZone('Mars/Olympus'), false);
});

test('бронь на 3 дня: 01.12 09:00–03.12 18:00 = 3 дня', () => {
  const w = computeWindow({
    start_date: '2026-12-01',
    end_date: '2026-12-03',
    start_time: '09:00',
    end_time: '18:00',
    timezone: 'Europe/Moscow',
  });
  assert.equal(w.days, 3);
  assert.equal(w.start_at, '2026-12-01T06:00:00Z');
  assert.equal(w.end_at, '2026-12-03T15:00:00Z');
});

test('бронь на один день с end_time <= start_time отклоняется', () => {
  assert.throws(
    () =>
      computeWindow({
        start_date: '2026-12-01',
        end_date: '2026-12-01',
        start_time: '18:00',
        end_time: '09:00',
        timezone: 'Europe/Moscow',
      }),
    (err) => err.status === 422 && err.code === 'invalid_period',
  );
});

test('полуоткрытые интервалы: стык 18:00 и 18:00 не конфликтует (проверка через БД)', async () => {
  const { startServer, login, createClient, createUnit, createBooking } = require('./helpers');
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { price_per_day_cents: 10000, deposit_cents: 10000 });
    const a = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-02',
      end_date: '2026-06-02',
      start_time: '09:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(a.status, 201);
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-02',
      end_date: '2026-06-02',
      start_time: '18:00',
      end_time: '20:00',
      unit_ids: [u.id],
    });
    assert.equal(b.status, 201);
  } finally {
    await s.close();
  }
});
