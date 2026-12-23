// Test file: checks that signed-in staff, guest tables and anonymous callers use separate request limits.
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const secret = 'synthetic-rate-limit-secret';
let app;
beforeEach(() => {
    jest.resetModules();
    process.env.JWT_SECRET = secret;
    app = express();
    app.use(require('../src/middleware/rateLimitMiddleware').apiLimiter);
    app.get('/', (_req, res) => res.sendStatus(200));
});
const limitOf = async headers => (await request(app).get('/').set(headers)).headers['ratelimit-limit'];
const remainingOf = async headers => (await request(app).get('/').set(headers)).headers['ratelimit-remaining'];

test('staff have their own larger allowance', async () => {
    const staff = { Authorization: `Bearer ${jwt.sign({ id: 5 }, secret)}` };
    expect(await limitOf(staff)).toBe('6000');
    expect(await limitOf({})).toBe('1000');
    expect(await remainingOf(staff)).toBe('5998');
});
test('a forged staff token stays in the address bucket', async () => {
    await limitOf({});
    expect(await remainingOf({ Authorization: `Bearer ${jwt.sign({ id: 5 }, 'other-secret')}` })).toBe('998');
});
test('each guest table is counted separately', async () => {
    const table = tableId => ({ 'x-table-session': jwt.sign({ type: 'customer-table', tableId }, secret) });
    await limitOf(table(1));
    expect(await remainingOf(table(2))).toBe('999');
});
