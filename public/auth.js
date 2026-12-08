const form = document.querySelector('#auth-form');

function loginUrl() {
  const next = location.pathname + location.search;
  return '/login?next=' + encodeURIComponent(next);
}

function showAuthError(message) {
  const status = document.querySelector('#auth-status');
  status.dataset.error = 'true';
  status.textContent = message;
}

if (form) {
  const title = document.querySelector('#auth-title');
  const submit = document.querySelector('#auth-submit');
  const toggle = document.querySelector('#auth-toggle');
  const password = form.elements.password;
  let registering = false;

  toggle.addEventListener('click', () => {
    registering = !registering;
    title.textContent = registering ? 'Создание аккаунта' : 'Вход в аккаунт';
    submit.textContent = registering ? 'Зарегистрироваться' : 'Войти';
    toggle.textContent = registering ? 'Уже есть аккаунт? Войти' : 'Создать аккаунт';
    password.autocomplete = registering ? 'new-password' : 'current-password';
    password.value = '';
    showAuthError('');
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    toggle.disabled = true;
    showAuthError('');
    try {
      const response = await fetch('/api/auth/' + (registering ? 'register' : 'login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: form.elements.username.value, password: password.value }),
      });
      const result = await response.json();
      if (!response.ok) {
        showAuthError(result.error);
        return;
      }
      const next = new URLSearchParams(location.search).get('next') ?? '';
      location.replace(/^\/(?:registry)?(?:\?|$)/.test(next) ? next : '/');
    } catch {
      showAuthError('Не удалось подключиться к серверу. Попробуйте ещё раз.');
    } finally {
      submit.disabled = false;
      toggle.disabled = false;
    }
  });
} else {
  const logout = document.querySelector('#logout');
  const account = document.querySelector('#account-name');

  fetch('/api/auth/me').then(async (response) => {
    if (response.status === 401) {
      location.replace(loginUrl());
    } else if (response.ok) {
      const { username } = await response.json();
      account.textContent = username;
    }
  }).catch(() => {});

  logout.addEventListener('click', async () => {
    logout.disabled = true;
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (!response.ok) throw new Error();
      location.replace('/login');
    } catch {
      logout.disabled = false;
      showAuthError('Не удалось выйти из аккаунта. Попробуйте ещё раз.');
    }
  });
}
