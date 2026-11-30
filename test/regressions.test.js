'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { execFileSync } = require('node:child_process');
const auth = require('../src/auth');
const {
  startServer,
  makeTempDir,
  http,
  login,
  cookieFromSetCookie,
  createClient,
  createUnit,
  createBooking,
} = require('./helpers');

const ROOT = path.resolve(__dirname, '..');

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

async function bookedToday(s, owner, overrides = {}) {
  const c = await createClient(s.base, owner);
  const u = await createUnit(s.base, owner, {
    inventory_no: overrides.inventory_no || `RG-${Math.random().toString(16).slice(2)}`,
    price_per_day_cents: 100000,
    deposit_cents: overrides.deposit_cents ?? 500000,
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
  assert.equal(b.status, 201, b.text);
  return { client: c, unit: u, booking: b.json.booking };
}

async function addLocation(s, name = 'Вторая точка') {
  const info = s.db
    .prepare('INSERT INTO locations(name, timezone, created_at) VALUES (?, ?, ?)')
    .run(name, 'Europe/Moscow', '2026-06-01T00:00:00Z');
  return Number(info.lastInsertRowid);
}

async function addLimitedOperator(s, owner, username, locationIds) {
  const res = await http(s.base, '/api/v1/users', {
    method: 'POST',
    body: {
      username,
      password: `${username}-password-123`,
      role: 'operator',
      location_ids: locationIds,
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(res.status, 201, res.text);
  return login(s.base, username, `${username}-password-123`);
}

test('R1: adjust перед возвратом учитывается, settled=true, закрытие не 409', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const { unit, booking } = await bookedToday(s, owner, { deposit_cents: 500000 });
    assert.equal((await issue(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'ok' }],
    })).status, 200);

    const adjusted = await http(s.base, `/api/v1/bookings/${booking.id}/deposit`, {
      method: 'POST',
      body: { kind: 'adjust', amount_cents: 100000, reason: 'частичный зачёт' },
      cookie: owner.cookie,
      csrf: owner.csrf,
      idempotencyKey: 'adjust-before-return',
    });
    assert.equal(adjusted.status, 200, adjusted.text);

    const ret = await returnBooking(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'ok' }],
    });
    assert.equal(ret.status, 200, ret.text);
    const sums = ret.json.booking.deposit.sums;
    assert.equal(sums.hold, 500000);
    assert.equal(sums.release, 400000);
    assert.equal(sums.adjust, 100000);
    assert.equal(sums.withhold, 0);
    assert.equal(sums.release + sums.withhold + sums.adjust, sums.hold);
    assert.equal(ret.json.booking.deposit.settled, true);

    const close = await http(s.base, `/api/v1/bookings/${booking.id}/close`, {
      method: 'POST',
      body: {},
      cookie: owner.cookie,
      csrf: owner.csrf,
      idempotencyKey: 'close-after-adjust',
    });
    assert.equal(close.status, 200, close.text);
    assert.equal(close.json.booking.status, 'closed');
  } finally {
    await s.close();
  }
});

test('R2: конкурентная выдача с двух соединений — один акт и один hold', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const { unit, booking } = await bookedToday(s, owner, { deposit_cents: 500000 });
    const shared = new SharedArrayBuffer(4);
    const workerCode = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const { issueBooking } = require(workerData.servicePath);
      const db = new DatabaseSync(workerData.dbPath);
      db.exec('PRAGMA foreign_keys=ON');
      db.exec('PRAGMA journal_mode=WAL');
      db.exec('PRAGMA busy_timeout=5000');
      const flag = new Int32Array(workerData.shared);
      parentPort.postMessage({ ready: true });
      Atomics.wait(flag, 0, 0);
      try {
        issueBooking(db, workerData.bookingId, {
          user: workerData.user,
          checklist: [{ unit_id: workerData.unitId, condition: 'ok' }],
          deposit_method: 'cash',
          clock: () => workerData.now,
        });
        parentPort.postMessage({ ok: true });
      } catch (err) {
        parentPort.postMessage({ ok: false, code: err.code, status: err.status, message: err.message });
      } finally {
        db.close();
      }
    `;
    const makeWorker = () =>
      new Worker(workerCode, {
        eval: true,
        workerData: {
          dbPath: path.join(s.dir, 'smena.db'),
          servicePath: path.resolve(__dirname, '../src/services/bookings.js'),
          shared,
          bookingId: booking.id,
          unitId: unit.id,
          user: { id: owner.user.id, username: owner.user.username },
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

    s.db.exec('BEGIN IMMEDIATE');
    while (ready < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    Atomics.store(new Int32Array(shared), 0, 1);
    Atomics.notify(new Int32Array(shared), 0, 2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    s.db.exec('COMMIT');
    await done;
    await Promise.all([w1.terminate(), w2.terminate()]);

    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(results.find((r) => !r.ok).code, 'invalid_transition');
    const inspections = s.db
      .prepare("SELECT COUNT(*) AS n FROM inspections WHERE booking_id=? AND kind='issue'")
      .get(booking.id).n;
    assert.equal(inspections, 1);
    const documents = s.db
      .prepare("SELECT COUNT(*) AS n FROM documents WHERE booking_id=? AND kind='issue_act'")
      .get(booking.id).n;
    assert.equal(documents, 1);
    const hold = s.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(dt.amount_cents),0) AS s
         FROM deposit_transactions dt JOIN deposits d ON d.id=dt.deposit_id
         WHERE d.booking_id=? AND dt.kind='hold'`,
      )
      .get(booking.id);
    assert.equal(hold.n, 1);
    assert.equal(hold.s, 500000);
    assert.equal(s.db.prepare('SELECT status FROM bookings WHERE id=?').get(booking.id).status, 'issued');
  } finally {
    await s.close();
  }
});

test('R3: оператор точки не читает и не меняет клиентов чужой точки; экспорт фильтруется', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const second = await addLocation(s);
    const secretName = 'СЕКРЕТНЫЙ Клиент второй точки';
    const foreign = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: secretName, phone: '+7 999 000-00-00', location_id: second },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(foreign.status, 201, foreign.text);
    const local = await createClient(s.base, owner, 'Клиент первой точки');

    const limited = await addLimitedOperator(s, owner, 'limited27', [1]);
    const getForeign = await http(s.base, `/api/v1/clients/${foreign.json.client.id}`, {
      cookie: limited.cookie,
    });
    assert.equal(getForeign.status, 404);
    const patchForeign = await http(s.base, `/api/v1/clients/${foreign.json.client.id}`, {
      method: 'PATCH',
      body: { note: 'взлом' },
      cookie: limited.cookie,
      csrf: limited.csrf,
    });
    assert.equal(patchForeign.status, 404);
    const list = await http(s.base, '/api/v1/clients', { cookie: limited.cookie });
    assert.equal(list.status, 200);
    assert.ok(list.json.items.some((x) => x.id === local.id));
    assert.ok(!list.json.items.some((x) => x.id === foreign.json.client.id));
    const search = await http(s.base, `/api/v1/clients?q=${encodeURIComponent('СЕКРЕТНЫЙ')}`, {
      cookie: limited.cookie,
    });
    assert.deepEqual(search.json.items, []);
    const exportRes = await http(s.base, '/api/v1/reports/export.csv?type=clients&location_id=1', {
      cookie: limited.cookie,
    });
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.text, /Клиент первой точки/);
    assert.doesNotMatch(exportRes.text, /СЕКРЕТНЫЙ/);
  } finally {
    await s.close();
  }
});

test('R4: /availability не раскрывает чужие unit_ids и конфликты', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const second = await addLocation(s);
    const foreignUnit = await http(s.base, '/api/v1/units', {
      method: 'POST',
      body: {
        location_id: second,
        inventory_no: 'FOREIGN-UNIT-2',
        model: 'Чужая единица',
        price_per_day_cents: 100,
        deposit_cents: 100,
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(foreignUnit.status, 201);
    const limited = await addLimitedOperator(s, owner, 'limited27b', [1]);
    const res = await http(
      s.base,
      `/api/v1/availability?location_id=1&start_date=2026-06-05&end_date=2026-06-05&start_time=10:00&end_time=18:00&unit_ids=${foreignUnit.json.unit.id}`,
      { cookie: limited.cookie },
    );
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.items, []);
    assert.doesNotMatch(res.text, /FOREIGN-UNIT-2/);
  } finally {
    await s.close();
  }
});

test('R13: бронь не принимает client_id чужой точки и не раскрывает ПДн', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const second = await addLocation(s);
    const localUnit = await createUnit(s.base, owner, { inventory_no: 'R13-LOCAL' });
    const foreignUnit = await createUnit(s.base, owner, {
      inventory_no: 'R13-FOREIGN',
      location_id: second,
    });
    const foreignClientRes = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: {
        name: 'Клиент Второй Точки SECRET',
        location_id: second,
        phone: '+7 999 888-77-66',
        email: 'secret-loc2@example.test',
        note: 'Приватная заметка второй точки',
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(foreignClientRes.status, 201, foreignClientRes.text);
    const foreignClient = foreignClientRes.json.client;
    const limited = await addLimitedOperator(s, owner, 'limited28a', [1]);

    const attempt = await createBooking(s.base, limited, {
      location_id: 1,
      client_id: foreignClient.id,
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [localUnit.id],
    });
    assert.equal(attempt.status, 404, attempt.text);
    assert.equal(attempt.json.error.code, 'client_not_found');
    assert.doesNotMatch(attempt.text, /SECRET|secret-loc2@example\.test|\+7 999 888-77-66/);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);

    const ownerMismatch = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: foreignClient.id,
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [localUnit.id],
    });
    assert.equal(ownerMismatch.status, 404, ownerMismatch.text);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);

    const matching = await createBooking(s.base, owner, {
      location_id: second,
      client_id: foreignClient.id,
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [foreignUnit.id],
    });
    assert.equal(matching.status, 201, matching.text);
    assert.equal(matching.json.booking.client.location_id, second);
  } finally {
    await s.close();
  }
});

test('R14: must_change_password разрешает только me/csrf/password/logout', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const created = await http(s.base, '/api/v1/users', {
      method: 'POST',
      body: {
        username: 'must28',
        password: 'Temp-Password-12345',
        role: 'operator',
        location_ids: [1],
        must_change_password: true,
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(created.status, 201, created.text);
    assert.ok(created.json.user.must_change_password);

    const temp = await login(s.base, 'must28', 'Temp-Password-12345');
    assert.equal(temp.res.status, 200, temp.res.text);
    assert.equal(temp.user.must_change_password, true);

    const me = await http(s.base, '/api/v1/auth/me', { cookie: temp.cookie });
    assert.equal(me.status, 200, me.text);
    const csrfRes = await http(s.base, '/api/v1/auth/csrf', { cookie: temp.cookie });
    assert.equal(csrfRes.status, 200, csrfRes.text);

    const readBlocked = await http(s.base, '/api/v1/clients', { cookie: temp.cookie });
    assert.equal(readBlocked.status, 403, readBlocked.text);
    assert.equal(readBlocked.json.error.code, 'password_change_required');
    const writeBlocked = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: 'Обход смены пароля' },
      cookie: temp.cookie,
      csrf: temp.csrf,
    });
    assert.equal(writeBlocked.status, 403, writeBlocked.text);
    assert.equal(writeBlocked.json.error.code, 'password_change_required');

    const changed = await http(s.base, '/api/v1/auth/password', {
      method: 'POST',
      body: { current_password: 'Temp-Password-12345', new_password: 'Changed-Password-123' },
      cookie: temp.cookie,
      csrf: temp.csrf,
    });
    assert.equal(changed.status, 200, changed.text);
    const newCookie = cookieFromSetCookie(changed.setCookie) || temp.cookie;
    const after = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: 'После смены пароля' },
      cookie: newCookie,
      csrf: changed.json.csrf_token,
    });
    assert.equal(after.status, 201, after.text);
  } finally {
    await s.close();
  }
});

test('R15: оператор без назначений не видит ни одной точки', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const localUnit = await createUnit(s.base, owner, { inventory_no: 'R15-UNIT' });
    const localClient = await createClient(s.base, owner, 'Клиент первой точки');
    const created = await http(s.base, '/api/v1/users', {
      method: 'POST',
      body: { username: 'op_noassign28', password: 'Operator-NoAssign-12345', role: 'operator' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(created.status, 201, created.text);
    const op = await login(s.base, 'op_noassign28', 'Operator-NoAssign-12345');
    assert.equal(op.res.status, 200, op.res.text);

    const me = await http(s.base, '/api/v1/auth/me', { cookie: op.cookie });
    assert.equal(me.status, 200, me.text);
    assert.deepEqual(me.json.locations, []);

    const units = await http(s.base, '/api/v1/units', { cookie: op.cookie });
    assert.equal(units.status, 200, units.text);
    assert.deepEqual(units.json.items, []);
    const unit = await http(s.base, `/api/v1/units/${localUnit.id}`, { cookie: op.cookie });
    assert.equal(unit.status, 404, unit.text);
    const board = await http(s.base, '/api/v1/board?location_id=1', { cookie: op.cookie });
    assert.equal(board.status, 404, board.text);
    const clients = await http(s.base, '/api/v1/clients', { cookie: op.cookie });
    assert.equal(clients.status, 200, clients.text);
    assert.deepEqual(clients.json.items, []);
    const client = await http(s.base, `/api/v1/clients/${localClient.id}`, { cookie: op.cookie });
    assert.equal(client.status, 404, client.text);
    const newClient = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: 'Клиент без назначения' },
      cookie: op.cookie,
      csrf: op.csrf,
    });
    assert.equal(newClient.status, 404, newClient.text);
    const booking = await createBooking(s.base, op, {
      location_id: 1,
      client_id: localClient.id,
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [localUnit.id],
    });
    assert.equal(booking.status, 404, booking.text);
  } finally {
    await s.close();
  }
});

test('R5: admin/CLI backup и restore сохраняют uploads по одному пути', async () => {
  const s = await startServer();
  const restoredAdmin = makeTempDir();
  const restoredCli = makeTempDir();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    await createClient(s.base, owner, 'Клиент для копии');
    fs.writeFileSync(path.join(s.dir, 'uploads', 'photo.txt'), 'photo-bytes');

    const res = await http(s.base, '/api/v1/admin/backup', {
      method: 'POST',
      body: {},
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(res.status, 201, res.text);
    const adminDb = path.join(s.dir, 'backups', res.json.file);
    const adminUploads = adminDb.replace(/\.db$/i, '') + '.uploads';
    assert.ok(fs.existsSync(adminDb));
    assert.ok(fs.existsSync(path.join(adminUploads, 'photo.txt')));

    await s.srv.close();
    const adminRestore = JSON.parse(
      execFileSync(
        process.execPath,
        ['src/cli.js', 'restore', '--from', adminDb, '--data-dir', restoredAdmin],
        { cwd: ROOT, encoding: 'utf8' },
      ),
    );
    assert.equal(adminRestore.ok, true);
    assert.equal(adminRestore.uploads, adminUploads);
    assert.equal(
      fs.readFileSync(path.join(restoredAdmin, 'uploads', 'photo.txt'), 'utf8'),
      'photo-bytes',
    );

    const cliDb = path.join(s.dir, 'cli-copy.db');
    const cliBackup = JSON.parse(
      execFileSync(
        process.execPath,
        ['src/cli.js', 'backup', '--data-dir', s.dir, '--out', cliDb],
        { cwd: ROOT, encoding: 'utf8' },
      ),
    );
    assert.equal(cliBackup.ok, true);
    assert.equal(cliBackup.uploads, cliDb.replace(/\.db$/i, '') + '.uploads');
    assert.ok(fs.existsSync(path.join(cliBackup.uploads, 'photo.txt')));

    const cliRestore = JSON.parse(
      execFileSync(
        process.execPath,
        ['src/cli.js', 'restore', '--from', cliDb, '--data-dir', restoredCli],
        { cwd: ROOT, encoding: 'utf8' },
      ),
    );
    assert.equal(cliRestore.ok, true);
    assert.equal(cliRestore.uploads, cliBackup.uploads);
    assert.equal(
      fs.readFileSync(path.join(restoredCli, 'uploads', 'photo.txt'), 'utf8'),
      'photo-bytes',
    );
  } finally {
    await s.srv.close().catch(() => {});
    fs.rmSync(s.dir, { recursive: true, force: true });
    fs.rmSync(restoredAdmin, { recursive: true, force: true });
    fs.rmSync(restoredCli, { recursive: true, force: true });
  }
});

test('R6: idle timeout продлевается активностью', async () => {
  const s = await startServer();
  try {
    const cfg = { ...s.srv.config, idleTimeoutMs: 5000, absoluteTimeoutMs: 60000 };
    const created = auth.createSession(s.db, cfg, { userId: s.owner.id, ip: '127.0.0.1' });
    const shortExpires = new Date(Date.now() + 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const oldSeen = new Date(Date.now() - 5000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    s.db
      .prepare('UPDATE sessions SET expires_at=?, last_seen_at=? WHERE id=?')
      .run(shortExpires, oldSeen, created.id);

    const state = auth.getSession(s.db, created.token, cfg);
    assert.ok(state);
    const extended = Date.parse(state.session.expires_at);
    assert.ok(extended > Date.parse(shortExpires) + 3000);
    assert.ok(extended <= Date.parse(s.db.prepare('SELECT absolute_expires_at FROM sessions WHERE id=?').get(created.id).absolute_expires_at));
    assert.equal(
      s.db.prepare('SELECT expires_at FROM sessions WHERE id=?').get(created.id).expires_at,
      state.session.expires_at,
    );
  } finally {
    await s.close();
  }
});

test('R7: replay идемпотентного запроса возвращает полный конверт с ok:true', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const { unit, booking } = await bookedToday(s, owner);
    const body = { checklist: [{ unit_id: unit.id, condition: 'ok' }], deposit_method: 'cash' };
    const first = await issue(s, owner, booking.id, body, 'replay-ok-1');
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.ok, true);
    const replay = await issue(s, owner, booking.id, body, 'replay-ok-1');
    assert.equal(replay.status, 200);
    assert.equal(replay.json.ok, true);
    assert.equal(replay.json.document.id, first.json.document.id);
    const inspections = s.db
      .prepare("SELECT COUNT(*) AS n FROM inspections WHERE booking_id=? AND kind='issue'")
      .get(booking.id).n;
    assert.equal(inspections, 1);
  } finally {
    await s.close();
  }
});

test('R9: смена пояса точки не ломает снимок пояса при edit/extend', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'TZ-SNAP' });
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(b.status, 201, b.text);

    const tz = await http(s.base, '/api/v1/locations/1', {
      method: 'PATCH',
      body: { timezone: 'Europe/Berlin', confirm_timezone: true },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(tz.status, 200, tz.text);

    const edit = await http(s.base, `/api/v1/bookings/${b.json.booking.id}`, {
      method: 'PATCH',
      body: { start_time: '11:00', end_time: '18:00' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(edit.status, 200, edit.text);
    assert.equal(edit.json.booking.timezone, 'Europe/Moscow');
    assert.equal(edit.json.booking.start_at, '2026-06-05T08:00:00Z');

    const extend = await http(s.base, `/api/v1/bookings/${b.json.booking.id}/extend`, {
      method: 'POST',
      body: { end_date: '2026-06-06', end_time: '12:00' },
      cookie: owner.cookie,
      csrf: owner.csrf,
      idempotencyKey: 'extend-tz-snapshot',
    });
    assert.equal(extend.status, 200, extend.text);
    assert.equal(extend.json.booking.timezone, 'Europe/Moscow');
    assert.equal(extend.json.booking.end_at, '2026-06-06T09:00:00Z');
  } finally {
    await s.close();
  }
});

test('R10: невалидные FK в admin-ручках дают 422, а не 500', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const userRes = await http(s.base, '/api/v1/users', {
      method: 'POST',
      body: {
        username: 'badloc27',
        password: 'badloc27-password-123',
        role: 'operator',
        location_ids: [999],
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(userRes.status, 422, userRes.text);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM users WHERE username=?').get('badloc27').n, 0);

    const holidayRes = await http(s.base, '/api/v1/holidays', {
      method: 'POST',
      body: { date: '2026-07-01', name: 'Чужая точка', location_id: 999 },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(holidayRes.status, 422, holidayRes.text);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM holidays').get().n, 0);
  } finally {
    await s.close();
  }
});

test('R12: CSV-экспорт нейтрализует формулы в пользовательских данных', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    await createClient(s.base, owner, '=HYPERLINK("http://evil.test","x")');
    const res = await http(s.base, '/api/v1/reports/export.csv?type=clients&location_id=1', {
      cookie: owner.cookie,
    });
    assert.equal(res.status, 200);
    assert.match(res.text, /'=HYPERLINK/);
    assert.doesNotMatch(res.text, /(?:^|;)=HYPERLINK/m);
  } finally {
    await s.close();
  }
});

test('R16: legacy-акт не отдаёт ПДн клиента чужой точки', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const second = await addLocation(s);
    const secretName = 'СЕКРЕТНЫЙ Клиент Акта Второй Точки';
    const foreignRes = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: {
        name: secretName,
        location_id: second,
        phone: '+7 999 777-66-55',
        email: 'act-secret-loc2@example.test',
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(foreignRes.status, 201, foreignRes.text);
    const foreignClient = foreignRes.json.client;

    const { unit, booking } = await bookedToday(s, owner);
    const issued = await issue(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'ok' }],
    });
    assert.equal(issued.status, 200, issued.text);
    const documentId = issued.json.document.id;

    s.db.prepare('UPDATE bookings SET client_id=? WHERE id=?').run(foreignClient.id, booking.id);
    const doc = s.db.prepare('SELECT * FROM documents WHERE id=?').get(documentId);
    const snapshot = JSON.parse(doc.snapshot_json);
    snapshot.client = {
      id: foreignClient.id,
      kind: 'person',
      name: secretName,
      phone: '+7 999 777-66-55',
      email: 'act-secret-loc2@example.test',
    };
    s.db
      .prepare('UPDATE documents SET snapshot_json=? WHERE id=?')
      .run(JSON.stringify(snapshot), documentId);

    const limited = await addLimitedOperator(s, owner, 'limited40act', [1]);
    const byKind = await http(s.base, `/api/v1/bookings/${booking.id}/act?kind=issue`, {
      cookie: limited.cookie,
    });
    assert.equal(byKind.status, 404, byKind.text);
    assert.doesNotMatch(byKind.text, /СЕКРЕТНЫЙ|act-secret-loc2@example\.test|\+7 999 777-66-55/);

    const byDocument = await http(
      s.base,
      `/api/v1/bookings/${booking.id}/act?document_id=${documentId}`,
      { cookie: limited.cookie },
    );
    assert.equal(byDocument.status, 404, byDocument.text);
    assert.doesNotMatch(byDocument.text, /СЕКРЕТНЫЙ|act-secret-loc2@example\.test|\+7 999 777-66-55/);
  } finally {
    await s.close();
  }
});

test('R17: отсутствующий и чужой клиент дают одинаковый 404 без оракула', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const second = await addLocation(s);
    const localUnit = await createUnit(s.base, owner, { inventory_no: 'R17-LOCAL' });
    const foreign = await createClient(s.base, owner, 'Клиент R17 второй точки', {
      location_id: second,
    });
    const limited = await addLimitedOperator(s, owner, 'limited40oracle', [1]);

    const body = (clientId) => ({
      location_id: 1,
      client_id: clientId,
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [localUnit.id],
    });
    const missing = await createBooking(s.base, limited, body(999999));
    const foreignRes = await createBooking(s.base, limited, body(foreign.id));
    assert.equal(missing.status, 404, missing.text);
    assert.equal(foreignRes.status, 404, foreignRes.text);
    assert.equal(missing.json.error.code, 'client_not_found');
    assert.equal(foreignRes.json.error.code, 'client_not_found');
    assert.equal(missing.json.error.message, foreignRes.json.error.message);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);
  } finally {
    await s.close();
  }
});

test('R18: невалидная дата в брони и availability даёт 422, а не 500', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'R18-UNIT' });
    const validBody = {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-10',
      end_date: '2026-06-10',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    };
    const created = await createBooking(s.base, owner, validBody);
    assert.equal(created.status, 201, created.text);
    const bookingId = created.json.booking.id;

    for (const bad of ['2026-02-30', '2026-13-01', 'not-a-date']) {
      const post = await createBooking(s.base, owner, {
        ...validBody,
        start_date: bad,
        end_date: bad,
      });
      assert.equal(post.status, 422, `${bad}: ${post.text}`);
      assert.equal(post.json.error.code, 'invalid_date');

      const patch = await http(s.base, `/api/v1/bookings/${bookingId}`, {
        method: 'PATCH',
        body: { start_date: bad, end_date: bad },
        cookie: owner.cookie,
        csrf: owner.csrf,
      });
      assert.equal(patch.status, 422, `${bad}: ${patch.text}`);
      assert.equal(patch.json.error.code, 'invalid_date');

      const availability = await http(
        s.base,
        `/api/v1/availability?location_id=1&start_date=${encodeURIComponent(bad)}&end_date=${encodeURIComponent(bad)}&start_time=10:00&end_time=18:00`,
        { cookie: owner.cookie },
      );
      assert.equal(availability.status, 422, `${bad}: ${availability.text}`);
      assert.equal(availability.json.error.code, 'invalid_date');
    }

    const unchanged = await http(s.base, `/api/v1/bookings/${bookingId}`, {
      cookie: owner.cookie,
    });
    assert.equal(unchanged.status, 200, unchanged.text);
    assert.equal(unchanged.json.booking.start_local_date, '2026-06-10');
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 1);
  } finally {
    await s.close();
  }
});

test('R19: PATCH брони не переносит её в прошлое', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'R19-UNIT' });
    const created = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-25',
      end_date: '2026-06-25',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(created.status, 201, created.text);
    const id = created.json.booking.id;

    const patch = await http(s.base, `/api/v1/bookings/${id}`, {
      method: 'PATCH',
      body: {
        start_date: '2026-05-01',
        end_date: '2026-05-01',
        start_time: '10:00',
        end_time: '18:00',
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(patch.status, 422, patch.text);
    assert.equal(patch.json.error.code, 'booking_in_past');

    const unchanged = await http(s.base, `/api/v1/bookings/${id}`, { cookie: owner.cookie });
    assert.equal(unchanged.status, 200, unchanged.text);
    assert.equal(unchanged.json.booking.start_local_date, '2026-06-25');
  } finally {
    await s.close();
  }
});

test('R20: GET /holidays ограничен доступными точками', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const second = await addLocation(s);
    const makeHoliday = (body) =>
      http(s.base, '/api/v1/holidays', {
        method: 'POST',
        body,
        cookie: owner.cookie,
        csrf: owner.csrf,
      });
    assert.equal((await makeHoliday({ date: '2026-07-01', name: 'Общий праздник' })).status, 201);
    assert.equal(
      (await makeHoliday({ date: '2026-07-02', name: 'Праздник точки 1', location_id: 1 })).status,
      201,
    );
    assert.equal(
      (await makeHoliday({ date: '2026-07-03', name: 'Праздник точки 2', location_id: second })).status,
      201,
    );

    const noAssign = await http(s.base, '/api/v1/users', {
      method: 'POST',
      body: { username: 'holiday_noassign40', password: 'Holiday-NoAssign-12345', role: 'operator' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(noAssign.status, 201, noAssign.text);
    const opNone = await login(s.base, 'holiday_noassign40', 'Holiday-NoAssign-12345');
    const none = await http(s.base, '/api/v1/holidays', { cookie: opNone.cookie });
    assert.equal(none.status, 200, none.text);
    assert.deepEqual(none.json.items.map((h) => h.name), ['Общий праздник']);

    const limited = await addLimitedOperator(s, owner, 'holiday_loc1_40', [1]);
    const scoped = await http(s.base, '/api/v1/holidays', { cookie: limited.cookie });
    assert.equal(scoped.status, 200, scoped.text);
    assert.deepEqual(
      scoped.json.items.map((h) => h.name),
      ['Общий праздник', 'Праздник точки 1'],
    );
    assert.doesNotMatch(scoped.text, /Праздник точки 2/);
  } finally {
    await s.close();
  }
});

test('R21: legacy-бронь с клиентом чужой точки не отдаёт инспекции и повреждения в detail', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const second = await addLocation(s);
    const secretName = 'СЕКРЕТНЫЙ Подписант Второй Точки';
    const foreignRes = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: secretName, location_id: second, phone: '+7 999 888-77-66' },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(foreignRes.status, 201, foreignRes.text);
    const foreignClient = foreignRes.json.client;

    const { unit, booking } = await bookedToday(s, owner);
    const issued = await issue(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'ok' }],
      signed_name: secretName,
    });
    assert.equal(issued.status, 200, issued.text);
    s.db
      .prepare('UPDATE inspections SET note=? WHERE booking_id=?')
      .run('secret note loc2', booking.id);
    s.db
      .prepare('UPDATE bookings SET client_id=? WHERE id=?')
      .run(foreignClient.id, booking.id);

    const limited = await addLimitedOperator(s, owner, 'legacy41detail', [1]);
    const detail = await http(s.base, `/api/v1/bookings/${booking.id}`, { cookie: limited.cookie });
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.json.booking.client, null);
    assert.deepEqual(detail.json.booking.inspections, []);
    assert.deepEqual(detail.json.booking.damages, []);
    assert.doesNotMatch(detail.text, /СЕКРЕТНЫЙ|secret note loc2|\+7 999 888-77-66/);
  } finally {
    await s.close();
  }
});

test('R22: act не рендерит ПДн клиента чужой точки из legacy-snapshot', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const second = await addLocation(s);
    const secretName = 'СЕКРЕТНЫЙ Клиент Снимка Второй Точки';
    const foreignRes = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: {
        name: secretName,
        location_id: second,
        phone: '+7 999 777-66-55',
        email: 'snapshot-secret-loc2@example.test',
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(foreignRes.status, 201, foreignRes.text);
    const foreignClient = foreignRes.json.client;

    const { unit, booking } = await bookedToday(s, owner);
    const issued = await issue(s, owner, booking.id, {
      checklist: [{ unit_id: unit.id, condition: 'ok' }],
    });
    assert.equal(issued.status, 200, issued.text);
    const documentId = issued.json.document.id;

    const doc = s.db.prepare('SELECT * FROM documents WHERE id=?').get(documentId);
    const snapshot = JSON.parse(doc.snapshot_json);
    snapshot.client = {
      id: foreignClient.id,
      kind: 'person',
      name: secretName,
      phone: '+7 999 777-66-55',
      email: 'snapshot-secret-loc2@example.test',
    };
    s.db
      .prepare('UPDATE documents SET snapshot_json=? WHERE id=?')
      .run(JSON.stringify(snapshot), documentId);

    const limited = await addLimitedOperator(s, owner, 'legacy42act', [1]);
    const byKind = await http(s.base, `/api/v1/bookings/${booking.id}/act?kind=issue`, {
      cookie: limited.cookie,
    });
    assert.equal(byKind.status, 404, byKind.text);
    assert.doesNotMatch(byKind.text, /СЕКРЕТНЫЙ|snapshot-secret-loc2@example\.test|\+7 999 777-66-55/);

    const byDocument = await http(
      s.base,
      `/api/v1/bookings/${booking.id}/act?document_id=${documentId}`,
      { cookie: limited.cookie },
    );
    assert.equal(byDocument.status, 404, byDocument.text);
    assert.doesNotMatch(byDocument.text, /СЕКРЕТНЫЙ|snapshot-secret-loc2@example\.test|\+7 999 777-66-55/);
  } finally {
    await s.close();
  }
});

test('R23: backdating начала брони запрещён в POST и PATCH даже при будущем конце', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'R23-UNIT' });

    const pastStart = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-05-20',
      end_date: '2026-06-02',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(pastStart.status, 422, pastStart.text);
    assert.equal(pastStart.json.error.code, 'booking_in_past');
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);

    const future = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-20',
      end_date: '2026-06-20',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(future.status, 201, future.text);
    const id = future.json.booking.id;

    const patch = await http(s.base, `/api/v1/bookings/${id}`, {
      method: 'PATCH',
      body: {
        start_date: '2026-05-01',
        end_date: '2026-06-20',
        start_time: '10:00',
        end_time: '18:00',
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(patch.status, 422, patch.text);
    assert.equal(patch.json.error.code, 'booking_in_past');

    const unchanged = await http(s.base, `/api/v1/bookings/${id}`, { cookie: owner.cookie });
    assert.equal(unchanged.status, 200, unchanged.text);
    assert.equal(unchanged.json.booking.start_local_date, '2026-06-20');
    assert.equal(unchanged.json.booking.end_local_date, '2026-06-20');
  } finally {
    await s.close();
  }
});

test('R24: extend не выходит за booking_horizon_days', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, { inventory_no: 'R24-UNIT' });
    const created = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-10',
      end_date: '2026-06-10',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(created.status, 201, created.text);
    const id = created.json.booking.id;

    const extend = await http(s.base, `/api/v1/bookings/${id}/extend`, {
      method: 'POST',
      body: { end_date: '2026-12-31', end_time: '18:00' },
      cookie: owner.cookie,
      csrf: owner.csrf,
      idempotencyKey: 'extend-beyond-horizon',
    });
    assert.equal(extend.status, 422, extend.text);
    assert.equal(extend.json.error.code, 'booking_beyond_horizon');

    const unchanged = await http(s.base, `/api/v1/bookings/${id}`, { cookie: owner.cookie });
    assert.equal(unchanged.status, 200, unchanged.text);
    assert.equal(unchanged.json.booking.end_local_date, '2026-06-10');
  } finally {
    await s.close();
  }
});
