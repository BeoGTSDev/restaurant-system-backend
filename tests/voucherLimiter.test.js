// Test file: a guest cannot try voucher codes one after another.
const express = require('express');
const request = require('supertest');
const { voucherLimiter } = require('../src/middleware/rateLimitMiddleware');

const app = express();
app.use(express.json());
app.post('/voucher', (req, res, next) => {
    req.customerTable = { id: req.body.table, qrSessionVersion: req.body.version || 1 };
    next();
}, voucherLimiter, (req, res) => res.status(req.body.code === 'GOOD' ? 200 : 404).json({}));
const attempt = body => request(app).post('/voucher').send(body).then(res => res.status);

test('five wrong codes block that table until staff open it again', async () => {
    for (let i = 0; i < 5; i += 1) expect(await attempt({ table: 1, code: `BAD${i}` })).toBe(404);
    expect(await attempt({ table: 1, code: 'GOOD' })).toBe(429);
    expect(await attempt({ table: 2, code: 'GOOD' })).toBe(200);
    expect(await attempt({ table: 1, version: 2, code: 'GOOD' })).toBe(200);
});

test('accepted codes do not use up attempts', async () => {
    for (let i = 0; i < 7; i += 1) expect(await attempt({ table: 3, code: 'GOOD' })).toBe(200);
});
