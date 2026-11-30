'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  startServer,
  makeTempDir,
  http,
  login,
  createClient,
  createUnit,
  createBooking,
} = require('./helpers');

const ROOT = path.resolve(__dirname, '..');

test('отчёт: числа эталонной фикстуры, CSV с BOM, JSON', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner);
    const u = await createUnit(s.base, owner, {
      inventory_no: 'REP-1',
      price_per_day_cents: 100000,
      deposit_cents: 500000,
    });
    const b = await createBooking(s.base, owner, {
      location_id: 1,
      client_id: c.id,
      start_date: '2026-06-02',
      end_date: '2026-06-03',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [u.id],
    });
    assert.equal(b.status, 201, b.text);

    const summary = await http(
      s.base,
      '/api/v1/reports/summary?from=2026-06-01&to=2026-06-07&location_id=1',
      { cookie: owner.cookie },
    );
    assert.equal(summary.status, 200, summary.text);
    const r = summary.json.summary;
    assert.equal(r.period.working_days, 6);
    assert.equal(r.bookings.count, 1);
    assert.equal(r.bookings.total_cents, 200000);
    assert.equal(r.utilization.available_unit_days, 6);
    assert.equal(r.utilization.booked_unit_days, 2);
    assert.equal(r.utilization.idle_unit_days, 4);
    assert.equal(r.utilization.percent, 33.3);
    assert.equal(r.deposits_remaining_cents, 0);
    assert.equal(r.overdue_count, 0);
    assert.equal(r.damages.amount_cents, 0);

    const csvUrl = `${s.base}/api/v1/reports/export.csv?type=report&from=2026-06-01&to=2026-06-07&location_id=1`;
    const rawCsv = await fetch(csvUrl, { headers: { Cookie: owner.cookie } });
    const csvBytes = Buffer.from(await rawCsv.arrayBuffer());
    assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const csv = await http(
      s.base,
      '/api/v1/reports/export.csv?type=report&from=2026-06-01&to=2026-06-07&location_id=1',
      { cookie: owner.cookie },
    );
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.text, /metric;value;unit/);
    assert.match(csv.text, /Доступные единице-дни;6;дней/);

    const bookingsCsv = await http(
      s.base,
      '/api/v1/reports/export.csv?type=bookings&location_id=1',
      { cookie: owner.cookie },
    );
    assert.match(bookingsCsv.text, new RegExp(b.json.booking.number));
    assert.match(bookingsCsv.text, /REP-1/);

    const json = await http(
      s.base,
      '/api/v1/reports/export.json?type=report&from=2026-06-01&to=2026-06-07&location_id=1',
      { cookie: owner.cookie },
    );
    assert.equal(json.status, 200);
    assert.equal(json.json.ok, true);
    assert.ok(json.json.items.find((x) => x.metric === 'Загрузка'));

    const badPeriod = await http(
      s.base,
      '/api/v1/reports/summary?from=2026-06-10&to=2026-06-01&location_id=1',
      { cookie: owner.cookie },
    );
    assert.equal(badPeriod.status, 422);
  } finally {
    await s.close();
  }
});

test('backup и restore через CLI: integrity_check=ok, данные и вход работают', async () => {
  const s = await startServer();
  const restoredDir = makeTempDir();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const c = await createClient(s.base, owner, 'Клиент для копии');
    const u = await createUnit(s.base, owner, { inventory_no: 'BACKUP-1' });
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
    const expectedNumber = b.json.booking.number;

    await s.srv.close();
    const backupPath = path.join(s.dir, 'backup.db');
    const backupOut = execFileSync(
      process.execPath,
      ['src/cli.js', 'backup', '--data-dir', s.dir, '--out', backupPath],
      { cwd: ROOT, encoding: 'utf8' },
    );
    const backup = JSON.parse(backupOut);
    assert.equal(backup.ok, true);
    assert.equal(backup.integrity_check, 'ok');
    assert.ok(fs.existsSync(backupPath));

    const restoreOut = execFileSync(
      process.execPath,
      ['src/cli.js', 'restore', '--from', backupPath, '--data-dir', restoredDir],
      { cwd: ROOT, encoding: 'utf8' },
    );
    const restore = JSON.parse(restoreOut);
    assert.equal(restore.ok, true);
    assert.equal(restore.integrity_check, 'ok');
    assert.equal(restore.users, 1);

    const s2 = await startServer({ dir: restoredDir });
    try {
      const owner2 = await login(s2.base, 'owner', 'owner-password-123');
      assert.equal(owner2.ok, true);
      const list = await http(s2.base, '/api/v1/bookings', { cookie: owner2.cookie });
      assert.equal(list.status, 200);
      assert.equal(list.json.items.length, 1);
      assert.equal(list.json.items[0].number, expectedNumber);
      const clients = await http(s2.base, '/api/v1/clients', { cookie: owner2.cookie });
      assert.equal(clients.json.items.length, 1);
      assert.equal(clients.json.items[0].name, 'Клиент для копии');
    } finally {
      await s2.close();
    }
  } finally {
    fs.rmSync(s.dir, { recursive: true, force: true });
    fs.rmSync(restoredDir, { recursive: true, force: true });
  }
});

test('admin backup endpoint создаёт файл и пишет аудит', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const res = await http(s.base, '/api/v1/admin/backup', {
      method: 'POST',
      body: {},
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(res.status, 201, res.text);
    const file = path.join(s.dir, 'backups', res.json.file);
    assert.ok(fs.existsSync(file));
    const audit = await http(s.base, '/api/v1/audit?limit=20', { cookie: owner.cookie });
    assert.ok(audit.json.items.some((x) => x.action === 'backup.create'));
  } finally {
    await s.close();
  }
});
