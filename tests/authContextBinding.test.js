jest.mock('../src/models', () => ({ User: { findByPk: jest.fn() } }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { User } = require('../src/models');
const { verifyToken, authorize } = require('../src/middleware/authMiddleware');
const createAuthContext = require('../src/utils/authContext');
const { bindAuthContext } = require('../src/utils/authContextBinding');

const secret = 'WRITE-ONCE-SYNTHETIC-KEY-'.padEnd(64, 'x');
const previousSecret = process.env.JWT_SECRET;
const user = id => ({ id, fullName: 'Synthetic', roleId: id, isActive: true,
    role: { name: id === 1 ? 'Admin' : 'Waiter', Permissions: id === 1 ? [] : [{ name: 'create_order' }] } });
const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
const reqFor = (claims = { id: 2 }, options = {}) => {
    const impersonated = Object.hasOwn(claims, 'impersonatedBy');
    const signed = jwt.sign(impersonated ? { type: 'staff-impersonation', impersonationTokenVersion: 1, ...claims } : claims, secret, { expiresIn: impersonated ? 600 : '2h', ...options });
    return { header: name => name === 'Authorization' ? `Bearer ${signed}` : undefined };
};
async function authenticate(req = reqFor()) {
    const res = response(), next = jest.fn();
    await verifyToken(req, res, next);
    return { req, res, next };
}

beforeEach(() => {
    process.env.JWT_SECRET = secret;
    User.findByPk.mockReset().mockImplementation(async id => user(Number(id)));
});
afterAll(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
});

test.each([['ordinary', { id: 2 }, false, null], ['impersonated', { id: 2, impersonatedBy: 1 }, true, 1]])(
    'W01/W05/W06/W13 %s authentication installs the expected own descriptor', async (_name, claims, isImpersonated, originalActorId) => {
        const { req, next } = await authenticate(reqFor(claims));
        expect(next).toHaveBeenCalledTimes(1);
        expect(Object.hasOwn(req, 'authContext')).toBe(true);
        expect(Object.getOwnPropertyDescriptor(req, 'authContext')).toEqual({
            writable: false, configurable: false, enumerable: true, value: req.authContext
        });
        expect(req.authContext).toEqual({ isImpersonated, originalActorId, effectiveUserId: 2,
            impersonationTokenVersion: isImpersonated ? 1 : null, requestId: expect.any(String) });
        expect(Object.isFrozen(req.authContext)).toBe(true);
        expect(Object.keys(req)).toContain('authContext');
        expect(req.user.id).toBe(2);
    }
);

test('W02 non-strict assignment cannot replace the binding', async () => {
    const { req } = await authenticate(); const original = req.authContext;
    Function('req', 'req.authContext = { originalActorId: 99 };')(req);
    expect(req.authContext).toBe(original);
    expect(Reflect.set(req, 'authContext', {})).toBe(false);
});
test('W02 strict assignment throws and preserves the binding', async () => {
    const { req } = await authenticate(); const original = req.authContext;
    expect(() => Function('req', '"use strict"; req.authContext = {};')(req)).toThrow(TypeError);
    expect(req.authContext).toBe(original);
});
test('W03 non-strict deletion and property redefinition cannot remove/replace context', async () => {
    const { req } = await authenticate(); const original = req.authContext;
    expect(Function('req', 'return delete req.authContext;')(req)).toBe(false);
    expect(Reflect.deleteProperty(req, 'authContext')).toBe(false);
    expect(() => Object.defineProperty(req, 'authContext', { value: {} })).toThrow(TypeError);
    expect(req.authContext).toBe(original);
});
test('W03 strict deletion throws without deleting context', async () => {
    const { req } = await authenticate(); const original = req.authContext;
    expect(() => Function('req', '"use strict"; delete req.authContext;')(req)).toThrow(TypeError);
    expect(req.authContext).toBe(original);
});
test('W04 strict and non-strict field mutation preserve all frozen scalars', async () => {
    const { req } = await authenticate(reqFor({ id: 2, impersonatedBy: 1 }));
    const snapshot = { ...req.authContext };
    Function('context', 'context.originalActorId = 99; delete context.requestId;')(req.authContext);
    expect(() => Function('context', '"use strict"; context.effectiveUserId = 99;')(req.authContext)).toThrow(TypeError);
    expect(() => Function('context', '"use strict"; delete context.requestId;')(req.authContext)).toThrow(TypeError);
    expect(req.authContext).toEqual(snapshot);
});
test('W07 direct duplicate binding rejects even a different valid frozen context', async () => {
    const { req } = await authenticate(); const original = req.authContext;
    expect(() => bindAuthContext(req, createAuthContext({ id: 1 }, 1))).toThrow('Authorization data unavailable');
    expect(req.authContext).toBe(original);
});
test('W07 repeated authentication fails closed before any second identity lookup', async () => {
    const req = reqFor(); await authenticate(req); const original = req.authContext;
    const result = await authenticate(req);
    expect(result.res.status).toHaveBeenCalledWith(503);
    expect(result.res.json).toHaveBeenCalledWith({ message: 'Authorization data unavailable' });
    expect(result.next).not.toHaveBeenCalled();
    expect(User.findByPk).toHaveBeenCalledTimes(1);
    expect(req.authContext).toBe(original); expect(req.user.id).toBe(2);
});
test.each([null, '1', {}, 2])('W08 malformed impersonation claim %p creates no binding', async impersonatedBy => {
    const { req, res, next } = await authenticate(reqFor({ id: 2, impersonatedBy }));
    expect(res.status).toHaveBeenCalledWith(401); expect(next).not.toHaveBeenCalled();
    expect(Object.hasOwn(req, 'authContext')).toBe(false); expect(req.user).toBeUndefined();
});
test.each(['missing', 'invalid', 'expired', 'database', 'inactive', 'unresolved'])(
    'W09 %s authentication failure installs no trusted context', async kind => {
        const req = reqFor({ id: 2 }, kind === 'expired' ? { expiresIn: -1 } : {});
        if (kind === 'missing') req.header = () => null;
        if (kind === 'invalid') req.header = () => 'Bearer INVALID-SYNTHETIC';
        if (kind === 'database') User.findByPk.mockRejectedValue(new Error('Synthetic unavailable'));
        if (kind === 'inactive') User.findByPk.mockResolvedValue({ ...user(2), isActive: false });
        if (kind === 'unresolved') User.findByPk.mockResolvedValue({ ...user(2), role: undefined });
        const { res, next } = await authenticate(req);
        const expected = ['database', 'unresolved'].includes(kind) ? 503 : kind === 'inactive' ? 403 : 401;
        expect(res.status).toHaveBeenCalledWith(expected); expect(next).not.toHaveBeenCalled();
        expect(Object.hasOwn(req, 'authContext')).toBe(false); expect(req.user).toBeUndefined();
    }
);
test('W09 configurable pre-existing accessor is cleared without invoking its getter', async () => {
    const req = { header: () => null }, getter = jest.fn(() => ({ originalActorId: 99 }));
    Object.defineProperty(req, 'authContext', { configurable: true, get: getter });
    const { res, next } = await authenticate(req);
    expect(res.status).toHaveBeenCalledWith(401); expect(next).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled(); expect(Object.hasOwn(req, 'authContext')).toBe(false);
});
test('W07 configurable pre-existing value is replaced only by successful verified identity', async () => {
    const req = reqFor(); req.authContext = { originalActorId: 99 };
    const { next } = await authenticate(req);
    expect(next).toHaveBeenCalledTimes(1); expect(req.authContext.originalActorId).toBeNull();
    expect(Object.getOwnPropertyDescriptor(req, 'authContext').configurable).toBe(false);
});
test('W07 locked pre-existing accessor is rejected without invoking it or looking up a user', async () => {
    const req = reqFor(), getter = jest.fn();
    Object.defineProperty(req, 'authContext', { get: getter, configurable: false });
    const { res, next } = await authenticate(req);
    expect(res.status).toHaveBeenCalledWith(503); expect(next).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled(); expect(User.findByPk).not.toHaveBeenCalled();
});
test('W07 inherited context is rejected without invoking an inherited getter', async () => {
    const prototype = {}, getter = jest.fn();
    Object.defineProperty(prototype, 'authContext', { get: getter });
    const req = Object.assign(Object.create(prototype), reqFor());
    const { res, next } = await authenticate(req);
    expect(res.status).toHaveBeenCalledWith(503); expect(next).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled(); expect(User.findByPk).not.toHaveBeenCalled();
});
test('W09 non-extensible request fails safely without partial initialization', async () => {
    const req = Object.preventExtensions(reqFor()); const { res, next } = await authenticate(req);
    expect(res.status).toHaveBeenCalledWith(503); expect(next).not.toHaveBeenCalled();
    expect(Object.hasOwn(req, 'authContext')).toBe(false); expect(User.findByPk).not.toHaveBeenCalled();
});
test('W09 non-extensible request still clears a removable stale context before rejection', async () => {
    const req = reqFor(); req.authContext = { originalActorId: 99 }; Object.preventExtensions(req);
    const { res, next } = await authenticate(req);
    expect(res.status).toHaveBeenCalledWith(503); expect(next).not.toHaveBeenCalled();
    expect(Object.hasOwn(req, 'authContext')).toBe(false);
});
test('W07 locked frozen lookalike cannot be adopted as an authenticated binding', async () => {
    const req = reqFor();
    Object.defineProperty(req, 'authContext', { value: createAuthContext({ id: 1 }, 1), writable: false, configurable: false });
    const { res, next } = await authenticate(req);
    expect(res.status).toHaveBeenCalledWith(503); expect(next).not.toHaveBeenCalled();
    expect(User.findByPk).not.toHaveBeenCalled(); expect(req.user).toBeUndefined();
});
test('W09 installation failure after database resolution still prevents downstream execution', async () => {
    const req = reqFor();
    User.findByPk.mockImplementation(async () => { Object.preventExtensions(req); return user(2); });
    const { res, next } = await authenticate(req);
    expect(res.status).toHaveBeenCalledWith(503); expect(next).not.toHaveBeenCalled();
    expect(Object.hasOwn(req, 'authContext')).toBe(false); expect(req.user).toBeUndefined();
});
test('W11 signed Admin claims and original Admin attribution cannot elevate target permissions', async () => {
    const { req, next } = await authenticate(reqFor({ id: 2, impersonatedBy: 1, role: 'Admin', permissions: ['manage_roles'] }));
    expect(next).toHaveBeenCalledTimes(1); expect(req.user.role).toBe('Waiter');
    const res = response(), allowed = jest.fn(); authorize('manage_roles')(req, res, allowed);
    expect(res.status).toHaveBeenCalledWith(403); expect(allowed).not.toHaveBeenCalled();
});
test('W11 ordinary database Admin keeps legitimate authorization', async () => {
    const { req } = await authenticate(reqFor({ id: 1 })); const next = jest.fn();
    authorize('manage_roles')(req, response(), next);
    expect(next).toHaveBeenCalledTimes(1); expect(req.authContext.isImpersonated).toBe(false);
});
test('W12 parallel requests have independent objects, IDs and immutable bindings', async () => {
    const [one, two] = await Promise.all([authenticate(reqFor()), authenticate(reqFor({ id: 2, impersonatedBy: 1 }))]);
    expect(one.req.authContext).not.toBe(two.req.authContext);
    expect(one.req.authContext.requestId).not.toBe(two.req.authContext.requestId);
    expect(Reflect.set(one.req, 'authContext', two.req.authContext)).toBe(false);
    expect(one.req.authContext.originalActorId).toBeNull(); expect(two.req.authContext.originalActorId).toBe(1);
});
test('W10 actual Express request supports protected context and existing downstream user contract', async () => {
    const app = express(); app.use(express.json());
    app.post('/', verifyToken, authorize('create_order'), (req, res) => {
        expect(Object.isExtensible(req)).toBe(true);
        expect(Object.getOwnPropertyDescriptor(req, 'authContext')).toMatchObject({ writable: false, configurable: false, enumerable: true });
        res.json({ success: true, effectiveId: req.user.id, originalActorId: req.authContext.originalActorId });
    });
    const signed = jwt.sign({ id: 2, impersonatedBy: 1, type: 'staff-impersonation', impersonationTokenVersion: 1 }, secret, { expiresIn: 600 });
    const result = await request(app).post('/?originalActorId=99').set('Authorization', `Bearer ${signed}`)
        .set('X-Original-Actor-Id', '99').send({ authContext: { originalActorId: 99 } });
    expect(result.status).toBe(200); expect(result.body).toEqual({ success: true, effectiveId: 2, originalActorId: 1 });
});
