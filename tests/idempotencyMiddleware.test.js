const crypto = require('node:crypto');
jest.mock('../src/models', () => ({
    IdempotencyRecord: {
        findOne: jest.fn(),
        create: jest.fn(),
    },
}));

const { IdempotencyRecord } = require('../src/models');
const idempotency = require('../src/middleware/idempotency');

// Function: runs the response step and returns its result to the caller.
const response = () => ({
    statusCode: 200,
    status: jest.fn(function status(code) { this.statusCode = code; return this; }),
    json: jest.fn(function json(body) { this.body = body; return this; }),
    getHeader: jest.fn(() => undefined),
});

describe('idempotency middleware', () => {
    beforeEach(() => jest.clearAllMocks());

    it('replays a completed mutation without invoking the controller', async () => {
        const fingerprint = crypto.createHash('sha256')
            .update('{"body":null,"method":"POST","path":"/api/orders/create"}').digest('hex');
        IdempotencyRecord.findOne.mockResolvedValue({
            method: 'POST', path: '/api/orders/create', completed: true, statusCode: 201,
            responseBody: { version: 'MLS-IDEMPOTENCY-2', actorId: 1, fingerprint,
                expiresAt: Date.now() + 60000, state: 'complete', body: { id: 42 } },
        });
        const req = { user: { id: 1 }, method: 'POST', originalUrl: '/api/orders/create', get: () => 'operation-1' };
        const res = response();
        const next = jest.fn();

        await idempotency(req, res, next);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith({ id: 42 });
        expect(next).not.toHaveBeenCalled();
    });

    it('records a successful response for later replay', async () => {
        const record = { update: jest.fn().mockResolvedValue() };
        IdempotencyRecord.findOne.mockResolvedValue(null);
        IdempotencyRecord.create.mockResolvedValue(record);
        const req = { user: { id: 1 }, method: 'PUT', originalUrl: '/api/tables/1/open', get: () => 'operation-2' };
        const res = response();
        const next = jest.fn();

        await idempotency(req, res, next);
        res.statusCode = 200;
        res.json({ success: true });
        await new Promise(resolve => setImmediate(resolve));

        expect(next).toHaveBeenCalledTimes(1);
        expect(record.update).toHaveBeenCalledWith(expect.objectContaining({
            completed: true, statusCode: 200,
            responseBody: expect.objectContaining({ version: 'MLS-IDEMPOTENCY-2', actorId: 1,
                state: 'complete', body: { success: true } }),
        }));
    });
});
