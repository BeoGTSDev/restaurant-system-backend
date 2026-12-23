jest.mock('../src/services/staffHistoryService', () => ({ hasStaffHistory: jest.fn(async () => false) }));
jest.mock('../src/models', () => ({
    User: { findByPk: jest.fn(), findOne: jest.fn() },
    Role: { findByPk: jest.fn(), create: jest.fn() },
    Permission: { create: jest.fn(), findAll: jest.fn() }, ShiftRecord: {},
    sequelize: { transaction: jest.fn(), query: jest.fn() }
}));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { User, Role, Permission, sequelize } = require('../src/models');
const { authorizationWrite } = require('../src/middleware/authorizationWrite');
const { verifyToken } = require('../src/middleware/authMiddleware');
const { withRbacTransaction } = require('../src/services/authorizationTransaction');
const { projectUserAssociations } = require('./helpers/associationSnapshot.cjs');

// Actual routes/controllers/security services. This is a deterministic protocol
// double, NOT PostgreSQL: staged writes, commit/rollback and mutex queues are modeled.
const NOW = Date.parse('2026-11-11T08:00:00Z');
const secret = 'SEC005-SYNTHETIC-TEST-SECRET-'.padEnd(64, 'x');
const previousSecret = process.env.JWT_SECRET;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
let app, state;
const ordinary = id => jwt.sign({ id }, secret, { expiresIn: '8h' });
const impersonated = (id = 2, actor = 1) => jwt.sign({ id, impersonatedBy: actor, type: 'staff-impersonation', impersonationTokenVersion: 1 }, secret, { expiresIn: 600 });
const send = (method, path, token, body = {}) => request(app)[method](path).set('Authorization', 'Bearer ' + token).send(body);
const issue = token => send('post', '/api/users/2/impersonate', token);
const permissionWrite = token => send('post', '/api/roles/permissions', token, { name: 'synthetic_permission', description: 'Synthetic' });

beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    jest.spyOn(console, 'info').mockImplementation(() => {});
    process.env.JWT_SECRET = secret;
    state = { events: [], next: 0, tail: Promise.resolve(), permissions: [],
        users: new Map([1, 2, 3, 4].map(id => [id, { id, fullName: 'Synthetic ' + id,
            email: `synthetic${id}@example.test`, staffCode: '000' + id,
            roleId: id === 1 || id === 4 ? 1 : id === 2 ? 2 : 3, isActive: true }])),
        roles: new Map([
            [1, { id: 1, name: 'Admin', Permissions: [] }],
            [2, { id: 2, name: 'HR', Permissions: [{ name: 'manage_roles' }, { name: 'manage_users' }] }],
            [3, { id: 3, name: 'Waiter', Permissions: [] }],
            [4, { id: 4, name: 'Manager', Permissions: [{ name: 'manage_roles' }] }]
        ]) };
    sequelize.transaction.mockReset().mockImplementation(async (options, work) => {
        expect(options).toEqual({ isolationLevel: 'READ COMMITTED' });
        const tx = { id: ++state.next, staged: [], locked: false };
        state.events.push(['begin', tx.id]);
        try {
            const result = await work(tx);
            if (state.beforeCommit) await state.beforeCommit(tx);
            if (state.commitError) throw state.commitError;
            tx.staged.forEach(apply => apply());
            state.events.push(['commit', tx.id]); return result;
        } catch (error) { state.events.push(['rollback', tx.id]); throw error; }
        finally { if (tx.release) { tx.locked = false; tx.release(); state.events.push(['release', tx.id]); } }
    });
    sequelize.query.mockReset().mockImplementation(async (sql, { transaction: tx }) => {
        state.events.push(['sql', tx.id, sql]);
        if (!sql.includes('pg_advisory_xact_lock')) return [];
        if (state.lockError) throw state.lockError;
        const previous = state.tail, release = deferred(); state.tail = release.promise; tx.release = release.resolve;
        state.events.push(['wait', tx.id]); if (state.onWait) state.onWait(tx);
        await previous; tx.locked = true; state.events.push(['lock', tx.id]); return [];
    });
    User.findByPk.mockReset().mockImplementation(async (id, options = {}) => {
        const tx = options.transaction;
        if (tx) expect(tx.locked).toBe(true);
        state.events.push(['readUser', tx?.id || null, Number(id)]);
        const stored = state.users.get(Number(id)); if (!stored) return null;
        const row = projectUserAssociations(stored, state.roles.get(stored.roleId) || null, options);
        row.save = jest.fn(async ({ transaction }) => {
            expect(transaction.locked).toBe(true);
            const fields = Object.fromEntries(['fullName', 'email', 'staffCode', 'roleId', 'isActive'].map(key => [key, row[key]]));
            transaction.staged.push(() => state.users.set(row.id, { ...state.users.get(row.id), ...fields }));
            state.events.push(['stageUser', transaction.id, row.id]); return row;
        });
        row.destroy = jest.fn(async ({ transaction }) => {
            expect(transaction.locked).toBe(true); transaction.staged.push(() => state.users.delete(row.id));
            state.events.push(['stageDelete', transaction.id, row.id]);
        });
        return row;
    });
    User.findOne.mockReset().mockResolvedValue(null);
    Role.findByPk.mockReset().mockImplementation(async id => {
        const role = state.roles.get(Number(id)); if (!role) return null;
        return { ...role, setPermissions: async (permissions, { transaction }) => {
            expect(transaction.locked).toBe(true);
            transaction.staged.push(() => { role.Permissions = permissions; });
        } };
    });
    Permission.findAll.mockReset().mockImplementation(async ({ where }) => where.name.map(name => ({ name })));
    Permission.create.mockReset().mockImplementation(async (data, { transaction }) => {
        expect(transaction.locked).toBe(true); const row = { id: state.permissions.length + 1, ...data };
        transaction.staged.push(() => state.permissions.push(row));
        state.events.push(['stagePermission', transaction.id]); return row;
    });
    app = express(); app.use(express.json());
    app.use('/api/users', require('../src/routes/userRoutes'));
    app.use('/api/roles', require('../src/routes/roleRoutes'));
    app.use((error, req, res, next) => res.status(error.status || error.statusCode || 500).json({ message: error.message }));
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => { if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret; });

function holdFirstCommit() {
    const ready = deferred(), release = deferred(), second = deferred();
    state.beforeCommit = async tx => { if (tx.id === 1) { ready.resolve(); await release.promise; } };
    state.onWait = tx => { if (tx.id === 2) second.resolve(); };
    return { ready, release, second };
}
const transitions = [
    ['actor demotion', 'post', '/api/roles/4/assign-user', { userId: 1 }, 403],
    ['actor disable', 'patch', '/api/users/1/status', { isActive: false }, 403],
    ['actor delete', 'delete', '/api/users/1', {}, 401],
    ['target promotion', 'post', '/api/roles/1/assign-user', { userId: 2 }, 400],
    ['target disable', 'patch', '/api/users/2/status', { isActive: false }, 404],
    ['target delete', 'delete', '/api/users/2', {}, 404]
];
test.each(transitions)('C01 %s committed first denies queued issuance', async (_name, method, path, body, expected) => {
    const gate = holdFirstCommit(), issuer = ordinary(1), operator = ordinary(4);
    const mutation = send(method, path, operator, body).then(result => result);
    await gate.ready.promise;
    const pending = issue(issuer).then(result => result);
    await gate.second.promise; gate.release.resolve();
    expect((await mutation).status).toBe(200);
    const denied = await pending;
    expect(denied.status).toBe(expected); expect(denied.body).not.toHaveProperty('token');
    expect(state.events).toContainEqual(['rollback', 2]); expect(state.events).toContainEqual(['release', 2]);
    const secondReads = state.events.filter(event => event[0] === 'readUser' && event[1] === 2);
    expect(secondReads.length).toBeGreaterThan(0);
    expect(state.events.indexOf(state.events.find(event => event[0] === 'commit' && event[1] === 1)))
        .toBeLessThan(state.events.indexOf(secondReads[0]));
});
test('C02 valid issuance signs/emits only after commit and release', async () => {
    const gate = holdFirstCommit(), value = ordinary(1);
    const realSign = jwt.sign;
    const signing = jest.spyOn(jwt, 'sign').mockImplementation((...args) => {
        state.events.push(['sign', state.next]); return realSign(...args);
    });
    let received = false;
    const pending = issue(value).then(result => { received = true; state.events.push(['response']); return result; });
    await gate.ready.promise;
    expect(signing).not.toHaveBeenCalled(); expect(received).toBe(false);
    gate.release.resolve(); const result = await pending;
    expect(result.status).toBe(200); expect(signing).toHaveBeenCalledTimes(1);
    const decoded = jwt.verify(result.body.token, secret);
    expect(decoded).toMatchObject({ id: 2, impersonatedBy: 1, type: 'staff-impersonation', impersonationTokenVersion: 1 });
    expect(decoded.exp - decoded.iat).toBe(600);
    expect(state.events).toContainEqual(['commit', 1]); expect(state.events).toContainEqual(['release', 1]);
    const reads = state.events.filter(event => event[0] === 'readUser' && event[1] === 1);
    expect(reads.map(event => event[2])).toEqual([1, 2]);
    const signingEvent = state.events.findIndex(event => event[0] === 'sign');
    expect(signingEvent).toBeGreaterThan(state.events.findIndex(event => event[0] === 'release'));
    expect(signingEvent).toBeLessThan(state.events.findIndex(event => event[0] === 'response'));
});
test('C03 failed commit never signs or emits token, and releases the mutex', async () => {
    const value = ordinary(1), signing = jest.spyOn(jwt, 'sign');
    state.commitError = new Error('SYNTHETIC-PRIVATE-COMMIT');
    const result = await issue(value);
    expect(result.status).toBe(503); expect(result.body).toEqual({ message: 'Authorization transaction unavailable' });
    expect(signing).not.toHaveBeenCalled(); expect(console.info).not.toHaveBeenCalled();
    expect(state.events).toContainEqual(['rollback', 1]); expect(state.events).toContainEqual(['release', 1]);
});
test('C04 signing failure after authorization commit returns generic 503 without token', async () => {
    const value = ordinary(1); jest.spyOn(jwt, 'sign').mockImplementation(() => { throw new Error('SYNTHETIC-PRIVATE-SIGN'); });
    const result = await issue(value);
    expect(result.status).toBe(503); expect(result.body).toEqual({ message: 'Authorization transaction unavailable' });
    expect(state.events).toContainEqual(['commit', 1]); expect(result.body).not.toHaveProperty('token');
});
test('C05 committed authorization precedes later revocation; later use of its token is denied', async () => {
    const gate = holdFirstCommit(), issuer = ordinary(1), operator = ordinary(4);
    const pending = issue(issuer).then(result => result); await gate.ready.promise;
    const mutation = send('patch', '/api/users/1/status', operator, { isActive: false }).then(result => result);
    await gate.second.promise; gate.release.resolve();
    const issued = await pending; expect(issued.status).toBe(200); expect((await mutation).status).toBe(200);
    expect((await permissionWrite(issued.body.token)).status).toBe(403); expect(state.permissions).toEqual([]);
});

const writeTransitions = transitions.map(([name, method, path, body, status]) => [name, method, path, body, status === 400 || status === 404 ? (name === 'target delete' ? 401 : 403) : status === 401 ? 403 : status]);
test.each(writeTransitions)('C06 %s committed first denies queued impersonated RBAC write', async (_name, method, path, body, expected) => {
    const gate = holdFirstCommit(), value = impersonated(), operator = ordinary(4);
    const mutation = send(method, path, operator, body).then(result => result); await gate.ready.promise;
    const pending = permissionWrite(value).then(result => result); await gate.second.promise;
    gate.release.resolve(); expect((await mutation).status).toBe(200);
    const denied = await pending;
    expect(denied.status).toBe(expected); expect(state.permissions).toEqual([]);
    expect(Permission.create).not.toHaveBeenCalled(); expect(state.events).toContainEqual(['rollback', 2]);
});
test('C07 target permission revocation under the mutex prevents a queued write', async () => {
    const gate = holdFirstCommit(), value = impersonated(), operator = ordinary(4);
    const mutation = send('put', '/api/roles/2/permissions', operator, { permissions: [] }).then(result => result);
    await gate.ready.promise; const pending = permissionWrite(value).then(result => result);
    await gate.second.promise; gate.release.resolve(); expect((await mutation).status).toBe(200);
    expect((await pending).status).toBe(403); expect(Permission.create).not.toHaveBeenCalled();
});
test('C08 a protected write committed first is not retroactively cancelled by queued revocation', async () => {
    const gate = holdFirstCommit(), value = impersonated(), operator = ordinary(4);
    const pending = permissionWrite(value).then(result => result); await gate.ready.promise;
    expect(state.permissions).toEqual([]);
    const mutation = send('patch', '/api/users/1/status', operator, { isActive: false }).then(result => result);
    await gate.second.promise; gate.release.resolve();
    expect((await pending).status).toBe(201); expect((await mutation).status).toBe(200);
    expect(state.permissions).toHaveLength(1);
    expect((await permissionWrite(value)).status).toBe(403);
});
test('C09 both identities are read within the same protected transaction; actor grants are not inherited', async () => {
    const value = impersonated(); const result = await permissionWrite(value);
    expect(result.status).toBe(201);
    expect(state.events.filter(event => event[0] === 'readUser' && event[1] === 1).map(event => event[2])).toEqual([2, 1]);
    state.roles.get(2).Permissions = [{ name: 'manage_users' }];
    expect((await permissionWrite(value)).status).toBe(403); expect(state.permissions).toHaveLength(1);
});
test('C10 an authorized role assignment that changes eligibility keeps delegation semantics', async () => {
    const value = impersonated();
    expect((await send('post', '/api/roles/1/assign-user', value, { userId: 2 })).status).toBe(200);
    expect(state.users.get(2).roleId).toBe(1);
    expect((await permissionWrite(value)).status).toBe(403);
});
test.each(['55P03', '40P01', '40001'])('C11 issuance lock/transaction conflict %s is 409 without token', async code => {
    const value = ordinary(1), signing = jest.spyOn(jwt, 'sign'); state.lockError = { original: { code } };
    const result = await issue(value);
    expect(result.status).toBe(409); expect(result.body).not.toHaveProperty('token'); expect(signing).not.toHaveBeenCalled();
});
test.each(['55P03', '40P01', '40001'])('C12 protected write conflict %s retains 409 behavior', async code => {
    const value = impersonated(); state.lockError = { parent: { code } };
    expect((await permissionWrite(value)).status).toBe(409); expect(state.permissions).toEqual([]);
});
test('C13 dependency failure under the issuance transaction is sanitized and rolls back', async () => {
    const original = User.findByPk.getMockImplementation();
    User.findByPk.mockImplementation(async (id, options) => {
        if (options.transaction && +id === 2) throw new Error('SYNTHETIC-PRIVATE-LOOKUP');
        return original(id, options);
    });
    const result = await issue(ordinary(1)); expect(result.status).toBe(503);
    expect(result.body).toEqual({ message: 'Authorization transaction unavailable' });
    expect(state.events).toContainEqual(['rollback', 1]);
});
test('C14 original actor lookup failure in a protected transaction cannot reach the handler', async () => {
    const original = User.findByPk.getMockImplementation();
    User.findByPk.mockImplementation(async (id, options) => {
        if (options.transaction && +id === 1) throw new Error('SYNTHETIC-PRIVATE-LOOKUP');
        return original(id, options);
    });
    expect((await permissionWrite(impersonated())).status).toBe(503);
    expect(Permission.create).not.toHaveBeenCalled(); expect(state.events).toContainEqual(['rollback', 1]);
});
test('C15 expiry while queued on the mutex rejects before protected writes', async () => {
    const gate = holdFirstCommit(), value = impersonated();
    const holder = withRbacTransaction(async () => undefined); await gate.ready.promise;
    const pending = permissionWrite(value).then(result => result); await gate.second.promise;
    Date.now.mockReturnValue(NOW + 600000); gate.release.resolve(); await holder;
    expect((await pending).status).toBe(401); expect(Permission.create).not.toHaveBeenCalled();
});
test('C16 expiry during handler rolls back staged writes and discards buffered success', async () => {
    const original = Permission.create.getMockImplementation();
    Permission.create.mockImplementation(async (...args) => { const result = await original(...args); Date.now.mockReturnValue(NOW + 600000); return result; });
    const result = await permissionWrite(impersonated());
    expect(result.status).toBe(401); expect(state.permissions).toEqual([]);
    expect(state.events).toContainEqual(['rollback', 1]);
});
test('C17 commit failure discards staged writes and buffered HTTP response', async () => {
    state.commitError = new Error('SYNTHETIC-PRIVATE-COMMIT');
    const result = await permissionWrite(impersonated());
    expect(result.status).toBe(503); expect(state.permissions).toEqual([]);
    expect(result.body).not.toHaveProperty('data'); expect(state.events).toContainEqual(['release', 1]);
});
test('C18 denial releases the mutex and does not leak identity into another transaction/request', async () => {
    const original = User.findByPk.getMockImplementation();
    User.findByPk.mockImplementation(async (id, options) => {
        const row = await original(id, options);
        return options.transaction && +id === 1 ? { ...row, role: { name: 'Manager' } } : row;
    });
    expect((await permissionWrite(impersonated())).status).toBe(403);
    expect(state.events).toContainEqual(['rollback', 1]); expect(state.events).toContainEqual(['release', 1]);
    User.findByPk.mockImplementation(original);
    expect((await issue(ordinary(1))).status).toBe(200);
    expect(state.events).toContainEqual(['commit', 2]);
    expect(state.events.filter(event => event[0] === 'readUser' && event[1] === 2).map(event => event[2])).toEqual([1, 2]);
});
test('C19 context and the reverified token must describe the same original actor', async () => {
    const createAuthContext = require('../src/utils/authContext');
    const { bindAuthContext } = require('../src/utils/authContextBinding');
    const first = impersonated(), req = { user: { id: 2 }, header: () => 'Bearer ' + first };
    bindAuthContext(req, createAuthContext({ id: 2, impersonatedBy: 4, impersonationTokenVersion: 1 }, 2));
    const handler = jest.fn(), res = { status: jest.fn().mockReturnThis(), json: jest.fn() }, next = jest.fn();
    await authorizationWrite('manage_roles', handler)(req, res, next);
    expect(handler).not.toHaveBeenCalled(); expect(next.mock.calls[0][0].status).toBe(401);
    expect(state.events).toContainEqual(['rollback', 1]); expect(req.authContext.originalActorId).toBe(4);
});
