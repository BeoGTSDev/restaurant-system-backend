// Requires lockfile dependencies already installed OUTSIDE the checkout.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const net = require('node:net');

(async () => {
  const deps = process.argv[2];
  if (!deps || !fs.existsSync(path.join(deps, 'pg/package.json'))) throw Error('Provide isolated node_modules path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mls-qa-pg-'));
  const data = path.join(root, 'pgdata');
  const bin = 'C:/Program Files/PostgreSQL/17/bin';
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(DB_|DATABASE_|PG|POSTGRES|RAILWAY|REDIS)/i.test(key)) delete env[key];
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  Object.assign(env, { NODE_PATH: path.resolve(deps), NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: String(port),
    DB_NAME: 'mls_qa_001_' + crypto.randomBytes(8).toString('hex'), DB_USER: 'mls_qa', DB_PASSWORD: 'synthetic-test-only',
    JWT_SECRET: crypto.randomBytes(48).toString('hex'), API_PORT: '0', MLS_QA_DATA: data });
  function pg(command, args) {
    // Windows pg_ctl can leave inherited pipe handles open in the server.
    const log = fs.openSync(path.join(root, command + '.log'), 'a');
    let result;
    try { result = spawnSync(path.join(bin, command + '.exe'), args, { env, windowsHide: true, stdio: ['ignore', log, log], timeout: 60000 }); }
    finally { fs.closeSync(log); }
    if (result.status !== 0) throw Error(command + ' failed: ' + (result.error?.code || result.stderr || result.stdout));
  }
  let started = false;
  try {
    pg('initdb', ['-D', data, '-U', env.DB_USER, '--auth-local=trust', '--auth-host=trust', '--encoding=UTF8', '--locale=C']);
    pg('pg_ctl', ['-D', data, '-l', path.join(root, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start']);
    started = true;
    pg('createdb', ['-h', '127.0.0.1', '-p', String(port), '-U', env.DB_USER, env.DB_NAME]);
    console.log('ISOLATED CLUSTER:', root, 'port:', port, 'new database:', env.DB_NAME);
    for (const args of [[path.join(__dirname, 'rbac-postgres.cjs')], [path.join(__dirname, 'r03-concurrency.cjs')], [path.join(__dirname, 'concurrency-postgres.cjs')], [path.join(__dirname, 'error-classification-postgres.cjs')], [path.join(deps, 'jest/bin/jest.js'), '--runInBand', '--config', path.join(__dirname, 'jest.config.cjs')]]) {
      const result = spawnSync(process.execPath, args, { env, windowsHide: true, stdio: 'inherit', timeout: 180000 });
      console.log('RUN RESULT:', path.basename(args[0]), 'exit:', result.status, 'error:', result.error?.code || 'none');
      if (result.status !== 0) process.exitCode = 1;
    }
  } finally {
    if (started) { pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); console.log('Owned cluster stopped; synthetic artifacts retained:', root); }
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
