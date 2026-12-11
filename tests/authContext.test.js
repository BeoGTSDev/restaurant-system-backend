jest.mock('../src/models', () => ({
  User: { findByPk: jest.fn() },
  sequelize: { transaction: jest.fn(), query: jest.fn() }
}));

const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');
const { User, sequelize } = require('../src/models');
const { verifyToken, authorize } = require('../src/middleware/authMiddleware');
const { authorizationWrite } = require('../src/middleware/authorizationWrite');
const createAuthContext = require('../src/utils/authContext');
const { projectUserAssociations } = require('./helpers/associationSnapshot.cjs');

const secret = 'SEC003-SYNTHETIC-TEST-KEY-'.padEnd(64, 'x');
const previousSecret = process.env.JWT_SECRET;
let app, writes, observed;
const roles = {
  1: { name: 'Admin', Permissions: [] },
  2: { name: 'Waiter', Permissions: [{ name: 'create_order' }] },
  3: { name: 'HR', Permissions: [{ name: 'manage_users' }] }
};
const row = id => ({ id, fullName: 'Synthetic', roleId: id, isActive: true });
const token = (claims, options = {}) => jwt.sign(
  Object.hasOwn(claims, 'impersonatedBy') ? { type: 'staff-impersonation', impersonationTokenVersion: 1, ...claims } : claims,
  secret, { expiresIn: Object.hasOwn(claims, 'impersonatedBy') ? 600 : '2h', ...options }
);
const auth = (req, claims) => req.set('Authorization', 'Bearer ' + token(claims));

beforeEach(() => {
  process.env.JWT_SECRET = secret;
  writes = []; observed = null;
  User.findByPk.mockReset().mockImplementation(async (id, options) => {
    const numeric = Number(id);
    return roles[numeric] ? projectUserAssociations(row(numeric), roles[numeric], options) : null;
  });
  sequelize.query.mockReset().mockResolvedValue([]);
  sequelize.transaction.mockReset().mockImplementation(async (_options, work) => work({ synthetic: true }));
  app = express(); app.use(express.json());
  app.get('/context', verifyToken, (req, res) => res.json({ user: req.user, authContext: req.authContext }));
  app.post('/business', verifyToken, authorize('create_order'), (req, res) => {
    writes.push({ createdBy: req.user.id }); observed = req.authContext;
    res.json({ success: true, createdBy: req.user.id });
  });
  app.post('/rbac', verifyToken, authorize('manage_users'), authorizationWrite('manage_users', async (req, res) => {
    writes.push({ createdBy: req.user.id }); observed = req.authContext;
    res.json({ success: true, effectiveUserId: req.user.id });
  }));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
});
afterAll(() => {
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

test('I01 normal signed authentication preserves req.user and has no original actor', async () => {
  const res = await auth(request(app).get('/context'), { id: 2 });
  expect(res.status).toBe(200);
  expect(res.body.user).toEqual({ id: 2, fullName: 'Synthetic', roleId: 2, role: 'Waiter', permissions: ['create_order'] });
  expect(res.body.authContext).toEqual({ isImpersonated: false, effectiveUserId: 2, originalActorId: null, impersonationTokenVersion: null, requestId: expect.any(String) });
});

test('I02 versioned impersonation propagates separate original actor', async () => {
  const res = await auth(request(app).get('/context'), { id: 2, impersonatedBy: 1 });
  expect(res.status).toBe(200);
  expect(res.body.user.id).toBe(2); expect(res.body.user.role).toBe('Waiter');
  expect(res.body.authContext).toMatchObject({ isImpersonated: true, effectiveUserId: 2, originalActorId: 1, impersonationTokenVersion: 1 });
  expect(res.body.authContext).not.toHaveProperty('adrCompliant');
});

test('I03 body/query/header context cannot override trusted identity or request ID', async () => {
  const res = await auth(request(app).post('/business?originalActorId=99&effectiveUserId=99')
    .set('X-Original-Actor-Id', '99').set('X-Request-Id', 'CLIENT-CONTROLLED'), { id: 2, impersonatedBy: 1 })
    .send({ authContext: { originalActorId: 99, effectiveUserId: 99 }, id: 99, role: 'Admin' });
  expect(res.status).toBe(200); expect(writes).toEqual([{ createdBy: 2 }]);
  expect(observed.originalActorId).toBe(1); expect(observed.effectiveUserId).toBe(2);
  expect(observed.requestId).not.toBe('CLIENT-CONTROLLED');
});

test.each([null, undefined, '1', {}, [], true, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('I04 malformed impersonatedBy cannot establish trusted context: %p', async value => {
  // JSON omits undefined: exercise that own-property shape directly below.
  if (value === undefined) {
    expect(() => createAuthContext({ id: 2, impersonatedBy: undefined }, 2)).toThrow('Invalid authentication identity claims');
    return;
  }
  const res = await auth(request(app).post('/business'), { id: 2, impersonatedBy: value }).send({});
  expect(res.status).toBe(401); expect(writes).toEqual([]);
});

test('I04 inconsistent subject, self-attribution and orphan version fail safely', () => {
  for (const claims of [{ id: 3 }, { id: {} }, { id: [2] }, { id: 2, impersonatedBy: 2 }, { id: 2, impersonationTokenVersion: 1 }]) {
    expect(() => createAuthContext(claims, 2)).toThrow('Invalid authentication identity claims');
  }
});

test.each([null, '1', {}, [], true, 0, -1, 1.5])('I04 malformed optional version is rejected: %p', async version => {
  const res = await auth(request(app).get('/context'), { id: 2, impersonatedBy: 1, impersonationTokenVersion: version });
  expect(res.status).toBe(401);
});

test('I05/I09 business attribution keeps target owner and dual request context', async () => {
  const res = await auth(request(app).post('/business'), { id: 2, impersonatedBy: 1 }).send({});
  expect(res.status).toBe(200); expect(res.body.createdBy).toBe(2);
  expect(observed.originalActorId).toBe(1); expect(observed.effectiveUserId).toBe(2);
  expect(Object.isFrozen(observed)).toBe(true);
});

test('I06 original Admin attribution grants no target permissions or Admin bypass', async () => {
  const denied = await auth(request(app).post('/rbac'), { id: 2, impersonatedBy: 1 }).send({});
  expect(denied.status).toBe(403); expect(writes).toEqual([]);
});

test('I07/I08 context is a scalar-only logging integration input, not an emitted audit event', async () => {
  const marker = 'SYNTHETIC_SENSITIVE_MARKER';
  await auth(request(app).post('/business').set('X-Audit-Context', marker),
    { id: 2, impersonatedBy: 1, password: marker, pin: marker, token: marker, profile: { secret: marker } })
    .send({ password: marker, pin: marker });
  expect(Object.keys(observed).sort()).toEqual(['effectiveUserId', 'impersonationTokenVersion', 'isImpersonated', 'originalActorId', 'requestId']);
  expect(JSON.stringify(observed)).not.toContain(marker);
  expect(observed.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('I10 normal RBAC and transactional target context remain compatible', async () => {
  const normal = await auth(request(app).post('/rbac'), { id: 3 }).send({});
  expect(normal.status).toBe(200); expect(observed.isImpersonated).toBe(false);
  const impersonated = await auth(request(app).post('/rbac'), { id: 3, impersonatedBy: 1 }).send({});
  expect(impersonated.status).toBe(200);
  expect(observed).toMatchObject({ effectiveUserId: 3, originalActorId: 1, isImpersonated: true });
  expect(writes).toEqual([{ createdBy: 3 }, { createdBy: 3 }]);
});

test('I11 numeric-string ordinary subject and auth-token header remain compatible', async () => {
  const res = await request(app).get('/context').set('auth-token', token({ id: '2' }));
  expect(res.status).toBe(200); expect(res.body.user.id).toBe(2);
});

test('I12 old two-hour impersonation token is rejected before database resolution', async () => {
  const legacy = jwt.sign({ id: 2, impersonatedBy: 77 }, secret, { expiresIn: '2h' });
  const res = await request(app).get('/context').set('Authorization', 'Bearer ' + legacy);
  expect(res.status).toBe(401); expect(User.findByPk).not.toHaveBeenCalled();
});

test('unsupported signed session version is rejected', async () => {
  const res = await auth(request(app).get('/context'), { id: 2, impersonatedBy: 1, impersonationTokenVersion: 7 });
  expect(res.status).toBe(401); expect(User.findByPk).not.toHaveBeenCalled();
});

test('server request IDs are distinct across requests', async () => {
  const one = await auth(request(app).get('/context'), { id: 2 });
  const two = await auth(request(app).get('/context'), { id: 2 });
  expect(one.body.authContext.requestId).not.toBe(two.body.authContext.requestId);
});

test('invalid signatures and dependency failures cannot establish context', async () => {
  const invalid = jwt.sign({ id: 2, impersonatedBy: 1 }, secret + '-wrong');
  expect((await request(app).get('/context').set('Authorization', 'Bearer ' + invalid)).status).toBe(401);
  User.findByPk.mockRejectedValue(Object.assign(new Error('Synthetic database failure'), { status: 401 }));
  expect((await auth(request(app).get('/context'), { id: 2 })).status).toBe(503);
});

test('preexisting request context is cleared on authentication failure', async () => {
  const req = { authContext: { originalActorId: 99 }, header: () => null };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn(); await verifyToken(req, res, next);
  expect(req.authContext).toBeUndefined(); expect(next).not.toHaveBeenCalled();
});
