jest.mock('../src/models', () => ({
  User: { findByPk: jest.fn() }, Role: { findByPk: jest.fn() }, Permission: {},
  PaymentTransaction: { findOne: jest.fn() },
  sequelize: { transaction: jest.fn(), query: jest.fn() }
}));
jest.mock('../src/controllers/systemController', () => ({
  getBusinessDay: jest.fn(), updateChargeSettings: jest.fn(), startNewBusinessDay: jest.fn(),
  createCashMovement: jest.fn(), closeBusinessDay: jest.fn(),
  resetTestEnvironment: jest.fn((req, res) => res.json({ success: true }))
}));

const fs = require('fs'), path = require('path'), crypto = require('crypto');
const express = require('express'), request = require('supertest'), jwt = require('jsonwebtoken');
const models = require('../src/models');
const spec = require('../src/config/openapi');
const safeLogUrl = require('../src/utils/safeLogUrl');
const { assignRoleToUser } = require('../src/controllers/roleController');
const { getSePayPaymentStatus } = require('../src/controllers/paymentController');
const reset = require('../src/controllers/systemController').resetTestEnvironment;
const originalEnvironment = { NODE_ENV: process.env.NODE_ENV, ENABLE_TEST_RESET: process.env.ENABLE_TEST_RESET };
const actor = { id: 1, fullName: 'Synthetic', roleId: 1, isActive: true, role: { name: 'Admin', Permissions: [] } };
const staffToken = () => jwt.sign({ id: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' });

beforeEach(() => {
  jest.clearAllMocks(); process.env.NODE_ENV = 'test'; delete process.env.ENABLE_TEST_RESET;
  models.User.findByPk.mockResolvedValue(actor);
  models.sequelize.query.mockResolvedValue([]);
  models.sequelize.transaction.mockImplementation(async (_options, work) => work({ synthetic: true }));
});
afterAll(() => { for (const [key, value] of Object.entries(originalEnvironment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

function appFor(handler) {
  const app = express(); app.use(express.json()); app.get('/status/:reference', handler);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message })); return app;
}

test('OpenAPI paths/methods exactly cover statically registered API routes, including aliases', () => {
  const root = path.resolve(__dirname, '..');
  const server = fs.readFileSync(path.join(root, 'src/routes/index.js'), 'utf8');
  const imports = Object.fromEntries([...server.matchAll(/const (\w+) = require\('\.\/([^']+)'\)/g)].map(m => [m[1], m[2]]));
  const actual = [];
  for (const [, prefix, variable] of server.matchAll(/app\.use\('(\/api\/[^']+)', (\w+)\)/g)) {
    const source = fs.readFileSync(path.join(root, 'src/routes', imports[variable] + '.js'), 'utf8');
    for (const [, method, route] of source.matchAll(/router\.(get|post|put|patch|delete)\('([^']+)'/g)) {
      const full = (prefix.slice(4) + (route === '/' ? '' : route)).replace(/:([A-Za-z0-9_]+)/g, '{$1}');
      actual.push(method + ' ' + full);
    }
  }
  const documented = Object.entries(spec.paths).flatMap(([route, item]) => Object.keys(item).map(method => method + ' ' + route));
  expect(documented.sort()).toEqual([...new Set(actual)].sort());
  expect(spec.paths['/auth/register']).toBeUndefined();
});

test('OpenAPI validates with installed parser; operation IDs are unique and URLs are same-origin', async () => {
  const parser = require('@apidevtools/swagger-parser');
  await parser.validate(JSON.parse(JSON.stringify(spec)), { resolve: { external: false } });
  const ids = Object.values(spec.paths).flatMap(p => Object.values(p).map(op => op.operationId));
  expect(new Set(ids).size).toBe(ids.length);
  expect(spec.servers).toEqual([{ url: '/api', description: expect.any(String) }]);
});

test('security contracts distinguish public login, QR session, payment credential and webhook HMAC', () => {
  expect(spec.paths['/auth/login'].post.security).toEqual([]);
  expect(spec.paths['/products/public'].get.security).toEqual([]);
  expect(spec.paths['/orders/customer'].post.security).toEqual([{ TableSession: [] }]);
  expect(spec.paths['/payments/sepay/{reference}/status'].get.security).toContainEqual({ PaymentSessionToken: [] });
  expect(spec.paths['/payments/sepay/webhook'].post.security).toEqual([{ SePaySignature: [], SePayTimestamp: [] }]);
  expect(spec.paths['/categories/bulk-create'].post.requestBody.content['application/json'].schema.properties.categories.type).toBe('array');
});

test('Swagger UI and machine-readable spec are served without a database', async () => {
  const app = express(); require('../src/config/swagger')(app);
  const response = await request(app).get('/api-docs.json');
  expect(response.status).toBe(200); expect(response.body.openapi).toBe('3.0.3');
  expect((await request(app).get('/api-docs/')).text).toContain('Swagger UI');
});

test.each([['test', undefined], ['development', undefined], ['production', 'true'], ['development', 'false']])('test reset disabled for env=%s flag=%s, never reaches destructive handler', async (environment, flag) => {
  process.env.NODE_ENV = environment;
  if (flag !== undefined) process.env.ENABLE_TEST_RESET = flag;
  const app = express(); app.use('/api/system', require('../src/routes/systemRoutes'));
  const response = await request(app).post('/api/system/test-reset').set('Authorization', 'Bearer ' + staffToken());
  expect(response.status).toBe(404); expect(reset).not.toHaveBeenCalled();
});

test('explicit development maintenance flag retains authentication and permission checks', async () => {
  process.env.NODE_ENV = 'development'; process.env.ENABLE_TEST_RESET = 'true';
  const app = express(); app.use('/api/system', require('../src/routes/systemRoutes'));
  expect((await request(app).post('/api/system/test-reset')).status).toBe(401);
  models.User.findByPk.mockResolvedValue({ ...actor, role: { name: 'Waiter', Permissions: [] } });
  expect((await request(app).post('/api/system/test-reset').set('Authorization', 'Bearer ' + staffToken())).status).toBe(403);
  models.User.findByPk.mockResolvedValue(actor);
  expect((await request(app).post('/api/system/test-reset').set('Authorization', 'Bearer ' + staffToken())).status).toBe(200);
  expect(reset).toHaveBeenCalledTimes(1); // Controller is a double; no reset is executed.
});

test('role assignment preserves transaction/response envelope but never serializes credential fields', async () => {
  const target = { id: 2, fullName: 'Target', email: 'synthetic@example.test', staffCode: '0002', roleId: 3, isActive: true,
    password: 'HASH_SENTINEL', totpSecret: 'TOTP_SENTINEL', refreshToken: 'REFRESH_SENTINEL', save: jest.fn() };
  models.User.findByPk.mockImplementation(async id => +id === 1 ? actor : target);
  models.Role.findByPk.mockResolvedValue({ id: 5 });
  const app = express(); app.use(express.json());
  app.post('/assign/:id', require('../src/middleware/authMiddleware').verifyToken, assignRoleToUser);
  const res = await request(app).post('/assign/5').set('Authorization', 'Bearer ' + staffToken()).send({ userId: 2 });
  expect(res.status).toBe(200); expect(res.body.success).toBe(true); expect(res.body.data.roleId).toBe(5);
  for (const key of ['password', 'totpSecret', 'refreshToken']) expect(res.body.data).not.toHaveProperty(key);
  expect(target.save).toHaveBeenCalledWith({ transaction: expect.any(Object) });
});

for (const [name, url] of [
  ['query', '/payments/status?token=LOG_SENTINEL&limit=10'],
  ['encoded key', '/payments/status?%74oken=LOG_SENTINEL&TOKEN=LOG_SENTINEL'],
  ['duplicate key', '/payments/status?token=LOG_SENTINEL&token=LOG_SENTINEL'],
  ['referrer/userinfo', 'https://user:LOG_SENTINEL@example.test/page?clientToken=LOG_SENTINEL#LOG_SENTINEL']
]) test(`${name} redaction does not alter benign query values or expose credentials`, () => {
  expect(safeLogUrl(url)).not.toContain('LOG_SENTINEL');
  if (url.includes('limit=10')) expect(safeLogUrl(url)).toContain('limit=10');
});

test('actual Morgan URL/referrer tokens redact credentials in emitted lines', async () => {
  require('../src/middleware/requestLogger'); const morgan = require('morgan'); const lines = [];
  const app = express(); app.use(morgan(':method :safe-url :status :safe-referrer', { stream: { write: line => lines.push(line) } }));
  app.get('/status', (req, res) => res.json({ ok: true }));
  await request(app).get('/status?token=LOG_SENTINEL').set('Referer', 'https://example.test/?token=REFERRER_SENTINEL');
  await new Promise(resolve => setImmediate(resolve));
  expect(lines).toHaveLength(1); expect(lines[0]).not.toMatch(/LOG_SENTINEL|REFERRER_SENTINEL/); expect(lines[0]).toContain('REDACTED');
});

test.each(['header', 'query'])('payment-status %s authentication retains successful response', async source => {
  const credential = 'SYNTHETIC_PAYMENT_CREDENTIAL';
  models.PaymentTransaction.findOne.mockResolvedValue({ reference: 'SYNTHETIC', clientTokenHash: crypto.createHash('sha256').update(credential).digest('hex'), status: 'Paid', amount: '10', receiptId: 3 });
  let req = request(appFor(getSePayPaymentStatus)).get('/status/SYNTHETIC');
  req = source === 'header' ? req.set('x-payment-token', credential) : req.query({ token: credential });
  const response = await req; expect(response.status).toBe(200); expect(response.body.data.status).toBe('Paid'); expect(response.body.data.amount).toBe(10);
  expect(response.headers['cache-control']).toBe('no-store');
});

test('wrong header never falls back to a valid query credential; array query is rejected', async () => {
  models.PaymentTransaction.findOne.mockResolvedValue({ clientTokenHash: crypto.createHash('sha256').update('SYNTHETIC').digest('hex') });
  const app = appFor(getSePayPaymentStatus);
  expect((await request(app).get('/status/X?token=SYNTHETIC').set('x-payment-token', 'WRONG')).status).toBe(404);
  expect((await request(app).get('/status/X?token=a&token=b')).status).toBe(404);
});
