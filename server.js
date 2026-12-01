import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const uploadLimit = 10 * 1024 * 1024;
const extractor = fileURLToPath(new URL('./extract.py', import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/registry', ['registry.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/registry.js', ['registry.js', 'text/javascript; charset=utf-8']],
]);
const contractColumns = "id, number, to_char(contract_date, 'DD.MM.YYYY') AS date, amount, parties";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5000,
});
db.on('error', (error) => console.error('PostgreSQL:', error.message));

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function readUpload(request) {
  if (Number(request.headers['content-length']) > uploadLimit) {
    request.resume();
    throw new RequestError(413, 'Размер файла превышает 10 МБ.');
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > uploadLimit) {
      request.resume();
      throw new RequestError(413, 'Размер файла превышает 10 МБ.');
    }
    chunks.push(chunk);
  }
  if (!length) throw new RequestError(400, 'Файл пуст.');
  return Buffer.concat(chunks, length);
}

function runWithFile(command, args, file, maxBuffer) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      timeout: 20_000,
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
      // The process exit callback reports failures, including an early exit.
    });
    child.stdin.end(file);
  });
}

async function showContract(response, match) {
  const [, id, resource, page] = match;
  if (!resource) {
    const { rows } = await db.query(
      'SELECT ' + contractColumns + ', filename, format, preview FROM contracts WHERE id = $1', [id],
    );
    if (!rows.length) throw new RequestError(404, 'Договор не найден.');
    return sendJson(response, 200, rows[0]);
  }

  if (resource === 'file') {
    const { rows } = await db.query('SELECT filename, format, original FROM contracts WHERE id = $1', [id]);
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
    "SELECT original FROM contracts WHERE id = $1 AND format = 'pdf' AND $2 <= jsonb_array_length(preview->'pages')",
    [id, Number(page)],
  );
  if (!rows[0]?.original) throw new RequestError(404, 'Страница документа не найдена.');
  const image = await runWithFile(
    'pdftoppm', ['-f', page, '-l', page, '-scale-to', '1250', '-png', '-singlefile', '-'],
    rows[0].original, 512 * 1024 * 1024,
  );
  if (!image.length) throw new RequestError(422, 'Не удалось отобразить страницу PDF.');
  response.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': image.length,
    'Cache-Control': 'private, no-cache',
  });
  return response.end(image);
}

async function handle(request, response) {
  const url = new URL(request.url, 'http://localhost');
  const { pathname } = url;

  if (request.method === 'GET' && assets.has(pathname)) {
    const [name, type] = assets.get(pathname);
    const content = await readFile(new URL('./public/' + name, import.meta.url));
    response.writeHead(200, { 'Content-Type': type });
    return response.end(content);
  }

  if (request.method === 'GET' && pathname === '/api/contracts') {
    const { rows } = await db.query(`
      SELECT ${contractColumns}
      FROM contracts ORDER BY id DESC
    `);
    return sendJson(response, 200, rows);
  }

  const contract = /^\/api\/contracts\/([1-9]\d{0,18})(?:\/(file|pages\/([1-9]\d{0,6})))?$/.exec(pathname);
  if (contract && BigInt(contract[1]) <= 9_223_372_036_854_775_807n) {
    if (request.method === 'GET') return showContract(response, contract);
    if (request.method === 'DELETE' && !contract[2]) {
      await db.query('DELETE FROM contracts WHERE id = $1', [contract[1]]);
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

    const file = await readUpload(request);
    const filename = (url.searchParams.get('filename') || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    const safeName = filename && filename.length <= 255 ? filename : 'Договор.' + format;
    const output = await runWithFile('python3', [extractor, format], file, 512 * 1024 * 1024);
    const { number, date, amount, parties, preview } = JSON.parse(output.toString());
    const { rows } = await db.query(`
      INSERT INTO contracts (number, contract_date, amount, parties, filename, format, original, preview)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id
    `, [number, date, amount, parties, safeName, format, file, preview]);
    return sendJson(response, 201, rows[0]);
  }

  sendJson(response, 404, { error: 'Страница не найдена.' });
}

try {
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
      ADD COLUMN IF NOT EXISTS preview jsonb
  `);
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3000);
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
