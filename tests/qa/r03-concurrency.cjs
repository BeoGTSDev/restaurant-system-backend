// Original QA reproduction, now asserting safe serial ordering after BE-005.
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  if (process.env.NODE_ENV !== 'test' || !/^mls_qa_001_[a-f0-9]{16}$/.test(process.env.DB_NAME || '') || process.env.DB_HOST !== '127.0.0.1' || !process.env.MLS_QA_DATA) throw Error('Isolation guard failed');
  const { sequelize, Role, Permission, User } = require('../../src/models');
  const bcrypt = require('bcryptjs');
  const jwt = require('jsonwebtoken');
  const request = require('supertest');
  const app = require('express')();
  app.use(require('express').json());
  app.use('/api/users', require('../../src/routes/userRoutes'));
  app.use('/api/roles', require('../../src/routes/roleRoutes'));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ message: 'Synthetic request failed' }));
  const originalSalt = bcrypt.genSalt;
  let release = () => {};
  try {
    const [[state]] = await sequelize.query("SELECT current_database() db, current_setting('data_directory') dir, inet_server_port() port");
    assert.equal(state.db, process.env.DB_NAME);
    assert.equal(path.resolve(state.dir).toLowerCase(), path.resolve(process.env.MLS_QA_DATA).toLowerCase());
    assert.equal(state.port, +process.env.DB_PORT);
    const hrRole = await Role.create({ name: 'R03-HR' }), rmRole = await Role.create({ name: 'R03-RM' }), ordinary = await Role.create({ name: 'R03-Ordinary' });
    await hrRole.setPermissions(await Permission.findAll({ where: { name: 'manage_users' } }));
    await rmRole.setPermissions(await Permission.findAll({ where: { name: 'manage_roles' } }));
    const adminRole = await Role.findOne({ where: { name: 'Admin' } });
    async function user(name, role) { return User.create({ fullName: name, email: `${name}@example.test`, password: await bcrypt.hash('1234', 4), roleId: role.id }); }
    const hr = await user('r03hr', hrRole), rm = await user('r03rm', rmRole), target = await user('r03target', ordinary);
    const bearer = actor => 'Bearer ' + jwt.sign({ id: actor.id }, process.env.JWT_SECRET, { expiresIn: '5m' });
    let entered;
    const paused = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    bcrypt.genSalt = async (...args) => { entered(); await gate; return originalSalt(...args); };
    const pending = request(app).patch(`/api/users/${target.id}`).set('Authorization', bearer(hr)).send({ pin: '8765' }).then(res => res);
    await Promise.race([paused, new Promise((resolve, reject) => { const timer = setTimeout(() => reject(Error('R03 pause not reached')), 5000); timer.unref(); })]);
    const promotion = request(app).post(`/api/roles/${adminRole.id}/assign-user`).set('Authorization', bearer(rm)).send({ userId: target.id }).then(res => res);
    const deadline = Date.now() + 4000;
    let waiting = false;
    while (Date.now() < deadline) {
      const [[state]] = await sequelize.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1296847669 AND objid=1 AND NOT granted");
      if (state.n > 0) { waiting = true; break; }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(waiting, true, 'Promotion must wait on authorization lock');
    assert.equal((await User.findByPk(target.id)).roleId, ordinary.id);
    release();
    assert.equal((await pending).status, 200);
    assert.equal((await promotion).status, 200);
    const after = await User.findByPk(target.id);
    assert.equal(after.roleId, adminRole.id);
    assert.equal(await bcrypt.compare('8765', after.password), true);
    console.log('R03 REGRESSION PASS: promotion waited; HR PIN write committed before Admin promotion; unsafe original order prevented.');
  } finally { release(); bcrypt.genSalt = originalSalt; await sequelize.close(); }
})().catch(error => { console.error('R03 CHARACTERIZATION FAILURE:', error.name, error.message); process.exitCode = 1; });
