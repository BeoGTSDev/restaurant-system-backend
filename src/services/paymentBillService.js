const crypto = require('crypto');
const { Op } = require('sequelize');
const { BusinessDay, Table, Order, OrderItem, Product, Category } = require('../models');
const { calculateVoucher } = require('./voucherService');
const { calculateBillTotals } = require('./billingService');
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');

const loadBill = async (tableId, transaction, lock = false) => {
    const businessDay = await BusinessDay.findOne({
        where: { status: 'open' },
        transaction,
        lock: lock ? transaction.LOCK.UPDATE : undefined
    });
    if (!businessDay) throw Object.assign(new Error('POS is closed.'), { status: 423 });

    const orders = await Order.findAll({
        where: { tableId, status: { [Op.in]: ['Pending', 'Order'] } },
        transaction,
        lock: lock ? transaction.LOCK.UPDATE : undefined
    });
    if (!orders.length) throw Object.assign(new Error('There is no open bill for this table.'), { status: 409 });

    const orderIds = orders.map(order => order.id);
    const items = await OrderItem.findAll({
        where: { orderId: { [Op.in]: orderIds }, status: { [Op.ne]: 'Cancelled' } },
        include: [{ model: Product, as: 'product', include: [{ model: Category, as: 'category' }] }],
        transaction,
        lock: lock ? { level: transaction.LOCK.UPDATE, of: OrderItem } : undefined,
        order: [['id', 'ASC']]
    });
    if (!items.length) throw Object.assign(new Error('The bill has no payable items.'), { status: 409 });

    const table = await Table.findByPk(tableId, { transaction });
    const voucherResult = await calculateVoucher({
        code: table?.billVoucherCode,
        items,
        transaction,
        lock
    });
    const billDiscountPercent = Number(table?.billDiscountPercent || 0);
    const totals = calculateBillTotals({
        items,
        voucherSubtotal: voucherResult.subtotal,
        voucherTotal: voucherResult.totalAmount,
        voucherDiscountAmount: voucherResult.discountAmount,
        billDiscountPercent,
        foodVatActive: businessDay.foodVatActive,
        foodVatRate: businessDay.foodVatRate,
        alcoholVatActive: businessDay.alcoholVatActive,
        alcoholVatRate: businessDay.alcoholVatRate,
        serviceChargeActive: businessDay.serviceChargeActive,
        serviceChargeRate: businessDay.serviceChargeRate
    });
    const {
        subtotal, billDiscountAmount, discountedSubtotal, foodVatAmount,
        alcoholVatAmount, serviceChargeAmount, totalAmount
    } = totals;
    const snapshotItems = items.map(item => ({
        id: item.id,
        orderId: item.orderId,
        productId: item.productId,
        productName: item.product?.displayName || item.product?.name || `Product ${item.productId}`,
        categoryName: item.product?.category?.name || null,
        quantity: Number(item.quantity),
        unitPrice: Number(item.price),
        lineTotal: Number(item.price) * Number(item.quantity),
        note: item.note || null
    }));
    const fingerprint = sha256(JSON.stringify({
        items: snapshotItems.map(item => [
            item.id, item.orderId, item.productId, item.quantity, item.unitPrice
        ]),
        voucherCode: voucherResult.voucher?.code || null,
        billDiscountPercent,
        billDiscountReason: billDiscountPercent ? table.billDiscountReason : null,
        foodVatRate: businessDay.foodVatActive ? Number(businessDay.foodVatRate || 0) : 0,
        alcoholVatRate: businessDay.alcoholVatActive ? Number(businessDay.alcoholVatRate || 0) : 0,
        serviceChargeRate: businessDay.serviceChargeActive ? Number(businessDay.serviceChargeRate || 0) : 0
    }));

    return {
        businessDay,
        orders,
        items,
        snapshot: {
            orderIds,
            items: snapshotItems,
            subtotal,
            voucherCode: voucherResult.voucher?.code || null,
            voucherDiscountAmount: voucherResult.discountAmount,
            billDiscountPercent,
            billDiscountAmount,
            billDiscountReason: billDiscountPercent ? table.billDiscountReason : null,
            discountAmount: totals.discountAmount,
            discountedSubtotal,
            foodVatAmount,
            alcoholVatAmount,
            serviceChargeAmount,
            serviceChargeName: serviceChargeAmount ? businessDay.serviceChargeName : null,
            totalAmount,
            fingerprint
        }
    };
};


module.exports = { loadBill };
