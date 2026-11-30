'use strict';

const http = require('node:http');
const { loadConfig, ensureDataDirs } = require('./config');
const { openDatabase } = require('./db');
const { createApp } = require('./app');
const auth = require('./auth');

function bootstrapUsers(db, config) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count > 0) return null;
  if (!config.bootstrapUsername || !config.bootstrapPassword) return null;
  try {
    return auth.createUser(db, {
      username: config.bootstrapUsername,
      password: config.bootstrapPassword,
      role: config.bootstrapRole,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[smena] bootstrap user error:', err.message);
    return null;
  }
}

function createSmenaServer(overrides = {}) {
  const config = loadConfig(overrides);
  ensureDataDirs(config);
  const db = openDatabase(config);
  bootstrapUsers(db, config);
  const app = createApp({ db, config, clock: overrides.clock });
  const server = http.createServer((req, res) => {
    Promise.resolve(app(req, res)).catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[smena] unhandled:', err && err.stack ? err.stack : err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: { code: 'internal_error', message: 'Внутренняя ошибка сервера' } }));
      } else {
        res.end();
      }
    });
  });
  function listen(port = config.port, host = config.host) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        resolve(addr);
      });
    });
  }
  function close() {
    return new Promise((resolve) => {
      server.close(() => {
        try {
          db.close();
        } catch {
          /* ignore */
        }
        resolve();
      });
    });
  }
  return { server, db, config, app, listen, close };
}

module.exports = { createSmenaServer, bootstrapUsers };
