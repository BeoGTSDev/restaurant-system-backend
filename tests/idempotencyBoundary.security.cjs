const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { projectUserAssociations } = require('./helpers/associationSnapshot.cjs');

// Load the real server registration, selected routers, authentication,
// authorization, business-day guard, error handler and idempotency middleware.
// Express transport/body parsing, controllers and persistence are test doubles:
// this verifies registration/dispatch order, not HTTP or PostgreSQL integration.
function fixture() {
    const root = path.resolve(__dirname, '..');
    const records = new Map();
    const calls = new Map();
    const state = { records, calls, lookups: 0, actors: new Map(), open: true, behavior: {}, failUpdate: false,
        cachedPermissions: ['create_order', 'manage_roles'], cacheReads: 0 };
    const permissionNames = require('../src/config/roleAccess').PERMISSIONS.map(([name]) => name);
    for (const id of [1, 2, 3]) state.actors.set(id, { id, isActive: true, name: 'Staff', permissions: id === 3 ? ['view_dashboard'] : [...permissionNames] });
    const pass = (_req, _res, next) => next();
    function router() {
        const result = { stack: [], locals: {} };
        for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
            result[method] = (url, ...handlers) => result.stack.push({ method: method.toUpperCase(), url, handlers });
        }
        result.use = (...handlers) => {
            const prefix = typeof handlers[0] === 'string' ? handlers.shift() : '';
            result.stack.push({ prefix, handlers: handlers.flat() });
        };
        return result;
    }
    const express = () => router();
    express.Router = router;
    express.json = express.urlencoded = express.static = () => pass;
    class UniqueConstraintError extends Error {}
    const models = {
        User: { findByPk: async (id, options) => {
            if (state.actorLookupError) throw new Error('Fixture authorization lookup failure');
            const actor = state.actors.get(Number(id));
            return actor ? projectUserAssociations(actor, { name: actor.name, Permissions: Array.isArray(actor.permissions)
                ? actor.permissions.map(name => ({ name })) : actor.permissions }, options) : null;
        } },
        Role: { findOne: async () => null }, Table: {}, sequelize: {},
        BusinessDay: { findOne: async () => state.open ? { id: 1 } : null },
        IdempotencyRecord: {
            findOne: async ({ where }) => { state.lookups++; return records.get(where.key) || null; },
            create: async data => {
                if (state.failCreate) throw new Error('Fixture storage unavailable');
                if (records.has(data.key)) throw new UniqueConstraintError();
                const record = { ...JSON.parse(JSON.stringify(data)), update: async function (patch) {
                    if (state.beforeUpdate) await state.beforeUpdate();
                    if (state.failUpdate) throw new Error('Fixture storage unavailable');
                    Object.assign(this, JSON.parse(JSON.stringify(patch)));
                } };
                records.set(record.key, record);
                return record;
            },
        },
    };
    function controllerModule(name) {
        return new Proxy({}, { get: (_target, action) => async (req, res, next) => {
            const key = `${name}:${action}`;
            calls.set(key, (calls.get(key) || 0) + 1);
            if (state.behavior[action]) return state.behavior[action](req, res, next);
            if (['login', 'staffLogin', 'impersonateUser', 'createCustomerTableSession'].includes(action)) {
                return res.json({ token: `fixture-only-${calls.get(key)}` });
            }
            if (['createSePayPayment', 'createPosSePayPayment'].includes(action)) {
                return res.json({ data: { clientToken: `fixture-only-${calls.get(key)}` } });
            }
            return res.status(action === 'createOrder' ? 201 : 200).json({ success: true, operation: action, actorId: req.user?.id || null, resultId: calls.get(key) });
        } });
    }
    const selectedRoutes = new Set(['authRoutes', 'userRoutes', 'roleRoutes', 'orderRoutes', 'tablesRoutes', 'orderTransferRoutes', 'systemRoutes', 'paymentRoutes']);
    const loaded = new Map();
    function load(filename) {
        if (loaded.has(filename)) return loaded.get(filename).exports;
        const module = { exports: {} };
        loaded.set(filename, module);
        const scopedRequire = name => {
            if (name === 'express') return express;
            // This dispatcher has no HTTP socket/IP/EventEmitter. Rate-limit
            // transport is exercised by cancellationRoutes.test.js instead.
            if (name === 'express-rate-limit') return () => pass;
            if (name === 'dotenv') return { config() {} };
            if (name === 'helmet' || name === 'cors') return () => pass;
            if (name === 'http') return { createServer: () => ({}) };
            if (name === 'socket.io') return { Server: class { use() {} on() {} } };
            if (name === 'sequelize') return { UniqueConstraintError, DataTypes: {} };
            if (name === 'jsonwebtoken') return { verify: value => {
                const match = /^fixture-actor-(\d+)$/.exec(value);
                if (!match) throw new Error('Invalid fixture authentication');
                return { id: Number(match[1]) };
            } };
            if (!name.startsWith('.')) return require(name);
            const resolved = path.resolve(path.dirname(filename), name);
            const relative = path.relative(root, resolved).replaceAll('\\', '/');
            if (relative === 'src/models' || relative === 'src/models/index') return models;
            if (relative === 'src/config/validateEnv' || relative === 'src/config/swagger') return () => {};
            if (relative === 'src/middleware/requestLogger') return pass;
            if (relative === 'src/middleware/rateLimitMiddleware') return { apiLimiter: pass, authLimiter: pass };
            if (relative === 'src/middleware/validation') return { validateLogin: [], validateRegister: [], validateStaffLogin: [], validateSupervisorCode: [] };
            if (relative === 'src/middleware/customerTableSession') return pass;
            if (relative === 'src/utils/permCache') return { get: () => {
                state.cacheReads++;
                if (state.cacheError) throw new Error('Fixture stale cache unavailable');
                return state.cachedPermissions;
            }, set() {} };
            if (relative === 'src/utils/tableQr') return {};
            if (relative.startsWith('src/controllers/')) return controllerModule(path.basename(relative));
            if (relative.startsWith('src/routes/') && relative !== 'src/routes/index' && !selectedRoutes.has(path.basename(relative))) return router();
            return load(`${resolved}.js`);
        };
        const run = vm.runInNewContext(`(function(require,module,exports,__dirname){${fs.readFileSync(filename, 'utf8')}\n})`, {
            Buffer, console: { log() {}, error() {} }, process: { env: { NODE_ENV: 'test', JWT_SECRET: 'fixture-only' } },
        }, { filename });
        run(scopedRequire, module, module.exports, path.dirname(filename));
        return module.exports;
    }
    const app = load(path.join(root, 'src/server.js'));
    state.idempotency = load(path.join(root, 'src/middleware/idempotency.js'));
    state.app = app;
    state.request = async (method, originalUrl, { actor = 1, key = 'fixture-key', body = {}, headers = {} } = {}) => {
        const requestHeaders = { ...headers };
        if (actor != null) requestHeaders.authorization = `Bearer fixture-actor-${actor}`;
        if (key != null) requestHeaders['idempotency-key'] = key;
        const req = { method, originalUrl, url: originalUrl, path: originalUrl.split('?')[0], body, params: {},
            get: name => requestHeaders[name.toLowerCase()], header: name => requestHeaders[name.toLowerCase()] };
        let finish;
        const done = new Promise(resolve => { finish = resolve; });
        const res = { statusCode: 200, headers: {}, finished: false,
            status(n) { this.statusCode = n; return this; },
            setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
            getHeader(name) { return this.headers[name.toLowerCase()]; },
            json(value) { this.body = JSON.parse(JSON.stringify(value)); this.finished = true; finish(); return this; },
            send(value) { this.body = value; this.finished = true; finish(); return this; },
        };
        async function handlers(list, index, currentPath, error) {
            if (res.finished) return;
            if (index >= list.length) { if (error) throw error; return; }
            const handler = list[index];
            if (handler.stack) return dispatch(handler.stack, 0, currentPath, error);
            if ((handler.length === 4) !== Boolean(error)) return handlers(list, index + 1, currentPath, error);
            let continuation;
            const next = err => { continuation = handlers(list, index + 1, currentPath, err); };
            if (error) await handler(error, req, res, next);
            else await handler(req, res, next);
            await continuation;
        }
        async function dispatch(stack, index, currentPath, error) {
            if (res.finished) return;
            if (index >= stack.length) { if (error) throw error; return; }
            const layer = stack[index];
            if (layer.method) {
                const names = [];
                const expression = layer.url.split('/').map(part => part.startsWith(':') ? (names.push(part.slice(1)), '([^/]+)') : part).join('/');
                const match = new RegExp(`^${expression}/?$`).exec(currentPath);
                if (error || layer.method !== method || !match) return dispatch(stack, index + 1, currentPath, error);
                req.params = Object.fromEntries(names.map((name, i) => [name, match[i + 1]]));
                try { await handlers(layer.handlers, 0, currentPath); }
                catch (err) { return dispatch(stack, index + 1, currentPath, err); }
            } else {
                if (layer.prefix && currentPath !== layer.prefix && !currentPath.startsWith(`${layer.prefix}/`)) return dispatch(stack, index + 1, currentPath, error);
                try { await handlers(layer.handlers, 0, currentPath.slice(layer.prefix.length) || '/', error); }
                catch (err) { return dispatch(stack, index + 1, currentPath, err); }
                if (error && layer.handlers.some(handler => handler.length === 4)) return;
            }
            if (!res.finished) return dispatch(stack, index + 1, currentPath, error);
        }
        // Dispatch errors through the real registered error handler, like Express.
        // A delayed res.json may still be persisting completion when dispatch returns.
        await dispatch(app.stack, 0, req.path);
        let timer;
        try { await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Fixture response did not finish')), 1500); })]); }
        finally { clearTimeout(timer); }
        return res;
    };
    return state;
}

const ORDER = '/api/orders/create';
const PAY = '/api/orders/table/7/pay';
const callCount = (f, action) => [...f.calls].filter(([name]) => name.endsWith(`:${action}`)).reduce((n, [, count]) => n + count, 0);

test('server has no global idempotency; eleven guarded definitions plus one transfer alias register it', () => {
    const f = fixture();
    let count = 0;
    for (const layer of f.app.stack) {
        assert.ok(!layer.handlers.includes(f.idempotency));
        for (const child of layer.handlers.filter(handler => handler.stack)) {
            for (const route of child.stack) {
                const index = route.handlers.indexOf(f.idempotency);
                if (index < 0) continue;
                count++;
                assert.ok(index >= 2, `${layer.prefix}${route.url} must authenticate and authorize first`);
                assert.equal(route.handlers[0].name, 'verifyToken');
            }
        }
    }
    assert.equal(count, 12);
});

test('unauthenticated/invalid/disabled/unauthorized requests never query the cache', async () => {
    const f = fixture();
    await f.request('POST', ORDER);
    const before = f.lookups;
    assert.equal((await f.request('POST', ORDER, { actor: null })).statusCode, 401);
    assert.equal((await f.request('POST', ORDER, { actor: null, headers: { authorization: 'Bearer invalid-fixture' } })).statusCode, 401);
    assert.equal((await f.request('POST', ORDER, { actor: 3 })).statusCode, 403);
    f.actors.get(1).isActive = false;
    assert.equal((await f.request('POST', ORDER)).statusCode, 403);
    assert.equal(f.lookups, before);
});

test('permission revocation is checked before replay using current actor data', async () => {
    const f = fixture();
    await f.request('POST', ORDER);
    f.actors.get(1).permissions = ['view_dashboard'];
    const before = f.lookups;
    assert.equal((await f.request('POST', ORDER)).statusCode, 403);
    assert.equal(f.lookups, before);
});

test('F01: fresh [] overrides stale grants and blocks cached 201 replay', async () => {
    const f = fixture();
    assert.equal((await f.request('POST', ORDER)).statusCode, 201);
    f.actors.get(1).permissions = [];
    const before = f.lookups;
    const revoked = await f.request('POST', ORDER);
    assert.equal(revoked.statusCode, 403);
    assert.equal(revoked.body.resultId, undefined);
    assert.equal(f.lookups, before);
    assert.equal(f.cacheReads, 0);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('legacy cache failures cannot replace current grants or deny legitimate resolved access', async () => {
    const f = fixture();
    f.cacheError = true;
    assert.equal((await f.request('POST', ORDER)).statusCode, 201);
    assert.equal((await f.request('POST', ORDER)).statusCode, 201);
    assert.equal(f.cacheReads, 0);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('authorization lookup failures stop before idempotency replay', async () => {
    const f = fixture();
    await f.request('POST', ORDER);
    const before = f.lookups;
    f.actorLookupError = true;
    assert.equal((await f.request('POST', ORDER)).statusCode, 503);
    assert.equal(f.lookups, before);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('role listing keeps the read-only staff-form exception without exposing role management', async () => {
    const f = fixture();
    f.actors.get(3).permissions = ['manage_users'];
    assert.equal((await f.request('GET', '/api/roles', { actor: 3 })).statusCode, 200);
    assert.equal((await f.request('GET', '/api/roles/1', { actor: 3 })).statusCode, 403);
    assert.equal((await f.request('POST', '/api/roles/1/assign-user', { actor: 3 })).statusCode, 403);
    f.actors.get(3).permissions = ['Admin'];
    assert.equal((await f.request('GET', '/api/roles', { actor: 3 })).statusCode, 403);
});

for (const permissions of [undefined, null, 'create_order']) {
    test(`missing/malformed authoritative permissions cannot replay: ${JSON.stringify(permissions)}`, async () => {
        const f = fixture();
        await f.request('POST', ORDER);
        f.actors.get(1).permissions = permissions;
        const before = f.lookups;
        assert.equal((await f.request('POST', ORDER)).statusCode, 503);
        assert.equal(f.lookups, before);
    });
}

test('same actor/key/request replays original JSON/status without a second controller execution', async () => {
    const f = fixture();
    const first = await f.request('POST', ORDER, { body: { tableId: 7, items: [{ productId: 1, quantity: 2 }] } });
    const retry = await f.request('POST', ORDER, { body: { items: [{ quantity: 2, productId: 1 }], tableId: 7 } });
    assert.equal(first.statusCode, 201);
    assert.equal(retry.statusCode, 201);
    assert.deepEqual(retry.body, first.body);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('different actors have separate records/results for the same raw key', async () => {
    const f = fixture();
    assert.equal((await f.request('POST', ORDER)).body.actorId, 1);
    assert.equal((await f.request('POST', ORDER, { actor: 2 })).body.actorId, 2);
    assert.equal(f.records.size, 2);
    assert.equal(callCount(f, 'createOrder'), 2);
});

for (const [name, method, url, body] of [
    ['payload', 'POST', ORDER, { tableId: 8 }],
    ['operation/method', 'PUT', PAY, {}],
    ['query', 'POST', `${ORDER}?different=1`, {}],
]) {
    test(`same actor/key with different ${name} is rejected without disclosure/execution`, async () => {
        const f = fixture();
        await f.request('POST', ORDER);
        const res = await f.request(method, url, { body });
        assert.equal(res.statusCode, 409);
        assert.equal(res.body.resultId, undefined);
        assert.equal(callCount(f, 'createOrder'), 1);
        assert.equal(callCount(f, 'payBillByTable'), 0);
    });
}

test('resource IDs and array order/types are fingerprinted', async () => {
    const f = fixture();
    await f.request('PUT', PAY, { body: { items: [1, 2] } });
    assert.equal((await f.request('PUT', '/api/orders/table/8/pay', { body: { items: [1, 2] } })).statusCode, 409);
    assert.equal((await f.request('PUT', PAY, { body: { items: [2, 1] } })).statusCode, 409);
    assert.equal((await f.request('PUT', PAY, { body: { items: ['1', 2] } })).statusCode, 409);
});

for (const [method, url, actor, action] of [
    ['POST', '/api/auth/login', null, 'login'],
    ['POST', '/api/auth/staff-login', null, 'staffLogin'],
    ['POST', '/api/users/5/impersonate', 1, 'impersonateUser'],
    ['POST', '/api/users/create', 1, 'createUser'],
    ['PUT', '/api/roles/5/permissions', 1, 'updateRolePermissions'],
    ['POST', '/api/tables/customer/session', null, 'createCustomerTableSession'],
    ['POST', '/api/payments/sepay/pos/create', 1, 'createPosSePayPayment'],
    ['POST', '/api/payments/sepay/create', null, 'createSePayPayment'],
    ['POST', '/api/payments/sepay/webhook', null, 'handleSePayWebhook'],
]) {
    test(`${url} never uses generic cache, even with a known legacy key`, async () => {
        const f = fixture();
        f.actors.get(1).name = 'Admin';
        f.records.set('fixture-key', { completed: true, statusCode: 200, responseBody: { token: 'legacy-fixture-only' } });
        await f.request(method, url, { actor });
        await f.request(method, url, { actor });
        assert.equal(callCount(f, action), 2);
        assert.equal(f.lookups, 0);
        assert.equal(f.records.size, 1);
    });
}

test('legacy records are blocked, never replayed or silently re-executed', async () => {
    const f = fixture();
    f.records.set('fixture-key', { completed: true, responseBody: { token: 'legacy-fixture-only' } });
    const res = await f.request('POST', ORDER);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.token, undefined);
    assert.equal(callCount(f, 'createOrder'), 0);
});

test('changing only HTTP method on the same eligible path cannot replay another operation', async () => {
    const f = fixture();
    await f.request('POST', ORDER);
    const record = [...f.records.values()][0];
    record.method = 'PUT';
    assert.equal((await f.request('POST', ORDER)).statusCode, 409);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('persisted envelope actor mismatch is rejected even if the key slot is present', async () => {
    const f = fixture();
    await f.request('POST', ORDER);
    [...f.records.values()][0].responseBody.actorId = 2;
    assert.equal((await f.request('POST', ORDER)).statusCode, 409);
});

test('direct middleware use without an authenticated actor cannot look up cached responses', async () => {
    const f = fixture();
    let status;
    const res = { status(value) { status = value; return this; }, json() {} };
    await f.idempotency({ method: 'POST', get: () => 'fixture-key' }, res, () => assert.fail('Must reject'));
    assert.equal(status, 401);
    assert.equal(f.lookups, 0);
});

test('all offline route definitions preserve retry behavior, including the transfer alias', async () => {
    const operations = [
        ['PUT', '/api/tables/7/open'], ['PUT', '/api/tables/7/clean'], ['PUT', '/api/tables/7/transfer'],
        ['POST', '/api/orders/create'], ['POST', '/api/orders/table/7/bill-adjustments'],
        ['PUT', '/api/orders/table/7/pay'], ['PUT', '/api/orders/items/7/status'],
        ['POST', '/api/orders/items/7/cancel'], ['POST', '/api/orders/7/transfer-items'],
        ['POST', '/api/order-transfers/7/transfer-items'], ['POST', '/api/system/business-day/cash-movements'],
    ];
    for (const [method, url] of operations) {
        const f = fixture();
        const first = await f.request(method, url);
        const second = await f.request(method, url);
        assert.ok(first.statusCode >= 200 && first.statusCode < 300, url);
        assert.equal(second.statusCode, first.statusCode, url);
        assert.deepEqual(second.body, first.body, url);
        assert.equal([...f.calls.values()].reduce((total, count) => total + count, 0), 1, url);
    }
});

test('transfer alias is a different request identity and cannot reuse a completed key', async () => {
    const f = fixture();
    await f.request('POST', '/api/orders/7/transfer-items');
    assert.equal((await f.request('POST', '/api/order-transfers/7/transfer-items')).statusCode, 409);
    assert.equal(callCount(f, 'transferItems'), 1);
});

test('parallel same-key requests execute once; pending request gets conflict then can retry', async () => {
    const f = fixture();
    let release, entered;
    const waiting = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    f.behavior.createOrder = async (_req, res) => { entered(); await waiting; res.status(201).json({ orderId: 9 }); };
    const first = f.request('POST', ORDER);
    await started;
    assert.equal((await f.request('POST', ORDER)).statusCode, 409);
    release();
    assert.equal((await first).statusCode, 201);
    assert.equal((await f.request('POST', ORDER)).body.orderId, 9);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('reservation UNIQUE conflict across concurrent lookups is fail-closed', async () => {
    const f = fixture();
    const responses = await Promise.all([f.request('POST', ORDER), f.request('POST', ORDER)]);
    assert.ok(responses.every(res => [201, 409].includes(res.statusCode)));
    assert.equal(callCount(f, 'createOrder'), 1);
    assert.equal(f.records.size, 1);
});

test('expired completion is a tombstone, not permission to run the mutation again', async () => {
    const f = fixture();
    await f.request('POST', ORDER);
    [...f.records.values()][0].responseBody.expiresAt = Date.now() - 1;
    assert.equal((await f.request('POST', ORDER)).statusCode, 409);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('failed business responses are not stored/re-executed with the same key', async () => {
    const f = fixture();
    f.behavior.createOrder = (_req, _res, next) => next(Object.assign(new Error('Fixture failure'), { status: 400 }));
    assert.equal((await f.request('POST', ORDER)).statusCode, 400);
    assert.equal((await f.request('POST', ORDER)).statusCode, 409);
    assert.equal(callCount(f, 'createOrder'), 1);
    assert.equal([...f.records.values()][0].responseBody.body, undefined);
});

test('non-JSON completion leaves a blocking claim', async () => {
    const f = fixture();
    f.behavior.createOrder = (_req, res) => res.send('fixture-only');
    assert.equal((await f.request('POST', ORDER)).statusCode, 200);
    assert.equal((await f.request('POST', ORDER)).statusCode, 409);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('completion persistence failure returns 503 and never releases the reservation', async () => {
    const f = fixture();
    f.failUpdate = true;
    assert.equal((await f.request('POST', ORDER)).statusCode, 503);
    assert.equal((await f.request('POST', ORDER)).statusCode, 409);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('completion is persisted before the successful response is delivered', async () => {
    const f = fixture();
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    f.beforeUpdate = async () => { entered(); await blocked; };
    let delivered = false;
    const first = f.request('POST', ORDER).then(res => { delivered = true; return res; });
    await started;
    assert.equal(delivered, false);
    assert.equal([...f.records.values()][0].completed, false);
    assert.equal((await f.request('POST', ORDER)).statusCode, 409);
    release();
    assert.equal((await first).statusCode, 201);
    assert.equal([...f.records.values()][0].completed, true);
});

test('replay refuses a credential field in persisted response metadata', async () => {
    const f = fixture();
    await f.request('POST', ORDER);
    [...f.records.values()][0].responseBody.body = { data: { accessToken: 'fixture-only' } };
    const retry = await f.request('POST', ORDER);
    assert.equal(retry.statusCode, 409);
    assert.equal(retry.body.data, undefined);
    assert.equal(callCount(f, 'createOrder'), 1);
});

test('reservation storage failure does not execute the controller', async () => {
    const f = fixture();
    f.failCreate = true;
    assert.equal((await f.request('POST', ORDER)).statusCode, 500);
    assert.equal(callCount(f, 'createOrder'), 0);
});

for (const mode of ['nested-token', 'set-cookie', 'authorization']) {
    test(`unexpected sensitive ${mode} is never persisted or replayed`, async () => {
        const f = fixture();
        f.behavior.createOrder = (_req, res) => {
            if (mode !== 'nested-token') res.setHeader(mode, 'fixture-only');
            res.status(201).json(mode === 'nested-token' ? { data: { clientToken: 'fixture-only' } } : { orderId: 9 });
        };
        assert.equal((await f.request('POST', ORDER)).statusCode, 201);
        assert.equal([...f.records.values()][0].responseBody.body, undefined);
        const retry = await f.request('POST', ORDER);
        assert.equal(retry.statusCode, 409);
        assert.equal(retry.getHeader('set-cookie'), undefined);
        assert.equal(retry.getHeader('authorization'), undefined);
    });
}

test('order/payment responses keep their status/body contract and cash retries execute once', async () => {
    const f = fixture();
    f.behavior.payBillByTable = (_req, res) => res.json({ success: true, tableId: '7', receiptNumber: 'FIXTURE-9', totalBill: 100, paymentMethod: 'Cash' });
    const first = await f.request('PUT', PAY, { body: { paymentMethod: 'Cash', cashReceived: 100 } });
    const retry = await f.request('PUT', PAY, { body: { cashReceived: 100, paymentMethod: 'Cash' } });
    assert.equal(retry.statusCode, 200);
    assert.deepEqual(first.body, retry.body);
    assert.equal(callCount(f, 'payBillByTable'), 1);
});

test('requests without a key preserve normal execution', async () => {
    const f = fixture();
    await f.request('POST', ORDER, { key: null });
    await f.request('POST', ORDER, { key: null });
    assert.equal(callCount(f, 'createOrder'), 2);
    assert.equal(f.lookups, 0);
});

test('business-day precondition executes before order cache replay', async () => {
    const f = fixture();
    await f.request('POST', ORDER);
    f.open = false;
    const before = f.lookups;
    assert.equal((await f.request('POST', ORDER)).statusCode, 423);
    assert.equal(f.lookups, before);
});

for (const key of ['contains space', 'x'.repeat(65), 'non-ascii-\u00e9']) {
    test('invalid key format returns 400 without persistence', async () => {
        const f = fixture();
        assert.equal((await f.request('POST', ORDER, { key })).statusCode, 400);
        assert.equal(f.lookups, 0);
    });
}
