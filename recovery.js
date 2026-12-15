import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { config } from './config.js';

/** Выдаёт одноразовый код владельцу указанного аккаунта через консоль администратора. */
async function issueCode(username) {
  const db = new pg.Client(config.postgres);
  try {
    await db.connect();
    const code = randomBytes(16).toString('hex');
    const hash = createHash('sha256').update(code).digest('hex');
    const { rowCount } = await db.query(`
      UPDATE accounts SET recovery_hash = $1,
        recovery_expires_at = now() + $2::int * interval '1 minute'
      WHERE username = $3
    `, [hash, config.auth.recoveryMinutes, username]);
    if (!rowCount) throw new Error('Аккаунт не найден.');
    console.log('Код для ' + username + ' на ' + config.auth.recoveryMinutes + ' мин.\n' + code);
  } finally {
    await db.end();
  }
}

const username = process.argv[2]?.trim().toLowerCase();
if (!username) {
  console.error('Укажите логин после recovery.js');
  process.exitCode = 1;
} else {
  issueCode(username).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
