// Test file: failed logins are counted per real account and per address.
const express = require('express');
const request = require('supertest');

let app;
beforeEach(() => {
    jest.resetModules();
    const { authLimiter } = require('../src/middleware/rateLimitMiddleware');
    app = express();
    app.use(express.json());
    const reply = (req, res) => res.status(req.body.pin === '1234' ? 200 : 401).json({});
    app.post('/login', authLimiter, reply);
    app.post('/staff-login', authLimiter, reply);
});
const attempt = (body, path = '/staff-login') => request(app).post(path).send(body).then(res => res.status);

test('an unrelated email field does not reset the staff-login limit', async () => {
    for (let i = 0; i < 5; i += 1) expect(await attempt({ staffCode: '0002', pin: '0000', email: `x${i}@x.co` })).toBe(401);
    expect(await attempt({ staffCode: ' 0002 ', pin: '1234', email: 'new@x.co' })).toBe(429);
    expect(await attempt({ staffCode: '0003', pin: '1234' })).toBe(200);
});

test('another spelling of the same address does not reset the limit', async () => {
    for (let i = 0; i < 5; i += 1) expect(await attempt({ staffCode: '0002', pin: '0000' })).toBe(401);
    for (const path of ['/Staff-Login', '/staff-login/', '/STAFF-LOGIN/']) {
        expect(await attempt({ staffCode: '0002', pin: '1234' }, path)).toBe(429);
    }
});

test('a list of staff codes is refused before the account lookup', async () => {
    const { validateStaffLogin, validateSupervisorCode } = require('../src/middleware/validation');
    app.post('/check', ...validateStaffLogin, (req, res) => res.json({}));
    app.post('/supervisor', ...validateSupervisorCode, (req, res) => res.json({}));
    app.use((err, req, res, next) => res.status(err.status).json({})); // eslint-disable-line no-unused-vars
    expect(await attempt({ staffCode: ['0002', 'x'], pin: '1234' }, '/check')).toBe(400);
    expect(await attempt({ staffCode: ['0002', 'x'] }, '/supervisor')).toBe(400);
    expect(await attempt({ staffCode: '0002', pin: '1234' }, '/check')).toBe(200);
    expect(await attempt({ staffCode: ' 0002 ' }, '/supervisor')).toBe(200);
});

test('one address cannot keep trying different accounts', async () => {
    for (let i = 0; i < 30; i += 1) expect(await attempt({ staffCode: `9${i}`, pin: '0000' })).toBe(401);
    expect(await attempt({ staffCode: '0003', pin: '0000' })).toBe(429);
    expect(await attempt({ email: 'a@x.co', pin: '1234' }, '/login')).toBe(200);
});
