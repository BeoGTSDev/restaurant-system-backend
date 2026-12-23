// Service file: tracks bank money that arrived but could not settle a bill.
// Reviews live in PaymentTransaction.rawCallback, so no schema change is needed.
const { Op, literal } = require('sequelize');
const { PaymentTransaction, Table, sequelize } = require('../models');

const LIST_LIMIT = 200;

// Business rule: reads the reviews of one payment. Rows saved before reviews
// existed hold the unmatched transfer only as the raw callback.
const reviewsOf = payment => {
    if (Array.isArray(payment.rawCallback?.reviews)) return payment.rawCallback.reviews;
    if (!payment.providerTransactionId || payment.status === 'Paid') return [];
    return [{
        transferId: payment.providerTransactionId,
        amount: Number(payment.rawCallback?.transferAmount || 0),
        reason: payment.failureReason || 'Payment could not be matched to the bill',
        receivedAt: payment.updatedAt
    }];
};

const saveReviews = (payment, callback, reviews) => {
    payment.rawCallback = { ...callback, reviews, reviewClosed: reviews.every(review => review.resolvedAt) };
};

// Business rule: records one incoming transfer for staff to check. Call it before
// changing providerTransactionId, then save the row.
const addReview = (payment, { transferId, payload, reason }) => {
    saveReviews(payment, payment.rawCallback || payload, [...reviewsOf(payment), {
        transferId,
        amount: Number(payload.transferAmount || 0),
        reason,
        receivedAt: new Date().toISOString()
    }]);
};

// Business rule: lists transfers that still need a decision, newest first.
const listOpenReviews = async () => {
    const payments = await PaymentTransaction.findAll({
        where: {
            providerTransactionId: { [Op.ne]: null },
            [Op.and]: [
                literal(`COALESCE("PaymentTransaction"."rawCallback"->>'reviewClosed', 'false') <> 'true'`),
                literal(`("PaymentTransaction"."status" <> 'Paid' OR "PaymentTransaction"."rawCallback"->'reviews' IS NOT NULL)`)
            ]
        },
        include: [{ model: Table, as: 'table', attributes: ['id', 'name', 'status'] }],
        order: [['updatedAt', 'DESC']],
        limit: LIST_LIMIT
    });
    return payments.flatMap(payment => reviewsOf(payment)
        .filter(review => !review.resolvedAt)
        .map(review => ({
            paymentId: payment.id,
            reference: payment.reference,
            requestedAmount: Number(payment.amount),
            tableId: payment.tableId,
            tableName: payment.table?.name || `Table ${payment.tableId}`,
            tableStatus: payment.table?.status || null,
            ...review
        })));
};

// Business rule: closes one review and keeps who decided what.
const resolveReview = async ({ paymentId, transferId, note, userId }) => sequelize.transaction(async transaction => {
    const payment = await PaymentTransaction.findByPk(paymentId, { transaction, lock: transaction.LOCK.UPDATE });
    const reviews = payment ? reviewsOf(payment) : [];
    const target = reviews.find(review => review.transferId === transferId);
    if (!target) throw Object.assign(new Error('Payment review not found.'), { status: 404 });
    if (target.resolvedAt) throw Object.assign(new Error('This payment was already reviewed.'), { status: 409 });
    saveReviews(payment, payment.rawCallback || {}, reviews.map(review => review === target
        ? { ...review, resolvedAt: new Date().toISOString(), resolvedBy: userId, note }
        : review));
    await payment.save({ transaction });
});

module.exports = { reviewsOf, addReview, listOpenReviews, resolveReview };
