// Test file: transfers that cannot settle a bill stay visible until staff close them.
jest.mock('../src/models', () => ({ PaymentTransaction: { findAll: jest.fn(), findByPk: jest.fn() }, Table: {}, sequelize: { transaction: jest.fn(work => work({ LOCK: { UPDATE: 'UPDATE' } })) } }));
const { PaymentTransaction } = require('../src/models');
const { reviewsOf, addReview, listOpenReviews, resolveReview } = require('../src/services/paymentReviewService');

const row = values => ({ id: 1, reference: 'ML1', amount: '100', tableId: 7, table: { name: 'T7', status: 'Order' }, status: 'Expired', updatedAt: 'then', rawCallback: null, save: jest.fn(), ...values });

test('records each transfer separately, also on a payment that is already paid', () => {
    const payment = row({ status: 'Paid', providerTransactionId: 'a', rawCallback: { id: 'a', transferAmount: 100 } });
    expect(reviewsOf(payment)).toEqual([]);
    addReview(payment, { transferId: 'b', payload: { transferAmount: 100 }, reason: 'Second transfer' });
    expect(reviewsOf(payment)).toEqual([expect.objectContaining({ transferId: 'b', amount: 100, reason: 'Second transfer' })]);
    expect(payment.rawCallback).toMatchObject({ id: 'a', reviewClosed: false });
});

test('older unmatched rows without a review entry are still listed', async () => {
    PaymentTransaction.findAll.mockResolvedValue([row({ providerTransactionId: 'old', failureReason: 'Payment arrived after expiry', rawCallback: { transferAmount: 90 } })]);
    expect(await listOpenReviews()).toEqual([expect.objectContaining({ paymentId: 1, transferId: 'old', amount: 90, requestedAmount: 100, tableName: 'T7', reason: 'Payment arrived after expiry' })]);
});

test('closing a review keeps the decision and only the last one closes the payment', async () => {
    const payment = row({ providerTransactionId: 'a', rawCallback: { transferAmount: 90 } });
    addReview(payment, { transferId: 'b', payload: { transferAmount: 10 }, reason: 'Again' });
    PaymentTransaction.findByPk.mockResolvedValue(payment);
    await resolveReview({ paymentId: 1, transferId: 'a', note: 'Refunded', userId: 4 });
    expect(payment.rawCallback.reviewClosed).toBe(false);
    expect(payment.rawCallback.reviews[0]).toMatchObject({ transferId: 'a', resolvedBy: 4, note: 'Refunded' });
    await expect(resolveReview({ paymentId: 1, transferId: 'a', note: 'Again', userId: 4 })).rejects.toMatchObject({ status: 409 });
    await expect(resolveReview({ paymentId: 1, transferId: 'zzz', note: 'x', userId: 4 })).rejects.toMatchObject({ status: 404 });
    await resolveReview({ paymentId: 1, transferId: 'b', note: 'Refunded', userId: 4 });
    expect(payment.rawCallback.reviewClosed).toBe(true);
});
