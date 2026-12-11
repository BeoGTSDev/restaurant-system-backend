const assert = require('node:assert/strict');
const path = require('node:path');
const { Client } = require('pg');

(async () => {
  if (process.env.NODE_ENV !== 'test' || !/^mls_qa_001_[a-f0-9]{16}$/.test(process.env.DB_NAME || '') || process.env.DB_HOST !== '127.0.0.1' || !process.env.MLS_QA_DATA) throw Error('Isolation guard failed');
  const observer = new Client({ host: process.env.DB_HOST, port: +process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER });
  await observer.connect();
  const { sequelize, User, Role, Permission } = require('../../src/models');
  const { withRbacTransaction } = require('../../src/services/authorizationTransaction');
  const request = require('supertest'), jwt = require('jsonwebtoken'), bcrypt = require('bcryptjs');
  const app = require('express')();
  app.use(require('express').json());
  app.use('/api/users', require('../../src/routes/userRoutes'));
  app.use('/api/roles', require('../../src/routes/roleRoutes'));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
  const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
  async function deadline(promise, label) {
    let timer;
    try { return await Promise.race([promise, new Promise((resolve, reject) => { timer = setTimeout(() => reject(Error('Deadline: ' + label)), 8000); })]); }
    finally { clearTimeout(timer); }
  }
  async function waitForWaiter() {
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      const result = await observer.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1296847669 AND objid=1 AND NOT granted");
      if (result.rows[0].n > 0) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error('Competing writer did not wait on the authorization advisory lock');
  }
  const bearer = actor => 'Bearer ' + jwt.sign({ id: actor.id }, process.env.JWT_SECRET, { expiresIn: '10m' });
  function call(method, url, actor, body) {
    let req = request(app)[method](url).set('Authorization', bearer(actor));
    if (body !== undefined) req = req.send(body);
    return req.then(res => res);
  }
  let seq = 0, passed = 0;
  async function check(name, fn) { await fn(); passed++; console.log('PASS:', name); }
  let adminRole, admin, hrRole, rmRole, ordinary, hr, rm;
  async function role(grants = []) {
    const value = await Role.create({ name: 'BE005-role-' + ++seq });
    await value.setPermissions(await Permission.findAll({ where: { name: grants } })); return value;
  }
  async function user(roleValue) { const id = ++seq; return User.create({ fullName: 'Synthetic', email: `be005-${id}@example.test`, staffCode: 'Q' + id, roleId: roleValue.id, password: await bcrypt.hash('1234', 4) }); }
  const assign = (target, nextRole, actor = rm) => call('post', `/api/roles/${nextRole.id}/assign-user`, actor, { userId: target.id });
  const reset = target => call('patch', `/api/users/${target.id}`, hr, { pin: '8765' });
  const setPermissions = (targetRole, names) => call('put', `/api/roles/${targetRole.id}/permissions`, rm, { permissions: names });

  // Pause a REAL SQL mutation after it executed but BEFORE its transaction commits.
  // The competitor must appear as an ungranted advisory lock, not merely be slow.
  async function ordered(model, event, matches, first, second, firstStatus, secondStatus, inspect) {
    const entered = deferred(), gate = deferred();
    const name = 'BE005-pause-' + ++seq;
    model.addHook(event, name, async (instance, options) => {
      if (matches(instance, options)) { entered.resolve(); await gate.promise; }
    });
    let one, two;
    try {
      one = first(); await deadline(entered.promise, 'first mutation');
      two = second(); await waitForWaiter();
      // A request blocked on the advisory lock cannot have committed or sent success.
      if (inspect) await inspect();
      gate.resolve();
      assert.equal((await one).status, firstStatus);
      assert.equal((await two).status, secondStatus);
    } finally {
      gate.resolve(); model.removeHook(event, name);
      await Promise.allSettled([one, two].filter(Boolean));
    }
  }
  try {
    const { rows: [state] } = await observer.query("SELECT current_database() db, current_setting('data_directory') dir, inet_server_port() port");
    assert.equal(state.db, process.env.DB_NAME); assert.equal(state.port, +process.env.DB_PORT);
    assert.equal(path.resolve(state.dir).toLowerCase(), path.resolve(process.env.MLS_QA_DATA).toLowerCase());
    adminRole = await Role.findOne({ where: { name: 'Admin' } });
    assert.ok(adminRole); // Schema/data were initialized by the guarded acceptance process.
    hrRole = await role(['manage_users']); rmRole = await role(['manage_roles']); ordinary = await role();
    admin = await user(adminRole); hr = await user(hrRole); rm = await user(rmRole);
    await check('C01 HR reset commits BEFORE competing promotion', async () => {
      const target = await user(ordinary);
      await ordered(User, 'afterUpdate', instance => instance.id === target.id && instance.changed('password'),
        () => reset(target), () => assign(target, adminRole), 200, 200,
        async () => assert.equal((await User.findByPk(target.id)).roleId, ordinary.id));
      const after = await User.findByPk(target.id); assert.equal(after.roleId, adminRole.id); assert.equal(await bcrypt.compare('8765', after.password), true);
    });
    await check('C01 promotion commits FIRST; queued HR reset denied', async () => {
      const target = await user(ordinary);
      await ordered(User, 'afterUpdate', instance => instance.id === target.id && instance.changed('roleId'),
        () => assign(target, adminRole), () => reset(target), 200, 403);
      assert.equal(await bcrypt.compare('1234', (await User.findByPk(target.id)).password), true);
    });
    // Pause role-permission writer on its transactional re-read after setPermissions.
    async function permissionFirst(targetRole, names, competing, expected) {
      const entered = deferred(), gate = deferred(), original = Role.findByPk;
      let held = false;
      Role.findByPk = async function (id, options) {
        const result = await original.call(this, id, options);
        if (!held && +id === targetRole.id && options?.transaction && options?.include) { held = true; entered.resolve(); await gate.promise; }
        return result;
      };
      let one, two;
      try {
        one = setPermissions(targetRole, names); await deadline(entered.promise, 'permission mutation');
        two = competing(); await waitForWaiter(); gate.resolve();
        assert.equal((await one).status, 200); assert.equal((await two).status, expected);
      } finally { gate.resolve(); Role.findByPk = original; await Promise.allSettled([one, two].filter(Boolean)); }
    }
    await check('C02 target custom-role elevation commits first; HR denied', async () => {
      const custom = await role(), target = await user(custom);
      await permissionFirst(custom, ['manage_roles'], () => reset(target), 403);
      assert.equal(await bcrypt.compare('1234', (await User.findByPk(target.id)).password), true);
    });
    await check('C03 actor revocation commits first; pending actor request denied', async () => {
      const actorRole = await role(['manage_users']), actor = await user(actorRole), target = await user(ordinary);
      await permissionFirst(actorRole, [], () => call('patch', `/api/users/${target.id}`, actor, { pin: '8765' }), 403);
    });
    await check('C04 Admin demotion commits first; old JWT cannot write privileged target', async () => {
      const actor = await user(adminRole), target = await user(adminRole);
      await ordered(User, 'afterUpdate', instance => instance.id === actor.id,
        () => assign(actor, ordinary), () => call('patch', `/api/users/${target.id}`, actor, { fullName: 'Forbidden' }), 200, 403);
      assert.equal((await User.findByPk(target.id)).fullName, 'Synthetic');
    });
    await check('C05 writer commits before custom-role revocation; next same-JWT write denied', async () => {
      const actorRole = await role(['manage_users']), actor = await user(actorRole), target = await user(ordinary);
      const bearerValue = bearer(actor);
      const write = () => request(app).patch(`/api/users/${target.id}`).set('Authorization', bearerValue).send({ fullName: 'Authorized' }).then(res => res);
      await ordered(User, 'afterUpdate', instance => instance.id === target.id, write, () => setPermissions(actorRole, []), 200, 200);
      assert.equal((await write()).status, 403);
    });
    await check('C06 conflicting assignments serialize; unauthorized actor cannot assign', async () => {
      const target = await user(ordinary), another = await role();
      await ordered(User, 'afterUpdate', instance => instance.id === target.id && instance.roleId === hrRole.id,
        () => assign(target, hrRole), () => assign(target, another), 200, 200);
      assert.equal((await User.findByPk(target.id)).roleId, another.id);
      assert.equal((await assign(target, adminRole, hr)).status, 403);
    });
    await check('C07 promotion-first denies concurrent activation, deactivation and deletion', async () => {
      for (const operation of ['activate', 'deactivate', 'delete']) {
        const target = await user(ordinary);
        if (operation === 'activate') await target.update({ isActive: false });
        await ordered(User, 'afterUpdate', instance => instance.id === target.id && instance.changed('roleId'),
          () => assign(target, adminRole),
          () => operation !== 'delete' ? call('patch', `/api/users/${target.id}/status`, hr, { isActive: operation === 'activate' }) : call('delete', `/api/users/${target.id}`, hr), 200, 403);
        const after = await User.findByPk(target.id); assert.ok(after); assert.equal(after.isActive, operation !== 'activate');
      }
    });
    await check('C08 overlapping role and user paths have one deterministic lock order', async () => {
      const target = await user(ordinary);
      await ordered(Role, 'afterUpdate', instance => instance.id === ordinary.id,
        () => call('put', `/api/roles/${ordinary.id}`, rm, { label: 'Edited label' }), () => reset(target), 200, 200);
    });
    await check('C09 real SQL error after UPDATE rolls back protected write and releases lock', async () => {
      const target = await user(ordinary), name = 'BE005-rollback';
      User.addHook('afterUpdate', name, async (instance, options) => { if (instance.id === target.id) await sequelize.query('SELECT 1 / 0', { transaction: options.transaction }); });
      try { assert.equal((await reset(target)).status, 503); }
      finally { User.removeHook('afterUpdate', name); }
      assert.equal(await bcrypt.compare('1234', (await User.findByPk(target.id)).password), true);
      assert.equal((await reset(target)).status, 200);
    });
    await check('C10 approved HR/RM/Admin workflows and self-service remain compatible', async () => {
      const target = await user(ordinary);
      assert.equal((await call('get', '/api/roles', hr)).status, 200);
      assert.equal((await call('patch', `/api/users/${target.id}`, hr, { roleId: String(ordinary.id), fullName: 'Profile' })).status, 200);
      assert.equal((await call('patch', '/api/users/me/pin', target, { currentPin: '1234', newPin: '4321' })).status, 200);
      assert.equal((await assign(target, ordinary)).status, 200);
      assert.equal((await call('patch', `/api/users/${target.id}`, admin, { fullName: 'Admin edit' })).status, 200);
      const permissionName = 'BE005-permission-' + ++seq;
      const permission = await call('post', '/api/roles/permissions', rm, { name: permissionName });
      assert.equal(permission.status, 201);
      const created = await call('post', '/api/roles', rm, { name: 'BE005-created-' + ++seq });
      assert.equal(created.status, 201);
      assert.equal((await setPermissions({ id: created.body.data.id }, [permissionName])).status, 200);
      assert.equal((await call('delete', `/api/roles/${created.body.data.id}`, rm)).status, 200);
    });
    await check('C11 same JWT observes revoke/grant between requests', async () => {
      const actorRole = await role(['manage_users']), actor = await user(actorRole), target = await user(ordinary), value = bearer(actor);
      const write = () => request(app).patch(`/api/users/${target.id}`).set('Authorization', value).send({ fullName: 'Same JWT' });
      assert.equal((await write()).status, 200); await setPermissions(actorRole, []);
      assert.equal((await write()).status, 403); await setPermissions(actorRole, ['manage_users']); assert.equal((await write()).status, 200);
    });
    await check('C12 bounded parallel writes leave consistent state and no leaked transactions', async () => {
      const targets = await Promise.all(Array.from({ length: 4 }, () => user(ordinary)));
      const results = await Promise.all(targets.flatMap(target => [reset(target), assign(target, adminRole), call('patch', `/api/users/${target.id}/status`, hr, { isActive: false })]));
      assert.ok(results.every(res => [200, 403].includes(res.status)));
      for (const target of targets) assert.equal((await User.findByPk(target.id)).roleId, adminRole.id);
      const { rows: [locks] } = await observer.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1296847669 AND objid=1"); assert.equal(locks.n, 0);
      const { rows: [sessions] } = await observer.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction'"); assert.equal(sessions.n, 0);
    });
    await check('Lock timeout returns 409, no partial write; holder rollback releases lock', async () => {
      const target = await user(ordinary), ready = deferred(), release = deferred();
      const holder = withRbacTransaction(async () => { ready.resolve(); await release.promise; });
      try { await ready.promise; assert.equal((await reset(target)).status, 409); assert.equal(await bcrypt.compare('1234', (await User.findByPk(target.id)).password), true); }
      finally { release.resolve(); await holder; }
      assert.equal((await reset(target)).status, 200);
    });
    await check('Conflict SQLSTATE fault injection =>409, rollback, zero automatic retries', async () => {
      for (const code of ['40P01', '40001']) {
        const target = await user(ordinary), name = 'BE005-conflict-' + code;
        let attempts = 0;
        User.addHook('afterUpdate', name, async (instance, options) => {
          if (instance.id === target.id) {
            attempts++;
            await sequelize.query(`DO $$ BEGIN RAISE EXCEPTION 'synthetic conflict' USING ERRCODE = '${code}'; END $$`, { transaction: options.transaction });
          }
        });
        try { assert.equal((await reset(target)).status, 409); }
        finally { User.removeHook('afterUpdate', name); }
        assert.equal(attempts, 1);
        assert.equal(await bcrypt.compare('1234', (await User.findByPk(target.id)).password), true);
      }
    });
    await check('Role-permission SQL failure rolls back join-table deletion and insertion', async () => {
      const custom = await role(['manage_users']), original = Role.findByPk;
      Role.findByPk = async function(id, options) {
        const result = await original.call(this, id, options);
        if (+id === custom.id && options?.transaction && options?.include) await sequelize.query('SELECT 1 / 0', { transaction: options.transaction });
        return result;
      };
      try { assert.equal((await setPermissions(custom, ['manage_roles'])).status, 503); }
      finally { Role.findByPk = original; }
      const after = await Role.findByPk(custom.id, { include: ['Permissions'] });
      assert.deepEqual(after.Permissions.map(permission => permission.name), ['manage_users']);
    });
    console.log('POSTGRES CONCURRENCY:', passed, 'groups PASS; no unsafe R03 outcome');
  } finally { await observer.end(); await sequelize.close(); }
})().catch(error => { console.error('CONCURRENCY FAILURE:', error.name, error.message); process.exitCode = 1; });
