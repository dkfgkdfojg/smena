'use strict';

(function () {
  const S = {
    me: null,
    csrf: '',
    settings: {},
    locations: [],
    locationId: 1,
    view: 'board',
    boardDate: '',
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const STATUS_LABEL = {
    reserved: 'забронирована',
    issued: 'выдана',
    returned: 'возвращена',
    closed: 'закрыта',
    cancelled: 'отменена',
    available: 'доступна',
    repair: 'ремонт',
    retired: 'списана',
  };
  const CONDITION_LABEL = {
    ok: 'в порядке',
    minor: 'незначительное',
    major: 'повреждение',
    missing: 'недостача',
  };
  const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function money(cents) {
    return (Number(cents || 0) / 100).toLocaleString('ru-RU', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }) + ' ₽';
  }

  function dayLabel(date) {
    const d = new Date(date + 'T00:00:00Z');
    return `${WEEKDAYS[d.getUTCDay()]}, ${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  function localToday(tz) {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz || 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  function localMonthStart(tz) {
    return localToday(tz).slice(0, 8) + '01';
  }

  function shortDate(date) {
    const d = new Date(date + 'T00:00:00Z');
    return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  function statusTag(status, flags) {
    let cls = status;
    let label = STATUS_LABEL[status] || status;
    if (flags && flags.overdue) return `<span class="tag overdue">просрочена</span>`;
    return `<span class="tag ${cls}">${esc(label)}</span>`;
  }

  function toast(text, isError = false) {
    const box = $('#toast');
    box.textContent = text;
    box.className = 'toast' + (isError ? ' err' : '');
    box.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => {
      box.hidden = true;
    }, 4200);
  }

  async function api(path, options = {}) {
    const headers = { Accept: 'application/json' };
    const opts = { credentials: 'same-origin', ...options };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      if (typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
    }
    if (opts.method && opts.method !== 'GET') headers['X-CSRF-Token'] = S.csrf;
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
    opts.headers = { ...headers, ...(options.headers || {}) };
    delete opts.idempotencyKey;
    const res = await fetch(path, opts);
    if (res.status === 401) {
      window.location.replace('/login');
      throw new Error('Требуется вход');
    }
    const type = res.headers.get('content-type') || '';
    const data = type.includes('application/json') ? await res.json().catch(() => null) : null;
    if (!res.ok) {
      const err = new Error((data && data.error && data.error.message) || `Ошибка ${res.status}`);
      err.payload = data && data.error ? data.error : {};
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function modal({ title, subtitle = '', body, foot = '', wide = false }) {
    const root = $('#modal-root');
    root.innerHTML = `<div class="modal-backdrop">
      <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
        <div class="modal-head">
          <div><h2>${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div>
          <button class="close-x" type="button" aria-label="Закрыть">×</button>
        </div>
        <div class="modal-body">${body}</div>
        ${foot ? `<div class="modal-foot">${foot}</div>` : ''}
      </div>
    </div>`;
    const backdrop = $('.modal-backdrop', root);
    const close = () => {
      root.innerHTML = '';
    };
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    $('.close-x', root).addEventListener('click', close);
    return { root, close, body: $('.modal-body', root), foot: $('.modal-foot', root) };
  }

  function formError(container, message) {
    let box = container.querySelector('.form-error');
    if (!box) {
      box = document.createElement('p');
      box.className = 'error form-error';
      container.prepend(box);
    }
    box.textContent = message;
    box.hidden = false;
  }

  function clearFormError(container) {
    const box = container.querySelector('.form-error');
    if (box) box.hidden = true;
  }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return String(Date.now()) + Math.random().toString(16).slice(2);
  }

  function showPasswordChange() {
    const boot = $('#boot');
    boot.hidden = false;
    boot.innerHTML = `<div class="login-card">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true"></span>
        <div><strong>Смена</strong><small>смена временного пароля</small></div>
      </div>
      <div class="login-meta"><span>ТЕРМИНАЛ 01</span><span>SQLITE · LOCAL</span></div>
      <p class="login-lead">Пароль был задан или сброшен администратором. Смените его, чтобы продолжить.</p>
      <form id="password-change-form" class="stack">
        <label class="field">Текущий пароль
          <input name="current_password" type="password" autocomplete="current-password" required autofocus>
        </label>
        <label class="field">Новый пароль (от 12 символов)
          <input name="new_password" type="password" autocomplete="new-password" required minlength="12">
        </label>
        <p class="form-error error" hidden></p>
        <button class="btn wide" type="submit">Сменить пароль</button>
      </form>
    </div>`;
    const form = $('#password-change-form', boot);
    const errorBox = form.querySelector('.form-error');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorBox.hidden = true;
      const fd = new FormData(form);
      const res = await fetch('/api/v1/auth/password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': S.csrf },
        body: JSON.stringify({
          current_password: fd.get('current_password'),
          new_password: fd.get('new_password'),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        errorBox.textContent = (data && data.error && data.error.message) || 'Не удалось сменить пароль';
        errorBox.hidden = false;
        return;
      }
      window.location.reload();
    });
  }

  async function loadMe() {
    const data = await api('/api/v1/auth/me');
    S.me = data.user;
    S.csrf = data.csrf_token;
    S.settings = data.settings || {};
    S.locations = data.locations || [];
    S.locationId = S.locations[0] ? S.locations[0].id : 1;
    if (S.me.must_change_password) {
      showPasswordChange();
      return;
    }
    $('#org-name').textContent = S.settings.org_name || 'Прокат инструмента';
    $('#user-label').innerHTML = `<b>${esc(S.me.username)}</b> · ${esc(S.me.role)}`;
    const loc = $('#location-select');
    loc.innerHTML = S.locations.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('');
    loc.value = String(S.locationId);
    if (S.me.role === 'owner') {
      $('#nav-settings').hidden = false;
    }
    if (S.me.role === 'viewer') {
      $$('#view-board .btn, #view-bookings .btn, #view-clients .btn, #view-catalog .btn').forEach((b) => {
        if (!b.classList.contains('ghost')) b.hidden = true;
      });
    }
    $('#boot').hidden = true;
    $('#shell').hidden = false;
  }

  function setView(view) {
    S.view = view;
    $$('.view').forEach((v) => {
      v.hidden = v.id !== `view-${view}`;
    });
    $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    const loaders = {
      board: renderBoard,
      catalog: renderCatalog,
      bookings: renderBookings,
      clients: renderClients,
      reports: renderReports,
      settings: renderSettings,
    };
    if (loaders[view]) loaders[view]().catch(showError);
  }

  function showError(err) {
    // eslint-disable-next-line no-console
    console.error(err);
    toast(err.message || 'Ошибка', true);
  }

  /* ---------------- Board ---------------- */
  let boardCache = { dates: [], units: [], bookings: [] };

  async function renderBoard() {
    const params = new URLSearchParams({ location_id: S.locationId, days: $('#board-days').value });
    if ($('#board-date').value) params.set('date', $('#board-date').value);
    const data = await api(`/api/v1/board?${params}`);
    boardCache = data;
    if (!$('#board-date').value) $('#board-date').value = data.today;
    S.boardDate = $('#board-date').value;
    $('#board-sub').textContent = `${data.location.name} · ${data.dates.length === 1 ? dayLabel(data.dates[0]) : dayLabel(data.dates[0]) + ' — ' + dayLabel(data.dates[data.dates.length - 1])} · ${data.location.timezone}`;
    const dates = data.dates;
    const byUnit = new Map();
    for (const b of data.bookings) {
      for (const u of b.units) {
        if (!byUnit.has(u.unit_id)) byUnit.set(u.unit_id, []);
        byUnit.get(u.unit_id).push(b);
      }
    }
    const head = `<thead><tr><th class="unit-col">Единица</th>${dates.map((d) => `<th>${esc(dayLabel(d))}</th>`).join('')}</tr></thead>`;
    const rows = data.units.map((u) => {
      const cells = dates.map((d) => {
        if (u.status !== 'available') {
          return `<td><div class="cell"><span class="tag">${esc(STATUS_LABEL[u.status])}</span></div></td>`;
        }
        const list = (byUnit.get(u.id) || []).filter((b) => b.start_local_date <= d && b.end_local_date >= d);
        if (!list.length) {
          return `<td><div class="cell empty" data-book-date="${d}" data-book-unit="${u.id}" title="Создать бронь"></div></td>`;
        }
        const chips = list
          .map((b) => {
            const cls = b.flags.overdue ? 'overdue' : b.flags.at_risk ? 'at_risk' : b.status === 'issued' ? 'issued' : '';
            return `<div class="chip ${cls}" data-open-booking="${b.id}"><b>${esc(b.number)}</b><small>${esc(b.client_name)}</small><small>${esc(b.start_local_time)}–${esc(b.end_local_time)}${b.flags.overdue ? ' · просрочено' : ''}${b.flags.at_risk ? ' · риск' : ''}</small></div>`;
          })
          .join('');
        return `<td><div class="cell">${chips}</div></td>`;
      }).join('');
      return `<tr><td class="unit-col"><strong>${esc(u.inventory_no)}</strong><span class="unit-model">${esc(u.model)}</span><span class="unit-status ${esc(u.status)}">${esc(STATUS_LABEL[u.status] || u.status)}</span></td>${cells}</tr>`;
    }).join('');
    $('#board-table').innerHTML = head + `<tbody>${rows || `<tr><td colspan="${dates.length + 1}" class="empty-row">Нет единиц</td></tr>`}</tbody>`;
  }

  /* ---------------- Catalog ---------------- */
  async function renderCatalog() {
    const q = encodeURIComponent($('#unit-search').value.trim());
    const st = encodeURIComponent($('#unit-status-filter').value);
    const data = await api(`/api/v1/units?q=${q}&status=${st}&location_id=${S.locationId}&limit=200`);
    const canWrite = S.me.role !== 'viewer';
    $('#unit-new').hidden = S.me.role !== 'owner';
    $('#units-table').innerHTML = `<thead><tr>
      <th>Инв. №</th><th>Модель</th><th>Категория</th><th>Серийный</th><th>Цена/день</th><th>Залог</th><th>Статус</th><th></th>
    </tr></thead><tbody>${data.items.map((u) => `<tr>
      <td><strong>${esc(u.inventory_no)}</strong></td>
      <td>${esc(u.model)}</td>
      <td>${esc(u.category)}</td>
      <td>${esc(u.serial_no || '—')}</td>
      <td>${money(u.price_per_day_cents)}</td>
      <td>${money(u.deposit_cents)}</td>
      <td>${statusTag(u.status)}</td>
      <td class="actions">
        <button class="btn ghost small" data-open-unit="${u.id}">Карточка</button>
        ${canWrite ? `<button class="btn ghost small" data-status-unit="${u.id}">Статус</button>` : ''}
      </td>
    </tr>`).join('') || '<tr><td colspan="8" class="empty-row">Ничего не найдено</td></tr>'}</tbody>`;
  }

  async function openUnit(id) {
    const data = await api(`/api/v1/units/${id}`);
    const u = data.unit;
    const canWrite = S.me.role !== 'viewer';
    const isOwner = S.me.role === 'owner';
    const history = data.history.map((h) => `<tr><td>${esc(h.at)}</td><td>${esc(h.from_status || '—')} → ${esc(h.to_status)}</td><td>${esc(h.actor_username || '—')}</td><td>${esc(h.reason || '')}</td></tr>`).join('');
    const comps = data.components.map((c) => `<li>${esc(c.name)} × ${c.qty}${c.required ? '' : ' (необязательно)'}</li>`).join('') || '<li>без комплекта</li>';
    const bookings = data.bookings.slice(0, 10).map((b) => `<tr><td><a href="#" data-open-booking="${b.id}">${esc(b.number)}</a></td><td>${statusTag(b.status, b.flags)}</td><td>${esc(b.start_local_date)} ${esc(b.start_local_time)} — ${esc(b.end_local_date)} ${esc(b.end_local_time)}</td></tr>`).join('');
    const m = modal({
      title: `${u.inventory_no} · ${u.model}`,
      subtitle: `${u.category}${u.serial_no ? ' · серийный ' + u.serial_no : ''}`,
      wide: true,
      body: `<div class="grid2">
        <div>
          <div class="section"><dl class="kv">
            <dt>Статус</dt><dd>${statusTag(u.status)}</dd>
            <dt>Цена за день</dt><dd>${money(u.price_per_day_cents)}</dd>
            <dt>Залог</dt><dd>${money(u.deposit_cents)}</dd>
            <dt>Описание</dt><dd>${esc(u.description || '—')}</dd>
            <dt>Комплект</dt><dd><ul>${comps}</ul></dd>
          </dl></div>
          ${canWrite ? `<div class="section"><h2>Изменить</h2><form id="unit-edit" class="stack">
            <label class="field">Модель <input name="model" value="${esc(u.model)}"></label>
            <label class="field">Категория <input name="category" value="${esc(u.category)}"></label>
            <label class="field">Серийный номер <input name="serial_no" value="${esc(u.serial_no || '')}"></label>
            <label class="field">Описание <textarea name="description">${esc(u.description || '')}</textarea></label>
            ${isOwner ? `<div class="inline-fields">
              <label class="field">Цена, коп./день <input name="price_per_day_cents" type="number" min="0" value="${u.price_per_day_cents}"></label>
              <label class="field">Залог, коп. <input name="deposit_cents" type="number" min="0" value="${u.deposit_cents}"></label>
            </div>` : ''}
            <button class="btn" type="submit">Сохранить</button>
          </form></div>` : ''}
        </div>
        <div>
          <div class="section"><h2>История статусов</h2><div class="table-wrap"><table class="data"><thead><tr><th>Когда</th><th>Переход</th><th>Кто</th><th>Причина</th></tr></thead><tbody>${history || '<tr><td colspan="4">Нет записей</td></tr>'}</tbody></table></div></div>
          <div class="section"><h2>Брони</h2><div class="table-wrap"><table class="data"><thead><tr><th>Номер</th><th>Статус</th><th>Период</th></tr></thead><tbody>${bookings || '<tr><td colspan="3">Нет броней</td></tr>'}</tbody></table></div></div>
        </div>
      </div>`,
    });
    m.root.addEventListener('click', (e) => {
      const link = e.target.closest('[data-open-booking]');
      if (link) {
        e.preventDefault();
        m.close();
        openBooking(link.dataset.openBooking);
      }
    });
    const form = $('#unit-edit', m.root);
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearFormError(form);
        const fd = new FormData(form);
        const payload = {
          model: fd.get('model'),
          category: fd.get('category'),
          serial_no: fd.get('serial_no'),
          description: fd.get('description'),
        };
        if (isOwner) {
          payload.price_per_day_cents = Number(fd.get('price_per_day_cents'));
          payload.deposit_cents = Number(fd.get('deposit_cents'));
        }
        try {
          await api(`/api/v1/units/${id}`, { method: 'PATCH', body: payload });
          toast('Единица сохранена');
          m.close();
          renderCatalog().catch(showError);
        } catch (err) {
          formError(form, err.message);
        }
      });
    }
  }

  function openUnitStatus(id, current) {
    const m = modal({
      title: 'Статус единицы',
      body: `<form id="status-form" class="stack">
        <p class="hint">Перевод в ремонт или списание блокируется, если есть активные брони. История сохраняется.</p>
        <label class="field">Новый статус
          <select name="status">
            <option value="available" ${current === 'available' ? 'selected' : ''}>Доступна</option>
            <option value="repair" ${current === 'repair' ? 'selected' : ''}>Ремонт</option>
            ${S.me.role === 'owner' ? `<option value="retired" ${current === 'retired' ? 'selected' : ''}>Списана</option>` : ''}
          </select>
        </label>
        <label class="field">Причина <input name="reason"></label>
        <button class="btn" type="submit">Применить</button>
      </form>`,
    });
    $('#status-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api(`/api/v1/units/${id}/status`, {
          method: 'POST',
          body: { status: fd.get('status'), reason: fd.get('reason') },
        });
        toast('Статус обновлён');
        m.close();
        renderCatalog().catch(showError);
      } catch (err) {
        formError(e.target, err.message);
      }
    });
  }

  function openUnitCreate() {
    const m = modal({
      title: 'Новая единица',
      body: `<form id="unit-new-form" class="stack">
        <div class="inline-fields">
          <label class="field">Инвентарный номер <input name="inventory_no" required></label>
          <label class="field">Модель <input name="model" required></label>
        </div>
        <div class="inline-fields">
          <label class="field">Категория <input name="category" value="Прочее"></label>
          <label class="field">Серийный номер <input name="serial_no"></label>
        </div>
        <div class="inline-fields">
          <label class="field">Цена за день, коп. <input name="price_per_day_cents" type="number" min="0" value="0"></label>
          <label class="field">Залог, коп. <input name="deposit_cents" type="number" min="0" value="0"></label>
        </div>
        <label class="field">Описание <textarea name="description"></textarea></label>
        <button class="btn" type="submit">Создать</button>
      </form>`,
    });
    $('#unit-new-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/api/v1/units', {
          method: 'POST',
          body: {
            location_id: S.locationId,
            inventory_no: fd.get('inventory_no'),
            model: fd.get('model'),
            category: fd.get('category'),
            serial_no: fd.get('serial_no'),
            description: fd.get('description'),
            price_per_day_cents: Number(fd.get('price_per_day_cents')),
            deposit_cents: Number(fd.get('deposit_cents')),
          },
        });
        toast('Единица создана');
        m.close();
        renderCatalog().catch(showError);
      } catch (err) {
        formError(e.target, err.message);
      }
    });
  }

  /* ---------------- Bookings ---------------- */
  async function renderBookings() {
    const st = encodeURIComponent($('#booking-status-filter').value);
    const data = await api(`/api/v1/bookings?status=${st}&location_id=${S.locationId}&limit=200`);
    const canWrite = S.me.role !== 'viewer';
    $('#booking-new').hidden = !canWrite;
    $('#bookings-table').innerHTML = `<thead><tr>
      <th>Номер</th><th>Клиент</th><th>Период</th><th>Единицы</th><th>Сумма</th><th>Залог</th><th>Статус</th><th></th>
    </tr></thead><tbody>${data.items.map((b) => `<tr>
      <td><strong>${esc(b.number)}</strong><div class="hint">${esc(b.created_at)}</div></td>
      <td>${esc(b.client_name || '')}<div class="hint">${esc(b.client_phone || '')}</div></td>
      <td>${esc(b.start_local_date)} ${esc(b.start_local_time)}<br>${esc(b.end_local_date)} ${esc(b.end_local_time)}</td>
      <td>${b.units.map((u) => esc(u.inventory_no)).join(', ')}</td>
      <td>${money(b.total_cents)}</td>
      <td>${money(b.deposit_cents)}</td>
      <td>${statusTag(b.status, b.flags)}${b.flags.at_risk ? ' <span class="tag at_risk">риск</span>' : ''}</td>
      <td class="actions"><button class="btn ghost small" data-open-booking="${b.id}">Открыть</button></td>
    </tr>`).join('') || '<tr><td colspan="8" class="empty-row">Броней нет</td></tr>'}</tbody>`;
  }

  async function openBooking(id) {
    const data = await api(`/api/v1/bookings/${id}`);
    const b = data.booking;
    const canWrite = S.me.role !== 'viewer';
    const units = b.units.map((u) => `<tr><td>${esc(u.inventory_no)}</td><td>${esc(u.model)}<div class="hint">${esc(u.serial_no || '')}</div></td><td>${u.days} дн.</td><td>${money(u.line_total_cents)}</td><td>${money(u.deposit_cents)}</td></tr>`).join('');
    const docs = b.documents.map((d) => `<a target="_blank" rel="noopener" href="/api/v1/bookings/${b.id}/act?document_id=${d.id}">${d.kind === 'issue_act' ? 'Акт выдачи' : d.kind === 'return_act' ? 'Акт возврата' : 'Договор'} ${esc(d.number)}</a>`).join('') || '<span class="hint">Документов пока нет</span>';
    const dep = b.deposit;
    const depInfo = dep
      ? `<dl class="kv"><dt>Залог</dt><dd>${money(dep.amount_cents)} · ${esc(dep.method)} · ${esc(dep.status)}</dd>
          <dt>Операции</dt><dd>${dep.transactions.map((t) => `${esc(t.kind)} ${money(t.amount_cents)}`).join(', ') || '—'}</dd></dl>`
      : '<p class="hint">Залог не задан</p>';
    const flags = [
      b.flags.overdue ? '<span class="tag overdue">просрочена</span>' : '',
      b.flags.late ? '<span class="tag at_risk">поздний возврат</span>' : '',
      b.flags.at_risk ? '<span class="tag at_risk">под риском</span>' : '',
    ].join(' ');
    const actions = [];
    if (canWrite) {
      if (b.status === 'reserved') {
        actions.push(`<button class="btn teal" data-action="issue">Выдать</button>`);
        actions.push(`<button class="btn ghost" data-action="edit">Изменить</button>`);
        actions.push(`<button class="btn ghost" data-action="extend">Продлить</button>`);
        actions.push(`<button class="btn danger" data-action="cancel">Отменить</button>`);
      }
      if (b.status === 'issued') {
        actions.push(`<button class="btn teal" data-action="return">Принять возврат</button>`);
        actions.push(`<button class="btn ghost" data-action="extend">Продлить</button>`);
      }
      if (b.status === 'returned') {
        actions.push(`<button class="btn" data-action="close">Закрыть бронь</button>`);
      }
    }
    const m = modal({
      title: b.number,
      subtitle: `${b.client.name}${b.client.phone ? ' · ' + b.client.phone : ''}`,
      wide: true,
      body: `<div class="grid2">
        <div>
          <div class="section"><dl class="kv">
            <dt>Статус</dt><dd>${statusTag(b.status, b.flags)} ${flags}</dd>
            <dt>Период</dt><dd>${esc(b.start_local_date)} ${esc(b.start_local_time)} — ${esc(b.end_local_date)} ${esc(b.end_local_time)}<br><span class="hint">${esc(b.timezone)} · UTC ${esc(b.start_at)} — ${esc(b.end_at)}</span></dd>
            <dt>Точка</dt><dd>${esc(b.location.name)}</dd>
            <dt>Единицы</dt><dd>${b.units.length}</dd>
            <dt>Сумма</dt><dd>${money(b.total_cents)}</dd>
            <dt>Залог</dt><dd>${money(b.deposit_cents)}</dd>
            <dt>Комментарий</dt><dd>${esc(b.comment || '—')}</dd>
            ${b.actual_return_at ? `<dt>Фактический возврат</dt><dd>${esc(b.actual_return_at)}</dd>` : ''}
          </dl></div>
          <div class="section"><h2>Залог</h2>${depInfo}</div>
          <div class="section"><h2>Документы</h2><div class="doc-list">${docs}</div></div>
        </div>
        <div>
          <div class="section"><h2>Состав</h2><div class="table-wrap"><table class="data"><thead><tr><th>№</th><th>Модель</th><th>Дней</th><th>Сумма</th><th>Залог</th></tr></thead><tbody>${units}</tbody></table></div></div>
          <div class="section"><h2>История</h2><div class="table-wrap"><table class="data"><thead><tr><th>Когда</th><th>Переход</th></tr></thead><tbody>${b.inspections.map((i) => `<tr><td>${esc(i.at)}</td><td>${i.kind === 'issue' ? 'выдача' : 'возврат'}${i.signed_name ? ' · ' + esc(i.signed_name) : ''}</td></tr>`).join('') || '<tr><td colspan="2">Нет осмотров</td></tr>'}</tbody></table></div></div>
        </div>
      </div>`,
      foot: actions.join(''),
    });
    m.root.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      m.close();
      if (action === 'issue') openIssue(b);
      if (action === 'return') openReturn(b);
      if (action === 'cancel') openCancel(b);
      if (action === 'close') openClose(b);
      if (action === 'extend') openExtend(b);
      if (action === 'edit') openEditBooking(b);
    });
  }

  function unitChecklist(b, kind) {
    return b.units.map((u) => `<div class="booking-unit">
      <strong>${esc(u.inventory_no)} · ${esc(u.model)}</strong>
      <div class="sub">${(u.components || []).map((c) => esc(c.name) + ' × ' + c.qty).join(', ') || 'без комплекта'}</div>
      <div class="inline-fields">
        <label class="field">Состояние
          <select name="condition_${u.unit_id}">
            ${Object.entries(CONDITION_LABEL).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}
          </select>
        </label>
        ${kind === 'return' ? `<label class="field">Удержание, ₽
          <input type="number" min="0" step="0.01" name="damage_${u.unit_id}" placeholder="0">
        </label>
        <label class="field">Описание повреждения
          <input name="damage_desc_${u.unit_id}" placeholder="например, скол корпуса">
        </label>` : ''}
      </div>
    </div>`).join('');
  }

  async function openIssue(b) {
    const m = modal({
      title: `Выдача ${b.number}`,
      subtitle: 'Проверьте комплект и зафиксируйте состояние',
      wide: true,
      body: `<form id="issue-form" class="stack">
        <p class="hint">Акт выдачи сформируется с хешем. Ранняя выдача запрещена: начало брони ${esc(b.start_local_date)} ${esc(b.start_local_time)}.</p>
        ${unitChecklist(b, 'issue')}
        <div class="inline-fields">
          <label class="field">Способ залога
            <select name="deposit_method">
              <option value="cash">Наличные</option>
              <option value="card_offline">Карта (офлайн)</option>
              <option value="transfer">Перевод</option>
              <option value="none">Без залога</option>
            </select>
          </label>
          <label class="field">Подписант (ФИО) <input name="signed_name"></label>
        </div>
        <label class="field">Примечание <textarea name="note"></textarea></label>
        <button class="btn teal" type="submit">Выдать и сформировать акт</button>
      </form>`,
    });
    $('#issue-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const fd = new FormData(form);
      const checklist = b.units.map((u) => ({
        unit_id: u.unit_id,
        condition: fd.get(`condition_${u.unit_id}`),
      }));
      try {
        await api(`/api/v1/bookings/${b.id}/issue`, {
          method: 'POST',
          idempotencyKey: uuid(),
          body: {
            checklist,
            deposit_method: fd.get('deposit_method'),
            signed_name: fd.get('signed_name'),
            note: fd.get('note'),
          },
        });
        toast('Единицы выданы, акт сформирован');
        m.close();
        refreshCurrent();
      } catch (err) {
        formError(form, err.message);
      }
    });
  }

  async function openReturn(b) {
    const m = modal({
      title: `Возврат ${b.number}`,
      subtitle: 'Чек-лист, повреждения и расчёт залога',
      wide: true,
      body: `<form id="return-form" class="stack">
        ${unitChecklist(b, 'return')}
        <div class="inline-fields">
          <label class="field">Подписант (ФИО) <input name="signed_name"></label>
          <label class="field">Отправить единицы в ремонт <span class="check"><input type="checkbox" name="to_repair"> есть повреждения</span></label>
        </div>
        <label class="field">Примечание <textarea name="note"></textarea></label>
        <p class="hint">Если удержаний нет, залог вернётся полностью. Сумма удержаний не может превышать залог.</p>
        <button class="btn teal" type="submit">Принять возврат</button>
      </form>`,
    });
    $('#return-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const fd = new FormData(form);
      const checklist = [];
      const damages = [];
      for (const u of b.units) {
        const condition = fd.get(`condition_${u.unit_id}`);
        checklist.push({ unit_id: u.unit_id, condition });
        const rub = Number(fd.get(`damage_${u.unit_id}`) || 0);
        const desc = String(fd.get(`damage_desc_${u.unit_id}`) || '').trim();
        if (rub > 0) {
          damages.push({
            unit_id: u.unit_id,
            amount_cents: Math.round(rub * 100),
            description: desc || CONDITION_LABEL[condition] || 'Повреждение',
          });
        }
      }
      const repair = fd.get('to_repair')
        ? b.units.filter((u) => fd.get(`condition_${u.unit_id}`) !== 'ok').map((u) => u.unit_id)
        : [];
      try {
        await api(`/api/v1/bookings/${b.id}/return`, {
          method: 'POST',
          idempotencyKey: uuid(),
          body: {
            checklist,
            damages,
            signed_name: fd.get('signed_name'),
            note: fd.get('note'),
            units_to_repair: repair,
          },
        });
        toast('Возврат принят');
        m.close();
        refreshCurrent();
      } catch (err) {
        formError(form, err.message);
      }
    });
  }

  function openCancel(b) {
    const m = modal({
      title: `Отменить ${b.number}`,
      body: `<form id="cancel-form" class="stack">
        <p class="hint">Отмена возможна только до выдачи. Интервал освобождается.</p>
        <label class="field">Причина <input name="reason"></label>
        <button class="btn danger" type="submit">Отменить бронь</button>
      </form>`,
    });
    $('#cancel-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api(`/api/v1/bookings/${b.id}/cancel`, {
          method: 'POST',
          body: { reason: new FormData(e.target).get('reason') },
        });
        toast('Бронь отменена');
        m.close();
        refreshCurrent();
      } catch (err) {
        formError(e.target, err.message);
      }
    });
  }

  function openClose(b) {
    const m = modal({
      title: `Закрыть ${b.number}`,
      body: `<form id="close-form" class="stack">
        <p class="hint">Закрытие возможно, когда залог урегулирован. ${b.deposit ? `Залог: ${money(b.deposit.amount_cents)}, возвращено ${money(b.deposit.sums.release)}, удержано ${money(b.deposit.sums.withhold)}.` : ''}</p>
        <label class="field">Комментарий <input name="reason"></label>
        <button class="btn" type="submit">Закрыть</button>
      </form>`,
    });
    $('#close-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api(`/api/v1/bookings/${b.id}/close`, {
          method: 'POST',
          idempotencyKey: uuid(),
          body: { reason: new FormData(e.target).get('reason') },
        });
        toast('Бронь закрыта');
        m.close();
        refreshCurrent();
      } catch (err) {
        formError(e.target, err.message);
      }
    });
  }

  function openExtend(b) {
    const m = modal({
      title: `Продлить ${b.number}`,
      body: `<form id="extend-form" class="stack">
        <p class="hint">Текущее окончание: ${esc(b.end_local_date)} ${esc(b.end_local_time)}. Проверяется конфликт со следующей бронью.</p>
        <div class="inline-fields">
          <label class="field">Новая дата <input type="date" name="end_date" value="${esc(b.end_local_date)}"></label>
          <label class="field">Новое время <input type="time" name="end_time" value="${esc(b.end_local_time)}"></label>
        </div>
        <button class="btn" type="submit">Продлить</button>
      </form>`,
    });
    $('#extend-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api(`/api/v1/bookings/${b.id}/extend`, {
          method: 'POST',
          idempotencyKey: uuid(),
          body: { end_date: fd.get('end_date'), end_time: fd.get('end_time') },
        });
        toast('Бронь продлена');
        m.close();
        refreshCurrent();
      } catch (err) {
        formError(e.target, err.message);
      }
    });
  }

  async function openEditBooking(b) {
    const data = await api(`/api/v1/clients?limit=200`);
    const units = await api(`/api/v1/units?location_id=${S.locationId}&limit=200`);
    const m = modal({
      title: `Изменить ${b.number}`,
      wide: true,
      body: `<form id="booking-edit-form" class="stack">
        <div class="inline-fields">
          <label class="field">Начало <input type="date" name="start_date" value="${esc(b.start_local_date)}"></label>
          <label class="field">Время <input type="time" name="start_time" value="${esc(b.start_local_time)}"></label>
          <label class="field">Возврат <input type="date" name="end_date" value="${esc(b.end_local_date)}"></label>
          <label class="field">Время <input type="time" name="end_time" value="${esc(b.end_local_time)}"></label>
        </div>
        <label class="field">Клиент
          <select name="client_id">${data.items.map((c) => `<option value="${c.id}" ${c.id === b.client_id ? 'selected' : ''}>${esc(c.name)} ${esc(c.phone || '')}</option>`).join('')}</select>
        </label>
        <div class="unit-picker">${units.items.map((u) => {
          const checked = b.units.some((x) => x.unit_id === u.id);
          return `<label><input type="checkbox" name="unit_ids" value="${u.id}" ${checked ? 'checked' : ''}><span>${esc(u.inventory_no)} · ${esc(u.model)}<small>${money(u.price_per_day_cents)}/день</small></span></label>`;
        }).join('')}</div>
        <label class="field">Комментарий <textarea name="comment">${esc(b.comment || '')}</textarea></label>
        <button class="btn" type="submit">Сохранить</button>
      </form>`,
    });
    $('#booking-edit-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const unitIds = fd.getAll('unit_ids').map(Number);
      try {
        await api(`/api/v1/bookings/${b.id}`, {
          method: 'PATCH',
          body: {
            start_date: fd.get('start_date'),
            end_date: fd.get('end_date'),
            start_time: fd.get('start_time'),
            end_time: fd.get('end_time'),
            unit_ids: unitIds,
            comment: fd.get('comment'),
          },
        });
        toast('Бронь изменена');
        m.close();
        refreshCurrent();
      } catch (err) {
        formError(e.target, err.message);
      }
    });
  }

  async function openBookingCreate(prefill = {}) {
    let clients;
    let units;
    try {
      [clients, units] = await Promise.all([
        api('/api/v1/clients?limit=200'),
        api(`/api/v1/units?status=available&location_id=${S.locationId}&limit=200`),
      ]);
    } catch (err) {
      showError(err);
      return;
    }
    const today = prefill.date || localToday(S.settings.default_timezone);
    const selected = prefill.unitId ? [Number(prefill.unitId)] : [];
    const m = modal({
      title: 'Новая бронь',
      subtitle: 'Проверка пересечений выполняется в одной транзакции',
      wide: true,
      body: `<form id="booking-form" class="stack">
        <div class="inline-fields">
          <label class="field">Начало <input type="date" name="start_date" value="${esc(today)}" required></label>
          <label class="field">Время <input type="time" name="start_time" value="${esc(prefill.start_time || '10:00')}" required></label>
          <label class="field">Дата возврата <input type="date" name="end_date" value="${esc(today)}" required></label>
          <label class="field">Время возврата <input type="time" name="end_time" value="${esc(prefill.end_time || '18:00')}" required></label>
        </div>
        <label class="field">Клиент
          <span class="row"><select name="client_id" required>${clients.items.map((c) => `<option value="${c.id}">${esc(c.name)}${c.phone ? ' · ' + esc(c.phone) : ''}</option>`).join('')}</select>
          <button class="btn ghost" type="button" id="inline-client-new">Новый клиент</button></span>
        </label>
        <div>
          <div class="hint">Единицы (${units.items.length})</div>
          <div class="unit-picker">${units.items.map((u) => `<label><input type="checkbox" name="unit_ids" value="${u.id}" ${selected.includes(u.id) ? 'checked' : ''}><span>${esc(u.inventory_no)} · ${esc(u.model)}<small>${money(u.price_per_day_cents)}/день · залог ${money(u.deposit_cents)}</small></span></label>`).join('') || '<p class="hint">Нет доступных единиц</p>'}</div>
        </div>
        <div class="inline-fields">
          <label class="field">Способ залога
            <select name="deposit_method">
              <option value="cash">Наличные</option>
              <option value="card_offline">Карта (офлайн)</option>
              <option value="transfer">Перевод</option>
              <option value="none">Без залога</option>
            </select>
          </label>
          <label class="field">Комментарий <input name="comment"></label>
        </div>
        <button class="btn" type="submit">Создать бронь</button>
      </form>`,
    });
    $('#inline-client-new', m.root).addEventListener('click', async () => {
      m.close();
      await openClientCreate();
    });
    $('#booking-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const fd = new FormData(form);
      const unitIds = fd.getAll('unit_ids').map(Number);
      if (!unitIds.length) {
        formError(form, 'Выберите хотя бы одну единицу');
        return;
      }
      try {
        const result = await api('/api/v1/bookings', {
          method: 'POST',
          body: {
            location_id: S.locationId,
            client_id: Number(fd.get('client_id')),
            start_date: fd.get('start_date'),
            end_date: fd.get('end_date'),
            start_time: fd.get('start_time'),
            end_time: fd.get('end_time'),
            unit_ids: unitIds,
            deposit_method: fd.get('deposit_method'),
            comment: fd.get('comment'),
          },
        });
        toast(`Бронь ${result.booking.number} создана`);
        m.close();
        refreshCurrent();
      } catch (err) {
        if (err.payload && err.payload.conflicts) {
          const conflicts = err.payload.conflicts
            .map((c) => `№ ${c.number}: ${c.start_at} — ${c.end_at}`)
            .join('; ');
          const alts = (err.payload.alternatives && err.payload.alternatives.unit_ids) || [];
          formError(
            form,
            `${err.message}. Конфликты: ${conflicts}. Альтернативы: ${alts.map((a) => a.inventory_no).join(', ') || 'нет'}`,
          );
        } else {
          formError(form, err.message);
        }
      }
    });
  }

  /* ---------------- Clients ---------------- */
  async function renderClients() {
    const q = encodeURIComponent($('#client-search').value.trim());
    const data = await api(`/api/v1/clients?q=${q}&limit=200`);
    $('#client-new').hidden = S.me.role === 'viewer';
    $('#clients-table').innerHTML = `<thead><tr>
      <th>Имя</th><th>Тип</th><th>Телефон</th><th>Email</th><th>Заметка</th><th></th>
    </tr></thead><tbody>${data.items.map((c) => `<tr>
      <td><strong>${esc(c.name)}</strong>${c.archived_at ? ' <span class="tag cancelled">архив</span>' : ''}</td>
      <td>${c.kind === 'company' ? 'организация' : 'физлицо'}</td>
      <td>${esc(c.phone || '—')}</td>
      <td>${esc(c.email || '—')}</td>
      <td>${esc(c.note || '—')}</td>
      <td class="actions"><button class="btn ghost small" data-open-client="${c.id}">Карточка</button></td>
    </tr>`).join('') || '<tr><td colspan="6" class="empty-row">Клиентов нет</td></tr>'}</tbody>`;
  }

  async function openClient(id) {
    const data = await api(`/api/v1/clients/${id}`);
    const c = data.client;
    const bookings = data.bookings.map((b) => `<tr><td><a href="#" data-open-booking="${b.id}">${esc(b.number)}</a></td><td>${statusTag(b.status, b.flags)}</td><td>${esc(b.start_local_date)} — ${esc(b.end_local_date)}</td><td>${money(b.total_cents)}</td></tr>`).join('');
    const canWrite = S.me.role !== 'viewer';
    const m = modal({
      title: c.name,
      subtitle: c.kind === 'company' ? 'Организация' : 'Физическое лицо',
      wide: true,
      body: `<div class="grid2">
        <div class="section"><dl class="kv">
          <dt>Телефон</dt><dd>${esc(c.phone || '—')}</dd>
          <dt>Email</dt><dd>${esc(c.email || '—')}</dd>
          <dt>Адрес</dt><dd>${esc(c.address || '—')}</dd>
          <dt>Заметка</dt><dd>${esc(c.note || '—')}</dd>
          <dt>Согласие ПД</dt><dd>${c.consent_at ? esc(c.consent_at) : 'нет отметки'}</dd>
          <dt>Создан</dt><dd>${esc(c.created_at)}</dd>
        </dl>
        ${canWrite ? `<form id="client-edit" class="stack section">
          <label class="field">Имя <input name="name" value="${esc(c.name)}"></label>
          <label class="field">Телефон <input name="phone" value="${esc(c.phone || '')}"></label>
          <label class="field">Email <input name="email" value="${esc(c.email || '')}"></label>
          <label class="field">Адрес <input name="address" value="${esc(c.address || '')}"></label>
          <label class="field">Заметка <textarea name="note">${esc(c.note || '')}</textarea></label>
          <label class="check"><input type="checkbox" name="consent" ${c.consent_at ? 'checked' : ''}> Согласие на обработку персональных данных</label>
          <button class="btn" type="submit">Сохранить</button>
        </form>` : ''}
        </div>
        <div class="section"><h2>История броней</h2><div class="table-wrap"><table class="data"><thead><tr><th>Номер</th><th>Статус</th><th>Период</th><th>Сумма</th></tr></thead><tbody>${bookings || '<tr><td colspan="4">Броней нет</td></tr>'}</tbody></table></div></div>
      </div>`,
    });
    m.root.addEventListener('click', (e) => {
      const link = e.target.closest('[data-open-booking]');
      if (link) {
        e.preventDefault();
        m.close();
        openBooking(link.dataset.openBooking);
      }
    });
    const form = $('#client-edit', m.root);
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        try {
          await api(`/api/v1/clients/${id}`, {
            method: 'PATCH',
            body: {
              name: fd.get('name'),
              phone: fd.get('phone'),
              email: fd.get('email'),
              address: fd.get('address'),
              note: fd.get('note'),
              consent: fd.get('consent') === 'on',
            },
          });
          toast('Клиент сохранён');
          m.close();
          renderClients().catch(showError);
        } catch (err) {
          formError(form, err.message);
        }
      });
    }
  }

  function openClientCreate() {
    const m = modal({
      title: 'Новый клиент',
      body: `<form id="client-new-form" class="stack">
        <label class="field">Тип
          <select name="kind"><option value="person">Физическое лицо</option><option value="company">Организация</option></select>
        </label>
        <label class="field">Имя / название <input name="name" required></label>
        <label class="field">Телефон <input name="phone"></label>
        <label class="field">Email <input name="email" type="email"></label>
        <label class="field">Адрес <input name="address"></label>
        <label class="field">Заметка <textarea name="note"></textarea></label>
        <label class="check"><input type="checkbox" name="consent"> Согласие на обработку персональных данных</label>
        <button class="btn" type="submit">Создать</button>
      </form>`,
    });
    $('#client-new-form', m.root).addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/api/v1/clients', {
          method: 'POST',
          body: {
            kind: fd.get('kind'),
            name: fd.get('name'),
            phone: fd.get('phone'),
            email: fd.get('email'),
            address: fd.get('address'),
            note: fd.get('note'),
            consent: fd.get('consent') === 'on',
            location_id: S.locationId,
          },
        });
        toast('Клиент создан');
        m.close();
        renderClients().catch(showError);
      } catch (err) {
        formError(e.target, err.message);
      }
    });
  }

  /* ---------------- Reports ---------------- */
  async function renderReports() {
    const fromInput = $('#report-from');
    const toInput = $('#report-to');
    if (!fromInput.value) {
      const tz = S.settings.default_timezone || 'Europe/Moscow';
      fromInput.value = localMonthStart(tz);
      toInput.value = localToday(tz);
    }
    const from = fromInput.value;
    const to = toInput.value;
    try {
      const data = await api(`/api/v1/reports/summary?from=${from}&to=${to}&location_id=${S.locationId}`);
      const s = data.summary;
      $('#report-cards').innerHTML = `
        <div class="card"><div class="k">Броней</div><div class="v">${s.bookings.count}</div><div class="m">сумма ${money(s.bookings.total_cents)}</div></div>
        <div class="card"><div class="k">Загрузка</div><div class="v">${s.utilization.percent}%</div><div class="m">${s.utilization.booked_unit_days} из ${s.utilization.available_unit_days} ед.-дней</div></div>
        <div class="card"><div class="k">Простой</div><div class="v">${s.utilization.idle_unit_days}</div><div class="m">ед.-дней</div></div>
        <div class="card"><div class="k">Залоги</div><div class="v">${money(s.deposits_remaining_cents)}</div><div class="m">остаток</div></div>
        <div class="card"><div class="k">Просрочки</div><div class="v">${s.overdue_count}</div><div class="m">сейчас</div></div>
        <div class="card"><div class="k">Повреждения</div><div class="v">${money(s.damages.amount_cents)}</div><div class="m">${s.damages.count} записей</div></div>`;
      const work = s.period.working_days;
      $('#report-table').innerHTML = `<thead><tr><th>Метрика</th><th>Значение</th></tr></thead><tbody>
        <tr><td>Период</td><td>${esc(s.period.from)} — ${esc(s.period.to)} (${esc(s.period.timezone)}), ${work} раб. дней</td></tr>
        <tr><td>Единицы</td><td>всего ${s.units.total}, доступно ${s.units.available}, ремонт ${s.units.repair}, списано ${s.units.retired}</td></tr>
        <tr><td>Сумма броней</td><td>${money(s.bookings.total_cents)}</td></tr>
        <tr><td>Занятые единице-дни</td><td>${s.utilization.booked_unit_days}</td></tr>
        <tr><td>Доступные единице-дни</td><td>${s.utilization.available_unit_days}</td></tr>
        <tr><td>Поздние возвраты</td><td>${s.late_returns}</td></tr>
        <tr><td>Сформирован</td><td>${esc(s.generated_at)}</td></tr>
      </tbody>`;
      const base = `location_id=${S.locationId}&from=${from}&to=${to}`;
      $('#export-csv').href = `/api/v1/reports/export.csv?type=report&${base}`;
      $('#export-bookings').href = `/api/v1/reports/export.csv?type=bookings&location_id=${S.locationId}`;
      $('#export-json').href = `/api/v1/reports/export.json?type=report&${base}`;
    } catch (err) {
      $('#report-cards').innerHTML = '';
      $('#report-table').innerHTML = '';
      showError(err);
    }
  }

  /* ---------------- Settings ---------------- */
  async function renderSettings() {
    if (S.me.role !== 'owner') {
      $('#view-settings').innerHTML = '<p class="error">Настройки доступны только роли owner.</p>';
      return;
    }
    const data = await api('/api/v1/settings');
    const s = data.settings;
    const loc = (data.locations || [])[0] || {};
    const form = $('#settings-form');
    form.org_name.value = s.org_name || '';
    form.inn.value = s.inn || '';
    form.address.value = s.address || '';
    form.phone.value = s.phone || '';
    form.default_timezone.value = loc.timezone || s.default_timezone || 'Europe/Moscow';
    form.turnaround_minutes.value = s.turnaround_minutes ?? 0;
    form.work_start.value = (s.working_hours && s.working_hours.start) || '09:00';
    form.work_end.value = (s.working_hours && s.working_hours.end) || '18:00';
    form.confirm_timezone.checked = false;
    const users = await api('/api/v1/users');
    $('#users-list').innerHTML = users.items.map((u) => `<div class="user-row">
      <span><strong>${esc(u.username)}</strong><br><span class="hint">${esc(u.role)}${u.active ? '' : ' · отключён'}</span></span>
      <span class="hint">${esc(u.last_login_at || 'не входил')}</span>
    </div>`).join('');
    const audit = await api('/api/v1/audit?limit=100');
    $('#audit-table').innerHTML = `<thead><tr><th>Когда</th><th>Кто</th><th>Действие</th><th>Объект</th><th>IP</th></tr></thead><tbody>${audit.items.map((a) => `<tr><td>${esc(a.at)}</td><td>${esc(a.actor_username || '—')}</td><td>${esc(a.action)}</td><td>${esc(a.entity_type)} #${esc(a.entity_id)}</td><td>${esc(a.ip || '—')}</td></tr>`).join('') || '<tr><td colspan="5">Пусто</td></tr>'}</tbody>`;
  }

  function settingsListeners() {
    $('#settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const fd = new FormData(form);
      const payload = {
        org_name: fd.get('org_name'),
        inn: fd.get('inn'),
        address: fd.get('address'),
        phone: fd.get('phone'),
        default_timezone: fd.get('default_timezone'),
        turnaround_minutes: Number(fd.get('turnaround_minutes')),
        working_hours: {
          start: fd.get('work_start'),
          end: fd.get('work_end'),
          days: (S.settings.working_hours && S.settings.working_hours.days) || [1, 2, 3, 4, 5, 6],
        },
      };
      if (fd.get('confirm_timezone')) payload.confirm_timezone = true;
      try {
        await api('/api/v1/settings', { method: 'PATCH', body: payload });
        const loc = S.locations[0];
        if (loc) {
          await api(`/api/v1/locations/${loc.id}`, {
            method: 'PATCH',
            body: {
              timezone: fd.get('default_timezone'),
              confirm_timezone: fd.get('confirm_timezone') === 'on',
            },
          }).catch(() => {});
          loc.timezone = fd.get('default_timezone');
        }
        toast('Настройки сохранены');
        await loadMe();
        renderSettings().catch(showError);
      } catch (err) {
        formError(form, err.message);
      }
    });

    $('#user-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const fd = new FormData(form);
      try {
        await api('/api/v1/users', {
          method: 'POST',
          body: {
            username: fd.get('username'),
            password: fd.get('password'),
            role: fd.get('role'),
            location_ids: [S.locationId],
          },
        });
        toast('Пользователь создан');
        form.reset();
        renderSettings().catch(showError);
      } catch (err) {
        formError(form, err.message);
      }
    });

    $('#backup-btn').addEventListener('click', async () => {
      try {
        const data = await api('/api/v1/admin/backup', { method: 'POST', body: {} });
        toast(`Копия создана: ${data.file}`);
      } catch (err) {
        showError(err);
      }
    });
  }

  /* ---------------- Wiring ---------------- */
  function refreshCurrent() {
    setView(S.view);
  }

  function wire() {
    $$('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => setView(btn.dataset.view));
    });
    $('#location-select').addEventListener('change', (e) => {
      S.locationId = Number(e.target.value);
      refreshCurrent();
    });
    $('#logout-btn').addEventListener('click', async () => {
      try {
        await api('/api/v1/auth/logout', { method: 'POST', body: {} });
      } catch {
        /* ignore */
      }
      window.location.replace('/login');
    });
    $('#board-new').addEventListener('click', () => openBookingCreate({ date: $('#board-date').value }));
    $('#board-date').addEventListener('change', () => renderBoard().catch(showError));
    $('#board-days').addEventListener('change', () => renderBoard().catch(showError));
    $('#board-table').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-open-booking]');
      if (chip) {
        openBooking(chip.dataset.openBooking).catch(showError);
        return;
      }
      const cell = e.target.closest('[data-book-date]');
      if (cell) {
        openBookingCreate({ date: cell.dataset.bookDate, unitId: Number(cell.dataset.bookUnit) }).catch(showError);
      }
    });
    $('#unit-search').addEventListener('input', debounce(() => renderCatalog().catch(showError), 250));
    $('#unit-status-filter').addEventListener('change', () => renderCatalog().catch(showError));
    $('#unit-new').addEventListener('click', openUnitCreate);
    $('#units-table').addEventListener('click', async (e) => {
      const open = e.target.closest('[data-open-unit]');
      if (open) return openUnit(Number(open.dataset.openUnit)).catch(showError);
      const st = e.target.closest('[data-status-unit]');
      if (st) {
        const unitId = Number(st.dataset.statusUnit);
        const row = st.closest('tr');
        const label = row ? row.querySelector('.tag')?.textContent || '' : '';
        const map = { 'доступна': 'available', 'ремонт': 'repair', 'списана': 'retired' };
        return openUnitStatus(unitId, map[label] || 'available');
      }
    });
    $('#booking-status-filter').addEventListener('change', () => renderBookings().catch(showError));
    $('#booking-new').addEventListener('click', () => openBookingCreate());
    $('#bookings-table').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-open-booking]');
      if (btn) openBooking(Number(btn.dataset.openBooking)).catch(showError);
    });
    $('#client-search').addEventListener('input', debounce(() => renderClients().catch(showError), 250));
    $('#client-new').addEventListener('click', openClientCreate);
    $('#clients-table').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-open-client]');
      if (btn) openClient(Number(btn.dataset.openClient)).catch(showError);
    });
    $('#report-run').addEventListener('click', () => renderReports().catch(showError));
    $('#report-from').addEventListener('change', () => renderReports().catch(showError));
    $('#report-to').addEventListener('change', () => renderReports().catch(showError));
    settingsListeners();
  }

  function debounce(fn, ms) {
    let t;
    return function () {
      clearTimeout(t);
      t = setTimeout(fn, ms);
    };
  }

  async function boot() {
    try {
      await loadMe();
      wire();
      setView('board');
    } catch (err) {
      if (err.message !== 'Требуется вход') {
        $('#boot').textContent = 'Не удалось загрузить приложение: ' + err.message;
      }
    }
  }

  boot();
})();
