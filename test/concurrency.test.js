'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  startServer,
  http,
  login,
  createClient,
  createUnit,
  createBooking,
} = require('./helpers');

test('две конкурентные брони одной единицы: ровно один 201 и один 409', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'RACE-1' });
    const body = {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    };
    const [a, b] = await Promise.all([
      createBooking(s.base, owner, body),
      createBooking(s.base, owner, body),
    ]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [201, 409]);
    const failed = a.status === 409 ? a : b;
    assert.equal(failed.json.error.code, 'booking_conflict');
    const count = s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n;
    assert.equal(count, 1);
    const lines = s.db.prepare('SELECT COUNT(*) AS n FROM booking_units').get().n;
    assert.equal(lines, 1);
  } finally {
    await s.close();
  }
});

test('две транзакции из разных worker-потоков: один commit, один booking_conflict', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'RACE-WORKER' });
    const shared = new SharedArrayBuffer(4);
    const workerCode = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const { createBooking } = require(workerData.servicePath);
      const db = new DatabaseSync(workerData.dbPath);
      db.exec('PRAGMA foreign_keys=ON');
      db.exec('PRAGMA journal_mode=WAL');
      db.exec('PRAGMA busy_timeout=5000');
      const flag = new Int32Array(workerData.shared);
      parentPort.postMessage({ ready: true });
      Atomics.wait(flag, 0, 0);
      try {
        const result = createBooking(db, { ...workerData.input, clock: () => workerData.now });
        parentPort.postMessage({ ok: true, number: result.booking.number });
      } catch (err) {
        parentPort.postMessage({ ok: false, code: err.code, status: err.status, message: err.message });
      } finally {
        db.close();
      }
    `;
    const input = {
      user: { id: owner.user.id, username: owner.user.username },
      locationId: 1,
      clientId: c.id,
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
      deposit_method: 'cash',
    };
    const makeWorker = () =>
      new Worker(workerCode, {
        eval: true,
        workerData: {
          dbPath: path.join(s.dir, 'smena.db'),
          servicePath: path.resolve(__dirname, '../src/services/bookings.js'),
          shared,
          input,
          now: Date.parse('2026-06-01T06:00:00Z'),
        },
      });
    const w1 = makeWorker();
    const w2 = makeWorker();
    const results = [];
    let ready = 0;
    const done = new Promise((resolve, reject) => {
      const onMessage = (msg) => {
        if (msg.ready) {
          ready += 1;
          if (ready === 2) {
            Atomics.store(new Int32Array(shared), 0, 1);
            Atomics.notify(new Int32Array(shared), 0, 2);
          }
          return;
        }
        results.push(msg);
        if (results.length === 2) resolve();
      };
      for (const w of [w1, w2]) {
        w.on('message', onMessage);
        w.on('error', reject);
      }
    });
    await done;
    await Promise.all([w1.terminate(), w2.terminate()]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    const failed = results.find((r) => !r.ok);
    assert.equal(failed.code, 'booking_conflict');
    const count = s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n;
    assert.equal(count, 1);
    const lines = s.db.prepare('SELECT COUNT(*) AS n FROM booking_units').get().n;
    assert.equal(lines, 1);
  } finally {
    await s.close();
  }
});

test('две конкурентные выдачи одной брони: один успех, второй 409', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, {
      inventory_no: 'RACE-ISSUE',
      deposit_cents: 500000,
    });
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-01',
      end_date: '2026-06-01',
      start_time: '09:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(b.status, 201);
    const id = b.json.booking.id;
    const issue = (key) =>
      http(s.base, `/api/v1/bookings/${id}/issue`, {
        method: 'POST',
        body: { checklist: [{ unit_id: u.id, condition: 'ok' }], deposit_method: 'cash' },
        cookie: owner.cookie,
        csrf: owner.csrf,
        idempotencyKey: key,
      });
    const [a, c2] = await Promise.all([issue('issue-key-1'), issue('issue-key-2')]);
    const statuses = [a.status, c2.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 409]);
    const inspections = s.db
      .prepare("SELECT COUNT(*) AS n FROM inspections WHERE booking_id=? AND kind='issue'")
      .get(id).n;
    assert.equal(inspections, 1);
    const booking = s.db.prepare('SELECT status FROM bookings WHERE id=?').get(id);
    assert.equal(booking.status, 'issued');
  } finally {
    await s.close();
  }
});
