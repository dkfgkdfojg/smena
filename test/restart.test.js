'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
  startServer,
  http,
  login,
  createClient,
  createUnit,
  createBooking,
} = require('./helpers');

test('перезапуск: данные, сессия и нумерация сохраняются', async () => {
  const s = await startServer();
  let second = null;
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner, 'Клиент после перезапуска');
    const u = await createUnit(s.base, owner, { inventory_no: 'RESTART-1' });
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-02',
      end_date: '2026-06-02',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(b.status, 201);
    const number = b.json.booking.number;

    await s.srv.close();

    second = await startServer({ dir: s.dir });
    const staleSession = await http(second.base, '/api/v1/auth/me', { cookie: owner.cookie });
    assert.equal(staleSession.status, 200);

    const relogin = await login(second.base, 'owner', 'owner-password-123');
    assert.equal(relogin.ok, true);
    const list = await http(second.base, '/api/v1/bookings', { cookie: relogin.cookie });
    assert.equal(list.json.items.length, 1);
    assert.equal(list.json.items[0].number, number);
    const clients = await http(second.base, '/api/v1/clients', { cookie: relogin.cookie });
    assert.equal(clients.json.items.some((x) => x.name === 'Клиент после перезапуска'), true);

    const c2 = await createClient(second.base, relogin, 'Второй клиент');
    const u2 = await createUnit(second.base, relogin, { inventory_no: 'RESTART-2' });
    const b2 = await createBooking(second.base, relogin, {
      location_id: 1,
      client_id: c2.id,
      start_date: '2026-06-03',
      end_date: '2026-06-03',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u2.id],
    });
    assert.equal(b2.status, 201);
    assert.notEqual(b2.json.booking.number, number);
    const seq1 = Number(number.split('-').pop());
    const seq2 = Number(b2.json.booking.number.split('-').pop());
    assert.equal(seq2, seq1 + 1);
  } finally {
    if (second) await second.close();
    else if (fs.existsSync(s.dir)) fs.rmSync(s.dir, { recursive: true, force: true });
  }
});
