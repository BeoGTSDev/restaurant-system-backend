const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { Client } = require('pg');

(async () => {
  if (process.env.NODE_ENV !== 'test' || !/^mls_qa_001_[a-f0-9]{16}$/.test(process.env.DB_NAME || '') || process.env.DB_HOST !== '127.0.0.1' || !process.env.MLS_QA_DATA) throw Error('Isolation guard failed');
  const probe = new Client({ host: process.env.DB_HOST, port: +process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER });
  await probe.connect();
  try {
    const { rows: [state] } = await probe.query("SELECT current_database() db, current_setting('data_directory') dir, inet_server_port() port, (SELECT count(*)::int FROM information_schema.tables WHERE table_schema='public') tables");
    assert.equal(state.db, process.env.DB_NAME);
    assert.equal(path.resolve(state.dir).toLowerCase(), path.resolve(process.env.MLS_QA_DATA).toLowerCase());
    assert.equal(state.port, +process.env.DB_PORT);
    assert.equal(state.tables, 0);
    console.log('ISOLATION VERIFIED: owned data_directory, database, port; public tables=0');
  } finally { await probe.end(); }
  // Import actual models and route registrations, without application bootstrap/.env.
  const models = require('../../src/models');
  const { sequelize, Role, Permission, User, Table, IdempotencyRecord } = models;
  const bcrypt = require('bcryptjs');
  const jwt = require('jsonwebtoken');
  const request = require('supertest');
  const app = require('express')();
  app.use(require('express').json());
  app.use('/api/users', require('../../src/routes/userRoutes'));
  app.use('/api/roles', require('../../src/routes/roleRoutes'));
  app.use('/api/tables', require('../../src/routes/tablesRoutes'));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ message: err.status ? err.message : 'Test request failed' }));
  let passed = 0;
  async function check(name, fn) { await fn(); passed++; console.log('PASS:', name); }
  const token = (user, extra = {}) => jwt.sign({ id: user.id, ...extra }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const call = (method, url, user, body, extra = {}) => {
    let req = request(app)[method](url);
    if (user) req = req.set('Authorization', 'Bearer ' + token(user, extra));
    return body === undefined ? req : req.send(body);
  };
  try {
    // Only plain sync on the verified NEW empty database; no bootstrap/migrations/force/alter.
    await sequelize.sync();
    const permissions = {};
    for (const name of ['manage_users', 'manage_roles', 'create_order', 'Admin']) permissions[name] = await Permission.create({ name });
    async function role(name, names = []) { const value = await Role.create({ name }); await value.setPermissions(names.map(n => permissions[n])); return value; }
    const adminRole = await role('Admin');
    const hrRole = await role('HR', ['manage_users']);
    const rmRole = await role('RM', ['manage_roles']);
    const dualRole = await role('Delegated', ['manage_users', 'manage_roles']);
    const emptyRole = await role('Waiter');
    const fakeRole = await role('Custom', ['Admin']);
    const changingRole = await role('Changing');
    let serial = 0;
    async function user(roleValue) { serial++; return User.create({ fullName: 'Synthetic ' + serial, email: `qa${serial}@example.test`, staffCode: String(serial).padStart(4, '0'), password: await bcrypt.hash('1234', 4), roleId: roleValue?.id || null }); }
    const admin = await user(adminRole), hr = await user(hrRole), rm = await user(rmRole), dual = await user(dualRole), waiter = await user(emptyRole), fake = await user(fakeRole), changing = await user(changingRole);
    await check('No token =>401; no grants =>403; trusted Admin with [] =>200', async () => {
      assert.equal((await call('get', '/api/roles')).status, 401);
      assert.equal((await call('get', '/api/roles', waiter)).status, 403);
      assert.equal((await call('get', '/api/roles', admin)).status, 200);
    });
    await check('Permission named Admin and JWT/body spoof cannot grant Admin', async () => {
      assert.equal((await call('get', '/api/roles', fake)).status, 403);
      assert.equal((await call('get', '/api/roles', waiter, undefined, { role: 'Admin', permissions: ['manage_roles'] })).status, 403);
      assert.equal((await call('post', '/api/roles', waiter, { name: 'Admin', role: 'Admin', permissions: ['manage_roles'] })).status, 403);
    });
    await check('HR read-only list exception; detail/write forbidden; RM can list', async () => {
      assert.equal((await call('get', '/api/roles', hr)).status, 200);
      assert.equal((await call('get', `/api/roles/${emptyRole.id}`, hr)).status, 403);
      assert.equal((await call('post', '/api/roles', hr, { name: 'Unauthorized' })).status, 403);
      assert.equal((await call('get', '/api/roles', rm)).status, 200);
    });
    await check('HR profile with unchanged string roleId; response contract', async () => {
      const res = await call('patch', `/api/users/${waiter.id}`, hr, { fullName: 'Edited', roleId: String(emptyRole.id) });
      assert.equal(res.status, 200); assert.equal(res.body.success, true); assert.equal(res.body.user.roleId, emptyRole.id);
    });
    await check('HR cannot self-promote, change role, reset/disable/delete privileged target', async () => {
      for (const [method, url, body] of [['patch', `/api/users/${hr.id}`, { roleId: adminRole.id }], ['patch', `/api/users/${waiter.id}`, { roleId: adminRole.id }], ['patch', `/api/users/${admin.id}`, { pin: '5678' }], ['patch', `/api/users/${admin.id}/status`, { isActive: false }], ['delete', `/api/users/${admin.id}`], ['patch', `/api/users/${rm.id}`, { fullName: 'Forbidden' }]]) assert.equal((await call(method, url, hr, body)).status, 403);
    });
    await check('Create requires dual grants/Admin; RM lacks manage_users; nested injection rejected', async () => {
      const body = { fullName: 'Created', email: 'created@example.test', pin: '1234', roleId: emptyRole.id, staffCode: '9000' };
      assert.equal((await call('post', '/api/users/create', hr, body)).status, 403);
      assert.equal((await call('post', '/api/users/create', rm, body)).status, 403);
      assert.equal((await call('post', '/api/users/create', dual, { ...body, permissions: ['manage_roles'] })).status, 400);
      const res = await call('post', '/api/users/create', dual, body); assert.equal(res.status, 201); assert.equal(res.body.success, true);
      assert.equal((await call('patch', `/api/users/${waiter.id}`, hr, { role: { name: 'Admin' } })).status, 400);
    });
    await check('Delegated role change and dedicated RM assignment work', async () => {
      const target = await user(emptyRole);
      assert.equal((await call('patch', `/api/users/${target.id}`, dual, { roleId: hrRole.id })).status, 200);
      assert.equal((await call('post', `/api/roles/${emptyRole.id}/assign-user`, rm, { userId: target.id })).status, 200);
      assert.equal((await User.findByPk(target.id)).roleId, emptyRole.id);
    });
    await check('Self-service PIN verifies old PIN, changes hash and rejects old PIN', async () => {
      assert.equal((await call('patch', '/api/users/me/pin', waiter, { currentPin: '0000', newPin: '5678' })).status, 403);
      assert.equal((await call('patch', '/api/users/me/pin', waiter, { currentPin: '1234', newPin: '5678' })).status, 200);
      assert.equal(await bcrypt.compare('5678', (await User.findByPk(waiter.id)).password), true);
      assert.equal((await call('patch', '/api/users/me/pin', waiter, { currentPin: '1234', newPin: '9999' })).status, 403);
    });
    await check('HTTP custom-role permission grant/revoke affects same JWT immediately', async () => {
      const bearer = token(changing);
      const access = () => request(app).get('/api/roles').set('Authorization', 'Bearer ' + bearer);
      assert.equal((await access()).status, 403);
      assert.equal((await call('put', `/api/roles/${changingRole.id}/permissions`, rm, { permissions: ['manage_users'] })).status, 200);
      assert.equal((await access()).status, 200);
      assert.equal((await call('put', `/api/roles/${changingRole.id}/permissions`, rm, { permissions: [] })).status, 200);
      assert.equal((await access()).status, 403);
    });
    await check('Promote/demote/disable/delete affect same JWT between requests', async () => {
      const target = await user(emptyRole), bearer = token(target);
      const access = () => request(app).get('/api/roles').set('Authorization', 'Bearer ' + bearer);
      assert.equal((await access()).status, 403);
      await call('post', `/api/roles/${adminRole.id}/assign-user`, rm, { userId: target.id });
      assert.equal((await access()).status, 200);
      await call('post', `/api/roles/${emptyRole.id}/assign-user`, rm, { userId: target.id });
      assert.equal((await access()).status, 403);
      assert.equal((await call('patch', `/api/users/${target.id}/status`, hr, { isActive: false })).status, 200);
      assert.equal((await access()).status, 403);
      await call('patch', `/api/users/${target.id}/status`, hr, { isActive: true });
      assert.equal((await call('delete', `/api/users/${target.id}`, hr)).status, 200);
      assert.equal((await access()).status, 401);
    });
    await check('Real Sequelize distinguishes unloaded/null/empty/populated associations', async () => {
      assert.equal((await User.findByPk(hr.id)).role, undefined);
      assert.equal((await User.findByPk(hr.id, { include: ['role'] })).role.Permissions, undefined);
      const include = [{ association: 'role', include: ['Permissions'] }];
      assert.equal((await User.findByPk(hr.id, { include })).role.Permissions[0].name, 'manage_users');
      assert.deepEqual((await User.findByPk(waiter.id, { include })).role.Permissions, []);
      const orphan = await user(null);
      assert.equal((await User.findByPk(orphan.id, { include })).role, null);
      assert.equal((await call('get', '/api/roles', orphan)).status, 403);
    });
    await check('Lookup errors and missing/malformed associations =>503 (fault injection)', async () => {
      const original = User.findByPk;
      try {
        for (const result of [undefined, { Permissions: undefined }, { Permissions: [{}] }]) {
          User.findByPk = async () => ({ id: hr.id, isActive: true, roleId: hrRole.id, role: result });
          assert.equal((await call('get', '/api/roles', hr)).status, 503);
        }
        User.findByPk = async () => { throw Error('Synthetic lookup outage'); };
        assert.equal((await call('get', '/api/roles', admin)).status, 503);
      } finally { User.findByPk = original; }
    });
    await check('Actual idempotency replay after revocation is denied before cache', async () => {
      await changingRole.setPermissions([permissions.create_order]);
      const table = await Table.create({ name: 'QA table', qrCode: crypto.randomBytes(24).toString('hex') });
      const bearer = token(changing), key = crypto.randomUUID();
      const open = () => request(app).put(`/api/tables/${table.id}/open`).set('Authorization', 'Bearer ' + bearer).set('Idempotency-Key', key).send({ guestCount: 2 });
      assert.equal((await open()).status, 200);
      assert.equal((await open()).status, 200);
      assert.equal(await IdempotencyRecord.count(), 1);
      await changingRole.setPermissions([]);
      assert.equal((await open()).status, 403);
      assert.equal((await Table.findByPk(table.id)).qrSessionVersion, 1);
    });
    console.log(`HTTP/POSTGRES ACCEPTANCE: ${passed} groups PASS`);
  } finally { await sequelize.close(); }
})().catch(error => { console.error('INTEGRATION FAILURE:', error.name, error.message); process.exitCode = 1; });
