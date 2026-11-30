'use strict';

(function () {
  const form = document.getElementById('login-form');
  const errorBox = document.getElementById('login-error');
  const submit = form.querySelector('button[type="submit"]');
  let csrf = '';

  function showError(text) {
    errorBox.textContent = text;
    errorBox.hidden = false;
  }

  async function loadCsrf() {
    const res = await fetch('/api/v1/auth/csrf', { credentials: 'same-origin' });
    if (!res.ok) throw new Error('Не удалось подготовить сессию входа');
    const data = await res.json();
    csrf = data.csrf_token;
  }

  loadCsrf().catch((err) => showError(err.message));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    submit.disabled = true;
    const formData = new FormData(form);
    try {
      if (!csrf) await loadCsrf();
      const res = await fetch('/api/v1/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({
          username: formData.get('username'),
          password: formData.get('password'),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        showError((data && data.error && data.error.message) || 'Неверный логин или пароль');
        csrf = '';
        try {
          await loadCsrf();
        } catch {
          /* ignore */
        }
        return;
      }
      window.location.replace('/');
    } catch (err) {
      showError('Сеть недоступна. Проверьте, что сервер «Смены» запущен.');
    } finally {
      submit.disabled = false;
    }
  });
})();
