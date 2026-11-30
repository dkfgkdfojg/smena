'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  startServer,
  http,
  login,
  getCsrf,
  createClient,
  createUnit,
  createBooking,
} = require('./helpers');

test('health без авторизации не раскрывает секретов', async () => {
  const s = await startServer();
  try {
    const res = await http(s.base, '/health');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.service, 'smena');
    assert.equal(res.json.db, 'ok');
    assert.ok(res.json.server_time);
    assert.equal(res.json.users, undefined);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  } finally {
    await s.close();
  }
});

test('login требует CSRF и корректный Origin', async () => {
  const s = await startServer();
  try {
    const pre = await getCsrf(s.base);
    const noCsrf = await http(s.base, '/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'owner', password: 'owner-password-123' },
      cookie: pre.cookie,
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.error.code, 'csrf_invalid');

    const badOrigin = await http(s.base, '/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'owner', password: 'owner-password-123' },
      cookie: pre.cookie,
      csrf: pre.csrf,
      origin: 'http://evil.example',
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.error.code, 'origin_invalid');
  } finally {
    await s.close();
  }
});

test('неверный пароль даёт одинаковый 401, cookie после входа HttpOnly/SameSite=Strict', async () => {
  const s = await startServer();
  try {
    const wrong = await login(s.base, 'owner', 'totally-wrong-password');
    assert.equal(wrong.res.status, 401);
    assert.equal(wrong.res.json.error.code, 'invalid_credentials');
    assert.equal(wrong.res.json.error.message, 'Неверный логин или пароль');

    const ghost = await login(s.base, 'no-such-user', 'whatever-password-1');
    assert.equal(ghost.res.status, 401);
    assert.equal(ghost.res.json.error.code, 'invalid_credentials');
    assert.equal(ghost.res.json.error.message, wrong.res.json.error.message);

    const ok = await login(s.base, 'owner', 'owner-password-123');
    assert.equal(ok.res.status, 200);
    assert.match(ok.res.setCookie, /HttpOnly/);
    assert.match(ok.res.setCookie, /SameSite=Strict/);
    assert.match(ok.res.setCookie, /Path=\//);
    assert.doesNotMatch(ok.res.setCookie, /Domain=/);
    const me = await http(s.base, '/api/v1/auth/me', { cookie: ok.cookie });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.username, 'owner');
    assert.equal(me.json.user.role, 'owner');
    assert.ok(me.json.csrf_token);
    assert.ok(me.json.settings.org_name);
  } finally {
    await s.close();
  }
});

test('10 неудач за 15 минут дают 429', async () => {
  const s = await startServer();
  try {
    const pre = await getCsrf(s.base);
    for (let i = 0; i < 10; i += 1) {
      const r = await http(s.base, '/api/v1/auth/login', {
        method: 'POST',
        body: { username: 'owner', password: `wrong-password-${i}` },
        cookie: pre.cookie,
        csrf: pre.csrf,
      });
      assert.equal(r.status, 401);
    }
    const blocked = await http(s.base, '/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'owner', password: 'owner-password-123' },
      cookie: pre.cookie,
      csrf: pre.csrf,
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error.code, 'too_many_attempts');
  } finally {
    await s.close();
  }
});

test('после нового входа старые сессии отозваны, logout закрывает доступ', async () => {
  const s = await startServer();
  try {
    const first = await login(s.base, 'owner', 'owner-password-123');
    const second = await login(s.base, 'owner', 'owner-password-123');
    const stale = await http(s.base, '/api/v1/auth/me', { cookie: first.cookie });
    assert.equal(stale.status, 401);
    const live = await http(s.base, '/api/v1/auth/me', { cookie: second.cookie });
    assert.equal(live.status, 200);
    const out = await http(s.base, '/api/v1/auth/logout', {
      method: 'POST',
      body: {},
      cookie: second.cookie,
      csrf: second.csrf,
    });
    assert.equal(out.status, 200);
    const after = await http(s.base, '/api/v1/auth/me', { cookie: second.cookie });
    assert.equal(after.status, 401);
  } finally {
    await s.close();
  }
});

test('CSRF-токен обязателен и привязан к сессии', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const anonymous = await getCsrf(s.base);
    const noToken = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: 'Без CSRF' },
      cookie: owner.cookie,
    });
    assert.equal(noToken.status, 403);
    assert.equal(noToken.json.error.code, 'csrf_invalid');

    const foreign = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: 'Чужой CSRF' },
      cookie: owner.cookie,
      csrf: anonymous.csrf,
    });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.error.code, 'csrf_invalid');

    const badOrigin = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: 'Чужой Origin' },
      cookie: owner.cookie,
      csrf: owner.csrf,
      origin: 'https://evil.example',
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.error.code, 'origin_invalid');
  } finally {
    await s.close();
  }
});

test('роли: viewer не мутирует, operator не меняет настройки и цены', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    const unit = await createUnit(s.base, owner, { inventory_no: 'ROLE-1' });

    for (const [username, role] of [
      ['operator1', 'operator'],
      ['viewer1', 'viewer'],
    ]) {
      const res = await http(s.base, '/api/v1/users', {
        method: 'POST',
        body: { username, password: `${username}-password-123`, role, location_ids: [1] },
        cookie: owner.cookie,
        csrf: owner.csrf,
      });
      assert.equal(res.status, 201, res.text);
    }

    const viewer = await login(s.base, 'viewer1', 'viewer1-password-123');
    const viewerWrite = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: 'Viewer client' },
      cookie: viewer.cookie,
      csrf: viewer.csrf,
    });
    assert.equal(viewerWrite.status, 403);
    const viewerBooking = await http(s.base, '/api/v1/bookings', {
      method: 'POST',
      body: {
        location_id: 1,
        client_id: 1,
        start_date: '2026-06-02',
        end_date: '2026-06-02',
        start_time: '10:00',
        end_time: '18:00',
        unit_ids: [unit.id],
      },
      cookie: viewer.cookie,
      csrf: viewer.csrf,
    });
    assert.equal(viewerBooking.status, 403);

    const operator = await login(s.base, 'operator1', 'operator1-password-123');
    const settings = await http(s.base, '/api/v1/settings', { cookie: operator.cookie });
    assert.equal(settings.status, 403);

    const pricePatch = await http(s.base, `/api/v1/units/${unit.id}`, {
      method: 'PATCH',
      body: { price_per_day_cents: 1 },
      cookie: operator.cookie,
      csrf: operator.csrf,
    });
    assert.equal(pricePatch.status, 403);
    const retire = await http(s.base, `/api/v1/units/${unit.id}/status`, {
      method: 'POST',
      body: { status: 'retired' },
      cookie: operator.cookie,
      csrf: operator.csrf,
    });
    assert.equal(retire.status, 403);

    const clientOk = await http(s.base, '/api/v1/clients', {
      method: 'POST',
      body: { name: 'Operator client' },
      cookie: operator.cookie,
      csrf: operator.csrf,
    });
    assert.equal(clientOk.status, 201);
  } finally {
    await s.close();
  }
});

test('operator без доступа к точке получает 404', async () => {
  const s = await startServer();
  try {
    const owner = await login(s.base, 'owner', 'owner-password-123');
    s.db
      .prepare("INSERT INTO locations(name, timezone, created_at) VALUES ('Вторая точка', 'Europe/Moscow', ?)")
      .run('2026-06-01T00:00:00Z');
    const res = await http(s.base, '/api/v1/users', {
      method: 'POST',
      body: {
        username: 'limited1',
        password: 'limited1-password-123',
        role: 'operator',
        location_ids: [1],
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(res.status, 201);
    const limited = await login(s.base, 'limited1', 'limited1-password-123');
    const secondUnit = await http(s.base, '/api/v1/units', {
      method: 'POST',
      body: {
        location_id: 2,
        inventory_no: 'SECOND-1',
        model: 'Чужая единица',
        price_per_day_cents: 100,
        deposit_cents: 100,
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(secondUnit.status, 201);
    const foreign = await http(s.base, `/api/v1/units/${secondUnit.json.unit.id}`, {
      cookie: limited.cookie,
    });
    assert.equal(foreign.status, 404);
    const foreignClient = await createClient(s.base, owner, 'Клиент второй точки', { location_id: 2 });
    const foreignBooking = await createBooking(s.base, owner, {
      location_id: 2,
      client_id: foreignClient.id,
      start_date: '2026-06-02',
      end_date: '2026-06-02',
      start_time: '10:00',
      end_time: '18:00',
      unit_ids: [secondUnit.json.unit.id],
    });
    assert.equal(foreignBooking.status, 201, foreignBooking.text);
    const foreignBookingGet = await http(
      s.base,
      `/api/v1/bookings/${foreignBooking.json.booking.id}`,
      { cookie: limited.cookie },
    );
    assert.equal(foreignBookingGet.status, 404);
  } finally {
    await s.close();
  }
});

test('ответы не содержат CORS и утечек стека', async () => {
  const s = await startServer();
  try {
    const c = await createClient(s.base, await login(s.base, 'owner', 'owner-password-123'));
    assert.ok(c.id);
    const missing = await http(s.base, '/api/v1/bookings/999999', {
      cookie: (await login(s.base, 'owner', 'owner-password-123')).cookie,
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('access-control-allow-origin'), null);
    assert.doesNotMatch(missing.text, /SQLITE|stack|at .*\.js:/);
  } finally {
    await s.close();
  }
});
