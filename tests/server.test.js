import assert from 'node:assert/strict';
import { createHash, scryptSync } from 'node:crypto';
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';
import { beforeEach, test } from 'node:test';
import { config } from '../config.js';

// Подмены действуют только при импорте сервера в этом тестовом процессе.
const dependencies = {
  'node:http': 'export const createServer = globalThis.serverTest.createServer',
  'node:child_process': 'export const execFile = globalThis.serverTest.execFile',
  pg: 'export default { Pool: globalThis.serverTest.Pool }',
};
let handler;
let processResult;
let queries;
let session;
let results;
globalThis.serverTest = {
  createServer(callback) {
    handler = callback;
    return { listen() {} };
  },
  execFile(command, args, options, done) {
    return { stdin: {
      on() {},
      end(file) {
        const { error, output, message } = processResult(command, args, file);
        done(error, Buffer.from(output ?? ''), Buffer.from(message ?? ''));
      },
    } };
  },
  Pool: class {
    on() {}
    async query(sql, params) {
      if (!handler) return {}; // Создание схемы при запуске.
      if (sql.includes('FROM sessions JOIN accounts')) {
        return { rows: session ? [session] : [] };
      }
      queries.push({ sql, params });
      assert.ok(results.length, 'Неожиданный запрос к базе');
      return results.shift();
    }
  },
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/server.js') && Object.hasOwn(dependencies, specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(dependencies[specifier]), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
await import('../server.js');
hooks.deregister();
delete globalThis.serverTest;

beforeEach(() => {
  session = { id: '7', username: 'anna' };
  queries = [];
  results = [];
  processResult = () => assert.fail('Неожиданный запуск процесса');
});

async function request(method, url, { json, chunks = [], headers = {} } = {}) {
  if (session) headers.cookie = 'contract_session=' + 'a'.repeat(config.auth.sessionTokenBytes * 2);
  if (json) {
    headers['content-type'] = 'application/json';
    chunks = [Buffer.from(JSON.stringify(json))];
  }
  const input = Object.assign(Readable.from(chunks), { method, url, headers });
  const result = { headers: {} };
  await handler(input, {
    setHeader(name, value) { result.headers[name] = value; },
    writeHead(status, extra) {
      result.status = status;
      Object.assign(result.headers, extra);
    },
    end(data) {
      result.body = result.headers['Content-Type']?.includes('json') ? JSON.parse(data) : data;
    },
  });
  return result;
}

test('Гостю доступна форма входа, реестр требует сессию', async () => {
  session = null;
  assert.equal((await request('GET', '/login')).status, 200);
  assert.equal((await request('GET', '/registry')).headers.Location, '/login?next=%2Fregistry');
  assert.equal((await request('GET', '/api/contracts')).status, 401);
  assert.equal((await request('DELETE', '/api/contracts/9')).status, 401);
  assert.equal(queries.length, 0);
});

test('Регистрация нормализует логин, сохраняет ключ scrypt и хеш токена', async () => {
  session = null;
  results.push({ rows: [{ id: '8' }] }, {}, {});
  const response = await request('POST', '/api/auth/register', { json: { username: ' Анна ', password: 'x' } });
  assert.equal(response.status, 201);
  const [username, salt, key] = queries[0].params;
  assert.equal(username, 'анна');
  assert.deepEqual(key, scryptSync('x', salt, config.auth.passwordKeyBytes));
  const cookie = response.headers['Set-Cookie'];
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const token = cookie.match(/contract_session=([a-f0-9]+)/)[1];
  assert.equal(queries[2].params[0], createHash('sha256').update(token).digest('hex'));
  assert.equal(queries[2].params[1], '8');
});

test('Вход отклоняет неправильный пароль', async () => {
  const salt = Buffer.alloc(16);
  results.push({ rows: [{ password_salt: salt, password_key: scryptSync('correct', salt, 64) }] });
  const response = await request('POST', '/api/auth/login', { json: { username: 'anna', password: 'wrong' } });
  assert.equal(response.status, 401);
  assert.equal(response.headers['Set-Cookie'], undefined);
});

test('Сброс пароля передаёт хеш кода и обрабатывает отказ базы', async () => {
  results.push({ rows: [{ id: '7' }] }, { rows: [] });
  const json = { username: 'anna', code: ' ABC ', password: 'new' };
  assert.equal((await request('POST', '/api/auth/reset', { json })).status, 200);
  assert.equal(queries[0].params[3], createHash('sha256').update('abc').digest('hex'));
  assert.match(queries[0].sql, /recovery_expires_at > now\(\)/);
  assert.match(queries[0].sql, /DELETE FROM sessions/);
  assert.equal((await request('POST', '/api/auth/reset', { json })).status, 400);
});

test('Выход отзывает сессию и удаляет cookie', async () => {
  results.push({});
  const response = await request('POST', '/api/auth/logout');
  assert.equal(response.status, 204);
  assert.match(response.headers['Set-Cookie'], /Max-Age=0/);
  assert.match(queries[0].sql, /DELETE FROM sessions WHERE token_hash/);
});

test('Невалидный формат, пустой файл и превышение лимита отклоняются до запуска Python', async () => {
  const url = '/api/contracts?format=pdf';
  assert.equal((await request('POST', '/api/contracts?format=txt')).status, 415);
  assert.equal((await request('POST', url)).status, 400);
  const headers = { 'content-length': String(config.documents.uploadLimitMiB * 1024 * 1024 + 1) };
  assert.equal((await request('POST', url, { headers })).status, 413);
  const chunks = [Buffer.alloc(config.auth.bodyLimitBytes), Buffer.from('x')];
  const response = await request('POST', '/api/auth/login', { headers: { 'content-type': 'application/json' }, chunks });
  assert.equal(response.status, 413);
  assert.equal(queries.length, 0);
});

test('Загрузка собирает части файла и сохраняет оригинал, поля и владельца', async () => {
  const preview = { pages: [{ text: 'Текст' }], anchors: {} };
  const doc = { number: 'А-1', date: '2026-01-01', amount: null, parties: null, preview };
  processResult = (command, args, file) => {
    assert.equal(command, 'python3');
    assert.deepEqual(args, [config.documents.extractorPath, 'pdf']);
    assert.equal(file.toString(), 'hello');
    return { output: JSON.stringify(doc) };
  };
  results.push({ rows: [{ id: '9' }] });
  const response = await request('POST', '/api/contracts?format=pdf&filename=file.pdf', {
    chunks: [Buffer.from('he'), Buffer.from('llo')],
  });
  assert.equal(response.status, 201);
  assert.deepEqual(response.body, { id: '9' });
  assert.deepEqual(queries[0].params, ['А-1', '2026-01-01', null, null, 'file.pdf', 'pdf', Buffer.from('hello'), preview, '7']);
});

test('Ошибка чтения документа возвращает 422 без записи в базу', async () => {
  processResult = () => ({ error: { code: 2 }, message: 'Отсутствует текстовый слой.' });
  const response = await request('POST', '/api/contracts?format=pdf', { chunks: [Buffer.from('pdf')] });
  assert.equal(response.status, 422);
  assert.equal(response.body.error, 'Отсутствует текстовый слой.');
  assert.equal(queries.length, 0);
});

test('Просмотр, скачивание, страницы PDF и удаление ограничены владельцем', async () => {
  for (const suffix of ['', '/file', '/pages/1']) {
    results.push({ rows: [] });
    assert.equal((await request('GET', '/api/contracts/9' + suffix)).status, 404);
  }
  results.push({ rowCount: 0 });
  assert.equal((await request('DELETE', '/api/contracts/9')).status, 204);
  for (const { sql, params } of queries) {
    assert.match(sql, /id = \$1 AND account_id = \$2/);
    assert.deepEqual(params.slice(0, 2), ['9', '7']);
  }
});

test('Передача отклоняет собственный аккаунт и неверные идентификаторы', async () => {
  for (const json of [{ username: 'Anna', ids: ['1'] }, { username: 'boris', ids: [] },
    { username: 'boris', ids: ['9999999999999999999'] }]) {
    assert.equal((await request('POST', '/api/contracts/transfer', { json })).status, 400);
  }
  assert.equal(queries.length, 0);
});

test('Передача запрашивает копии уникальных договоров и обрабатывает недоступную выборку', async () => {
  const json = { username: ' Boris ', ids: ['1', '2', '1'] };
  results.push({ rows: [{ recipient_exists: true, copied_count: 2 }] },
    { rows: [{ recipient_exists: true, copied_count: 0 }] });
  const response = await request('POST', '/api/contracts/transfer', { json });
  assert.equal(response.status, 201);
  assert.deepEqual(response.body, { username: 'boris', copiedCount: 2 });
  assert.deepEqual(queries[0].params, ['7', ['1', '2'], 'boris']);
  assert.match(queries[0].sql, /INSERT INTO contracts/);
  assert.equal((await request('POST', '/api/contracts/transfer', { json })).status, 404);
});
