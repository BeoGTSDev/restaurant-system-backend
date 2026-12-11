const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  if (process.env.NODE_ENV !== 'test' || process.env.DB_HOST !== '127.0.0.1' || !/^mls_qa_001_[a-f0-9]{16}$/.test(process.env.DB_NAME || '') || !process.env.MLS_QA_DATA) throw Error('Isolation guard failed');
  const { sequelize, User, Role } = require('../../src/models');
  const request = require('supertest'), jwt = require('jsonwebtoken'), bcrypt = require('bcryptjs');
  const { ValidationError } = require('sequelize');
  const app = require('express')();
  app.use(require('express').json());
  app.use('/api/users', require('../../src/routes/userRoutes'));
  app.use('/api/roles', require('../../src/routes/roleRoutes'));
  app.use(require('../../src/middleware/errorHandler'));
  let serial = 0, passed = 0;
  const prefix = 'F1-' + Date.now();
  const call = (method, url, actor, body) => {
    let req = request(app)[method](url).set('Authorization', 'Bearer ' + jwt.sign({ id: actor.id }, process.env.JWT_SECRET, { expiresIn: '5m' }));
    return (body === undefined ? req : req.send(body)).then(res => res);
  };
  // Capture error logs in memory: test output must never print ORM instances or SQL.
  const logs = [], originalError = console.error, originalLog = console.log;
  async function check(name, work) {
    logs.length = 0;
    console.error = (...args) => logs.push(args);
    console.log = (...args) => logs.push(args);
    try { await work(); passed++; }
    finally { console.error = originalError; console.log = originalLog; }
    console.log('PASS:', name);
  }
  function validation(res) {
    assert.equal(res.status, 400);
    assert.deepEqual(Object.keys(res.body).sort(), ['errors', 'message', 'status', 'success']);
    assert.equal(res.body.success, false); assert.equal(res.body.status, 400); assert.equal(res.body.message, 'Validation error');
    assert.ok(res.body.errors.length > 0);
    for (const item of res.body.errors) assert.deepEqual(Object.keys(item).sort(), ['field', 'message']);
  }
  try {
    const [[state]] = await sequelize.query("SELECT current_database() db, current_setting('data_directory') dir, inet_server_port() port");
    assert.equal(state.db, process.env.DB_NAME); assert.equal(state.port, +process.env.DB_PORT);
    assert.equal(path.resolve(state.dir).toLowerCase(), path.resolve(process.env.MLS_QA_DATA).toLowerCase());
    console.log('F1 ISOLATION VERIFIED: database, data_directory and port match owned cluster');
    const adminRole = await Role.findOne({ where: { name: 'Admin' } }); assert.ok(adminRole);
    const ordinary = await Role.create({ name: prefix });
    async function user(role) { return User.create({ fullName: 'Synthetic F1', email: `${prefix}-${++serial}@example.test`, roleId: role.id, password: await bcrypt.hash('1234', 4) }); }
    const admin = await user(adminRole), target = await user(ordinary);
    await check('F1 invalid email update returns existing validation envelope, no partial profile write', async () => {
      const before = await User.findByPk(target.id);
      const res = await call('patch', `/api/users/${target.id}`, admin, { email: 'invalid-email', fullName: 'Must not persist' });
      validation(res);
      const after = await User.findByPk(target.id); assert.equal(after.email, before.email); assert.equal(after.fullName, before.fullName);
      assert.ok(!JSON.stringify(logs).includes(before.password));
    });
    await check('F1 invalid email creation fails 400 without creating account', async () => {
      const before = await User.count();
      validation(await call('post', '/api/users/create', admin, { fullName: 'Invalid', email: 'invalid-email', roleId: ordinary.id, pin: '1234', staffCode: prefix }));
      assert.equal(await User.count(), before);
    });
    await check('F1 duplicate role constraint retains validation 400 and safe metadata', async () => {
      const before = await Role.count();
      const res = await call('post', '/api/roles', admin, { name: ordinary.name }); validation(res);
      assert.equal(await Role.count(), before);
      const serialized = JSON.stringify({ body: res.body, logs });
      for (const detail of ['INSERT INTO', 'Key (name)', 'original:', 'parent:']) assert.ok(!serialized.includes(detail));
    });
    await check('F1 constraint reclassified to 400 still rolls back an earlier SQL UPDATE', async () => {
      User.addHook('afterUpdate', 'F1-client-error', async (instance, options) => {
        if (instance.id === target.id) await Role.create({ name: ordinary.name }, { transaction: options.transaction });
      });
      try {
        validation(await call('patch', `/api/users/${target.id}`, admin, { fullName: 'Must not persist' }));
      } finally { User.removeHook('afterUpdate', 'F1-client-error'); }
      assert.equal((await User.findByPk(target.id)).fullName, 'Synthetic F1');
      assert.equal(await Role.count({ where: { name: ordinary.name } }), 1);
    });
    await check('F2 rejected metadata cannot reach HTTP/logs or prevent SQL rollback', async () => {
      let invoked = false;
      const reject = () => { invoked = true; throw Error('Rejected method must not execute'); };
      const metadata = { field: 'email', msg: { password: 'F2_NESTED_SENTINEL', toJSON: reject, toString: reject }, message: 'Invalid email' };
      Object.defineProperty(metadata, 'param', { get: reject });
      User.addHook('afterUpdate', 'F2-metadata', instance => {
        if (instance.id === target.id) throw new ValidationError('Validation', [metadata]);
      });
      try {
        const result = await call('patch', `/api/users/${target.id}`, admin, { fullName: 'Must not persist' });
        validation(result);
        assert.deepEqual(result.body.errors, [{ field: 'email', message: 'Invalid email' }]);
        assert.ok(!JSON.stringify({ response: result.body, logs }).includes('F2_NESTED_SENTINEL'));
        assert.equal(invoked, false);
      } finally { User.removeHook('afterUpdate', 'F2-metadata'); }
      assert.equal((await User.findByPk(target.id)).fullName, 'Synthetic F1');
    });
    await check('F1 explicit controller errors retain status and body', async () => {
      const absent = 2000000000;
      const missing = await call('patch', `/api/users/${absent}`, admin, { fullName: 'Missing' });
      assert.equal(missing.status, 404); assert.equal(missing.body.message, 'User not found');
      const body = await call('put', `/api/roles/${ordinary.id}/permissions`, admin, { permissions: 'invalid' });
      assert.equal(body.status, 400); assert.deepEqual(body.body, { message: 'Permissions must be an array of permission names' });
    });
    await check('F1 transactional actor lookup errors remain 503, including typed validation', async () => {
      const original = User.findByPk;
      try {
        for (const failure of [new Error('Synthetic dependency failure'), new ValidationError('Synthetic lookup failure', [])]) {
          User.findByPk = function(id, options) {
            if (options?.transaction && +id === admin.id) return Promise.reject(failure);
            return original.call(this, id, options);
          };
          const result = await call('patch', `/api/users/${target.id}`, admin, { fullName: 'Must not persist' });
          assert.equal(result.status, 503); assert.equal(result.body.message, 'Authorization transaction unavailable');
        }
      } finally { User.findByPk = original; }
      assert.equal((await User.findByPk(target.id)).fullName, 'Synthetic F1');
    });
    await check('F1 unexpected SQL failure rolls back real UPDATE and remains safe 503', async () => {
      User.addHook('afterUpdate', 'F1-sql-error', async (instance, options) => {
        if (instance.id === target.id) await sequelize.query('SELECT 1 / 0', { transaction: options.transaction });
      });
      try {
        const result = await call('patch', `/api/users/${target.id}`, admin, { fullName: 'Must not persist' });
        assert.equal(result.status, 503); assert.equal(result.body.message, 'Authorization transaction unavailable');
        assert.ok(!JSON.stringify(result.body).includes('division by zero'));
      } finally { User.removeHook('afterUpdate', 'F1-sql-error'); }
      assert.equal((await User.findByPk(target.id)).fullName, 'Synthetic F1');
    });
    await check('F1 real FK violation is not mislabeled as validation and rolls back', async () => {
      User.addHook('beforeUpdate', 'F1-fk-error', instance => { if (instance.id === target.id) instance.roleId = 2000000000; });
      try {
        const result = await call('patch', `/api/users/${target.id}`, admin, { fullName: 'Must not persist' });
        assert.equal(result.status, 503); assert.equal(result.body.message, 'Authorization transaction unavailable');
      } finally { User.removeHook('beforeUpdate', 'F1-fk-error'); }
      const after = await User.findByPk(target.id); assert.equal(after.fullName, 'Synthetic F1'); assert.equal(after.roleId, ordinary.id);
    });
    await check('F1 successful role creation/profile edit response contracts unchanged', async () => {
      const created = await call('post', '/api/roles', admin, { name: prefix + '-success' });
      assert.equal(created.status, 201); assert.equal(created.body.success, true); assert.equal(created.body.data.name, prefix + '-success');
      const updated = await call('patch', `/api/users/${target.id}`, admin, { fullName: 'Success', roleId: String(ordinary.id) });
      assert.equal(updated.status, 200); assert.equal(updated.body.success, true); assert.equal(updated.body.message, 'User updated');
      assert.deepEqual(Object.keys(updated.body.user).sort(), ['email', 'fullName', 'id', 'isActive', 'roleId']);
    });
    console.log('F1 POSTGRES ERROR CLASSIFICATION:', passed, 'groups PASS');
  } finally { console.error = originalError; console.log = originalLog; await sequelize.close(); }
})().catch(error => { console.error('F1 FAILURE:', error.name, error.message); process.exitCode = 1; });
