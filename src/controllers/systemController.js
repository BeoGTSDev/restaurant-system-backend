// Controller file: receives request data, applies systemController rules, and returns JSON.
const { Op } = require('sequelize');
const {
    sequelize, BusinessDay, CashMovement, ShiftRecord, Order, Product, Table
} = require('../models');
const { getBusinessDate } = require('../utils/productAvailability');
const { assertNoUnresolvedBilling } = require('../services/tableBillingBoundary');

// HTTP handler: turns input values into parse cash. It reads req data, uses models/services, and sends JSON with res.
const parseCash = (value, label) => {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) {
        const err = new Error(`${label} must be a non-negative number`);
        err.status = 400;
        throw err;
    }
    return amount;
};

// Read the open day and hold it, so nothing else can close or change it meanwhile.
const lockOpenBusinessDay = async (transaction, message, status) => {
    const businessDay = await BusinessDay.findOne({ where: { status: 'open' }, transaction, lock: transaction.LOCK.UPDATE });
    if (!businessDay) throw Object.assign(new Error(message), { status });
    return businessDay;
};

// HTTP handler: runs the cash summary step. It reads req data, uses models/services, and sends JSON with res.
const cashSummary = async (businessDay, transaction) => {
    if (!businessDay) return null;
    const movements = await CashMovement.findAll({
        where: { businessDayId: businessDay.id },
        order: [['createdAt', 'DESC']],
        transaction
    });
    const cashIn = movements.filter(m => m.type === 'in').reduce((s, m) => s + Number(m.amount), 0);
    const cashOut = movements.filter(m => m.type === 'out').reduce((s, m) => s + Number(m.amount), 0);
    const cashSales = Number(businessDay.cashSales || 0);
    return {
        openingCash: Number(businessDay.openingCash || 0),
        cashSales,
        cashIn,
        cashOut,
        expectedCash: Number(businessDay.openingCash || 0) + cashSales + cashIn - cashOut,
        movements
    };
};

// HTTP handler: loads get business day data. It reads req data, uses models/services, and sends JSON with res.
const getBusinessDay = async (req, res) => {
    const current = await BusinessDay.findOne({
        where: { status: 'open' },
        order: [['startedAt', 'DESC']]
    });
    res.status(200).json({
        success: true,
        data: current,
        summary: await cashSummary(current),
        calendarDate: getBusinessDate()
    });
};

// HTTP handler: changes and saves update charge settings. It reads req data, uses models/services, and sends JSON with res.
const updateChargeSettings = async (req, res, next) => {
    const businessDay = await BusinessDay.findOne({ where: { status: 'open' } });
    if (!businessDay) return next(Object.assign(new Error('Open the business day before configuring charges'), { status: 423 }));
    // HTTP handler: runs the rate step. It reads req data, uses models/services, and sends JSON with res.
    const rate = (value, label, max = 30) => {
        const number = Number(value);
        if (!Number.isFinite(number) || number < 0 || number > max) {
            throw Object.assign(new Error(`${label} must be between 0 and ${max}`), { status: 400 });
        }
        return number;
    };
    businessDay.foodVatActive = Boolean(req.body.foodVatActive);
    businessDay.foodVatRate = rate(req.body.foodVatRate, 'Food VAT');
    businessDay.alcoholVatActive = Boolean(req.body.alcoholVatActive);
    businessDay.alcoholVatRate = rate(req.body.alcoholVatRate, 'Alcohol VAT');
    businessDay.serviceChargeActive = Boolean(req.body.serviceChargeActive);
    businessDay.serviceChargeRate = rate(req.body.serviceChargeRate, 'Service charge');
    businessDay.serviceChargeName = businessDay.serviceChargeActive
        ? String(req.body.serviceChargeName || 'Holiday service charge').trim().slice(0, 80)
        : null;
    await businessDay.save();
    res.json({ success: true, message: 'VAT and service charge settings updated', data: businessDay });
};

// HTTP handler: creates or starts start new business day. It reads req data, uses models/services, and sends JSON with res.
const startNewBusinessDay = async (req, res) => {
    const openingCash = parseCash(req.body?.openingCash, 'Opening cash');
    const businessDate = req.body?.businessDate || getBusinessDate();
    let businessDay;
    await sequelize.transaction(async (transaction) => {
        // There is no open day row to lock yet, so requests to start one queue here.
        await sequelize.query("SELECT pg_advisory_xact_lock(hashtext('start-business-day'))", { transaction });
        if (await BusinessDay.findOne({ where: { status: 'open' }, transaction })) {
            throw Object.assign(new Error('A business day is already open'), { status: 409 });
        }
        const activeOrderCount = await Order.count({ where: { status: { [Op.in]: ['Pending', 'Order'] } }, transaction });
        const openShiftCount = await ShiftRecord.count({ where: { status: 'open' }, transaction });
        if (activeOrderCount || openShiftCount) {
            throw Object.assign(new Error(`Cannot open: ${activeOrderCount} active order(s) and ${openShiftCount} open shift(s) remain from the previous day`), { status: 409 });
        }
        await Product.update(
            { status: 'In Stock', remainingQty: null, availabilityDate: null },
            { where: { availabilityDate: { [Op.not]: null }, status: { [Op.ne]: 'Disabled' } }, transaction }
        );
        await Table.update(
            {
                status: 'Ready', guestCount: null, nationality: null, specialNote: null,
                guestLanguage: null, guestAllergies: [],
                allergyNote: null,
                qrSessionActive: false, qrSessionOpenedAt: null,
                billVoucherCode: null, billDiscountPercent: 0,
                billDiscountReason: null, billDiscountApprovedBy: null,
                qrSessionVersion: sequelize.literal('"qrSessionVersion" + 1')
            },
            { where: {}, transaction }
        );
        businessDay = await BusinessDay.create({
            businessDate,
            status: 'open',
            startedBy: req.user.id,
            startedAt: new Date(),
            openingCash,
            openingDenominations: req.body?.denominations || null,
            note: req.body?.note || null
        }, { transaction });
    });

    req.io.emit('business_day_started', { id: businessDay.id, businessDate });
    req.io.emit('table_status_update', { resetAll: true, status: 'Ready' });
    req.io.emit('product_availability_reset', { businessDate });
    res.status(201).json({ success: true, message: 'Business day opened', data: businessDay });
};

// HTTP handler: creates or starts create cash movement. It reads req data, uses models/services, and sends JSON with res.
const createCashMovement = async (req, res, next) => {
    if (!['in', 'out'].includes(req.body?.type)) {
        const err = new Error('Cash movement type must be in or out');
        err.status = 400;
        return next(err);
    }
    const amount = parseCash(req.body?.amount, 'Amount');
    if (amount === 0 || !String(req.body?.reason || '').trim()) {
        const err = new Error('A positive amount and reason are required');
        err.status = 400;
        return next(err);
    }
    const { movement, summary } = await sequelize.transaction(async transaction => {
        const businessDay = await lockOpenBusinessDay(transaction, 'Open the business day first', 423);
        const movement = await CashMovement.create({
            businessDayId: businessDay.id,
            type: req.body.type,
            amount,
            reason: String(req.body.reason).trim(),
            createdBy: req.user.id
        }, { transaction });
        return { movement, summary: await cashSummary(businessDay, transaction) };
    });
    res.status(201).json({ success: true, message: 'Cash movement recorded', data: movement, summary });
};

// HTTP handler: removes, closes, or resets close business day. It reads req data, uses models/services, and sends JSON with res.
const closeBusinessDay = async (req, res) => {
    const closingCash = parseCash(req.body?.closingCash, 'Closing cash');
    const { businessDay, summary } = await sequelize.transaction(async transaction => {
        // New orders and payments hold the same row, so none can slip in after the check.
        const businessDay = await lockOpenBusinessDay(transaction, 'No open business day', 409);
        const activeOrders = await Order.count({
            where: { status: { [Op.in]: ['Pending', 'Order'] } },
            transaction
        });
        if (activeOrders) throw Object.assign(new Error(`Cannot close: ${activeOrders} active order(s)`), { status: 409 });
        const summary = await cashSummary(businessDay, transaction);
        businessDay.closingCash = closingCash;
        businessDay.closingDenominations = req.body?.denominations || null;
        businessDay.expectedCash = summary.expectedCash;
        businessDay.difference = closingCash - summary.expectedCash;
        businessDay.status = 'closed';
        businessDay.closedAt = new Date();
        await ShiftRecord.update(
            { status: 'closed', closedAt: businessDay.closedAt },
            { where: { businessDayId: businessDay.id, status: { [Op.in]: ['open', 'break'] } }, transaction }
        );
        await businessDay.save({ transaction });
        return { businessDay, summary };
    });
    req.io.emit('business_day_closed', { id: businessDay.id });
    res.status(200).json({
        success: true,
        message: 'Business day closed',
        data: businessDay,
        summary: { ...summary, closingCash, difference: closingCash - summary.expectedCash }
    });
};

// HTTP handler: removes, closes, or resets reset test environment. It reads req data, uses models/services, and sends JSON with res.
const resetTestEnvironment = async (req, res) => {
    const resetAt = new Date();
    let cancelledOrders = 0;
    let closedShifts = 0;

    await sequelize.transaction(async (transaction) => {
        // Maintenance is not a cancellation authorization exception. Lock the
        // existing table set first and refuse unresolved billing before ANY write.
        await Table.findAll({ order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
        await assertNoUnresolvedBilling(null, transaction);

        const [shiftCount] = await ShiftRecord.update(
            {
                status: 'closed',
                cashOut: 0,
                totalRevenue: 0,
                expectedAmount: 0,
                discrepancy: 0,
                closedAt: resetAt,
                notes: 'Closed by test environment reset'
            },
            { where: { status: 'open' }, transaction }
        );
        closedShifts = shiftCount;

        await BusinessDay.update(
            {
                status: 'closed',
                closingCash: 0,
                expectedCash: 0,
                difference: 0,
                closedAt: resetAt,
                note: 'Closed by test environment reset'
            },
            { where: { status: 'open' }, transaction }
        );

        await Table.update(
            {
                status: 'Ready',
                guestCount: null,
                nationality: null,
                guestLanguage: null,
                guestAllergies: [],
                allergyNote: null,
                specialNote: null,
                qrSessionActive: false,
                qrSessionOpenedAt: null,
                billVoucherCode: null,
                billDiscountPercent: 0,
                billDiscountReason: null,
                billDiscountApprovedBy: null,
                qrSessionVersion: sequelize.literal('"qrSessionVersion" + 1')
            },
            { where: {}, transaction }
        );

        await Product.update(
            { status: 'In Stock', remainingQty: null, availabilityDate: null },
            {
                where: {
                    availabilityDate: { [Op.not]: null },
                    status: { [Op.ne]: 'Disabled' }
                },
                transaction
            }
        );
    });

    req.io.emit('test_environment_reset', { resetAt });
    req.io.emit('business_day_closed', { reset: true });
    req.io.emit('table_status_update', { resetAll: true, status: 'Ready' });
    req.io.emit('product_availability_reset', { reset: true });

    res.status(200).json({
        success: true,
        message: 'Test environment reset successfully',
        data: {
            cancelledOrders,
            closedShifts,
            tablesReset: true,
            dailyAvailabilityReset: true,
            masterDataPreserved: true
        }
    });
};

module.exports = {
    getBusinessDay,
    updateChargeSettings,
    startNewBusinessDay,
    createCashMovement,
    closeBusinessDay,
    resetTestEnvironment
};
