'use strict';

const path = require('node:path');
const fs = require('node:fs');

function envInt(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function loadConfig(overrides = {}) {
  const dataDir = path.resolve(
    overrides.dataDir || process.env.SMENA_DATA_DIR || path.join(process.cwd(), 'data'),
  );
  const config = {
    dataDir,
    dbPath: path.join(dataDir, 'smena.db'),
    uploadsDir: path.join(dataDir, 'uploads'),
    publicDir: path.resolve(overrides.publicDir || path.join(__dirname, '..', 'public')),
    host: overrides.host || process.env.SMENA_HOST || '127.0.0.1',
    port: overrides.port ?? envInt('SMENA_PORT', 3000),
    origin: overrides.origin || process.env.SMENA_ORIGIN || '',
    cookieSecure: overrides.cookieSecure ?? process.env.SMENA_COOKIE_SECURE === '1',
    sessionCookie: 'smena_sid',
    idleTimeoutMs: 12 * 60 * 60 * 1000,
    absoluteTimeoutMs: 7 * 24 * 60 * 60 * 1000,
    anonymousTimeoutMs: 10 * 60 * 1000,
    maxBodyBytes: 1024 * 1024,
    loginWindowMs: 15 * 60 * 1000,
    loginMaxAttempts: 10,
    bootstrapUsername: process.env.SMENA_BOOTSTRAP_USERNAME || '',
    bootstrapPassword: process.env.SMENA_BOOTSTRAP_PASSWORD || '',
    bootstrapRole: process.env.SMENA_BOOTSTRAP_ROLE || 'owner',
    quiet: Boolean(overrides.quiet),
  };
  return config;
}

function ensureDataDirs(config) {
  for (const dir of [config.dataDir, config.uploadsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* best effort on platforms/filesystems without POSIX permissions */
    }
  }
}

module.exports = { loadConfig, ensureDataDirs };
