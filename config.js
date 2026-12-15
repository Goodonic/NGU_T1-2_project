import { fileURLToPath } from 'node:url';

export const config = {
  http: {
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || 3000),
  },
  postgres: {
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 5000,
  },
  auth: {
    sessionSeconds: 7 * 24 * 60 * 60,
    secureCookies: process.env.SECURE_COOKIES === '1',
    bodyLimitBytes: 4096,
    passwordSaltBytes: 16,
    passwordKeyBytes: 64,
    sessionTokenBytes: 32,
    recoveryMinutes: 15,
  },
  documents: {
    uploadLimitMiB: 10,
    transferBodyLimitBytes: 64 * 1024,
    filenameLimit: 255,
    extractorPath: fileURLToPath(new URL('./extract.py', import.meta.url)),
    processTimeoutMs: 20_000,
    extractorOutputLimitBytes: 512 * 1024 * 1024,
    pdfOutputLimitBytes: 512 * 1024 * 1024,
    pdfScalePixels: 1250,
  },
};

/** Публичные пути, файлы и типы содержимого для ответов сервера. */
export const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/registry', ['registry.html', 'text/html; charset=utf-8']],
  ['/login', ['login.html', 'text/html; charset=utf-8']],
  ['/auth.js', ['auth.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/registry.js', ['registry.js', 'text/javascript; charset=utf-8']],
]);

/** Поля договора, возвращаемые реестром и просмотрщиком. */
export const contractColumns = "id, number, to_char(contract_date, 'DD.MM.YYYY') AS date, amount, parties";
