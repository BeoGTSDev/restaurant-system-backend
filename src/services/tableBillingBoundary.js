const { Op } = require('sequelize');
const { Order, OrderItem, PaymentTransaction } = require('../models');

const deny = message => { throw Object.assign(new Error(message), { status: 409 }); };

// Call after locking the relevant tables in the caller's transaction. These are
// necessary lifecycle preconditions, not a new payment settlement/reconciliation
// rule. Unknown order states and inconsistent cancelled parents fail closed.
async function assertNoPendingPayments(tableIds, transaction) {
    const where = { status: 'Pending', ...(tableIds ? { tableId: tableIds } : {}) };
    // The webhook already refuses to settle a request after expiresAt, so an
    // out-of-date QR must not keep holding the table.
    await PaymentTransaction.update(
        { status: 'Expired', failureReason: 'Payment request expired' },
        { where: { ...where, expiresAt: { [Op.lt]: new Date() } }, transaction }
    );
    if (await PaymentTransaction.count({ where, transaction })) {
        deny('Pending payment requests must be resolved before resetting table state');
    }
}

async function assertNoUnresolvedBilling(tableIds, transaction) {
    const orders = await Order.findAll({
        where: tableIds ? { tableId: tableIds } : {},
        order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE
    });
    if (orders.some(order => !['Paid', 'Cancelled'].includes(order.status))) {
        deny('Unresolved orders prevent resetting table or maintenance state');
    }
    const cancelledIds = orders.filter(order => order.status === 'Cancelled').map(order => order.id);
    if (cancelledIds.length && await OrderItem.count({
        where: { orderId: cancelledIds, status: { [Op.ne]: 'Cancelled' } }, transaction
    })) deny('Cancelled order contents require reconciliation before resetting state');
    await assertNoPendingPayments(tableIds, transaction);
}

// Close open orders that hold only cancelled items. Orders with a live item, or
// with no items at all, are left for assertNoUnresolvedBilling to refuse.
async function closeFullyCancelledOrders(tableIds, transaction) {
    const orders = await Order.findAll({
        where: { tableId: tableIds, status: { [Op.in]: ['Pending', 'Order'] } },
        order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE
    });
    for (const order of orders) {
        const total = await OrderItem.count({ where: { orderId: order.id }, transaction });
        if (!total) continue;
        const live = await OrderItem.count({ where: { orderId: order.id, status: { [Op.ne]: 'Cancelled' } }, transaction });
        if (!live) await Order.update({ status: 'Cancelled', totalPrice: 0 }, { where: { id: order.id }, transaction });
    }
}

module.exports = { assertNoUnresolvedBilling, assertNoPendingPayments, closeFullyCancelledOrders };
