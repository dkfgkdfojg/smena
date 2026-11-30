'use strict';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 24 * 60 * 60 * 1000;

class LocalTimeError extends Error {
  constructor(message, code = 'invalid_local_time') {
    super(message);
    this.code = code;
    this.status = 422;
    this.warning = undefined;
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 80) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseDateParts(dateStr) {
  if (typeof dateStr !== 'string') return null;
  const m = DATE_RE.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function parseTimeParts(timeStr) {
  if (typeof timeStr !== 'string') return null;
  const m = TIME_RE.exec(timeStr);
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

function isValidDate(dateStr) {
  return parseDateParts(dateStr) !== null;
}

function isValidTime(timeStr) {
  return parseTimeParts(timeStr) !== null;
}

function partsFormatter(tz) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatParts(utcMs, tz) {
  const dtf = partsFormatter(tz);
  const parts = {};
  for (const p of dtf.formatToParts(new Date(utcMs))) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function tzOffsetMs(utcMs, tz) {
  const p = formatParts(utcMs, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - utcMs;
}

function sameParts(a, b) {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute
  );
}

function toIsoUtc(ms) {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

/**
 * Convert local date/time in an IANA timezone to a UTC instant.
 * Returns { utc, epochMs, warning }. Throws LocalTimeError for nonexistent
 * local times. Ambiguous times (DST fall back) choose the earliest instant
 * (fold=0) and return warning='ambiguous_local_time'.
 */
function localDateTimeToUtc(dateStr, timeStr, tz) {
  if (!isValidTimeZone(tz)) {
    throw new LocalTimeError('Неизвестный часовой пояс', 'invalid_timezone');
  }
  const d = parseDateParts(dateStr);
  const t = parseTimeParts(timeStr);
  if (!d) throw new LocalTimeError('Некорректная дата', 'invalid_date');
  if (!t) throw new LocalTimeError('Некорректное время', 'invalid_time');

  const target = {
    year: d.year,
    month: d.month,
    day: d.day,
    hour: t.hour,
    minute: t.minute,
  };
  const guess = Date.UTC(d.year, d.month - 1, d.day, t.hour, t.minute, 0);
  const offsets = new Set();
  for (const probe of [guess, guess - DAY_MS, guess + DAY_MS]) {
    offsets.add(tzOffsetMs(probe, tz));
  }
  const candidates = [];
  for (const off of offsets) {
    const cand = guess - off;
    if (sameParts(formatParts(cand, tz), target) && !candidates.includes(cand)) {
      candidates.push(cand);
    }
  }
  if (candidates.length === 0) {
    throw new LocalTimeError('Такое местное время не существует из-за перехода часов');
  }
  candidates.sort((a, b) => a - b);
  const chosen = candidates[0];
  return {
    utc: toIsoUtc(chosen),
    epochMs: chosen,
    warning: candidates.length > 1 ? 'ambiguous_local_time' : undefined,
  };
}

function utcToLocal(iso, tz) {
  if (!isValidTimeZone(tz)) {
    throw new LocalTimeError('Неизвестный часовой пояс', 'invalid_timezone');
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new LocalTimeError('Некорректный момент времени', 'invalid_datetime');
  const p = formatParts(ms, tz);
  return {
    date: `${p.year}-${pad2(p.month)}-${pad2(p.day)}`,
    time: `${pad2(p.hour)}:${pad2(p.minute)}`,
    epochMs: ms,
  };
}

function addDays(dateStr, n) {
  const d = parseDateParts(dateStr);
  if (!d) throw new LocalTimeError('Некорректная дата', 'invalid_date');
  const ms = Date.UTC(d.year, d.month - 1, d.day) + n * DAY_MS;
  const nd = new Date(ms);
  return `${nd.getUTCFullYear()}-${pad2(nd.getUTCMonth() + 1)}-${pad2(nd.getUTCDate())}`;
}

function diffDays(fromDate, toDate) {
  const a = parseDateParts(fromDate);
  const b = parseDateParts(toDate);
  if (!a || !b) throw new LocalTimeError('Некорректная дата', 'invalid_date');
  const am = Date.UTC(a.year, a.month - 1, a.day);
  const bm = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((bm - am) / DAY_MS);
}

function enumerateDates(fromDate, toDate) {
  const out = [];
  let cur = fromDate;
  let guard = 0;
  while (cur <= toDate && guard < 4000) {
    out.push(cur);
    cur = addDays(cur, 1);
    guard += 1;
  }
  return out;
}

function isoWeekday(dateStr) {
  const d = parseDateParts(dateStr);
  const js = new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
  return js === 0 ? 7 : js;
}

function localDayBounds(dateStr, tz) {
  const start = localDateTimeToUtc(dateStr, '00:00', tz);
  const next = addDays(dateStr, 1);
  const end = localDateTimeToUtc(next, '00:00', tz);
  return { startUtc: start.utc, endUtc: end.utc, startEpoch: start.epochMs, endEpoch: end.epochMs };
}

function nowIso(clock) {
  const ms = typeof clock === 'function' ? clock() : Date.now();
  return toIsoUtc(ms);
}

function localDateOf(iso, tz) {
  return utcToLocal(iso, tz).date;
}

module.exports = {
  LocalTimeError,
  DAY_MS,
  isValidTimeZone,
  isValidDate,
  isValidTime,
  localDateTimeToUtc,
  utcToLocal,
  addDays,
  diffDays,
  enumerateDates,
  isoWeekday,
  localDayBounds,
  nowIso,
  localDateOf,
  toIsoUtc,
  tzOffsetMs,
  formatParts,
};
