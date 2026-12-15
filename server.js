import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { assets, config, contractColumns } from './config.js';

const deriveKey = promisify(scrypt);

/** Общий пул PostgreSQL. Метод db.query() автоматически освобождает соединение после запроса. */
const db = new pg.Pool(config.postgres);
db.on('error', (error) => console.error('PostgreSQL:', error.message));

/** Ошибка запроса с HTTP-статусом и сообщением для клиента. */
class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Отправляет данные в формате JSON с указанным HTTP-статусом. */
function sendJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

/**
 * Читает тело HTTP-запроса и проверяет размер по фактически полученным байтам.
 * @param {import('node:http').IncomingMessage} request Входящий HTTP-запрос.
 * @param {number} limit Максимальный размер тела в байтах.
 * @param {string} largeMessage Сообщение для HTTP 413.
 * @param {string} emptyMessage Сообщение для HTTP 400 при пустом теле.
 * @returns {Promise<Buffer>} Байты тела запроса.
 * @throws {RequestError} Если тело пустое или превышает лимит.
 */
async function readBody(request, limit, largeMessage, emptyMessage) {
  if (Number(request.headers['content-length']) > limit) {
    request.resume();
    throw new RequestError(413, largeMessage);
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      request.resume();
      throw new RequestError(413, largeMessage);
    }
    chunks.push(chunk);
  }
  if (!length) throw new RequestError(400, emptyMessage);
  return Buffer.concat(chunks, length);
}

/** Вычисляет SHA-256-хеш токена сессии для хранения и поиска в PostgreSQL. */
function sessionHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

/** Возвращает хеш токена из cookie запроса или null при отсутствии подходящего токена. */
function requestSession(request) {
  const token = /(?:^|;\s*)contract_session=([a-f0-9]+)(?=;|$)/.exec(request.headers.cookie ?? '');
  return token?.[1].length === config.auth.sessionTokenBytes * 2 ? sessionHash(token[1]) : null;
}

/** Возвращает аккаунт из действующей сессии или null, если сессия отсутствует или истекла. */
async function signedInAccount(request) {
  const hash = requestSession(request);
  if (!hash) return null;
  const { rows } = await db.query(
    'SELECT accounts.id, username FROM sessions JOIN accounts ON accounts.id = sessions.account_id ' +
      'WHERE token_hash = $1 AND expires_at > now()', [hash],
  );
  return rows[0] ?? null;
}

/**
 * Устанавливает cookie сессии. Значение maxAge равное 0 удаляет cookie.
 * Переменная SECURE_COOKIES=1 добавляет атрибут Secure.
 */
function setSessionCookie(response, token, maxAge) {
  const secure = config.auth.secureCookies ? '; Secure' : '';
  response.setHeader('Set-Cookie',
    'contract_session=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + secure);
}

/** Одновременно меняет пароль, погашает одноразовый код и завершает сессии аккаунта. */
async function resetPassword(response, username, password, code) {
  const normalized = typeof code === 'string' ? code.trim().toLowerCase() : '';
  if (!normalized) throw new RequestError(400, 'Введите код восстановления.');
  const salt = randomBytes(config.auth.passwordSaltBytes);
  const key = await deriveKey(password, salt, config.auth.passwordKeyBytes);
  const { rows } = await db.query(`
    WITH changed AS (
      UPDATE accounts SET password_salt = $1, password_key = $2,
        recovery_hash = NULL, recovery_expires_at = NULL
      WHERE username = $3 AND recovery_hash = $4 AND recovery_expires_at > now()
      RETURNING id
    ), revoked AS (
      DELETE FROM sessions WHERE account_id IN (SELECT id FROM changed)
    )
    SELECT id FROM changed
  `, [salt, key, username, sessionHash(normalized)]);
  if (!rows.length) throw new RequestError(400, 'Проверьте логин и код. Возможно, срок действия кода истёк.');
  return sendJson(response, 200, { username });
}

/** Обрабатывает регистрацию, вход, восстановление пароля, выход и запрос данных аккаунта. */
async function handleAuth(request, response, pathname) {
  if (request.method === 'GET' && pathname === '/api/auth/me') {
    const account = await signedInAccount(request);
    if (!account) throw new RequestError(401, 'Войдите в аккаунт.');
    return sendJson(response, 200, { username: account.username });
  }
  if (request.method === 'POST' && pathname === '/api/auth/logout') {
    const hash = requestSession(request);
    if (hash) await db.query('DELETE FROM sessions WHERE token_hash = $1', [hash]);
    setSessionCookie(response, '', 0);
    response.writeHead(204);
    return response.end();
  }
  const creating = pathname === '/api/auth/register';
  const resetting = pathname === '/api/auth/reset';
  if (request.method !== 'POST' || (!creating && !resetting && pathname !== '/api/auth/login')) {
    throw new RequestError(404, 'Страница не найдена.');
  }
  const credentials = await readJsonForm(request);
  const username = normalizeUsername(credentials?.username);
  const password = credentials?.password;
  if (typeof password !== 'string' || !password) {
    throw new RequestError(400, 'Введите пароль.');
  }
  if (resetting) return resetPassword(response, username, password, credentials.code);

  let account;
  if (creating) {
    const salt = randomBytes(config.auth.passwordSaltBytes);
    const key = await deriveKey(password, salt, config.auth.passwordKeyBytes);
    const { rows } = await db.query(
      'INSERT INTO accounts (username, password_salt, password_key) VALUES ($1, $2, $3) ' +
        'ON CONFLICT (username) DO NOTHING RETURNING id', [username, salt, key],
    );
    if (!rows.length) throw new RequestError(409, 'Такой логин уже занят.');
    account = rows[0];
  } else {
    const { rows } = await db.query('SELECT id, password_salt, password_key FROM accounts WHERE username = $1', [username]);
    account = rows[0];
    // Для неизвестного логина scrypt также применяется, чтобы сократить разницу во времени ответа.
    const salt = account?.password_salt ?? Buffer.alloc(config.auth.passwordSaltBytes);
    const keyLength = account?.password_key.length ?? config.auth.passwordKeyBytes;
    const key = await deriveKey(password, salt, keyLength);
    if (!account || !timingSafeEqual(key, account.password_key)) {
      throw new RequestError(401, 'Неверный логин или пароль.');
    }
  }

  // Новый вход отзывает предыдущую сессию этого браузера.
  const previous = requestSession(request);
  await db.query('DELETE FROM sessions WHERE expires_at <= now() OR token_hash = $1', [previous]);
  const token = randomBytes(config.auth.sessionTokenBytes).toString('hex');
  await db.query('INSERT INTO sessions (token_hash, account_id, expires_at) VALUES ($1, $2, $3)',
    [sessionHash(token), account.id, new Date(Date.now() + config.auth.sessionSeconds * 1000)]);
  setSessionCookie(response, token, config.auth.sessionSeconds);
  return sendJson(response, creating ? 201 : 200, { username });
}

/** Читает JSON из формы и ограничивает размер тела запроса. */
async function readJsonForm(request, limit = config.auth.bodyLimitBytes) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    request.resume();
    throw new RequestError(415, 'Ожидается JSON.');
  }
  const body = await readBody(request, limit, 'Слишком большой запрос.', 'Заполните форму.');
  try {
    return JSON.parse(body);
  } catch {
    throw new RequestError(400, 'Некорректные данные формы.');
  }
}

/** Нормализует логин по тем же правилам для регистрации, входа и передачи договора. */
function normalizeUsername(value) {
  const username = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[a-zа-яё0-9_-]{3,32}$/u.test(username)) {
    throw new RequestError(400, 'Логин должен содержать 3–32 буквы, цифры, дефисы или подчёркивания.');
  }
  return username;
}

/** Копирует все выбранные договоры в реестр получателя одним SQL-запросом. */
async function transferContracts(request, response, account) {
  const data = await readJsonForm(request, config.documents.transferBodyLimitBytes);
  const username = normalizeUsername(data?.username);
  if (username === account.username) throw new RequestError(400, 'Выберите другой аккаунт.');
  if (!Array.isArray(data.ids) || !data.ids.length) {
    throw new RequestError(400, 'Выберите хотя бы один договор.');
  }
  const ids = [...new Set(data.ids)];
  if (!ids.every((id) => typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id) &&
      BigInt(id) <= 9_223_372_036_854_775_807n)) {
    throw new RequestError(400, 'Некорректный список договоров.');
  }

  const { rows: [result] } = await db.query(`
    WITH selected AS (
      SELECT id FROM contracts WHERE account_id = $1 AND id = ANY($2::bigint[])
    ), recipient AS (
      SELECT id FROM accounts WHERE username = $3
    ), copies AS (
      INSERT INTO contracts (number, contract_date, amount, parties, filename, format, original, preview, account_id)
      SELECT source.number, source.contract_date, source.amount, source.parties,
             source.filename, source.format, source.original, source.preview, recipient.id
      FROM contracts AS source JOIN selected ON source.id = selected.id
      CROSS JOIN recipient
      WHERE (SELECT count(*) FROM selected) = cardinality($2::bigint[])
      RETURNING id
    )
    SELECT EXISTS (SELECT 1 FROM recipient) AS recipient_exists,
           (SELECT count(*)::int FROM copies) AS copied_count
  `, [account.id, ids, username]);
  if (!result.recipient_exists) throw new RequestError(404, 'Аккаунт получателя не найден.');
  if (!result.copied_count) throw new RequestError(404, 'Часть выбранных договоров отсутствует в вашем реестре.');
  return sendJson(response, 201, { username, copiedCount: result.copied_count });
}

/**
 * Запускает программу, передаёт файл через stdin и возвращает данные из stdout.
 * @param {string} command Имя программы, например python3 или pdftoppm.
 * @param {string[]} args Аргументы программы.
 * @param {Buffer} file Исходные байты файла.
 * @param {number} maxBuffer Лимит вывода процесса в байтах.
 * @returns {Promise<Buffer>} Результат процесса, например JSON или PNG.
 */
function runWithFile(command, args, file, maxBuffer) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      timeout: config.documents.processTimeoutMs,
      maxBuffer,
      encoding: 'buffer',
    }, (error, stdout, stderr) => {
      if (error) {
        if (command === 'python3' && error.code === 2) {
          return reject(new RequestError(422, stderr.toString().trim()));
        }
        if (error.killed) return reject(new RequestError(422, 'Обработка файла заняла слишком много времени.'));
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          return reject(new RequestError(422, 'Предпросмотр документа слишком большой.'));
        }
        return reject(new Error(stderr.toString().trim() || error.message));
      }
      resolve(stdout);
    });
    child.stdin.on('error', () => {
      // Ошибку записи при раннем завершении процесса обрабатывает callback execFile.
    });
    child.stdin.end(file);
  });
}

/**
 * Отправляет данные договора, исходный файл или PNG страницы PDF.
 * Доступ ограничен договорами аккаунта с указанным accountId.
 */
async function showContract(response, match, accountId) {
  const [, id, resource, page] = match;
  if (!resource) {
    const { rows } = await db.query(
      'SELECT ' + contractColumns + ', filename, format, preview FROM contracts WHERE id = $1 AND account_id = $2',
      [id, accountId],
    );
    if (!rows.length) throw new RequestError(404, 'Договор не найден.');
    return sendJson(response, 200, rows[0]);
  }

  if (resource === 'file') {
    const { rows } = await db.query(
      'SELECT filename, format, original FROM contracts WHERE id = $1 AND account_id = $2', [id, accountId],
    );
    const contract = rows[0];
    if (!contract?.original) throw new RequestError(404, 'Исходный файл не найден.');
    const filename = encodeURIComponent(contract.filename).replace(/['()*]/g, (char) =>
      '%' + char.charCodeAt(0).toString(16));
    response.writeHead(200, {
      'Content-Type': contract.format === 'pdf'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': "attachment; filename*=UTF-8''" + filename,
      'Content-Length': contract.original.length,
      'X-Content-Type-Options': 'nosniff',
    });
    return response.end(contract.original);
  }

  const { rows } = await db.query(
    "SELECT original FROM contracts WHERE id = $1 AND account_id = $2 AND format = 'pdf' " +
      "AND $3 <= jsonb_array_length(preview->'pages')",
    [id, accountId, Number(page)],
  );
  if (!rows[0]?.original) throw new RequestError(404, 'Страница документа не найдена.');
  const image = await runWithFile(
    'pdftoppm', ['-f', page, '-l', page, '-scale-to', String(config.documents.pdfScalePixels), '-png', '-singlefile', '-'],
    rows[0].original, config.documents.pdfOutputLimitBytes,
  );
  if (!image.length) throw new RequestError(422, 'Не удалось отобразить страницу PDF.');
  response.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': image.length,
  });
  return response.end(image);
}

/** Выбирает обработчик по HTTP-методу и пути запроса. Маршруты договоров требуют действующей сессии. */
async function handle(request, response) {
  const url = new URL(request.url, 'http://localhost');
  const { pathname } = url;

  if (pathname.startsWith('/api/auth/')) {
    response.setHeader('Cache-Control', 'no-store');
    return handleAuth(request, response, pathname);
  }

  if (request.method === 'GET' && assets.has(pathname)) {
    if (pathname === '/' || pathname === '/registry' || pathname === '/login') {
      response.setHeader('Cache-Control', 'no-store');
      if (pathname !== '/login' && !(await signedInAccount(request))) {
        response.writeHead(302, { Location: '/login?next=' + encodeURIComponent(pathname + url.search) });
        return response.end();
      }
    }
    const [name, type] = assets.get(pathname);
    const content = await readFile(new URL('./public/' + name, import.meta.url));
    response.writeHead(200, { 'Content-Type': type });
    return response.end(content);
  }

  if (pathname !== '/api/contracts' && !pathname.startsWith('/api/contracts/')) {
    throw new RequestError(404, 'Страница не найдена.');
  }
  response.setHeader('Cache-Control', 'no-store');
  const account = await signedInAccount(request);
  if (!account) {
    request.resume();
    throw new RequestError(401, 'Войдите в аккаунт.');
  }

  if (request.method === 'GET' && pathname === '/api/contracts') {
    const { rows } = await db.query(`
      SELECT ${contractColumns}
      FROM contracts WHERE account_id = $1 ORDER BY id DESC
    `, [account.id]);
    return sendJson(response, 200, rows);
  }

  if (request.method === 'POST' && pathname === '/api/contracts/transfer') {
    return transferContracts(request, response, account);
  }

  const contract = /^\/api\/contracts\/([1-9]\d{0,18})(?:\/(file|pages\/([1-9]\d{0,6})))?$/.exec(pathname);
  if (contract && BigInt(contract[1]) <= 9_223_372_036_854_775_807n) {
    if (request.method === 'GET') return showContract(response, contract, account.id);
    if (request.method === 'DELETE' && !contract[2]) {
      await db.query('DELETE FROM contracts WHERE id = $1 AND account_id = $2', [contract[1], account.id]);
      response.writeHead(204);
      return response.end();
    }
  }

  if (request.method === 'POST' && pathname === '/api/contracts') {
    const format = url.searchParams.get('format');
    if (format !== 'pdf' && format !== 'docx') {
      request.resume();
      throw new RequestError(415, 'Выберите файл PDF или DOCX.');
    }

    const { uploadLimitMiB, filenameLimit, extractorPath, extractorOutputLimitBytes } = config.documents;
    const file = await readBody(request, uploadLimitMiB * 1024 * 1024,
      'Размер файла превышает ' + uploadLimitMiB + ' МБ.', 'Файл пуст.');
    const filename = (url.searchParams.get('filename') || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    const safeName = filename && filename.length <= filenameLimit ? filename : 'Договор.' + format;
    // Этот буфер ограничивает вывод Python. Размер входящего файла проверяется в readBody().
    const output = await runWithFile('python3', [extractorPath, format], file, extractorOutputLimitBytes);
    const { number, date, amount, parties, preview } = JSON.parse(output.toString());
    const { rows } = await db.query(`
      INSERT INTO contracts (number, contract_date, amount, parties, filename, format, original, preview, account_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING id
    `, [number, date, amount, parties, safeName, format, file, preview, account.id]);
    return sendJson(response, 201, rows[0]);
  }

  sendJson(response, 404, { error: 'Страница не найдена.' });
}

// HTTP-сервер запускается после подготовки схемы PostgreSQL.
try {
  await db.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      username text NOT NULL UNIQUE,
      password_salt bytea NOT NULL,
      password_key bytea NOT NULL
    )
  `);
  await db.query(`
    ALTER TABLE accounts
      ADD COLUMN IF NOT EXISTS recovery_hash text,
      ADD COLUMN IF NOT EXISTS recovery_expires_at timestamptz
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash text PRIMARY KEY,
      account_id bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS contracts (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      number text,
      contract_date date,
      amount text,
      parties text
    )
  `);
  await db.query(`
    ALTER TABLE contracts
      ADD COLUMN IF NOT EXISTS filename text,
      ADD COLUMN IF NOT EXISTS format text,
      ADD COLUMN IF NOT EXISTS original bytea,
      ADD COLUMN IF NOT EXISTS preview jsonb,
      ADD COLUMN IF NOT EXISTS account_id bigint REFERENCES accounts(id)
  `);
  await db.query('CREATE INDEX IF NOT EXISTS contracts_account_id_idx ON contracts (account_id, id DESC)');
  // HOST и PORT задают адрес внутри контейнера. Порт на компьютере задаётся в compose.yaml.
  const { host, port } = config.http;
  createServer(async (request, response) => {
    try {
      await handle(request, response);
    } catch (error) {
      if (error instanceof RequestError) {
        sendJson(response, error.status, { error: error.message });
      } else {
        console.error(error);
        sendJson(response, 500, { error: 'Не удалось выполнить запрос. Проверьте журнал сервера.' });
      }
    }
  }).listen(port, host, () => console.log(`http://${host}:${port}`));
} catch (error) {
  console.error('Не удалось открыть PostgreSQL:', error.message);
  await db.end();
  process.exitCode = 1;
}
