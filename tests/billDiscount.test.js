// Test file: an approved table discount can be settled by any cashier but only changed by a supervisor.
const { resolveBillDiscount } = require('../src/services/billDiscountService');

const approved = { billDiscountPercent: 10, billDiscountReason: 'Guest complaint', billDiscountApprovedBy: 2 };
const none = { billDiscountPercent: 0, billDiscountReason: null, billDiscountApprovedBy: null };
const cashier = { id: 4, role: 'Cashier', permissions: ['cashout'] };
const leader = { id: 3, role: 'Leader', permissions: ['approve_bill_discount'] };
const saved = { percent: 10, reason: 'Guest complaint', approvedBy: 2 };
const resolve = (table, body, user) => () => resolveBillDiscount({ table, body, user });

test('cashier keeps the approved discount, stated or omitted', () => {
    expect(resolve(approved, { billDiscountPercent: 10, billDiscountReason: 'Guest complaint' }, cashier)()).toEqual(saved);
    expect(resolve(approved, {}, cashier)()).toEqual(saved);
    expect(resolve(none, { billDiscountPercent: 0 }, cashier)()).toEqual({ percent: 0, reason: null, approvedBy: null });
});

test.each([
    ['add', none, { billDiscountPercent: 10, billDiscountReason: 'Guest complaint' }],
    ['raise', approved, { billDiscountPercent: 20, billDiscountReason: 'Guest complaint' }],
    ['relabel', approved, { billDiscountPercent: 10, billDiscountReason: 'Quality issue' }],
    ['remove', approved, { billDiscountPercent: 0 }]
])('cashier cannot %s a discount', (_name, table, body) => {
    expect(resolve(table, body, cashier)).toThrow(expect.objectContaining({ status: 403 }));
});

test('supervisor changes are validated and recorded under the supervisor', () => {
    expect(resolve(approved, { billDiscountPercent: 20, billDiscountReason: 'Quality issue' }, leader)())
        .toEqual({ percent: 20, reason: 'Quality issue', approvedBy: 3 });
    expect(resolve(approved, { billDiscountPercent: 0 }, leader)()).toEqual({ percent: 0, reason: null, approvedBy: null });
    expect(resolve(none, { billDiscountPercent: 7, billDiscountReason: 'Quality issue' }, leader)).toThrow(expect.objectContaining({ status: 400 }));
    expect(resolve(none, { billDiscountPercent: 5, billDiscountReason: 'Because' }, leader)).toThrow(expect.objectContaining({ status: 400 }));
});
