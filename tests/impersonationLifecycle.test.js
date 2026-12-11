jest.mock('../src/models', () => ({ User: { findByPk: jest.fn(), findOne: jest.fn() }, Role: {}, ShiftRecord: {}, sequelize: { transaction: jest.fn(), query: jest.fn() } }));
jest.mock('../src/models/User', () => require('../src/models').User);
jest.mock('bcryptjs', () => ({ compare: jest.fn(async () => true) }));
jest.mock('socket.io', () => ({ Server: jest.fn().mockImplementation(() => ({ use: jest.fn(), on: jest.fn() })) }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { User, sequelize } = require('../src/models');
const { verifyToken, authorize } = require('../src/middleware/authMiddleware');
const { TYPE, VERSION, TTL_SECONDS, validateSessionClaims } = require('../src/utils/impersonationSession');
const { projectUserAssociations } = require('./helpers/associationSnapshot.cjs');
const createSocketServer = require('../src/realtime/createSocketServer');

const NOW = Date.parse('2026-11-11T08:00:00Z');
const secret = 'SEC004-SYNTHETIC-TEST-SECRET-'.padEnd(64, 'x');
const previousSecret = process.env.JWT_SECRET;
let app, users, writes;
const claims = () => ({ id: 2, impersonatedBy: 1, type: TYPE, impersonationTokenVersion: VERSION });
const sign = (payload = claims(), options = {}) => jwt.sign(payload, secret, { expiresIn: TTL_SECONDS, ...options });
const authenticated = (operation, value) => operation.set('Authorization', 'Bearer ' + value);
const inspect = value => authenticated(request(app).get('/probe'), value);

beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    jest.spyOn(console, 'info').mockImplementation(() => {});
    process.env.JWT_SECRET = secret; writes = 0;
    sequelize.query.mockReset().mockResolvedValue([]);
    sequelize.transaction.mockReset().mockImplementation(async (_options, work) => work({ synthetic: true }));
    users = new Map([
        [1, { id: 1, fullName: 'Original', roleId: 1, isActive: true, role: { name: 'Admin', Permissions: [] } }],
        [2, { id: 2, fullName: 'Effective', roleId: 2, isActive: true, password: 'SYNTHETIC-HASH', role: { name: 'Waiter', Permissions: [{ name: 'create_order' }] } }],
        [3, { id: 3, fullName: 'Other', roleId: 2, isActive: true, role: { name: 'Waiter', Permissions: [] } }]
    ]);
    User.findByPk.mockReset().mockImplementation(async (id, options) => {
        const row = users.get(Number(id)); return row ? projectUserAssociations(row, row.role, options) : null;
    });
    User.findOne.mockReset().mockImplementation(async () => users.get(2));
    app = express(); app.use(express.json());
    app.get('/probe', verifyToken, (req, res) => res.json({ user: req.user, context: req.authContext }));
    app.post('/business', verifyToken, authorize('create_order'), (req, res) => { writes++; res.json({ success: true, createdBy: req.user.id }); });
    app.post('/privileged', verifyToken, authorize('manage_roles'), (_req, res) => { writes++; res.json({ success: true }); });
    app.get('/duplicate', verifyToken, verifyToken, (_req, res) => { writes++; res.json({ success: true }); });
    app.use('/api/users', require('../src/routes/userRoutes'));
    app.use('/api/auth', require('../src/routes/authRoutes'));
    app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => { if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret; });

test('L01 versioned impersonation uses current target identity and frozen write-once context', async () => {
    const result = await inspect(sign());
    expect(result.status).toBe(200);
    expect(result.body.user).toMatchObject({ id: 2, role: 'Waiter', permissions: ['create_order'] });
    expect(result.body.context).toMatchObject({ isImpersonated: true, originalActorId: 1, effectiveUserId: 2, impersonationTokenVersion: VERSION });
    expect(User.findByPk.mock.calls.map(([id]) => Number(id))).toEqual([2, 1]);
});
test('L02 token is valid at second 599 and rejected exactly at second 600', async () => {
    const value = sign(); Date.now.mockReturnValue(NOW + 599000);
    expect((await inspect(value)).status).toBe(200);
    Date.now.mockReturnValue(NOW + 600000); User.findByPk.mockClear();
    expect((await inspect(value)).status).toBe(401); expect(User.findByPk).not.toHaveBeenCalled();
});
test.each(['demoted', 'disabled', 'deleted'])('L03 original actor %s blocks a previously valid token', async state => {
    const value = sign(); expect((await inspect(value)).status).toBe(200);
    if (state === 'demoted') users.get(1).role = { name: 'Manager', Permissions: [{ name: 'manage_roles' }] };
    if (state === 'disabled') users.get(1).isActive = false;
    if (state === 'deleted') users.delete(1);
    const result = await authenticated(request(app).post('/business'), value).send({});
    expect(result.status).toBe(403); expect(writes).toBe(0);
});
test('L04 current eligibility allows restoration before the same token expires', async () => {
    const value = sign(); users.get(1).isActive = false;
    expect((await inspect(value)).status).toBe(403);
    users.get(1).isActive = true;
    expect((await inspect(value)).status).toBe(200);
    users.get(1).role.name = 'Manager'; expect((await inspect(value)).status).toBe(403);
    users.get(1).role.name = 'Admin'; expect((await inspect(value)).status).toBe(200);
});
test.each([['promoted', 403], ['disabled', 403], ['deleted', 401]])('L05 target %s blocks further access', async (state, status) => {
    const value = sign();
    if (state === 'promoted') users.get(2).role = { name: 'Admin', Permissions: [] };
    if (state === 'disabled') users.get(2).isActive = false;
    if (state === 'deleted') users.delete(2);
    expect((await authenticated(request(app).post('/business'), value).send({})).status).toBe(status);
    expect(writes).toBe(0);
});
test('L06 current actor role is authoritative; JWT claims and role-name lookalikes cannot establish Admin', async () => {
    users.get(1).role = { name: 'Admin Assistant', Permissions: [{ name: 'Admin' }] };
    expect((await inspect(sign({ ...claims(), role: 'Admin', permissions: ['manage_roles'], originalActorRole: 'Admin' }))).status).toBe(403);
});
test('L07 dependency failure or unloaded original-actor role fails closed with generic 503', async () => {
    const implementation = User.findByPk.getMockImplementation();
    User.findByPk.mockImplementation(async (id, options) => { if (+id === 1) throw new Error('SYNTHETIC-PRIVATE-DETAIL'); return implementation(id, options); });
    const failure = await inspect(sign()); expect(failure.status).toBe(503);
    expect(failure.body).toEqual({ message: 'Authorization data unavailable' });
    User.findByPk.mockImplementation(implementation); users.get(1).role = undefined;
    expect((await inspect(sign())).status).toBe(503);
});
test('L08 registered endpoint explicitly rejects nested impersonation before target lookup', async () => {
    const result = await authenticated(request(app).post('/api/users/3/impersonate'), sign()).send({});
    expect(result.status).toBe(403); expect(result.body.message).toBe('Nested impersonation is not allowed');
    expect(User.findByPk.mock.calls.map(([id]) => Number(id))).toEqual([2, 1]);
    expect(console.info).not.toHaveBeenCalled();
});
test('L09 actual issuer preserves response shape and issues type/version with exactly 600-second TTL', async () => {
    const result = await authenticated(request(app).post('/api/users/2/impersonate'), sign({ id: 1 }, { expiresIn: '8h' })).send({ expiresIn: '8h', impersonatedBy: 99 });
    expect(result.status).toBe(200);
    expect(Object.keys(result.body).sort()).toEqual(['success', 'message', 'token', 'user', 'impersonatedBy'].sort());
    const payload = jwt.verify(result.body.token, secret);
    expect(payload).toMatchObject({ id: 2, impersonatedBy: 1, type: TYPE, impersonationTokenVersion: VERSION });
    expect(payload.exp - payload.iat).toBe(600);
    expect((await inspect(result.body.token)).status).toBe(200);
    expect(JSON.stringify(console.info.mock.calls)).not.toContain(result.body.token);
});
test.each([['inactive', 404], ['Admin', 400], ['unresolved', 503]])('L10 issuance denies %s target', async (state, status) => {
    if (state === 'inactive') users.get(2).isActive = false;
    if (state === 'Admin') users.get(2).role = { name: 'Admin', Permissions: [] };
    if (state === 'unresolved') users.get(2).role = undefined;
    const result = await authenticated(request(app).post('/api/users/2/impersonate'), sign({ id: 1 }, { expiresIn: '8h' })).send({});
    expect(result.status).toBe(status); expect(result.body).not.toHaveProperty('token');
});
test('L11 legacy marked tokens are rejected while ordinary eight-hour login tokens remain valid', async () => {
    expect((await inspect(sign({ id: 2, impersonatedBy: 1 }, { expiresIn: '2h' }))).status).toBe(401);
    User.findByPk.mockClear();
    expect((await inspect(sign({ id: 2 }, { expiresIn: '8h' }))).status).toBe(200);
    expect(User.findByPk.mock.calls.map(([id]) => Number(id))).toEqual([2]);
});
test('L12 actual staff login remains ordinary with eight-hour TTL', async () => {
    const result = await request(app).post('/api/auth/staff-login').send({ staffCode: '0002', pin: '1234' });
    expect(result.status).toBe(200);
    const payload = jwt.verify(result.body.token, secret);
    expect(payload.exp - payload.iat).toBe(8 * 3600); expect(payload).not.toHaveProperty('impersonatedBy');
    expect((await inspect(result.body.token)).body.context.isImpersonated).toBe(false);
});
test.each(['impersonated', 'ordinary'])('L13 nonexistent refresh flow cannot extend %s tokens', async kind => {
    const value = kind === 'ordinary' ? sign({ id: 2 }, { expiresIn: '8h' }) : sign();
    const result = await authenticated(request(app).post('/api/auth/refresh'), value).send({ token: value });
    expect(result.status).toBe(404); expect(result.body).not.toHaveProperty('token');
    expect(User.findByPk).not.toHaveBeenCalled();
});
const malformed = [
    ['type missing', c => { delete c.type; }], ['type wrong', c => { c.type = 'ordinary'; }],
    ['version missing', c => { delete c.impersonationTokenVersion; }], ['version string', c => { c.impersonationTokenVersion = '1'; }],
    ['version unsupported', c => { c.impersonationTokenVersion = 7; }], ['actor missing', c => { delete c.impersonatedBy; }],
    ['actor null', c => { c.impersonatedBy = null; }], ['actor string', c => { c.impersonatedBy = '1'; }],
    ['self actor', c => { c.impersonatedBy = 2; }], ['unsafe actor', c => { c.impersonatedBy = Number.MAX_SAFE_INTEGER + 1; }]
];
test.each(malformed)('L14 %s session is denied without protected write', async (_name, change) => {
    const payload = claims(); change(payload);
    const result = await authenticated(request(app).post('/business'), sign(payload)).send({});
    expect(result.status).toBe(401); expect(writes).toBe(0);
});
test.each([
    ['overlong', { expiresIn: 601 }], ['no iat', { noTimestamp: true }],
    ['future iat', { future: true }], ['no exp', { missingExpiry: true }]
])('L15 signed %s time contract is rejected', async (_name, scenario) => {
    let payload = claims(), options = {};
    if (scenario.future) payload.iat = Math.floor(NOW / 1000) + 1;
    else if (scenario.missingExpiry) { const value = jwt.sign(payload, secret); expect((await inspect(value)).status).toBe(401); return; }
    else options = scenario;
    expect((await inspect(sign(payload, options))).status).toBe(401);
});
test('L16 non-integer/absent expiry fails helper validation even before context binding', () => {
    const payload = { ...claims(), iat: Math.floor(NOW / 1000) };
    for (const exp of [undefined, '123', 1.5, Infinity]) expect(() => validateSessionClaims({ ...payload, exp })).toThrow('Invalid impersonation session');
});
test('L17 current target permissions stay authoritative and can be revoked between requests', async () => {
    const value = sign({ ...claims(), role: 'Admin', permissions: ['manage_roles'] });
    expect((await authenticated(request(app).post('/privileged'), value).send({})).status).toBe(403);
    expect((await authenticated(request(app).post('/business'), value).send({})).body).toEqual({ success: true, createdBy: 2 });
    users.get(2).role.Permissions = [];
    expect((await authenticated(request(app).post('/business'), value).send({})).status).toBe(403);
    expect(writes).toBe(1);
});
test('L18 sequential duplicate authentication rejects without a second target/actor lookup', async () => {
    const result = await authenticated(request(app).get('/duplicate'), sign());
    expect(result.status).toBe(503); expect(User.findByPk.mock.calls.map(([id]) => Number(id))).toEqual([2, 1]); expect(writes).toBe(0);
});
test('L19 protected routes recheck original actor on every request', async () => {
    const value = sign(); await inspect(value); await inspect(value);
    expect(User.findByPk.mock.calls.map(([id]) => Number(id))).toEqual([2, 1, 2, 1]);
});
test.each(['new', 'legacy', 'malformed'])('L20 actual socket authentication rejects %s impersonation before lookup', async kind => {
    const payload = kind === 'legacy' ? { id: 2, impersonatedBy: 1 } : kind === 'malformed' ? { id: 2, impersonationTokenVersion: 'bad' } : claims();
    createSocketServer({}); const io = Server.mock.results.at(-1).value;
    const middleware = io.use.mock.calls[0][0], next = jest.fn();
    await middleware({ handshake: { auth: { token: sign(payload) } } }, next);
    expect(next).toHaveBeenCalledWith(expect.any(Error)); expect(User.findByPk).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0].message).not.toContain(secret);
});
test('L21 ordinary active socket authentication is preserved', async () => {
    createSocketServer({}); const io = Server.mock.results.at(-1).value;
    const middleware = io.use.mock.calls[0][0], next = jest.fn(), socket = { handshake: { auth: { token: sign({ id: 2 }, { expiresIn: '8h' }) } } };
    await middleware(socket, next); expect(next).toHaveBeenCalledWith(); expect(socket.userId).toBe(2);
});
test('L22 overlapping authentication on one request preserves the first binding and one continuation', async () => {
    const resolvers = []; const implementation = User.findByPk.getMockImplementation();
    User.findByPk.mockImplementation((id, options) => +id === 2 ? new Promise(resolve => resolvers.push(() => implementation(id, options).then(resolve))) : implementation(id, options));
    const value = sign(), req = { header: name => name === 'Authorization' ? `Bearer ${value}` : undefined };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }, next = jest.fn();
    const first = verifyToken(req, res, next), second = verifyToken(req, res, next);
    await resolvers[0](); await first; const context = req.authContext;
    await resolvers[1](); await second;
    expect(next).toHaveBeenCalledTimes(1); expect(res.status).toHaveBeenCalledWith(503); expect(req.authContext).toBe(context);
    expect(Object.getOwnPropertyDescriptor(req, 'authContext')).toMatchObject({ writable: false, configurable: false });
});
test('L23 expiry during actor lookup denies authentication before binding context', async () => {
    const implementation = User.findByPk.getMockImplementation();
    User.findByPk.mockImplementation(async (id, options) => {
        const row = await implementation(id, options);
        if (+id === 1) Date.now.mockReturnValue(NOW + 600000);
        return row;
    });
    const value = sign(), req = { header: name => name === 'Authorization' ? `Bearer ${value}` : undefined };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }, next = jest.fn();
    await verifyToken(req, res, next);
    expect(res.status).toHaveBeenCalledWith(401); expect(next).not.toHaveBeenCalled();
    expect(Object.hasOwn(req, 'authContext')).toBe(false); expect(req.user).toBeUndefined();
});
test.each(['anonymous', 'ordinary staff', 'disabled Admin', 'demoted Admin', 'deleted Admin'])(
    'L24 registered issuance denies %s without issuing a token', async kind => {
        if (kind === 'disabled Admin') users.get(1).isActive = false;
        if (kind === 'demoted Admin') users.get(1).role.name = 'Manager';
        if (kind === 'deleted Admin') users.delete(1);
        let operation = request(app).post('/api/users/3/impersonate');
        if (kind !== 'anonymous') operation = authenticated(operation, sign({ id: kind === 'ordinary staff' ? 2 : 1, role: 'Admin' }, { expiresIn: '8h' }));
        const result = await operation.send({});
        expect([401, 403]).toContain(result.status); expect(result.body).not.toHaveProperty('token');
        expect(console.info).not.toHaveBeenCalled();
    }
);
