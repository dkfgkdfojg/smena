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

test('клиенты: создание, поиск по телефону и имени, правка', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner, 'ООО «Ромашка»', {
      kind: 'company',
      phone: '+7 999 123-45-67',
      email: 'mail@example.test',
      note: 'Постоянный клиент',
    });
    assert.equal(c.kind, 'company');
    assert.ok(c.consent_at);

    const byPhone = await http(s.base, '/api/v1/clients?q=123-45', { cookie: owner.cookie });
    assert.equal(byPhone.status, 200);
    assert.equal(byPhone.json.items.length, 1);
    assert.equal(byPhone.json.items[0].name, 'ООО «Ромашка»');

    const byName = await http(s.base, '/api/v1/clients?q=Ромашка', { cookie: owner.cookie });
    assert.equal(byName.json.items.length, 1);

    const patch = await http(s.base, `/api/v1/clients/${c.id}`, {
      method: 'PATCH',
      body: { note: 'Обновлённая заметка', phone: '+7 999 000-00-00' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.client.note, 'Обновлённая заметка');

    const detail = await http(s.base, `/api/v1/clients/${c.id}`, { cookie: owner.cookie });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json.bookings, []);

    const bad = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: '   ' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(bad.status, 422);
  } finally {
    await s.close();
  }
});

test('XSS в имени клиента возвращается как данные и не ломает JSON', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const name = '<script>alert(1)</script>';
    const c = await createClient(s.base, owner, name);
    assert.equal(c.name, name);
    const list = await http(s.base, '/api/v1/clients', { cookie: owner.cookie });
    assert.equal(list.json.items[0].name, name);
    assert.match(list.headers.get('content-type'), /application\/json/);
    assert.equal(list.headers.get('x-content-type-options'), 'nosniff');
    const unit = await createUnit(s.base, owner, { inventory_no: 'XSS-1', deposit_cents: 1000 });
    const booking = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-01',
      end_date: '2026-06-01',
      start_time: '09:00',
      end_time: '18:00',
      unit_ids: [unit.id],
    });
    const issued = await http(s.base, `/api/v1/bookings/${booking.json.booking.id}/issue`, {
      method: 'POST',
      body: { checklist: [{ unit_id: unit.id, condition: 'ok' }] },
      cookie: owner.cookie,
      csrf: owner.csrf,
      idempotencyKey: 'xss-issue-1',
    });
    assert.equal(issued.status, 200, issued.text);
    const act = await http(s.base, `/api/v1/bookings/${booking.json.booking.id}/act?kind=issue`, {
      cookie: owner.cookie,
    });
    assert.equal(act.status, 200);
    assert.doesNotMatch(act.text, /<script>alert/);
    assert.match(act.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  } finally {
    await s.close();
  }
});

test('SQL-инъекция в поиске не ломает запрос и не раскрывает данные', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    await createClient(s.base, owner, 'Обычный клиент');
    const res = await http(
      s.base,
      `/api/v1/clients?q=${encodeURIComponent("' OR 1=1 --")}`,
      { cookie: owner.cookie },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.items, []);
    assert.doesNotMatch(res.text, /SQLITE|syntax error/i);
    const units = await http(
      s.base,
      `/api/v1/units?q=${encodeURIComponent("' UNION SELECT * FROM users --")}`,
      { cookie: owner.cookie },
    );
    assert.equal(units.status, 200);
    assert.deepEqual(units.json.items, []);
  } finally {
    await s.close();
  }
});

test('каталог: уникальность инвентарного номера, отрицательные суммы, комплект', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const u = await createUnit(s.base, owner, {
      inventory_no: 'CAT-1',
      price_per_day_cents: 50000,
      deposit_cents: 150000,
    });
    assert.equal(u.status, 'available');

    const dup = await http(s.base, '/api/v1/units', {
      method: 'POST',
      body: {
        location_id: 1,
        inventory_no: 'CAT-1',
        model: 'Дубль',
        price_per_day_cents: 100,
        deposit_cents: 100,
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'unit_exists');

    const negative = await http(s.base, '/api/v1/units', {
      method: 'POST',
      body: {
        location_id: 1,
        inventory_no: 'CAT-2',
        model: 'Минус',
        price_per_day_cents: -1,
        deposit_cents: 100,
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(negative.status, 422);

    const comp = await http(s.base, `/api/v1/units/${u.id}/components`, {
      method: 'POST',
      body: { name: 'Бур 12 мм', qty: 2 },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(comp.status, 201);
    const card = await http(s.base, `/api/v1/units/${u.id}`, { cookie: owner.cookie });
    assert.equal(card.json.components.length, 1);
    assert.equal(card.json.components[0].qty, 2);
    assert.equal(card.json.history.length, 1);
  } finally {
    await s.close();
  }
});

test('ремонт/списание блокируются при активной брони, история пишется', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'ST-1' });
    const booking = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(booking.status, 201);

    const repair = await http(s.base, `/api/v1/units/${u.id}/status`, {
      method: 'POST',
      body: { status: 'repair', reason: 'ТО' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(repair.status, 409);
    assert.equal(repair.json.error.code, 'unit_has_active_bookings');

    const cancel = await http(s.base, `/api/v1/bookings/${booking.json.booking.id}/cancel`, {
      method: 'POST',
      body: { reason: 'нет клиента' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(cancel.status, 200);

    const repairOk = await http(s.base, `/api/v1/units/${u.id}/status`, {
      method: 'POST',
      body: { status: 'repair', reason: 'ТО' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(repairOk.status, 200);
    assert.equal(repairOk.json.unit.status, 'repair');

    const card = await http(s.base, `/api/v1/units/${u.id}`, { cookie: owner.cookie });
    assert.ok(card.json.history.some((h) => h.to_status === 'repair'));

    const back = await http(s.base, `/api/v1/units/${u.id}/status`, {
      method: 'POST',
      body: { status: 'available' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(back.status, 200);
    const retired = await http(s.base, `/api/v1/units/${u.id}/status`, {
      method: 'POST',
      body: { status: 'retired', reason: 'списали' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(retired.status, 200);
    assert.equal(retired.json.unit.status, 'retired');
  } finally {
    await s.close();
  }
});
