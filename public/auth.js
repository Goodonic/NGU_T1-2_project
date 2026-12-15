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
  const forgot = document.querySelector('#forgot-password');
  const recoveryFields = document.querySelector('#recovery-fields');
  const code = form.elements.code;
  const passwordLabel = document.querySelector('#password-label');
  let mode = 'login';

  function setMode(nextMode) {
    mode = nextMode;
    const resetting = mode === 'reset';
    const login = mode === 'login';
    title.textContent = { login: 'Вход в аккаунт', register: 'Создание аккаунта', reset: 'Восстановление пароля' }[mode];
    submit.textContent = { login: 'Войти', register: 'Зарегистрироваться', reset: 'Сменить пароль' }[mode];
    toggle.textContent = login ? 'Создать аккаунт' : 'Вернуться ко входу';
    forgot.hidden = !login;
    recoveryFields.hidden = code.disabled = !resetting;
    code.value = '';
    passwordLabel.textContent = resetting ? 'Новый пароль' : 'Пароль';
    password.autocomplete = login ? 'current-password' : 'new-password';
    password.value = '';
    showAuthError('');
    form.elements.username.focus();
  }

  toggle.addEventListener('click', () => setMode(mode === 'login' ? 'register' : 'login'));
  forgot.addEventListener('click', () => setMode('reset'));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    toggle.disabled = true;
    forgot.disabled = true;
    showAuthError('');
    try {
      const response = await fetch('/api/auth/' + mode, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
      });
      const result = await response.json();
      if (!response.ok) {
        showAuthError(result.error);
        return;
      }
      if (mode === 'reset') {
        setMode('login');
        const status = document.querySelector('#auth-status');
        status.dataset.error = 'false';
        status.textContent = 'Пароль изменён. Войдите с новым паролем.';
        password.focus();
        return;
      }
      const next = new URLSearchParams(location.search).get('next') ?? '';
      location.replace(/^\/(?:registry)?(?:\?|$)/.test(next) ? next : '/');
    } catch {
      showAuthError('Не удалось подключиться к серверу. Попробуйте ещё раз.');
    } finally {
      submit.disabled = false;
      toggle.disabled = false;
      forgot.disabled = false;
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
