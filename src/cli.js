'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, ensureDataDirs } = require('./config');
const { openDatabase, backupDatabase, uploadsBackupDir } = require('./db');
const auth = require('./auth');
const { createSmenaServer } = require('./server');
const { addDays, utcToLocal, localDateTimeToUtc } = require('./time');
const { createBooking } = require('./services/bookings');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          out[a.slice(2)] = next;
          i += 1;
        } else {
          out[a.slice(2)] = true;
        }
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function json(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function openFromArgs(args) {
  const config = loadConfig({
    dataDir: args['data-dir'] || args.dataDir,
    port: args.port ? Number(args.port) : undefined,
    host: args.host,
    quiet: true,
  });
  ensureDataDirs(config);
  const db = openDatabase(config);
  return { config, db };
}

function cmdInit(args) {
  const { config, db } = openFromArgs(args);
  const fk = db.prepare('PRAGMA foreign_keys').get();
  const journal = db.prepare('PRAGMA journal_mode').get();
  const integrity = db.prepare('PRAGMA integrity_check').get();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  db.close();
  json({
    ok: true,
    data_dir: config.dataDir,
    db: config.dbPath,
    foreign_keys: fk.foreign_keys,
    journal_mode: journal.journal_mode,
    integrity_check: integrity.integrity_check,
    tables,
  });
}

function cmdCreateUser(args) {
  const { db } = openFromArgs(args);
  const user = auth.createUser(db, {
    username: args.username,
    password: args.password,
    role: args.role || 'owner',
    mustChangePassword: args['must-change'] ? 1 : 0,
  });
  db.close();
  json({ ok: true, user });
}

function cmdServe(args) {
  const server = createSmenaServer({
    dataDir: args['data-dir'] || args.dataDir,
    port: args.port ? Number(args.port) : undefined,
    host: args.host,
    origin: args.origin,
    cookieSecure: args['cookie-secure'] ? true : undefined,
  });
  server
    .listen()
    .then((addr) => {
      const host = addr.address === '::' || addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
      json({
        ok: true,
        url: `http://${host}:${addr.port}`,
        data_dir: server.config.dataDir,
        db: server.config.dbPath,
      });
    })
    .catch((err) => {
      json({ ok: false, error: err.message });
      process.exit(1);
    });
  const shutdown = () => {
    server.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function cmdBackup(args) {
  const { config, db } = openFromArgs(args);
  const target = args.out || path.join(config.dataDir, 'backups');
  let outPath;
  if (target.endsWith('.db')) outPath = path.resolve(target);
  else {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    outPath = path.join(path.resolve(target), `smena-${stamp}.db`);
  }
  backupDatabase(db, config, outPath);
  const insideDataDir = outPath.startsWith(path.resolve(config.dataDir) + path.sep);
  if (insideDataDir) {
    try {
      fs.chmodSync(path.dirname(outPath), 0o700);
    } catch {
      /* best effort */
    }
  }
  let uploadsBackup = null;
  if (fs.existsSync(config.uploadsDir) && fs.readdirSync(config.uploadsDir).length) {
    uploadsBackup = uploadsBackupDir(outPath);
    fs.mkdirSync(uploadsBackup, { recursive: true, mode: 0o700 });
    fs.cpSync(config.uploadsDir, uploadsBackup, { recursive: true });
    try {
      fs.chmodSync(uploadsBackup, 0o700);
    } catch {
      /* best effort */
    }
  }
  const check = db.prepare('PRAGMA integrity_check').get();
  db.close();
  json({
    ok: true,
    db: outPath,
    uploads: uploadsBackup,
    bytes: fs.statSync(outPath).size,
    integrity_check: check.integrity_check,
  });
}

function findUploadsForBackup(dbPath) {
  const dir = path.dirname(dbPath);
  const preferred = uploadsBackupDir(dbPath);
  if (fs.existsSync(preferred) && fs.statSync(preferred).isDirectory()) return preferred;
  const base = path.basename(dbPath).replace(/\.db$/i, '');
  if (base.startsWith('smena-')) {
    const stamped = path.join(dir, `uploads-${base.slice('smena-'.length)}`);
    if (fs.existsSync(stamped) && fs.statSync(stamped).isDirectory()) return stamped;
  }
  const legacy = path.join(dir, 'uploads');
  if (fs.existsSync(legacy) && fs.statSync(legacy).isDirectory()) return legacy;
  return null;
}

function cmdRestore(args) {
  const from = args.from;
  if (!from) {
    json({ ok: false, error: 'Нужен --from <backup.db или каталог>' });
    process.exit(1);
  }
  let sourceDb = path.resolve(from);
  if (fs.existsSync(sourceDb) && fs.statSync(sourceDb).isDirectory()) {
    const candidate = path.join(sourceDb, 'smena.db');
    if (fs.existsSync(candidate)) {
      sourceDb = candidate;
    } else {
      const dbFile = fs.readdirSync(sourceDb).find((f) => f.endsWith('.db'));
      if (!dbFile) {
        json({ ok: false, error: 'В каталоге нет .db файла' });
        process.exit(1);
      }
      sourceDb = path.join(sourceDb, dbFile);
    }
  }
  if (!fs.existsSync(sourceDb)) {
    json({ ok: false, error: 'Файл копии не найден' });
    process.exit(1);
  }
  const sourceUploads = findUploadsForBackup(sourceDb);
  const config = loadConfig({ dataDir: args['data-dir'] || args.dataDir, quiet: true });
  ensureDataDirs(config);
  fs.copyFileSync(sourceDb, config.dbPath);
  for (const suffix of ['-wal', '-shm']) {
    const f = config.dbPath + suffix;
    if (fs.existsSync(f)) fs.rmSync(f);
  }
  if (sourceUploads && path.resolve(sourceUploads) !== path.resolve(config.uploadsDir)) {
    fs.rmSync(config.uploadsDir, { recursive: true, force: true });
    fs.mkdirSync(config.uploadsDir, { recursive: true });
    fs.cpSync(sourceUploads, config.uploadsDir, { recursive: true });
  }
  const db = openDatabase(config);
  const check = db.prepare('PRAGMA integrity_check').get();
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  db.close();
  json({
    ok: check.integrity_check === 'ok',
    db: config.dbPath,
    uploads: sourceUploads,
    integrity_check: check.integrity_check,
    users,
  });
}

function cmdSeed(args) {
  const { config, db } = openFromArgs(args);
  const owner = db.prepare("SELECT * FROM users WHERE role='owner' ORDER BY id LIMIT 1").get();
  if (!owner) {
    json({ ok: false, error: 'Сначала создайте owner через create-user' });
    process.exit(1);
  }
  const location = db.prepare('SELECT * FROM locations ORDER BY id LIMIT 1').get();
  const existing = db.prepare('SELECT COUNT(*) AS n FROM units').get().n;
  if (existing === 0) {
    const models = [
      ['Перфоратор', 'Bosch GBH 2-26', 'Электроинструмент', 1200, 5000],
      ['Перфоратор', 'Makita HR2470', 'Электроинструмент', 1200, 5000],
      ['Шуруповёрт', 'DeWalt DCD796', 'Электроинструмент', 700, 3000],
      ['Шуруповёрт', 'Makita DF333D', 'Электроинструмент', 600, 3000],
      ['Бетономешалка', 'Зубр 120', 'Строительное', 1800, 8000],
      ['Бетономешалка', 'Кратон 160', 'Строительное', 2000, 8000],
      ['Генератор', 'Huter DY3000L', 'Энергия', 2500, 10000],
      ['Генератор', 'Champion GG3300', 'Энергия', 2600, 10000],
      ['Компрессор', 'Fubag VCF 100', 'Пневматика', 1500, 7000],
      ['Компрессор', 'Aurora APR 100', 'Пневматика', 1400, 7000],
      ['Лобзик', 'Bosch GST 150', 'Электроинструмент', 500, 2500],
      ['Циркулярная пила', 'Makita 5008MGA', 'Электроинструмент', 900, 4000],
      ['Отбойный молоток', 'Makita HM1203C', 'Электроинструмент', 2200, 9000],
      ['Штроборез', 'Bosch GNF 20 CA', 'Электроинструмент', 1900, 8000],
      ['Пылесос строительный', 'Karcher WD 3', 'Уборка', 800, 3500],
      ['Пылесос строительный', 'Stihl SE 33', 'Уборка', 850, 3500],
      ['Тепловая пушка', 'Ballu BHG-20', 'Климат', 700, 3000],
      ['Тепловая пушка', 'Ресанта ТП-2000', 'Климат', 700, 3000],
      ['Сварочный аппарат', 'Ресанта САИ 190', 'Сварка', 1600, 6000],
      ['Сварочный аппарат', 'Aurora PRO 200', 'Сварка', 1700, 6000],
    ];
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const insert = db.prepare(
      `INSERT INTO units(location_id, inventory_no, model, category, serial_no,
         price_per_day_cents, price_mode, deposit_cents, status, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'day', ?, 'available', ?, ?, ?)`,
    );
    const comp = db.prepare('INSERT INTO unit_components(unit_id, name, qty, required, sort) VALUES (?, ?, 1, 1, 0)');
    models.forEach((m, i) => {
      const info = insert.run(
        location.id,
        `ИНВ-${String(i + 1).padStart(3, '0')}`,
        m[1],
        m[2],
        `SN-${2026}-${String(i + 1).padStart(4, '0')}`,
        m[3],
        m[4],
        `${m[0]} в комплекте`,
        now,
        now,
      );
      comp.run(Number(info.lastInsertRowid), 'Кейс и оснастка');
    });
  }
  const clients = db.prepare('SELECT COUNT(*) AS n FROM clients').get().n;
  if (clients === 0) {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const ins = db.prepare(
      'INSERT INTO clients(location_id, kind, name, phone, email, note, consent_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    ins.run(location.id, 'person', 'Иван Петров', '+7 900 111-22-33', null, 'Постоянный клиент', now, now, now);
    ins.run(location.id, 'company', 'ООО «Ремстрой»', '+7 495 222-33-44', 'info@remstroy.example', 'Работаем по договору', now, now, now);
    ins.run(location.id, 'person', 'Анна Смирнова', '+7 900 555-66-77', null, null, now, now, now);
  }
  const existingBookings = db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n;
  if (existingBookings === 0) {
    const today = utcToLocal(new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), location.timezone).date;
    const startDate = addDays(today, 1);
    const units = db.prepare('SELECT id FROM units WHERE location_id=? ORDER BY id LIMIT 2').all(location.id);
    const client = db.prepare('SELECT id FROM clients ORDER BY id LIMIT 1').get();
    try {
      createBooking(db, {
        user: owner,
        locationId: location.id,
        clientId: client.id,
        start_date: startDate,
        end_date: startDate,
        start_time: '10:00',
        end_time: '18:00',
        unit_ids: units.map((u) => u.id),
        deposit_method: 'cash',
        comment: 'Демонстрационная бронь',
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[smena] demo booking skipped:', err.message);
    }
  }
  const summary = {
    ok: true,
    location: location.name,
    timezone: location.timezone,
    units: db.prepare('SELECT COUNT(*) AS n FROM units').get().n,
    clients: db.prepare('SELECT COUNT(*) AS n FROM clients').get().n,
    bookings: db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n,
    data_dir: config.dataDir,
  };
  db.close();
  json(summary);
}

function usage() {
  json({
    ok: false,
    usage: [
      'node src/cli.js init [--data-dir DIR]',
      'node src/cli.js create-user --username NAME --password PASS --role owner|operator|viewer [--must-change]',
      'node src/cli.js serve [--data-dir DIR] [--port 3000] [--host 127.0.0.1] [--origin http://...]',
      'node src/cli.js seed [--data-dir DIR]',
      'node src/cli.js backup --out PATH [--data-dir DIR]',
      'node src/cli.js restore --from PATH [--data-dir DIR]',
    ],
  });
}

function main() {
  const [, , cmd, ...rest] = process.argv;
  const args = parseArgs(rest);
  try {
    switch (cmd) {
      case 'init':
        return cmdInit(args);
      case 'create-user':
        return cmdCreateUser(args);
      case 'serve':
        return cmdServe(args);
      case 'seed':
        return cmdSeed(args);
      case 'backup':
        return cmdBackup(args);
      case 'restore':
        return cmdRestore(args);
      default:
        usage();
        process.exit(cmd ? 1 : 0);
    }
  } catch (err) {
    json({ ok: false, error: err.message, code: err.code || null });
    process.exit(1);
  }
}

main();
