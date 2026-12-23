jest.mock('../src/models', () => ({
    Order: { findByPk: jest.fn(), findAll: jest.fn(), create: jest.fn() },
    OrderItem: { findAll: jest.fn(), update: jest.fn() },
    Table: { findByPk: jest.fn(), findAll: jest.fn() },
    OrderTransfer: { findByPk: jest.fn(), create: jest.fn() },
    BusinessDay: { findOne: jest.fn() }, ShiftRecord: { findOne: jest.fn() }, User: {},
    sequelize: { transaction: jest.fn() }
}));

const models = require('../src/models');
const { transferItems, reverseTransfer } = require('../src/controllers/orderTransferController');
let tx, req, res, next, original, destination, transfer, tables, readOrder;

// Controller/persistence doubles only: no database transaction or concurrency
// proof. These regression cases prevent indirect terminal-order reopening.
beforeEach(() => {
    jest.clearAllMocks();
    tx = { LOCK: { UPDATE: 'UPDATE' }, commit: jest.fn(), rollback: jest.fn() };
    models.sequelize.transaction.mockResolvedValue(tx);
    models.BusinessDay.findOne.mockResolvedValue({ id: 1 });
    models.ShiftRecord.findOne.mockResolvedValue({ id: 1 });
    original = { id: 10, tableId: 7, status: 'Pending', totalPrice: 200, update: jest.fn() };
    destination = { id: 11, tableId: 8, status: 'Pending', totalPrice: 100, destroy: jest.fn() };
    tables = [{ id: 7, status: 'Order' }, { id: 8, status: 'Order' }];
    readOrder = [];
    models.Order.findAll.mockImplementation(async options => {
        expect(options.transaction).toBe(tx);
        readOrder.push(options.lock ? 'orders-lock' : 'orders-discovery');
        return [original, destination].filter(order => options.where.id.includes(order.id));
    });
    models.Table.findAll.mockImplementation(async options => {
        expect(options.transaction).toBe(tx);
        expect(options.lock).toBe('UPDATE');
        readOrder.push('tables-lock');
        return tables.filter(table => options.where.id.includes(table.id));
    });
    transfer = { id: 5, originalOrderId: 10, newOrderId: 11, status: 'completed', itemIds: [3], update: jest.fn() };
    models.Order.findByPk.mockImplementation(async id => Number(id) === 10 ? original : destination);
    models.OrderTransfer.findByPk.mockResolvedValue(transfer);
    req = { params: { orderId: '10', transferId: '5' }, user: { id: 1 },
        body: { orderItemIds: [3], targetTableId: 8, reason: 'Synthetic split request' }, io: { emit: jest.fn() } };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    next = jest.fn();
});

function expectNoWrites() {
    expect(models.Order.create).not.toHaveBeenCalled();
    expect(models.OrderItem.update).not.toHaveBeenCalled();
    expect(models.OrderTransfer.create).not.toHaveBeenCalled();
    expect(original.update).not.toHaveBeenCalled();
    expect(destination.destroy).not.toHaveBeenCalled();
    expect(transfer.update).not.toHaveBeenCalled();
    expect(req.io.emit).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(tx.commit).not.toHaveBeenCalled();
    expect(tx.rollback).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({ status: 409 });
}

test.each(['Paid', 'Cancelled', 'Unknown'])('item transfer cannot cancel or rewrite a source order in %s state', async status => {
    original.status = status;
    await transferItems(req, res, next);
    expectNoWrites();
    expect(models.Order.findAll.mock.calls.at(-1)[0]).toMatchObject({ transaction: tx, lock: 'UPDATE', where: { id: [10] } });
    expect(readOrder).toEqual(['orders-discovery', 'tables-lock', 'orders-lock']);
    expect(models.Table.findByPk).not.toHaveBeenCalled();
});
test.each([
    ['Paid', 'Pending'], ['Unknown', 'Pending'], ['Pending', 'Paid'], ['Pending', 'Cancelled']
])('reverse transfer cannot reopen source=%s destination=%s', async (sourceStatus, destinationStatus) => {
    original.status = sourceStatus;
    destination.status = destinationStatus;
    await reverseTransfer(req, res, next);
    expectNoWrites();
    expect(models.Order.findAll.mock.calls.at(-1)[0]).toMatchObject({ transaction: tx, lock: 'UPDATE', where: { id: [10, 11] } });
    expect(readOrder).toEqual(['orders-discovery', 'tables-lock', 'orders-lock']);
});
test.each(['BillCheck', 'CustomerPaid'])('transfer cannot move a source table in %s state into a fresh order', async status => {
    tables[0].status = status;
    await transferItems(req, res, next);
    expectNoWrites();
    expect(models.Table.findByPk).not.toHaveBeenCalled();
});
test.each([
    [0, 'BillCheck'], [0, 'CustomerPaid'], [1, 'BillCheck'], [1, 'CustomerPaid']
])('reverse transfer rejects locked/settled table index %s status %s', async (index, status) => {
    tables[index].status = status;
    await reverseTransfer(req, res, next);
    expectNoWrites();
});
test('ownership changed after discovery cannot proceed under locks for the old table', async () => {
    const reads = models.Order.findAll.getMockImplementation();
    models.Order.findAll.mockImplementation(async options => {
        const rows = await reads(options);
        return options.lock ? rows.map(order => ({ ...order, tableId: 99 })) : rows;
    });
    await transferItems(req, res, next);
    expectNoWrites();
});


test('valid open-order item transfer retains the existing success contract', async () => {
    models.Table.findByPk.mockResolvedValue(tables[1]);
    models.OrderItem.findAll.mockResolvedValueOnce([{ id: 3, price: 100, quantity: 1, productId: 2 }])
        .mockResolvedValueOnce([{ id: 4, price: 100, quantity: 1 }]);
    models.Order.create.mockResolvedValue({ id: 11 });
    models.OrderItem.update.mockResolvedValue([1]);
    models.OrderTransfer.create.mockResolvedValue({ id: 5 });
    await transferItems(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(tx.commit).toHaveBeenCalledTimes(1);
    expect(tx.rollback).not.toHaveBeenCalled();
    expect(original.update).toHaveBeenCalledWith({ totalPrice: 100 }, { transaction: tx });
    expect(models.Order.create.mock.calls[0][0]).toMatchObject({ totalPrice: 100, status: 'Pending', tableId: 8 });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, transfer: { transferId: 5 } });
    expect(req.io.emit).toHaveBeenCalled();
});

test('moving the last live item closes a source order that holds only cancelled items', async () => {
    models.Table.findByPk.mockResolvedValue(tables[1]);
    models.OrderItem.findAll.mockResolvedValueOnce([{ id: 3, price: 100, quantity: 1, productId: 2, status: 'Pending' }])
        .mockResolvedValueOnce([{ id: 4, price: 100, quantity: 1, status: 'Cancelled' }]);
    models.Order.create.mockResolvedValue({ id: 11 });
    models.OrderItem.update.mockResolvedValue([1]);
    models.OrderTransfer.create.mockResolvedValue({ id: 5 });
    await transferItems(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(original.update).toHaveBeenCalledWith({ totalPrice: 0 }, { transaction: tx });
    expect(original.update).toHaveBeenCalledWith({ status: 'Cancelled' }, { transaction: tx });
});
test('cancelled items cannot be transferred', async () => {
    models.Table.findByPk.mockResolvedValue(tables[1]);
    models.OrderItem.findAll.mockResolvedValueOnce([{ id: 3, price: 100, quantity: 1, status: 'Cancelled' }]);
    await transferItems(req, res, next);
    expectNoWrites();
});

test('reversing an unsettled transfer can reopen its empty cancelled bookkeeping order', async () => {
    original.status = 'Cancelled';
    original.update.mockImplementation(async values => Object.assign(original, values));
    models.OrderItem.update.mockResolvedValue([1]);
    models.OrderItem.findAll.mockResolvedValueOnce([{ id: 3, price: 100, quantity: 1 }]).mockResolvedValueOnce([]);
    await reverseTransfer(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(tx.commit).toHaveBeenCalledTimes(1);
    expect(tx.rollback).not.toHaveBeenCalled();
    expect(original.update).toHaveBeenCalledWith({ totalPrice: 100, status: 'Pending' }, { transaction: tx });
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, originalOrder: { status: 'Pending', totalPrice: 100 } });
    expect(req.io.emit).toHaveBeenCalled();
});
