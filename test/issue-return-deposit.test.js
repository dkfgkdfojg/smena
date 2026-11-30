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

function issue(s, session, id, body = {}, key = `issue-${id}-${Math.random()}`) {
  return http(s.base, `/api/v1/bookings/${id}/issue`, {
    method: 'POST',
    body,
    cookie: session.cookie,
    csrf: session.csrf,
    idempotencyKey: key,
  });
}

function returnBooking(s, session, id, body = {}, key = `return-${id}-${Math.random()}`) {
  return http(s.base, `/api/v1/bookings/${id}/return`, {
    method: 'POST',
    body,
    cookie: session.cookie,
    csrf: session.csrf,
    idempotencyKey: key,
  });
}

async function todayBooking(s, owner, overrides = {}) {
  const c = await createClient(s.base, owner);
  const u = await createUnit(s.base, owner, {
    inventory_no: overrides.inventory_no || `IR-${Math.random().toString(16).slice(2)}`,
    price_per_day_cents: 100000,
    deposit_cents: overrides.deposit_cents ?? 500000,
  });
  const b = await createBooking(s.base, owner, {
    location_id: 1,
    client_id: c.id,
    start_date: '2026-06-01',
    end_date: '2026-06-01',
    start_time: overrides.start_time || '09:00',
    end_time: overrides.end_time || '18:00',
    unit_ids: [u.id],
  });
  assert.equal(b.status, 201, b.text);
  return { client: c, unit: u, booking: b.json.booking };
}

test('выдача: статус, залог held, акт с хешем и идемпотентность', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const { unit, booking } = await todayBooking(s, owner);
    const body = {
      checklist: [{ unit_id: unit.id, condition: 'minor', note: 'царапина' }],
      deposit_method: 'cash',
      signed_name: 'Иван Петров',
      note: 'Выдан кейс',
    };
    const first = await issue(s, owner, booking.id, body, 'same-key-1');
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.booking.status, 'issued');
    assert.equal(first.json.booking.deposit.status, 'held');
    assert.equal(first.json.document.content_hash.length, 64);
    assert.match(first.json.document.number, /^АВ-2026-\d{6}$/);
    const act = await http(s.base, `/api/v1/bookings/${booking.id}/act?kind=issue`, {
      cookie: owner.cookie,
    });
    assert.equal(act.status, 200);
    assert.match(act.text, /Акт выдачи/);
    assert.match(act.text, new RegExp(first.json.document.content_hash));
    assert.match(act.headers.get('content-type'), /text\/html/);

    const replay = await issue(s, owner, booking.id, body, 'same-key-1');
    assert.equal(replay.status, 200);
    assert.equal(replay.json.document.id, first.json.document.id);
    const inspections = s.db
      .prepare("SELECT COUNT(*) AS n FROM inspections WHERE booking_id=? AND kind='issue'")
      .get(booking.id).n;
    assert.equal(inspections, 1);

    const conflict = await issue(
      s,
      owner,
      booking.id,
      { checklist: [], deposit_method: 'transfer' },
      'same-key-1',
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, 'idempotency_conflict');

    const noKey = await http(s.base, `/api/v1/bookings/${booking.id}/issue`, {
      method: 'POST',
      body: {},
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(noKey.status, 400);
    assert.equal(noKey.json.error.code, 'idempotency_key_required');
  } finally {
    await s.close();
  }
});

test('ранняя выдача и выдача единицы в ремонте блокируются', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'EARLY-1', deposit_cents: 100000 });
    const future = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-02',
      end_date: '2026-06-02',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(future.status, 201);
    const early = await issue(s, owner, future.json.booking.id);
    assert.equal(early.status, 422);
    assert.equal(early.json.error.code, 'too_early');

    const u2 = await createUnit(s.base, owner, { inventory_no: 'REPAIR-1' });
    const b2 = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-01',
      end_date: '2026-06-01',
      start_time: '09:00',
      end_time: '18:00',
      unit_ids: [u2.id],
    });
    s.db.prepare("UPDATE units SET status='repair' WHERE id=?").run(u2.id);
    const bad = await issue(s, owner, b2.json.booking.id);
    assert.equal(bad.status, 409);
    assert.equal(bad.json.error.code, 'unit_unavailable');
  } finally {
    await s.close();
  }
});

test('возврат без замечаний: залог возвращён, закрытие, документы', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const { unit, booking } = await todayBooking(s, owner, { deposit_cents: 500000 });
    const issued = await issue(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'ok' }],
      deposit_method: 'cash',
      signed_name: 'Тест',
    });
    assert.equal(issued.status, 200);
    const ret = await returnBooking(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'ok' }],
      signed_name: 'Тест',
      note: 'Без замечаний',
    });
    assert.equal(ret.status, 200, ret.text);
    assert.equal(ret.json.booking.status, 'returned');
    assert.equal(ret.json.booking.deposit.status, 'returned');
    assert.equal(ret.json.booking.deposit.sums.release, 500000);
    assert.equal(ret.json.booking.deposit.sums.withhold, 0);
    assert.ok(ret.json.booking.actual_return_at);
    assert.equal(ret.json.document.content_hash.length, 64);

    const close = await http(s.base, `/api/v1/bookings/${booking.id}/close`, {
      method: 'POST',
      body: { reason: 'закрыто' },
      cookie: owner.cookie,
      csrf: owner.csrf,
      idempotencyKey: 'close-1',
    });
    assert.equal(close.status, 200, close.text);
    assert.equal(close.json.booking.status, 'closed');
    assert.equal(close.json.booking.documents.length, 2);

    const cancelIssued = await http(s.base, `/api/v1/bookings/${booking.id}/cancel`, {
      method: 'POST',
      body: {},
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(cancelIssued.status, 409);
    assert.equal(cancelIssued.json.error.code, 'invalid_transition');
  } finally {
    await s.close();
  }
});

test('возврат с удержанием: release + withhold = hold, закрытие после урегулирования', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const { unit, booking } = await todayBooking(s, owner, {
      deposit_cents: 500000,
      inventory_no: 'DMG-1',
    });
    const issued = await issue(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'ok' }],
      deposit_method: 'cash',
    });
    assert.equal(issued.status, 200);
    const ret = await returnBooking(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'major' }],
      damages: [{ unit_id: unit.id, description: 'Скол корпуса', amount_cents: 200000 }],
      signed_name: 'Тест',
    });
    assert.equal(ret.status, 200, ret.text);
    assert.equal(ret.json.booking.deposit.sums.hold, 500000);
    assert.equal(ret.json.booking.deposit.sums.release, 300000);
    assert.equal(ret.json.booking.deposit.sums.withhold, 200000);
    assert.equal(ret.json.booking.deposit.settled, true);
    assert.equal(ret.json.booking.deposit.status, 'partially_returned');
    const damage = s.db.prepare('SELECT * FROM damages WHERE booking_id=?').get(booking.id);
    assert.equal(damage.amount_cents, 200000);
    assert.equal(damage.description, 'Скол корпуса');

    const close = await http(s.base, `/api/v1/bookings/${booking.id}/close`, {
      method: 'POST',
      body: {},
      cookie: owner.cookie,
      csrf: owner.csrf,
      idempotencyKey: 'close-damage-1',
    });
    assert.equal(close.status, 200);
    assert.equal(close.json.booking.status, 'closed');
  } finally {
    await s.close();
  }
});

test('переудержание залога отклоняется, залог сходится', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const { unit, booking } = await todayBooking(s, owner, { deposit_cents: 100000 });
    await issue(s, owner, booking.id, { checklist: [{ unit_id: unit.id, condition: 'ok' }] });
    const ret = await returnBooking(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'major' }],
      damages: [{ unit_id: unit.id, description: 'Слишком много', amount_cents: 100001 }],
    });
    assert.equal(ret.status, 422);
    assert.equal(ret.json.error.code, 'deposit_unbalanced');
    const dep = s.db.prepare('SELECT status FROM deposits WHERE booking_id=?').get(booking.id);
    assert.equal(dep.status, 'held');
  } finally {
    await s.close();
  }
});

test('поздний возврат принимается, следующая бронь at_risk и не выдаётся раньше', async () => {
  let clockMs = Date.parse('2026-06-01T05:00:00Z');
  const s = await startServer({ clock: () => clockMs });
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, {
      inventory_no: 'LATE-1',
      deposit_cents: 300000,
    });
    const a = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-01',
      end_date: '2026-06-01',
      start_time: '10:00',
      end_time: '12:00',
      unit_ids: [u.id],
    });
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-01',
      end_date: '2026-06-01',
      start_time: '12:00',
      end_time: '14:00',
      unit_ids: [u.id],
    });
    assert.equal(a.status, 201, a.text);
    assert.equal(b.status, 201, b.text);

    clockMs = Date.parse('2026-06-01T07:00:00Z');
    const issuedA = await issue(s, owner, a.json.booking.id, {
      checklist: [{ unit_id: u.id, condition: 'ok' }],
    });
    assert.equal(issuedA.status, 200, issuedA.text);

    clockMs = Date.parse('2026-06-01T10:00:00Z');
    const board = await http(s.base, '/api/v1/board?location_id=1&date=2026-06-01&days=1', {
      cookie: owner.cookie,
    });
    assert.equal(board.status, 200);
    const aOut = board.json.bookings.find((x) => x.id === a.json.booking.id);
    const bOut = board.json.bookings.find((x) => x.id === b.json.booking.id);
    assert.equal(aOut.flags.overdue, true);
    assert.equal(bOut.flags.at_risk, true);

    const ret = await returnBooking(s, owner, a.json.booking.id, {
      checklist: [{ unit_id: u.id, condition: 'ok' }],
    });
    assert.equal(ret.status, 200, ret.text);
    assert.equal(ret.json.late, true);
    assert.equal(ret.json.booking.flags.late, true);

    const issuedB = await issue(s, owner, b.json.booking.id, {
      checklist: [{ unit_id: u.id, condition: 'ok' }],
    });
    assert.equal(issuedB.status, 200, issuedB.text);
    assert.equal(issuedB.json.booking.status, 'issued');
  } finally {
    await s.close();
  }
});

test('недопустимые переходы дают 409 invalid_transition', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const { booking } = await todayBooking(s, owner);
    const closeReserved = await http(s.base, `/api/v1/bookings/${booking.id}/close`, {
      method: 'POST',
      body: {},
      cookie: owner.cookie,
      csrf: owner.csrf,
      idempotencyKey: 'close-invalid-1',
    });
    assert.equal(closeReserved.status, 409);
    assert.equal(closeReserved.json.error.code, 'invalid_transition');
    const retReserved = await returnBooking(s, owner, booking.id);
    assert.equal(retReserved.status, 409);
    assert.equal(retReserved.json.error.code, 'invalid_transition');
  } finally {
    await s.close();
  }
});

test('возврат не откатывается, если ремонт блокирует будущая бронь', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'REPAIR-SKIP', deposit_cents: 100000 });
    const a = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-01',
      end_date: '2026-06-01',
      start_time: '09:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-02',
      end_date: '2026-06-02',
      start_time: '09:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const issued = await issue(s, owner, a.json.booking.id, {
      checklist: [{ unit_id: u.id, condition: 'ok' }],
    });
    assert.equal(issued.status, 200, issued.text);
    const ret = await returnBooking(s, owner, a.json.booking.id, {
      checklist: [{ unit_id: u.id, condition: 'major' }],
      units_to_repair: [u.id],
      signed_name: 'Тест',
    });
    assert.equal(ret.status, 200, ret.text);
    assert.equal(ret.json.booking.status, 'returned');
    assert.equal(ret.json.repair_skipped.length, 1);
    const unit = s.db.prepare('SELECT status FROM units WHERE id=?').get(u.id);
    assert.equal(unit.status, 'available');
  } finally {
    await s.close();
  }
});
