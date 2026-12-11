jest.mock('../src/models', () => ({
    BusinessDay: { findOne: jest.fn() }, Table: { findByPk: jest.fn() },
    Order: { findAll: jest.fn() }, OrderItem: { findAll: jest.fn() }, Product: {}, Category: {}
}));
jest.mock('../src/services/voucherService', () => ({ calculateVoucher: jest.fn() }));
const models = require('../src/models');
const { calculateVoucher } = require('../src/services/voucherService');
const { loadBill } = require('../src/services/paymentBillService');
const crypto = require('crypto');

beforeEach(() => {
    jest.resetAllMocks();
    models.BusinessDay.findOne.mockResolvedValue({ id: 1, foodVatActive: true, foodVatRate: 8 });
    models.Order.findAll.mockResolvedValue([{ id: 3 }]);
    models.OrderItem.findAll.mockResolvedValue([{ id: 5, orderId: 3, productId: 8, price: '100', quantity: 2, product: { displayName: 'Guest name', category: { name: 'Food' } } }]);
    models.Table.findByPk.mockResolvedValue({ billDiscountPercent: 10, billDiscountReason: 'Approved', billVoucherCode: 'TEST' });
    calculateVoucher.mockResolvedValue({ subtotal: 200, totalAmount: 180, discountAmount: 20, voucher: { code: 'TEST' } });
});

test('extracted bill calculation preserves the caller transaction and row-lock options', async () => {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } };
    const result = await loadBill(9, transaction, true);
    expect(models.BusinessDay.findOne).toHaveBeenCalledWith(expect.objectContaining({ transaction, lock: 'UPDATE' }));
    expect(models.Order.findAll).toHaveBeenCalledWith(expect.objectContaining({ transaction, lock: 'UPDATE' }));
    expect(models.OrderItem.findAll).toHaveBeenCalledWith(expect.objectContaining({ transaction, lock: { level: 'UPDATE', of: models.OrderItem } }));
    expect(models.Table.findByPk).toHaveBeenCalledWith(9, { transaction });
    expect(calculateVoucher).toHaveBeenCalledWith(expect.objectContaining({ transaction, lock: true, code: 'TEST' }));
    expect(result.snapshot).toEqual(expect.objectContaining({ orderIds: [3], subtotal: 200, voucherDiscountAmount: 20, billDiscountAmount: 18, discountedSubtotal: 162, foodVatAmount: 13, totalAmount: 175 }));
    const expectedFingerprint = crypto.createHash('sha256').update(JSON.stringify({ items: [[5, 3, 8, 2, 100]], voucherCode: 'TEST', billDiscountPercent: 10, billDiscountReason: 'Approved', foodVatRate: 8, alcoholVatRate: 0, serviceChargeRate: 0 })).digest('hex');
    expect(result.snapshot.fingerprint).toBe(expectedFingerprint);
});
test('read-only bill lookup does not introduce row locks or a new transaction', async () => {
    await loadBill(9);
    expect(models.BusinessDay.findOne.mock.calls[0][0].lock).toBeUndefined();
    expect(models.OrderItem.findAll.mock.calls[0][0].lock).toBeUndefined();
    expect(calculateVoucher.mock.calls[0][0]).toEqual(expect.objectContaining({ transaction: undefined, lock: false }));
});
test('closed business day preserves 423 and stops before querying orders', async () => {
    models.BusinessDay.findOne.mockResolvedValue(null);
    await expect(loadBill(9)).rejects.toMatchObject({ status: 423, message: 'POS is closed.' });
    expect(models.Order.findAll).not.toHaveBeenCalled();
});
test.each([['orders', 'There is no open bill for this table.'], ['items', 'The bill has no payable items.']])('empty %s preserves conflict and stops before voucher calculation', async (kind, message) => {
    (kind === 'orders' ? models.Order : models.OrderItem).findAll.mockResolvedValue([]);
    await expect(loadBill(9)).rejects.toMatchObject({ status: 409, message });
    expect(calculateVoucher).not.toHaveBeenCalled();
});
