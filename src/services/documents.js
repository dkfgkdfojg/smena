'use strict';

const crypto = require('node:crypto');
const { escapeHtml } = require('../http');
const { nextCounter, parseJson } = require('../db');
const { utcToLocal } = require('../time');

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function documentHash(snapshot) {
  return crypto.createHash('sha256').update(canonicalJson(snapshot), 'utf8').digest('hex');
}

function formatMoney(cents) {
  return (Number(cents) / 100).toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function numberFor(kind, year) {
  const prefix = kind === 'issue_act' ? 'АВ' : kind === 'return_act' ? 'АП' : 'ДП';
  return (n) => `${prefix}-${year}-${String(n).padStart(6, '0')}`;
}

function buildSnapshot(db, booking, { kind, settings, location, client, units, inspection, actor, signedName, now }) {
  return {
    schema: 'smena.document.v1',
    kind,
    org: {
      name: settings.org_name,
      inn: settings.inn || null,
      address: settings.address || null,
      phone: settings.phone || null,
    },
    location: {
      id: location.id,
      name: location.name,
      address: location.address || null,
      timezone: location.timezone,
    },
    booking: {
      id: booking.id,
      number: booking.number,
      status_at_snapshot: booking.status,
      start_at: booking.start_at,
      end_at: booking.end_at,
      start_local: `${booking.start_local_date} ${booking.start_local_time}`,
      end_local: `${booking.end_local_date} ${booking.end_local_time}`,
      timezone: booking.timezone,
      total_cents: booking.total_cents,
      deposit_cents: booking.deposit_cents,
      comment: booking.comment || null,
    },
    client: {
      id: client.id,
      kind: client.kind,
      name: client.name,
      phone: client.phone || null,
      email: client.email || null,
      location_id: client.location_id == null ? null : client.location_id,
    },
    units: units.map((u) => ({
      unit_id: u.unit_id,
      inventory_no: u.inventory_no,
      model: u.model,
      serial_no: u.serial_no || null,
      price_per_day_cents: u.price_per_day_cents,
      price_mode: u.price_mode,
      days: u.days,
      line_total_cents: u.line_total_cents,
      deposit_cents: u.deposit_cents,
      components: u.components || [],
      condition: u.condition || 'ok',
      checklist: u.checklist || {},
      note: u.note || null,
    })),
    inspection: inspection
      ? {
          id: inspection.id,
          kind: inspection.kind,
          at: inspection.at,
          note: inspection.note || null,
          signed_name: signedName || inspection.signed_name || null,
        }
      : null,
    created_by: actor ? { id: actor.id, username: actor.username } : null,
    created_at: now,
    simple_signature_note:
      'Простая электронная подпись / отметка оператора. Не является квалифицированной электронной подписью.',
  };
}

function createDocument(db, { booking, kind, snapshot, now }) {
  const year = String(new Date(now).getUTCFullYear());
  const scope = kind;
  const seq = nextCounter(db, scope, year);
  const number = numberFor(kind, year)(seq);
  const hash = documentHash(snapshot);
  const info = db
    .prepare(
      `INSERT INTO documents(booking_id, kind, number, version, status, snapshot_json,
         content_hash, created_at, finalized_at)
       VALUES (?, ?, ?, 1, 'final', ?, ?, ?, ?)`,
    )
    .run(booking.id, kind, number, canonicalJson(snapshot), hash, now, now);
  return { id: Number(info.lastInsertRowid), number, content_hash: hash, snapshot };
}

function loadDocument(db, id) {
  const row = db.prepare('SELECT * FROM documents WHERE id=?').get(id);
  if (!row) return null;
  row.snapshot = parseJson(row.snapshot_json, null);
  return row;
}

function actHtml(document, { title } = {}) {
  const s = document.snapshot;
  const rows = s.units
    .map(
      (u) => `<tr>
        <td>${escapeHtml(u.inventory_no)}</td>
        <td>${escapeHtml(u.model)}</td>
        <td>${escapeHtml(u.serial_no || '—')}</td>
        <td>${u.days}</td>
        <td>${formatMoney(u.line_total_cents)}</td>
        <td>${escapeHtml(conditionLabel(u.condition))}</td>
      </tr>`,
    )
    .join('');
  const components = s.units
    .map((u) => {
      const list = (u.components || [])
        .map((c) => `${escapeHtml(c.name)} × ${c.qty}`)
        .join(', ');
      return `<li><strong>${escapeHtml(u.inventory_no)}</strong>: ${list || 'без комплекта'}</li>`;
    })
    .join('');
  const docTitle =
    title ||
    (document.kind === 'issue_act'
      ? 'Акт выдачи оборудования'
      : document.kind === 'return_act'
        ? 'Акт возврата оборудования'
        : 'Договор проката');
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(docTitle)} ${escapeHtml(document.number)}</title>
<style>
  @page { size: A4; margin: 16mm; }
  * { box-sizing: border-box; }
  body { font: 12pt/1.45 "Times New Roman", Georgia, serif; color: #111; margin: 0; }
  h1 { font-size: 18pt; text-align: center; margin: 0 0 4mm; }
  .meta { display: flex; justify-content: space-between; margin-bottom: 5mm; font-size: 10.5pt; }
  table { width: 100%; border-collapse: collapse; margin: 3mm 0; }
  th, td { border: 1px solid #444; padding: 2mm; vertical-align: top; text-align: left; }
  th { background: #eee; }
  .box { border: 1px solid #444; padding: 3mm; margin: 3mm 0; }
  .muted { color: #555; font-size: 9.5pt; }
  .sign { display: flex; justify-content: space-between; gap: 10mm; margin-top: 12mm; }
  .sign div { flex: 1; border-top: 1px solid #111; padding-top: 2mm; font-size: 10pt; }
  .hash { word-break: break-all; font-family: monospace; font-size: 8.5pt; }
  ul { margin: 2mm 0; padding-left: 5mm; }
  @media print { .no-print { display: none; } }
</style></head>
<body>
  <h1>${escapeHtml(docTitle)}</h1>
  <div class="meta">
    <div><strong>${escapeHtml(s.org.name)}</strong><br>
      ${escapeHtml(s.org.address || '')}${s.org.phone ? '<br>тел.: ' + escapeHtml(s.org.phone) : ''}
      ${s.org.inn ? '<br>ИНН: ' + escapeHtml(s.org.inn) : ''}</div>
    <div style="text-align:right">№ <strong>${escapeHtml(document.number)}</strong><br>
      ${escapeHtml(s.created_at)}<br>${escapeHtml(s.location.name)}</div>
  </div>
  <p><strong>Арендатор:</strong> ${escapeHtml(s.client.name)}${s.client.phone ? ', тел.: ' + escapeHtml(s.client.phone) : ''}
     ${s.client.kind === 'company' ? '(организация)' : '(физическое лицо)'}</p>
  <p><strong>Период:</strong> ${escapeHtml(s.booking.start_local)} — ${escapeHtml(s.booking.end_local)}
     (${escapeHtml(s.booking.timezone)}). <strong>Бронь:</strong> ${escapeHtml(s.booking.number)}.</p>
  <table>
    <thead><tr><th>Инв. №</th><th>Модель</th><th>Серийный №</th><th>Дней</th><th>Сумма, ₽</th><th>Состояние</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <p><strong>Комплект:</strong></p><ul>${components}</ul>
  <div class="box">
    <strong>Итого по брони:</strong> ${formatMoney(s.booking.total_cents)} ₽<br>
    <strong>Залог:</strong> ${formatMoney(s.booking.deposit_cents)} ₽<br>
    ${s.inspection && s.inspection.note ? '<strong>Примечание:</strong> ' + escapeHtml(s.inspection.note) + '<br>' : ''}
    <span class="muted">Оплата и залог принимаются вне приложения. Документ не является кассовым чеком.</span>
  </div>
  <p class="muted">${escapeHtml(s.simple_signature_note)}</p>
  <div class="sign">
    <div>Оборудование выдал / принял<br>${escapeHtml(s.created_by ? s.created_by.username : '')}<br><br>подпись</div>
    <div>Арендатор<br>${escapeHtml((s.inspection && s.inspection.signed_name) || '')}<br><br>подпись</div>
  </div>
  <p class="hash">Хеш документа (SHA-256): ${escapeHtml(document.content_hash)}</p>
  <p class="no-print muted">Для печати или сохранения в PDF нажмите Ctrl+P.</p>
</body></html>`;
}

function conditionLabel(c) {
  return (
    { ok: 'в порядке', minor: 'незначительное', major: 'повреждение', missing: 'недостача' }[c] || c
  );
}

module.exports = {
  canonicalize,
  canonicalJson,
  documentHash,
  buildSnapshot,
  createDocument,
  loadDocument,
  actHtml,
  formatMoney,
};
