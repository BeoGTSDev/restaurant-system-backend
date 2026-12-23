jest.mock('../src/models', () => ({
    User: { findByPk: jest.fn(), findAll: jest.fn() },
    OrderItem: { findAll: jest.fn(), count: jest.fn() }, Order: { findAll: jest.fn() }, Table: { findAll: jest.fn() },
    KitchenEvent: { create: jest.fn() },
    Ingredient: { update: jest.fn(), findByPk: jest.fn() },
    Product: { update: jest.fn(), findByPk: jest.fn() },
    InventoryMovement: { create: jest.fn() }
}));
jest.mock('../src/services/authorizationTransaction', () => ({ withRbacTransaction: jest.fn() }));
jest.mock('bcryptjs', () => ({ compare: jest.fn() }));

const models = require('../src/models');
const bcrypt = require('bcryptjs');
const { Op } = require('sequelize');
const { withRbacTransaction } = require('../src/services/authorizationTransaction');
const { cancelItems } = require('../src/services/cancellationService');

// Deterministic transaction/ORM doubles: these assertions verify wiring and
// staged rollback behavior, not actual PostgreSQL locking or concurrency.
let state;
const request = body => ({
    user: { id: 1, role: 'Admin', permissions: ['create_order', 'update_order'] },
    authContext: Object.freeze({ isImpersonated: false, effectiveUserId: 1, originalActorId: null }),
    body: { approverStaffCode: 'SUP-2', approverPin: '4826', reason: 'Guest changed order', ...body }
});

function row(data, collection) {
    const snapshot = { ...data };
    snapshot.save = jest.fn(async options => {
        expect(options.transaction).toBe(state.tx);
        const fields = Object.fromEntries(Object.entries(snapshot).filter(([, value]) => typeof value !== 'function'));
        state.tx.staged.push(() => collection.set(snapshot.id, { ...fields }));
        state.events.push('save');
        if (state.saveError) throw state.saveError;
        return snapshot;
    });
    return snapshot;
}

beforeEach(() => {
    jest.clearAllMocks();
    state = {
        events: [], writes: [],
        requester: { id: 1, fullName: 'Synthetic Requester', isActive: true, roleId: 1,
            role: { name: 'Waiter', Permissions: [{ name: 'create_order' }] } },
        approvers: [{ id: 2, fullName: 'Synthetic Approver', staffCode: 'SUP-2', isActive: true,
            password: 'synthetic-bcrypt-hash', roleId: 2, role: { name: 'Leader', Permissions: [] } }],
        items: new Map([
            [3, { id: 3, orderId: 10, productId: 21, status: 'Pending', quantity: 2, price: 100 }],
            [30, { id: 30, orderId: 10, productId: 22, status: 'Pending', quantity: 1, price: 300 }]
        ]),
        orders: new Map([[10, { id: 10, tableId: 7, status: 'Pending', totalPrice: 500, businessDayId: 1 }]]),
        tables: new Map([[7, { id: 7, status: 'Order', name: 'Synthetic table' }]])
    };
    withRbacTransaction.mockImplementation(async work => {
        const tx = { LOCK: { UPDATE: 'UPDATE' }, staged: [] };
        state.tx = tx;
        state.events.push('begin');
        try {
            const result = await work(tx);
            if (state.commitError) throw state.commitError;
            tx.staged.forEach(apply => apply());
            state.events.push('commit');
            return result;
        } catch (error) {
            state.events.push('rollback');
            throw error;
        }
    });
    models.User.findByPk.mockImplementation(async (_id, options) => {
        expect(options.transaction).toBe(state.tx);
        return state.requester;
    });
    models.User.findAll.mockImplementation(async options => {
        expect(options.transaction).toBe(state.tx);
        expect(options.where.staffCode).toBe('SUP-2');
        return state.approvers;
    });
    for (const [model, key] of [[models.OrderItem, 'items'], [models.Order, 'orders'], [models.Table, 'tables']]) {
        model.findAll.mockImplementation(async options => {
            expect(options.transaction).toBe(state.tx);
            return [...state[key].values()].filter(data => !options.where?.id || options.where.id.includes(data.id))
                .map(data => row(data, state[key]));
        });
    }
    models.OrderItem.count.mockImplementation(async options => {
        expect(options.transaction).toBe(state.tx);
        return [...state.items.values()].filter(item => item.orderId === options.where.orderId
            && item.status !== 'Cancelled' && !options.where.id[Op.notIn].includes(item.id)).length;
    });
    models.KitchenEvent.create.mockImplementation(async (data, options) => {
        expect(options.transaction).toBe(state.tx);
        state.tx.staged.push(() => state.writes.push(data));
        if (state.eventError) throw state.eventError;
        return data;
    });
    bcrypt.compare.mockResolvedValue(true);
});

async function denied(req = request(), ids = [3], status = 403) {
    await expect(cancelItems(req, ids)).rejects.toMatchObject({ status });
    expect(state.items.get(3)?.status).toBe('Pending');
    expect(state.orders.get(10)?.totalPrice).toBe(500);
    expect(state.writes).toEqual([]);
    expect(state.events).not.toContain('commit');
}

test('authoritative requester grants are used instead of the stale Admin request role', async () => {
    state.requester.role.Permissions = [];
    await denied();
    expect(bcrypt.compare).not.toHaveBeenCalled();
});
test('inactive requester cannot cancel', async () => { state.requester.isActive = false; await denied(); });
test('deleted requester cannot cancel', async () => { state.requester = null; await denied(); });
test('missing permission association fails closed', async () => {
    delete state.requester.role.Permissions;
    await denied(request(), [3], 503);
});
test('inactive approver cannot approve', async () => { state.approvers[0].isActive = false; await denied(); });
test('missing approver cannot approve', async () => { state.approvers = []; await denied(); });
test('ambiguous staff code fails closed', async () => { state.approvers.push({ ...state.approvers[0], id: 4 }); await denied(); });
test.each(['Waiter', 'CustomAdmin', 'admin-support', 'Chef'])('unapproved role %s cannot approve', async role => {
    state.approvers[0].role.name = role;
    await denied();
});
test('approver with unresolved role fails closed', async () => { state.approvers[0].role = null; await denied(); });
test('self-approval is rejected even when requester is Admin', async () => {
    state.requester.role.name = 'Admin';
    state.approvers[0].id = 1;
    await denied();
});
test('impersonated requester cannot inherit original administrator privilege', async () => {
    const req = request();
    req.authContext = Object.freeze({ isImpersonated: true, effectiveUserId: 1, originalActorId: 99 });
    await denied(req);
    expect(bcrypt.compare).not.toHaveBeenCalled();
});
test('missing trusted identity context is rejected', async () => {
    const req = request(); delete req.authContext; await denied(req, [3], 401);
});
test('invalid PIN causes zero business writes', async () => { bcrypt.compare.mockResolvedValue(false); await denied(); });
test.each([undefined, '', '123', '12345', 4826, {}, ['4826']])('invalid PIN shape %p is rejected', async approverPin => {
    await denied(request({ approverPin }), [3], 400);
    expect(bcrypt.compare).not.toHaveBeenCalled();
});
test('legacy approver ID and forged client assertions do not authorize cancellation', async () => {
    await denied(request({ approverPin: undefined, approvedBy: 2, approverRole: 'Admin', isApproved: true, supervisorApproved: true }), [3], 400);
});
test('proposed approver ID cannot substitute for an actual staff code', async () => {
    await denied(request({ approverStaffCode: undefined, approvedBy: 2 }), [3], 400);
});
test.each(['', '   ', undefined])('reason %p is required', async reason => { await denied(request({ reason }), [3], 400); });

test.each(['Pending', 'Fired', 'Cooking', 'Ready', 'Pickup', 'Remake'])('valid %s cancellation commits accounting and audit together', async status => {
    state.items.get(3).status = status;
    const result = await cancelItems(request(), [3]);
    expect(result.items).toHaveLength(1);
    expect(state.items.get(3)).toMatchObject({ status: 'Cancelled', cancelledBy: 1,
        cancellationApprovedBy: 2, cancellationReason: 'Guest changed order' });
    expect(state.orders.get(10).totalPrice).toBe(300);
    expect(state.writes).toHaveLength(1);
    expect(state.events.at(-1)).toBe('commit');
    for (const model of [models.OrderItem, models.Order, models.Table]) {
        // Discovery reads may be unlocked; all authoritative final reads must lock.
        expect(model.findAll.mock.calls.at(-1)[0].lock).toBe(state.tx.LOCK.UPDATE);
    }
    expect(bcrypt.compare).toHaveBeenCalledWith('4826', 'synthetic-bcrypt-hash');
    expect(JSON.stringify(result)).not.toContain('4826');
    expect(models.InventoryMovement.create).not.toHaveBeenCalled();
    expect(models.Ingredient.update).not.toHaveBeenCalled();
    expect(models.Product.update).not.toHaveBeenCalled();
});
test.each(['Admin', 'RM', 'AssistantManager', 'Leader'])('approved database role %s is accepted', async name => {
    state.approvers[0].role.name = name;
    await expect(cancelItems(request(), [3])).resolves.toHaveProperty('items');
});
test('update_order requester remains authorized', async () => {
    state.requester.role.Permissions = [{ name: 'update_order' }];
    await expect(cancelItems(request(), [3])).resolves.toHaveProperty('items');
});
test.each(['Served', 'Cancelled', 'Fail', 'Unknown'])('item state %s cannot be ordinarily cancelled', async status => {
    state.items.get(3).status = status;
    await expect(cancelItems(request(), [3])).rejects.toMatchObject({ status: 409 });
    expect(state.items.get(3).status).toBe(status);
    expect(state.orders.get(10).totalPrice).toBe(500);
    expect(state.writes).toEqual([]);
});
test.each([
    ['Pending', { servedAt: new Date('2026-11-11T08:00:00Z') }],
    ['Remake', { servedAt: new Date('2026-11-11T08:00:00Z') }],
    ['Pending', { previousStatus: 'Served' }],
    ['Remake', { previousStatus: 'Served' }]
])('a previously served item cannot be cancelled after its current state becomes %s (%p)', async (status, history) => {
    Object.assign(state.items.get(3), { status, ...history });
    await expect(cancelItems(request(), [3])).rejects.toMatchObject({ status: 409 });
    expect(state.items.get(3).status).toBe(status);
    expect(state.orders.get(10).totalPrice).toBe(500);
    expect(state.writes).toEqual([]);
    expect(state.events).not.toContain('commit');
});
test.each(['Paid', 'Cancelled', 'Unknown'])('parent order state %s is rejected', async status => {
    state.orders.get(10).status = status;
    await denied(request(), [3], 409);
});
test.each(['BillCheck', 'CustomerPaid', 'Ready'])('table state %s is rejected', async status => {
    state.tables.get(7).status = status;
    await denied(request(), [3], 409);
});
test('missing persisted target is rejected', async () => {
    state.items.clear();
    await expect(cancelItems(request(), [3])).rejects.toMatchObject({ status: 409 });
    expect(state.orders.get(10).totalPrice).toBe(500);
    expect(state.writes).toEqual([]);
});
test('batch with a terminal item cannot partially cancel the valid item', async () => {
    state.items.set(4, { ...state.items.get(3), id: 4, status: 'Served' });
    await denied(request(), [3, 4], 409);
    expect(state.items.get(4).status).toBe('Served');
});
test('transaction failure discards staged item and order writes', async () => {
    state.eventError = new Error('Synthetic event persistence failure');
    await expect(cancelItems(request(), [3])).rejects.toMatchObject({ status: 503 });
    expect(state.items.get(3).status).toBe('Pending');
    expect(state.orders.get(10).totalPrice).toBe(500);
    expect(state.writes).toEqual([]);
    expect(state.events).toContain('rollback');
});
test('failed commit does not return committed business results', async () => {
    state.commitError = new Error('Synthetic commit failure');
    await expect(cancelItems(request(), [3])).rejects.toMatchObject({ status: 503 });
    expect(state.items.get(3).status).toBe('Pending');
    expect(state.orders.get(10).totalPrice).toBe(500);
    expect(state.writes).toEqual([]);
});
test('repeated cancellation cannot repeat accounting side effects', async () => {
    await cancelItems(request(), [3]);
    await expect(cancelItems(request(), [3])).rejects.toMatchObject({ status: 409 });
    expect(state.orders.get(10).totalPrice).toBe(300);
    expect(state.writes).toHaveLength(1);
});

test('cancelling the last live item closes the order at a zero total', async () => {
    state.items.delete(30);
    state.orders.get(10).totalPrice = 200;
    await cancelItems(request(), [3]);
    expect(state.items.get(3).status).toBe('Cancelled');
    expect(state.orders.get(10)).toMatchObject({ status: 'Cancelled', totalPrice: 0 });
});

test('cancelling every remaining item closes the order instead of leaving it active and empty', async () => {
    await cancelItems(request(), [3, 30]);
    expect([state.items.get(3).status, state.items.get(30).status]).toEqual(['Cancelled', 'Cancelled']);
    expect(state.orders.get(10).status).toBe('Cancelled');
    expect(models.KitchenEvent.create).toHaveBeenCalledTimes(2);
});
test('credentials are absent from denial error and console output', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    bcrypt.compare.mockResolvedValue(false);
    try {
        let denial;
        try { await cancelItems(request(), [3]); } catch (failure) { denial = failure; }
        expect(denial).toMatchObject({ status: 403 });
        expect(String(denial.message)).not.toContain('4826');
        expect(JSON.stringify(denial)).not.toContain('4826');
        expect(JSON.stringify(info.mock.calls)).not.toContain('4826');
        expect(JSON.stringify(error.mock.calls)).not.toContain('4826');
    } finally { info.mockRestore(); error.mockRestore(); }
});
