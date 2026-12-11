jest.mock('../src/models', () => ({
  sequelize: { transaction: jest.fn(), query: jest.fn() }, User: { findByPk: jest.fn() }
}));

const { ValidationError } = require('sequelize');
const { sequelize, User } = require('../src/models');
const { authorizationWrite } = require('../src/middleware/authorizationWrite');
const sanitize = require('../src/utils/validationMetadata');
const errorHandler = require('../src/middleware/errorHandler');

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  sequelize.query.mockReset().mockResolvedValue([]);
  sequelize.transaction.mockReset().mockImplementation(async (_options, work) => work({ synthetic: true }));
  User.findByPk.mockReset().mockResolvedValue({ id: 1, isActive: true, roleId: 1, role: { name: 'Admin', Permissions: [] } });
});
afterEach(() => jest.restoreAllMocks());

async function responseFor(error) {
  const req = { user: { id: 1 }, method: 'PATCH', path: '/synthetic' };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  let failure;
  await authorizationWrite('manage_users', async () => { throw error; })(req, res, error => { failure = error; });
  errorHandler(failure, req, res, () => {});
  expect(res.statusCode).toBe(400);
  return { body: res.body, logs: [...console.error.mock.calls, ...console.log.mock.calls] };
}

test('approved own primitive strings retain existing response and logging metadata', async () => {
  const metadata = { param: 'email', field: 'email', msg: 'Invalid email', message: 'Invalid email', value: 'REJECTED_VALUE_SENTINEL', sql: 'SQL_SENTINEL', instance: { password: 'CREDENTIAL_SENTINEL' } };
  const result = await responseFor(new ValidationError('Validation', [metadata]));
  expect(result.body).toEqual({ success: false, status: 400, message: 'Validation error', errors: [{ field: 'email', message: 'Invalid email' }] });
  const serialized = JSON.stringify(result);
  for (const marker of ['REJECTED_VALUE_SENTINEL', 'SQL_SENTINEL', 'CREDENTIAL_SENTINEL']) expect(serialized).not.toContain(marker);
  expect(serialized).toContain('Invalid email');
});

const rejectedValues = [
  ['object', () => ({ password: 'NESTED_SENTINEL' })],
  ['nested object', () => ({ diagnostic: { token: 'NESTED_SENTINEL' } })],
  ['array', () => ['NESTED_SENTINEL']],
  ['null', () => null], ['undefined', () => undefined],
  ['number', () => 42], ['boolean', () => true],
  ['Error instance', () => new Error('NESTED_SENTINEL')],
  ['ORM-like instance', () => ({ dataValues: { password: 'NESTED_SENTINEL' }, toJSON() { throw Error('must not serialize'); } })],
  ['circular object', () => { const value = { password: 'NESTED_SENTINEL' }; value.self = value; return value; }],
  ['function', () => () => 'NESTED_SENTINEL'],
  ['symbol', () => Symbol('NESTED_SENTINEL')],
  ['boxed String', () => new String('NESTED_SENTINEL')]
];
test.each(rejectedValues)('%s cannot enter response or log through any approved key', async (name, make) => {
  const value = make();
  const result = await responseFor(new ValidationError('Validation', [{ param: value, field: value, msg: value, message: value }]));
  expect(result.body.errors).toEqual([{ field: 'unknown', message: 'Unknown error' }]);
  // Serialize ONLY the sanitized output/logs, never the rejected source object.
  expect(JSON.stringify(result)).not.toContain('NESTED_SENTINEL');
});

test('custom conversion and serialization methods are never invoked', async () => {
  const fail = jest.fn(() => { throw Error('must not invoke'); });
  const value = { toString: fail, valueOf: fail, toJSON: fail, [Symbol.toPrimitive]: fail };
  const metadata = { field: value, message: value };
  Object.defineProperty(metadata, 'toJSON', { get: fail });
  const result = await responseFor(new ValidationError('Validation', [metadata]));
  expect(result.body.errors[0]).toEqual({ field: 'unknown', message: 'Unknown error' });
  expect(fail).not.toHaveBeenCalled();
});

test('getter-backed keys are skipped, without evaluating getters', async () => {
  const getter = jest.fn(() => { throw Error('getter must not run'); });
  const metadata = {};
  for (const key of ['param', 'field', 'msg', 'message']) Object.defineProperty(metadata, key, { enumerable: true, get: getter });
  const result = await responseFor(new ValidationError('Validation', [metadata]));
  expect(result.body.errors).toEqual([{ field: 'unknown', message: 'Unknown error' }]);
  expect(getter).not.toHaveBeenCalled();
});

test('inherited keys, inherited getters and inherited errors arrays are ignored', async () => {
  const getter = jest.fn(() => { throw Error('inherited getter must not run'); });
  const prototype = { field: 'INHERITED_SENTINEL' };
  Object.defineProperty(prototype, 'message', { get: getter });
  const result = await responseFor(new ValidationError('Validation', [Object.create(prototype)]));
  expect(result.body.errors).toEqual([{ field: 'unknown', message: 'Unknown error' }]);
  expect(JSON.stringify(result)).not.toContain('INHERITED_SENTINEL');
  expect(sanitize(Object.create({ errors: [{ message: 'Inherited' }] }))).toEqual([]);
  expect(getter).not.toHaveBeenCalled();
});

test('errors-array and array-entry getters are never invoked', async () => {
  const getter = jest.fn(() => { throw Error('getter must not run'); });
  const error = new ValidationError('Validation', []);
  Object.defineProperty(error, 'errors', { get: getter });
  expect((await responseFor(error)).body.errors).toEqual([{ field: 'unknown', message: 'Validation failed but no details available' }]);
  const items = [];
  Object.defineProperty(items, '0', { get: getter });
  expect(sanitize({ errors: items })).toEqual([]);
  expect(getter).not.toHaveBeenCalled();
});

test('proxies are rejected without executing descriptor/get/prototype traps', async () => {
  const trap = jest.fn(() => { throw Error('proxy trap must not run'); });
  const proxy = new Proxy({}, { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap });
  const result = await responseFor(new ValidationError('Validation', [proxy]));
  expect(result.body.errors).toEqual([{ field: 'unknown', message: 'Validation failed but no details available' }]);
  expect(sanitize(proxy)).toEqual([]);
  expect(sanitize({ errors: new Proxy([], { get: trap, getOwnPropertyDescriptor: trap }) })).toEqual([]);
  expect(trap).not.toHaveBeenCalled();
});

test('primitive and Error entries do not interrupt validation classification', async () => {
  const error = new ValidationError('Validation', [null, undefined, 1, true, Symbol('ignored'), () => {}, [], new Error('ENTRY_SENTINEL')]);
  const result = await responseFor(error);
  expect(result.body.errors).toEqual([{ field: 'unknown', message: 'Validation failed but no details available' }]);
  expect(JSON.stringify(result)).not.toContain('ENTRY_SENTINEL');
});

test('oversized strings are omitted; boundary-length strings remain unchanged', async () => {
  const result = await responseFor(new ValidationError('Validation', [{ param: 'p'.repeat(129), field: 'f'.repeat(128), msg: 'm'.repeat(513), message: 's'.repeat(512) }]));
  expect(result.body.errors).toEqual([{ field: 'f'.repeat(128), message: 's'.repeat(512) }]);
  expect(JSON.stringify(result.logs)).not.toContain('p'.repeat(129));
  expect(JSON.stringify(result.logs)).not.toContain('m'.repeat(513));
});

test('null-prototype metadata is supported; error-list work and output are bounded', async () => {
  const metadata = Object.assign(Object.create(null), { field: 'email', message: 'Invalid email' });
  const error = new ValidationError('Validation', Array.from({ length: 100 }, () => metadata));
  const result = await responseFor(error);
  expect(result.body.errors).toHaveLength(50);
  expect(result.body.errors[0]).toEqual({ field: 'email', message: 'Invalid email' });
});
