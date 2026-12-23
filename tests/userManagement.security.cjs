const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { projectUserAssociations } = require('./helpers/associationSnapshot.cjs');

// Execute the actual routes, middleware and controllers without a database or
// installed dependencies. Only persistence, token verification and hashing are mocked.
function fixture() {
    const roles = new Map([
        [1, { id: 1, name: 'Admin', Permissions: [] }],
        [2, { id: 2, name: 'HR', Permissions: [{ name: 'manage_users' }] }],
        [3, { id: 3, name: 'Waiter', Permissions: [{ name: 'create_order' }] }],
        [4, { id: 4, name: 'CustomAccess', Permissions: [{ name: 'manage_roles' }] }],
        [5, { id: 5, name: 'Basic', Permissions: [] }],
        [6, { id: 6, name: 'AccessManager', Permissions: [{ name: 'manage_users' }, { name: 'manage_roles' }] }],
        [7, { id: 7, name: 'manage_roles', Permissions: [] }],
    ]);
    const writes = [];
    const users = new Map();
    const hashing = { genSalt: async () => 'salt', hash: async () => 'new-hash', compare: async () => true };
    const authentication = { verify: token => ({ id: Number(token) }) };
    let cacheReads = 0;
    function addUser(id, roleId) {
        const user = {
            id, roleId, email: `user${id}@example.test`, staffCode: String(id).padStart(4, '0'),
            fullName: `User ${id}`, password: 'old-hash', isActive: true,
            get role() { return roles.get(this.roleId) || null; },
            async save() { writes.push({ operation: 'save', id: this.id }); },
            async destroy() { writes.push({ operation: 'delete', id: this.id }); },
        };
        users.set(id, user);
        return user;
    }
    addUser(1, 1);
    addUser(2, 2);
    addUser(3, 3);
    addUser(4, 4);
    addUser(5, 5);
    addUser(6, 6);
    addUser(7, 7);
    for (const role of roles.values()) {
        role.setPermissions = async permissions => { writes.push({ operation: 'permissions', roleId: role.id }); role.Permissions = permissions; };
    }
    // Records that can name a staff member; a test adds one to give someone work history.
    const history = [];
    const historyModels = Object.fromEntries(['Order', 'Receipt', 'ShiftRecord', 'PaymentTransaction', 'CashMovement', 'BusinessDay', 'KitchenEvent', 'InventoryMovement', 'OperationalTransfer', 'OrderTransfer', 'Table'].map(name => [name, {
        count: async ({ where }) => history.filter(row => row.model === name && row.field in where && where[row.field] === row.userId).length,
    }]));
    const models = {
        ...historyModels,
        // Unit-only transaction double. Real lock/rollback guarantees are tested
        // independently in tests/qa/concurrency-postgres.cjs.
        sequelize: { transaction: async (_options, work) => work({ fixture: true }), query: async () => [] },
        User: {
            findByPk: async (id, options) => {
                const user = users.get(Number(id));
                if (!user) return null;
                const snapshot = projectUserAssociations(user, user.role, options);
                const fields = ['fullName', 'email', 'staffCode', 'password', 'roleId', 'isActive'];
                const original = Object.fromEntries(fields.map(field => [field, snapshot[field]]));
                snapshot.save = async function (saveOptions) {
                    for (const field of saveOptions?.fields || fields) {
                        if (this[field] !== original[field]) user[field] = this[field];
                    }
                    await user.save(saveOptions);
                };
                snapshot.destroy = async () => { await user.destroy(); users.delete(Number(id)); };
                return snapshot;
            },
            findAll: async () => [],
            findOne: async () => null,
            create: async data => { writes.push({ operation: 'create', ...data }); return { id: 20, ...data }; },
        },
        Role: {
            findByPk: async id => roles.get(Number(id)) || null,
            findOne: async () => null,
        },
        Permission: { findAll: async ({ where }) => where.name.map(name => ({ name })) },
    };
    const registered = [];
    const router = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
        method, (url, ...handlers) => registered.push({ method, url, handlers }),
    ]));
    const cache = new Map();
    const root = path.resolve(__dirname, '..');
    const loaded = new Map();
    function load(filename) {
        if (loaded.has(filename)) return loaded.get(filename).exports;
        const module = { exports: {} };
        loaded.set(filename, module);
        const scopedRequire = name => {
            if (name === 'node:util' || name === 'node:crypto') return require(name);
            if (name === 'express') return { Router: () => router };
            if (name === 'sequelize') return { Op: { not: Symbol('not') }, ValidationError: class ValidationError extends Error {} };
            if (name === 'bcryptjs') return hashing;
            if (name === 'jsonwebtoken') return authentication;
            const resolved = path.resolve(path.dirname(filename), name);
            if (resolved === path.join(root, 'src/models')) return models;
            if (resolved === path.join(root, 'src/utils/permCache')) return {
                get: key => { cacheReads++; return cache.get(key); }, set: (key, value) => cache.set(key, value),
            };
            if (name.startsWith('.')) return load(`${resolved}.js`);
            throw new Error(`Unexpected dependency: ${name}`);
        };
        const wrapper = vm.runInNewContext(
            `(function(require, module, exports) { ${fs.readFileSync(filename, 'utf8')}\n})`,
            { console, process: { env: { JWT_SECRET: 'test-only' } }, Buffer }, { filename },
        );
        wrapper(scopedRequire, module, module.exports);
        return module.exports;
    }
    load(path.join(root, 'src/routes/userRoutes.js'));
    load(path.join(root, 'src/routes/roleRoutes.js'));
    async function request(method, url, actor, body = {}, params = {}) {
        const route = registered.find(entry => entry.method === method && entry.url === url);
        assert.ok(route, `Route exists: ${method} ${url}`);
        const req = {
            body, params,
            header: name => name === 'Authorization' && actor ? `Bearer ${actor}` : undefined,
        };
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(value) { this.body = value; return this; },
        };
        async function run(index) {
            if (index === route.handlers.length) return;
            let continuation;
            await route.handlers[index](req, res, error => {
                if (error) { res.status(error.status || 500).json({ message: error.message }); return; }
                continuation = run(index + 1);
            });
            await continuation;
        }
        try { await run(0); }
        catch (error) { res.status(error.status || 500).json({ message: error.message }); }
        return res;
    }
    return { request, history, users, roles, writes, cache, models, hashing, jwt: authentication,
        auth: load(path.join(root, 'src/middleware/authMiddleware.js')),
        legacyAuthorize: load(path.join(root, 'src/middleware/authorize.js')),
        cacheReadCount: () => cacheReads };
}

const creation = roleId => ({ fullName: 'New staff', email: 'new@example.test', staffCode: '0020', pin: '1234', roleId });

test('Admin can create staff and preserve the response contract', async () => {
    const f = fixture();
    const res = await f.request('post', '/create', 1, creation(3));
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.user.roleId, 3);
    assert.equal(f.writes[0].password, 'new-hash');
});

test('manage_users cannot create an Admin account', async () => {
    const f = fixture();
    const res = await f.request('post', '/create', 2, creation(1));
    assert.equal(res.statusCode, 403);
    assert.equal(f.writes.length, 0);
});

test('manage_users cannot promote itself to Admin', async () => {
    const f = fixture();
    const res = await f.request('patch', '/:id', 2, { roleId: 1 }, { id: 2 });
    assert.equal(res.statusCode, 403);
    assert.equal(f.users.get(2).roleId, 2);
    assert.equal(f.writes.length, 0);
});

for (const target of [1, 4]) {
    for (const [method, url, body] of [
        ['patch', '/:id', { pin: '4321' }],
        ['patch', '/:id', { email: 'takeover@example.test' }],
        ['patch', '/:id/status', { isActive: false }],
        ['delete', '/:id', {}],
    ]) {
        test(`manage_users cannot modify privileged account ${target}: ${method} ${url} ${Object.keys(body)}`, async () => {
            const f = fixture();
            const res = await f.request(method, url, 2, body, { id: target });
            assert.equal(res.statusCode, 403);
            assert.equal(f.writes.length, 0);
            assert.equal(f.users.get(target).password, 'old-hash');
            assert.equal(f.users.get(target).isActive, true);
        });
    }
}

for (const [method, url, body, params] of [
    ['post', '/', { name: 'NewRole' }, {}],
    ['post', '/permissions', { name: 'manage_roles' }, {}],
    ['put', '/:id/permissions', { permissions: ['manage_roles'] }, { id: 2 }],
    ['post', '/:id/assign-user', { userId: 2 }, { id: 1 }],
]) {
    test(`manage_users cannot mutate role/permission configuration: ${method} ${url}`, async () => {
        const f = fixture();
        const res = await f.request(method, url, 2, body, params);
        assert.equal(res.statusCode, 403);
        assert.equal(f.writes.length, 0);
    });
}

test('user management requires authentication and manage_users', async () => {
    const f = fixture();
    assert.equal((await f.request('post', '/create', null, creation(3))).statusCode, 401);
    assert.equal((await f.request('post', '/create', 3, creation(3))).statusCode, 403);
    assert.equal(f.writes.length, 0);
});

test('ordinary management allows profile/PIN/status/delete within the actor permission set', async () => {
    for (const [method, url, body] of [
        ['patch', '/:id', { fullName: 'Updated', email: 'updated@example.test', staffCode: '0050', pin: '4321', roleId: '5' }],
        ['patch', '/:id/status', { isActive: false }],
        ['delete', '/:id', {}],
    ]) {
        const f = fixture();
        const res = await f.request(method, url, 2, body, { id: 5 });
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.equal(f.writes.length, 1);
    }
});

test('deleting someone with work history deactivates the account and keeps it', async () => {
    for (const [model, field] of [['Receipt', 'paidBy'], ['Order', 'createdBy'], ['ShiftRecord', 'cashierId']]) {
        const f = fixture();
        f.history.push({ model, field, userId: 5 });
        const res = await f.request('delete', '/:id', 2, {}, { id: 5 });
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.archived, true);
        assert.equal(f.users.has(5), true);
        assert.equal(f.writes.some(write => write.operation === 'delete'), false);
        assert.equal(f.users.get(5).isActive, false);
    }
});

test('unchanged roleId on self-edit remains compatible with the POS form', async () => {
    const f = fixture();
    const res = await f.request('patch', '/:id', 2, { fullName: 'Updated HR', roleId: '2' }, { id: 2 });
    assert.equal(res.statusCode, 200);
    assert.equal(f.users.get(2).roleId, 2);
});

test('manage_users cannot assign any role on creation, including a new unprivileged role', async () => {
    const f = fixture();
    f.roles.set(100, { id: 100, name: 'NewEmptyRole', Permissions: [] });
    assert.equal((await f.request('post', '/create', 2, creation(100))).statusCode, 403);
    assert.equal(f.writes.length, 0);
});

for (const roleId of [1, 3, 4, 5, 100]) {
    test(`manage_users cannot change its own or another account role to ${roleId}`, async () => {
        for (const target of [2, 5]) {
            const f = fixture();
            f.roles.set(100, { id: 100, name: 'NewCustomRole', Permissions: [{ name: 'cashout' }] });
            // Repeating the current role is not a transition.
            if (target === 5 && roleId === 5) continue;
            assert.equal((await f.request('patch', '/:id', 2, { roleId }, { id: target })).statusCode, 403);
            assert.equal(f.writes.length, 0);
        }
    });
}

test('custom and operational permissions beyond the actor protect target accounts', async () => {
    for (const target of [3, 5]) {
        const f = fixture();
        if (target === 5) f.roles.get(5).Permissions = [{ name: 'new_custom_permission' }];
        assert.equal((await f.request('patch', '/:id', 2, { pin: '4321' }, { id: target })).statusCode, 403);
        assert.equal(f.writes.length, 0);
    }
});

test('missing target permission association fails closed', async () => {
    const f = fixture();
    delete f.roles.get(5).Permissions;
    assert.equal((await f.request('patch', '/:id', 2, { pin: '4321' }, { id: 5 })).statusCode, 403);
    assert.equal(f.writes.length, 0);
});

test('Admin and manage_roles plus manage_users retain role assignment workflows', async () => {
    for (const actor of [1, 6]) {
        const f = fixture();
        assert.equal((await f.request('post', '/create', actor, creation(1))).statusCode, 201);
        assert.equal((await f.request('patch', '/:id', actor, { roleId: 4 }, { id: 5 })).statusCode, 200);
        assert.equal((await f.request('post', '/:id/assign-user', actor, { userId: 5 }, { id: 1 })).statusCode, 200);
        assert.equal(f.users.get(5).roleId, 1);
    }
});

test('manage_roles retains permission configuration through the dedicated endpoint', async () => {
    const f = fixture();
    const res = await f.request('put', '/:id/permissions', 6, { permissions: ['create_order'] }, { id: 5 });
    assert.equal(res.statusCode, 200);
    assert.equal(f.writes[0].operation, 'permissions');
});

test('permission-shaped role names cannot bypass user/role route permission checks', async () => {
    const f = fixture();
    assert.equal((await f.request('post', '/:id/assign-user', 7, { userId: 7 }, { id: 1 })).statusCode, 403);
    assert.equal((await f.request('put', '/:id/permissions', 7, { permissions: ['manage_roles'] }, { id: 7 })).statusCode, 403);
    f.roles.get(7).name = 'manage_users';
    assert.equal((await f.request('patch', '/:id', 7, { pin: '4321' }, { id: 5 })).statusCode, 403);
    assert.equal(f.writes.length, 0);
});

test('revoked permissions are not resurrected by the legacy cache fallback', async () => {
    const f = fixture();
    f.roles.get(2).Permissions = [];
    f.cache.set('HR', ['manage_users', 'manage_roles']);
    assert.equal((await f.request('patch', '/:id', 2, { pin: '4321' }, { id: 5 })).statusCode, 403);
    assert.equal((await f.request('post', '/:id/assign-user', 2, { userId: 2 }, { id: 1 })).statusCode, 403);
    assert.equal(f.writes.length, 0);
});

for (const field of ['permissions', 'permissionIds', 'role', 'isAdmin', 'totpSecret', 'id', 'Permissions']) {
    test(`create/update reject unsupported sensitive field ${field}`, async () => {
        const f = fixture();
        assert.equal((await f.request('post', '/create', 1, { ...creation(5), [field]: ['manage_roles'] })).statusCode, 400);
        assert.equal((await f.request('patch', '/:id', 1, { [field]: ['manage_roles'] }, { id: 5 })).statusCode, 400);
        assert.equal(f.writes.length, 0);
    });
}

for (const invalid of [
    { roleId: null }, { roleId: true }, { roleId: [1] }, { roleId: { id: 1 } },
    { roleId: -1 }, { roleId: 1.5 }, { roleId: '1e0' }, { roleId: '9007199254740993' },
    { isActive: 'false' }, { pin: null }, { pin: ['1234'] }, { pin: '12' },
    { password: '1234', pin: '4321' }, { email: {} },
]) {
    test(`create/update validate sensitive field types: ${JSON.stringify(invalid)}`, async () => {
        const f = fixture();
        assert.equal((await f.request('post', '/create', 1, { ...creation(5), ...invalid })).statusCode, 400);
        assert.equal((await f.request('patch', '/:id', 1, invalid, { id: 5 })).statusCode, 400);
        assert.equal(f.writes.length, 0);
        assert.equal(f.users.get(5).roleId, 5);
    });
}

test('status endpoint rejects smuggled role and permission fields', async () => {
    const f = fixture();
    for (const extra of [{ roleId: 1 }, { permissions: ['manage_roles'] }]) {
        assert.equal((await f.request('patch', '/:id/status', 1, { isActive: true, ...extra }, { id: 5 })).statusCode, 400);
    }
    assert.equal(f.writes.length, 0);
});

test('creation preserves active-account behavior and accepts the password alias', async () => {
    const f = fixture();
    assert.equal((await f.request('post', '/create', 1, { ...creation(5), isActive: false })).statusCode, 400);
    const payload = { ...creation(5), password: '1234', isActive: true };
    delete payload.pin;
    assert.equal((await f.request('post', '/create', 1, payload)).statusCode, 201);
    assert.equal(f.writes[0].isActive, true);
});

test('R01: a permission named Admin grants neither Admin-only access nor self-promotion', async () => {
    const f = fixture();
    f.roles.get(2).Permissions.push({ name: 'Admin' });
    for (const [method, url, body, params] of [
        ['post', '/:id/assign-user', { userId: 2 }, { id: 1 }],
        ['put', '/:id/permissions', { permissions: ['manage_roles'] }, { id: 2 }],
        ['post', '/permissions', { name: 'new_permission' }, {}],
        ['post', '/:id/impersonate', {}, { id: 5 }],
        ['patch', '/:id', { roleId: 1 }, { id: 2 }],
        ['post', '/create', creation(1), {}],
    ]) {
        assert.equal((await f.request(method, url, 2, body, params)).statusCode, 403, url);
    }
    assert.equal(f.users.get(2).roleId, 2);
    assert.equal(f.writes.length, 0);
});

test('Admin with a resolved empty permission array retains its explicit bypass', async () => {
    const f = fixture();
    assert.equal((await f.request('post', '/create', 1, creation(3))).statusCode, 201);
    assert.equal((await f.request('post', '/:id/assign-user', 1, { userId: 5 }, { id: 1 })).statusCode, 200);
});

test('manage_roles alone retains dedicated assignment but cannot use manage_users endpoints', async () => {
    const f = fixture();
    assert.equal((await f.request('post', '/:id/assign-user', 4, { userId: 5 }, { id: 3 })).statusCode, 200);
    assert.equal((await f.request('put', '/:id/permissions', 4, { permissions: ['view_orders'] }, { id: 5 })).statusCode, 200);
    assert.equal((await f.request('post', '/create', 4, creation(3))).statusCode, 403);
});

test('R02: both authorization imports are the same checker and never consult stale cache', async () => {
    const f = fixture();
    assert.equal(f.legacyAuthorize, f.auth.authorize);
    f.cache.set('HR', ['manage_users', 'manage_roles']);
    f.roles.get(2).Permissions = [];
    f.models.Role.findOne = async () => { throw new Error('Must not fallback to role-name lookup'); };
    assert.equal((await f.request('patch', '/:id', 2, { pin: '4321' }, { id: 5 })).statusCode, 403);
    assert.equal((await f.request('post', '/:id/assign-user', 2, { userId: 2 }, { id: 1 })).statusCode, 403);
    assert.equal(f.cacheReadCount(), 0);
    assert.equal(f.writes.length, 0);
});

for (const permissions of [undefined, null, 'manage_roles', ['manage_roles', null]]) {
    test(`unresolved/malformed permission data fails closed: ${JSON.stringify(permissions)}`, () => {
        const f = fixture();
        const req = { user: { role: 'Staff', permissions } };
        const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json() {} };
        f.legacyAuthorize('manage_roles')(req, res, () => assert.fail('Must not authorize'));
        assert.equal(res.statusCode, 503);
    });
}

test('an existing actor without resolved permissions is not implicitly re-authenticated or granted cache access', () => {
    const f = fixture();
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json() {} };
    f.legacyAuthorize('manage_users')({ header: () => 'fixture-only' }, res, () => assert.fail('Must authenticate first'));
    assert.equal(res.statusCode, 401);
});

test('database lookup failure returns 503 and cannot write or reveal access', async () => {
    const f = fixture();
    f.models.User.findByPk = async () => { throw new Error('Fixture database unavailable'); };
    assert.equal((await f.request('post', '/create', 1, creation(3))).statusCode, 503);
    assert.equal(f.writes.length, 0);
});

for (const bad of [undefined, null, 'manage_roles', [null], [{ name: null }]]) {
    test(`unloaded or malformed role Permissions cannot become a grant: ${JSON.stringify(bad)}`, async () => {
        const f = fixture();
        f.roles.get(2).Permissions = bad;
        assert.equal((await f.request('patch', '/:id', 2, { pin: '4321' }, { id: 5 })).statusCode, 503);
        assert.equal(f.writes.length, 0);
    });
}

test('missing referenced role fails closed while a genuinely unassigned user keeps self-service', async () => {
    const f = fixture();
    f.roles.delete(2);
    assert.equal((await f.request('patch', '/:id', 2, { pin: '4321' }, { id: 5 })).statusCode, 503);
    f.users.get(5).roleId = null;
    assert.equal((await f.request('patch', '/me/pin', 5, { currentPin: '1234', newPin: '4321' })).statusCode, 200);
});

test('self-service PIN uses current-PIN verification and permits normal users', async () => {
    const f = fixture();
    assert.equal((await f.request('patch', '/me/pin', 3, { currentPin: '1234', newPin: '4321' })).statusCode, 200);
    assert.equal(f.writes.length, 1);
    f.hashing.compare = async () => false;
    assert.equal((await f.request('patch', '/me/pin', 3, { currentPin: '0000', newPin: '4321' })).statusCode, 403);
    assert.equal(f.writes.length, 1);
});

test('a permission-shaped custom role name has no effective grant and does not invent a hierarchy', async () => {
    const f = fixture();
    assert.equal((await f.request('patch', '/:id', 2, { pin: '4321', roleId: 7 }, { id: 7 })).statusCode, 200);
    assert.equal((await f.request('post', '/:id/assign-user', 7, { userId: 7 }, { id: 1 })).statusCode, 403);
});

test('JWT role/permission claims cannot override the current database account', async () => {
    const f = fixture();
    f.jwt.verify = token => ({ id: Number(token), role: 'Admin', permissions: ['manage_roles'] });
    assert.equal((await f.request('post', '/:id/assign-user', 2, { userId: 2 }, { id: 1 })).statusCode, 403);
    assert.equal(f.users.get(2).roleId, 2);
    assert.equal(f.writes.length, 0);
});

test('missing permission data cannot activate an Admin bypass', () => {
    const f = fixture();
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json() {} };
    f.auth.authorize('manage_roles')({ user: { role: 'Admin' } }, res, () => assert.fail('Must resolve authorization data'));
    assert.equal(res.statusCode, 503);
});

test('O01: user mocks distinguish unloaded role, unloaded permissions and loaded empty permissions', async () => {
    const f = fixture();
    const unloaded = await f.models.User.findByPk(5);
    assert.equal(Object.hasOwn(unloaded, 'role'), false);
    const roleOnly = await f.models.User.findByPk(5, { include: [{ association: 'role' }] });
    assert.equal(roleOnly.role.name, 'Basic');
    assert.equal(Object.hasOwn(roleOnly.role, 'Permissions'), false);
    const full = await f.models.User.findByPk(5, { include: [{ association: 'role', include: [{ association: 'Permissions' }] }] });
    assert.deepEqual(full.role.Permissions, []);
    assert.notEqual(full, f.users.get(5));
    assert.notEqual(full.role, f.roles.get(5));
});
