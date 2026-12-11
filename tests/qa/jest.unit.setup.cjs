// Unit/HTTP-with-doubles only. Never read .env or open PostgreSQL connections.
for (const key of Object.keys(process.env)) {
  if (/^(DB_|DATABASE_|PG|POSTGRES|RAILWAY|REDIS)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  NODE_ENV: 'test', DB_USER: 'synthetic-unit', DB_PASSWORD: 'synthetic-unit',
  DB_NAME: 'mls_unit_no_database', DB_HOST: '127.0.0.1', DB_PORT: '1',
  JWT_SECRET: 'SEC003-SYNTHETIC-UNIT-SECRET-'.padEnd(64, 'x'), API_PORT: '0'
});
jest.mock('dotenv', () => ({ config: jest.fn(() => ({ parsed: {} })) }));
jest.mock('pg', () => {
  const pg = jest.requireActual('pg');
  pg.Client.prototype.connect = function databaseDisabled() {
    throw new Error('PostgreSQL connections are disabled in the unit-only test configuration');
  };
  return pg;
});
