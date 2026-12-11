jest.mock('../src/models', () => ({
    User: { findByPk: jest.fn(), findAll: jest.fn() },
    OrderItem: { findByPk: jest.fn(), findAll: jest.fn(), update: jest.fn() }, Order: {}, Table: {}, Product: {}, Category: {},
    ProductIngredient: {}, Ingredient: {}, InventoryMovement: {}, CashMovement: {}, ShiftRecord: {},
    Voucher: {}, Receipt: {}, ReceiptItem: {}, BusinessDay: { findOne: jest.fn() },
    KitchenEvent: { create: jest.fn() }, KitchenBillHistory: {},
    sequelize: { transaction: jest.fn(), query: jest.fn() }
}));
jest.mock('../src/services/cancellationService', () => ({
    ...jest.requireActual('../src/services/cancellationService'), cancelItems: jest.fn()
}));
jest.mock('../src/middleware/idempotency', () => jest.fn((_req, _res, next) => next()));
jest.mock('../src/services/kitchenQueueService', () => ({
    TERMINAL_ITEM_STATUSES: ['Served', 'Cancelled'],
    loadKitchenItems: jest.fn(), snapshotCompletedOrders: jest.fn()
}));
jest.mock('../src/middleware/authMiddleware', () => ({
    authorize: jest.requireActual('../src/middleware/authMiddleware').authorize,
    verifyToken: (req, res, next) => {
        if (!req.header('Authorization')) return res.status(401).json({ message: 'Missing synthetic credential' });
        const id = Number(req.header('x-test-actor') || 1);
        const impersonated = req.header('Authorization') === 'Bearer synthetic-impersonated';
        const payload = impersonated ? { id, impersonatedBy: 99, impersonationTokenVersion: 1 } : { id };
        const context = require('../src/utils/authContext')(payload, id);
        require('../src/utils/authContextBinding').bindAuthContext(req, context);
        req.user = { id, fullName: 'Synthetic Requester', role: 'Waiter',
            permissions: req.header('x-test-permissions') === 'none' ? []
                : ['create_order', 'update_order', 'update_order_status', 'work_kitchen_station', 'manage_expeditor'] };
        next();
    }
}));

// Actual Express routing, controllers, cancellation guard and rate limiters.
// Authentication transport, persistence, cancellation transaction and generic
// idempotency are doubles; no PostgreSQL/concurrency guarantee is asserted here.
let app, http, models, service, idempotency, emit, savedItem;
const body = () => ({ approverStaffCode: 'SYNTHETIC-SUPERVISOR', approverPin: '4826', reason: 'Guest changed order' });
const completed = () => ({
    items: [{ id: 3, orderId: 10, status: 'Cancelled' }],
    notifications: [{ itemId: 3, orderId: 10, tableId: 7, tableName: 'Synthetic table',
        productName: 'Synthetic dish', status: 'Cancelled', note: '', tableRefresh: true }]
});

beforeEach(() => {
    jest.resetModules();
    const express = require('express');
    http = require('supertest');
    models = require('../src/models');
    service = require('../src/services/cancellationService');
    idempotency = require('../src/middleware/idempotency');
    emit = jest.fn();
    savedItem = { id: 3, orderId: 10, status: 'Cancelled', previousStatus: 'Pending', save: jest.fn(),
        order: { id: 10, tableId: 7, table: { name: 'Synthetic table' }, businessDayId: 1 },
        product: { name: 'Synthetic dish' } };
    models.OrderItem.findByPk.mockResolvedValue(savedItem);
    models.OrderItem.findAll.mockResolvedValue([savedItem]);
    models.OrderItem.update.mockResolvedValue([1]);
    service.cancelItems.mockResolvedValue(completed());
    app = express();
    // Simulate a trusted loopback proxy for deterministic synthetic IP buckets.
    app.set('trust proxy', 'loopback');
    app.use(express.json());
    app.use((req, _res, next) => { req.io = { emit }; next(); });
    app.use('/api/orders', require('../src/routes/orderRoutes'));
    app.use('/api/kitchen', require('../src/routes/kitchenRoutes'));
    app.use((error, _req, res, _next) => res.status(error.status || error.statusCode || 500).json({ message: error.message }));
});

function send(method = 'post', path = '/api/orders/items/3/cancel', data = body(), options = {}) {
    let req = http(app)[method](path).send(data);
    if (options.auth !== false) req = req.set('Authorization', options.impersonated ? 'Bearer synthetic-impersonated' : 'Bearer synthetic-ordinary');
    if (options.actor) req = req.set('x-test-actor', String(options.actor));
    if (options.noPermissions) req = req.set('x-test-permissions', 'none');
    if (options.ip) req = req.set('X-Forwarded-For', options.ip);
    return req;
}

const cancellationPaths = [
    ['explicit cancellation', 'post', '/api/orders/items/3/cancel', () => body()],
    ['general status cancellation', 'put', '/api/orders/items/3/status', () => ({ ...body(), status: 'Cancelled' })],
    ['kitchen cancellation', 'post', '/api/kitchen/actions', () => ({ ...body(), action: 'CANCEL', itemIds: [3] })]
];

test.each(cancellationPaths)('%s dispatches to the shared cancellation domain service', async (_name, method, path, payload) => {
    const response = await send(method, path, payload());
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(service.cancelItems).toHaveBeenCalledTimes(1);
    const [req, ids] = service.cancelItems.mock.calls[0];
    expect(ids.map(Number)).toEqual([3]);
    expect(req.authContext).toMatchObject({ effectiveUserId: 1, isImpersonated: false });
    expect(Object.getOwnPropertyDescriptor(req, 'authContext')).toMatchObject({ writable: false, configurable: false });
    expect(req.body.approverPin).toBe('4826');
    expect(JSON.stringify(response.body)).not.toContain('4826');
    expect(emit).toHaveBeenCalledWith('order_item_updated', expect.objectContaining({ itemId: 3, status: 'Cancelled' }));
    expect(savedItem.save).not.toHaveBeenCalled();
});
test('explicit success response retains the established cancellation envelope', async () => {
    const response = await send();
    expect(response.body).toEqual({ success: true, message: 'Order item cancelled',
        data: { id: 3, orderId: 10, status: 'Cancelled' } });
});
test('kitchen success retains its action and updated-count envelope', async () => {
    const response = await send('post', '/api/kitchen/actions', { ...body(), action: 'cancel', itemIds: [3] });
    expect(response.body).toEqual({ success: true, data: { action: 'CANCEL', updated: 1 } });
});
test.each(cancellationPaths)('%s rejects impersonation before idempotency or business execution', async (_name, method, path, payload) => {
    const response = await send(method, path, payload(), { impersonated: true });
    expect(response.status).toBe(403);
    expect(service.cancelItems).not.toHaveBeenCalled();
    expect(idempotency).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
});
test.each(cancellationPaths)('%s does not emit a successful event when approval is denied', async (_name, method, path, payload) => {
    service.cancelItems.mockRejectedValue(Object.assign(new Error('Supervisor approval denied'), { status: 403 }));
    const response = await send(method, path, payload());
    expect(response.status).toBe(403);
    expect(emit).not.toHaveBeenCalled();
    expect(savedItem.save).not.toHaveBeenCalled();
});
test.each(cancellationPaths)('%s does not emit or return success after failed commit', async (_name, method, path, payload) => {
    service.cancelItems.mockRejectedValue(Object.assign(new Error('Cancellation transaction unavailable'), { status: 503 }));
    const response = await send(method, path, payload());
    expect(response.status).toBe(503);
    expect(response.body).not.toHaveProperty('success', true);
    expect(emit).not.toHaveBeenCalled();
});
test('missing authentication cannot call cancellation', async () => {
    expect((await send('post', '/api/orders/items/3/cancel', body(), { auth: false })).status).toBe(401);
    expect(service.cancelItems).not.toHaveBeenCalled();
    expect(idempotency).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
});
test('request-time route permission denial occurs before service and idempotency', async () => {
    expect((await send('post', '/api/orders/items/3/cancel', body(), { noPermissions: true })).status).toBe(403);
    expect(service.cancelItems).not.toHaveBeenCalled();
    expect(idempotency).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
});
test('five failed PIN attempts then 429 cannot be bypassed by unrelated email fields', async () => {
    service.cancelItems.mockRejectedValue(Object.assign(new Error('Supervisor approval denied'), { status: 403 }));
    for (let i = 0; i < 5; i++) {
        expect((await send('post', '/api/orders/items/3/cancel', { ...body(), email: `synthetic${i}@example.test` })).status).toBe(403);
    }
    expect((await send('post', '/api/orders/items/3/cancel', { ...body(), email: 'another@example.test' })).status).toBe(429);
    expect(service.cancelItems).toHaveBeenCalledTimes(5);
    expect(emit).not.toHaveBeenCalled();
});
test('requester limit is shared across cancellation routes and source IP changes', async () => {
    service.cancelItems.mockRejectedValue(Object.assign(new Error('Supervisor approval denied'), { status: 403 }));
    for (let i = 0; i < 5; i++) {
        const [, method, path, payload] = cancellationPaths[i % 3];
        expect((await send(method, path, payload(), { ip: `203.0.113.${10 + i}` })).status).toBe(403);
    }
    expect((await send('post', '/api/kitchen/actions', { ...body(), action: 'CANCEL', itemIds: [3] }, { ip: '203.0.113.90' })).status).toBe(429);
    expect(service.cancelItems).toHaveBeenCalledTimes(5);
});
test('IP limit is shared across changing requester identities', async () => {
    service.cancelItems.mockRejectedValue(Object.assign(new Error('Supervisor approval denied'), { status: 403 }));
    for (let i = 0; i < 5; i++) expect((await send('post', '/api/orders/items/3/cancel', body(), { actor: i + 1 })).status).toBe(403);
    expect((await send('post', '/api/orders/items/3/cancel', body(), { actor: 10 })).status).toBe(429);
    expect(service.cancelItems).toHaveBeenCalledTimes(5);
});
test('successful requests do not consume the failed-PIN attempt allowance', async () => {
    for (let i = 0; i < 6; i++) expect((await send()).status).toBe(200);
    expect(service.cancelItems).toHaveBeenCalledTimes(6);
});
test('status update cannot reopen a Cancelled item', async () => {
    const response = await send('put', '/api/orders/items/3/status', { status: 'Pending' });
    expect(response.status).toBe(409);
    expect(service.cancelItems).not.toHaveBeenCalled();
    expect(savedItem.save).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
});
test('generic status cannot erase a Served source state by moving it back to Pending', async () => {
    savedItem.status = 'Served';
    const response = await send('put', '/api/orders/items/3/status', { status: 'Pending' });
    expect(response.status).toBe(409);
    expect(models.OrderItem.update).not.toHaveBeenCalled();
    expect(savedItem.save).not.toHaveBeenCalled();
    expect(service.cancelItems).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
});
test('ordinary status transitions preserve legacy served history before overwriting state', async () => {
    const historyTime = new Date('2026-11-11T08:00:00Z');
    Object.assign(savedItem, { status: 'Remake', previousStatus: 'Served', servedAt: null, updatedAt: historyTime });
    const response = await send('put', '/api/orders/items/3/status', { status: 'Fired' });
    expect(response.status).toBe(200);
    expect(models.OrderItem.update).toHaveBeenCalledWith(expect.objectContaining({ servedAt: historyTime }), expect.any(Object));
});
test('normal kitchen action preserves legacy served history before overwriting previousStatus', async () => {
    const historyTime = new Date('2026-11-11T08:00:00Z');
    Object.assign(savedItem, { status: 'Remake', previousStatus: 'Served', servedAt: null, updatedAt: historyTime });
    const response = await send('post', '/api/kitchen/actions', { action: 'COOK', itemIds: [3] });
    expect(response.status).toBe(200);
    expect(models.OrderItem.update).toHaveBeenCalledWith(expect.objectContaining({ servedAt: historyTime, previousStatus: 'Remake' }), expect.any(Object));
});
test('kitchen return preserves legacy served history while restoring Served status', async () => {
    const historyTime = new Date('2026-11-11T08:00:00Z');
    Object.assign(savedItem, { status: 'Remake', previousStatus: 'Served', servedAt: null, updatedAt: historyTime });
    const response = await send('post', '/api/kitchen/return', { itemIds: [3] });
    expect(response.status).toBe(200);
    expect(models.OrderItem.update).toHaveBeenCalledWith(expect.objectContaining({ servedAt: historyTime, status: 'Served' }), expect.any(Object));
});
test.each([
    { status: 'Cancelled', previousStatus: 'Pending' },
    { status: 'Pending', previousStatus: 'Cancelled' }
])('kitchen return cannot reopen or restore cancellation via %p', async itemState => {
    Object.assign(savedItem, itemState);
    const response = await send('post', '/api/kitchen/return', { itemIds: [3] });
    expect(response.status).toBe(409);
    expect(savedItem.save).not.toHaveBeenCalled();
    expect(models.KitchenEvent.create).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
});
test('stale ordinary status read cannot overwrite a concurrently cancelled item', async () => {
    savedItem.status = 'Fired';
    models.OrderItem.update.mockResolvedValue([0]);
    const response = await send('put', '/api/orders/items/3/status', { status: 'Cooking' });
    expect(response.status).toBe(409);
    expect(models.OrderItem.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'Cooking' }),
        expect.objectContaining({ where: expect.objectContaining({ id: expect.anything(), status: 'Fired' }) }));
    expect(emit).not.toHaveBeenCalled();
    expect(savedItem.save).not.toHaveBeenCalled();
});
test('stale kitchen action cannot overwrite a concurrently cancelled item', async () => {
    savedItem.status = 'Pending';
    savedItem.order = { id: 10, tableId: 7, businessDayId: 1 };
    models.OrderItem.update.mockResolvedValue([0]);
    const response = await send('post', '/api/kitchen/actions', { action: 'FIRE', itemIds: [3] });
    expect(response.status).toBe(409);
    expect(models.OrderItem.update).toHaveBeenCalledWith(expect.any(Object),
        expect.objectContaining({ where: expect.objectContaining({ id: 3, status: 'Pending' }) }));
    expect(models.KitchenEvent.create).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
});
test('stale kitchen return cannot overwrite a concurrently cancelled item', async () => {
    savedItem.status = 'Cooking';
    savedItem.previousStatus = 'Fired';
    models.OrderItem.update.mockResolvedValue([0]);
    const response = await send('post', '/api/kitchen/return', { itemIds: [3] });
    expect(response.status).toBe(409);
    expect(models.OrderItem.update).toHaveBeenCalledWith(expect.any(Object),
        expect.objectContaining({ where: expect.objectContaining({ id: 3, status: 'Cooking', previousStatus: 'Fired' }) }));
    expect(models.KitchenEvent.create).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
});
test('success Socket notification waits for the cancellation service to finish', async () => {
    let finish;
    const held = new Promise(resolve => { finish = resolve; });
    let entered;
    const ready = new Promise(resolve => { entered = resolve; });
    service.cancelItems.mockImplementation(async () => { entered(); return held; });
    const pending = send().then(value => value);
    await ready;
    expect(emit).not.toHaveBeenCalled();
    finish(completed());
    expect((await pending).status).toBe(200);
    expect(emit).toHaveBeenCalledTimes(1);
});
