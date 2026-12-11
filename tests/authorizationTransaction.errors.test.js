jest.mock('../src/models', () => ({
  sequelize: { transaction: jest.fn(), query: jest.fn() },
  User: { findByPk: jest.fn() }
}));

const { ValidationError, ValidationErrorItem, UniqueConstraintError, ForeignKeyConstraintError, DatabaseError, ConnectionError } = require('sequelize');
const { sequelize, User } = require('../src/models');
const { authorizationWrite } = require('../src/middleware/authorizationWrite');
const errorHandler = require('../src/middleware/errorHandler');

const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});
function centralized(error) {
  const res = response();
  errorHandler(error, { method: 'PATCH', path: '/synthetic' }, res, () => {});
  return res;
}
async function invoke(handler) {
  const res = response();
  let failure;
  await authorizationWrite('manage_users', handler)({ user: { id: 1 } }, res, error => { failure = error; });
  return failure ? centralized(failure) : res;
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  sequelize.query.mockReset().mockResolvedValue([]);
  sequelize.transaction.mockReset().mockImplementation(async (_options, work) => work({ synthetic: true }));
  User.findByPk.mockReset().mockResolvedValue({ id: 1, roleId: 1, isActive: true, role: { name: 'Admin', Permissions: [] } });
});
afterEach(() => jest.restoreAllMocks());

for (const [name, make] of [
  ['validation', () => new ValidationError('Unsafe top-level detail', [new ValidationErrorItem('Validation isEmail on email failed', 'Validation error', 'email', 'rejected-value')])],
  ['unique constraint', () => new UniqueConstraintError({ message: 'Unsafe constraint detail', errors: [new ValidationErrorItem('name must be unique', 'unique violation', 'name', 'rejected-value')], parent: { sql: 'unsafe-query', detail: 'unsafe-driver-detail' } })]
]) {
  test(`${name} retains centralized 400 contract without ORM/driver metadata`, async () => {
    const error = make();
    const expected = centralized(error);
    console.error.mockClear(); console.log.mockClear();
    const actual = await invoke(async () => { throw error; });
    expect(actual.body).toEqual(expected.body);
    expect(actual.statusCode).toBe(expected.statusCode);
    expect(actual.statusCode).toBe(400);
    const observed = JSON.stringify({ actual, logs: [...console.error.mock.calls, ...console.log.mock.calls] });
    for (const secret of ['Unsafe top-level detail', 'Unsafe constraint detail', 'rejected-value', 'unsafe-query', 'unsafe-driver-detail']) expect(observed).not.toContain(secret);
  });
}

test('next(validationError) follows the same classification as a thrown error', async () => {
  const result = await invoke(async (req, res, next) => next(new ValidationError('Invalid input', [new ValidationErrorItem('Invalid email')])));
  expect(result.statusCode).toBe(400);
});

test.each([400, 403, 404, 409])('explicit domain status %s is preserved', async status => {
  const result = await invoke(async () => { throw Object.assign(new Error('Domain error'), { status }); });
  expect(result.statusCode).toBe(status);
  expect(result.body.message).toBe('Domain error');
});

test('explicit statusCode conflict remains 409', async () => {
  const result = await invoke(async () => { throw Object.assign(new Error('Domain conflict'), { statusCode: 409 }); });
  expect(result.statusCode).toBe(409);
  expect(result.body.message).toBe('Domain conflict');
});

test('explicit rejected JSON is unchanged', async () => {
  const body = { message: 'Role not found' };
  const result = await invoke(async (req, res) => res.status(404).json(body));
  expect(result.statusCode).toBe(404); expect(result.body).toEqual(body);
});

test.each(['55P03', '40P01', '40001'])('transaction conflict %s stays 409', async code => {
  const result = await invoke(async () => { throw new DatabaseError(Object.assign(new Error('Unsafe database detail'), { code })); });
  expect(result.statusCode).toBe(409);
  expect(result.body.message).toBe('Authorization state is busy; refresh and retry');
});

test.each([
  ['connectivity', () => new ConnectionError(new Error('Unsafe connection detail'))],
  ['unexpected database', () => new DatabaseError(new Error('Unsafe database detail'))],
  ['foreign key', () => new ForeignKeyConstraintError({ parent: new Error('Unsafe constraint detail') })],
  ['unknown exception', () => new Error('Unsafe internal detail')],
  ['validation-shaped unknown exception', () => Object.assign(new Error('Unsafe internal detail'), { name: 'SequelizeValidationError', errors: [] })]
])('%s is not converted to a client validation error', async (name, make) => {
  const result = await invoke(async () => { throw make(); });
  expect(result.statusCode).toBe(503);
  expect(result.body.message).toBe('Authorization transaction unavailable');
});

test.each([
  ['lookup exception', () => new Error('Unsafe lookup detail')],
  ['lookup ValidationError', () => new ValidationError('Unsafe lookup detail', [])]
])('%s remains a dependency failure, handler never executes', async (name, make) => {
  User.findByPk.mockRejectedValue(make());
  const handler = jest.fn();
  expect((await invoke(handler)).statusCode).toBe(503);
  expect(handler).not.toHaveBeenCalled();
});

test('missing grants still deny with 403 before handler execution', async () => {
  User.findByPk.mockResolvedValue({ id: 1, roleId: 1, isActive: true, role: { name: 'Staff', Permissions: [] } });
  const handler = jest.fn();
  expect((await invoke(handler)).statusCode).toBe(403);
  expect(handler).not.toHaveBeenCalled();
});

test('success body is buffered until transaction completion', async () => {
  let transactionCompleted = false;
  const body = { success: true, user: { id: 2 } };
  sequelize.transaction.mockImplementation(async (_options, work) => {
    const result = await work({ synthetic: true }); transactionCompleted = true; return result;
  });
  const result = await invoke(async (req, res) => {
    expect(transactionCompleted).toBe(false); res.status(201).json(body);
  });
  expect(transactionCompleted).toBe(true);
  expect(result.statusCode).toBe(201); expect(result.body).toEqual(body);
});

test('commit failure cannot return buffered success', async () => {
  sequelize.transaction.mockImplementation(async (_options, work) => { await work({ synthetic: true }); throw new ConnectionError(new Error('Unsafe commit detail')); });
  expect((await invoke(async (req, res) => res.json({ success: true }))).statusCode).toBe(503);
});
