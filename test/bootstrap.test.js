'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');

function cli(args, opts = {}) {
  return execFileSync(process.execPath, ['src/cli.js', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    ...opts,
  });
}

test('init идемпотентен, PRAGMA корректны, create-user не хранит пароль открытым', () => {
  const dir = makeTempDir();
  try {
    const first = JSON.parse(cli(['init', '--data-dir', dir]));
    assert.equal(first.ok, true);
    assert.equal(first.foreign_keys, 1);
    assert.equal(first.journal_mode, 'wal');
    assert.equal(first.integrity_check, 'ok');
    assert.ok(first.tables.includes('users'));
    assert.ok(first.tables.includes('bookings'));
    assert.ok(first.tables.includes('deposits'));
    assert.ok(first.tables.includes('idempotency_keys'));

    const second = JSON.parse(cli(['init', '--data-dir', dir]));
    assert.equal(second.ok, true);
    assert.equal(second.integrity_check, 'ok');
    assert.deepEqual(second.tables, first.tables);

    const user = JSON.parse(
      cli([
        'create-user',
        '--data-dir',
        dir,
        '--username',
        'admin',
        '--password',
        'admin-password-123',
        '--role',
        'owner',
      ]),
    );
    assert.equal(user.ok, true);
    assert.equal(user.user.username, 'admin');
    assert.equal(user.user.role, 'owner');

    const db = new DatabaseSync(path.join(dir, 'smena.db'));
    const row = db.prepare('SELECT * FROM users WHERE username=?').get('admin');
    assert.match(row.password_hash, /^scrypt\$16384\$8\$1\$/);
    assert.notEqual(row.password_hash, 'admin-password-123');
    assert.equal(row.password_hash.includes('admin-password-123'), false);
    const settings = db.prepare('SELECT COUNT(*) AS n FROM settings').get().n;
    assert.equal(settings, 1);
    db.close();

    const dup = spawnSync(
      process.execPath,
      [
        'src/cli.js',
        'create-user',
        '--data-dir',
        dir,
        '--username',
        'admin',
        '--password',
        'another-password-123',
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.notEqual(dup.status, 0);
    assert.match(dup.stdout, /user_exists/);

    const weak = spawnSync(
      process.execPath,
      [
        'src/cli.js',
        'create-user',
        '--data-dir',
        dir,
        '--username',
        'shorty',
        '--password',
        'short',
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.notEqual(weak.status, 0);
    assert.match(weak.stdout, /weak_password/);

    assert.ok(fs.existsSync(path.join(dir, 'smena.db')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed создаёт демо-каталог на 20 единиц', () => {
  const dir = makeTempDir();
  try {
    cli(['init', '--data-dir', dir]);
    cli([
      'create-user',
      '--data-dir',
      dir,
      '--username',
      'owner',
      '--password',
      'owner-password-123',
    ]);
    const seed = JSON.parse(cli(['seed', '--data-dir', dir]));
    assert.equal(seed.ok, true);
    assert.equal(seed.units, 20);
    assert.equal(seed.clients, 3);
    assert.ok(seed.bookings >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
