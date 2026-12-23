const { Op } = require('sequelize');
const { Order, OrderItem, Product, Category, Table, KitchenBillHistory, User, BusinessDay } = require('../models');
const { stationForCategory, stationConfig } = require('../constants/kitchenStations');
const { getKitchenTiming } = require('./kitchenWorkflowService');

const ACTIVE_ITEM_STATUSES = ['Pending', 'Fired', 'Cooking', 'Ready', 'Pickup', 'Remake'];
const TERMINAL_ITEM_STATUSES = ['Served', 'Cancelled'];

const loadKitchenItems = async (statuses = ACTIVE_ITEM_STATUSES, activeOrdersOnly = true, orderIds = null) => {
    // Live kitchen boards are always scoped to the currently open business day.
    // Closing a day therefore removes its tickets from Expected/Station views,
    // while immutable completed snapshots remain available through History.
    const businessDay = activeOrdersOnly
        ? await BusinessDay.findOne({ where: { status: 'open' }, order: [['startedAt', 'DESC']] })
        : null;
    if (activeOrdersOnly && !businessDay) return [];

    const items = await OrderItem.findAll({
        where: { status: { [Op.in]: statuses }, ...(orderIds ? { orderId: { [Op.in]: orderIds } } : {}) },
        include: [
            {
                model: Order,
                as: 'order',
                where: activeOrdersOnly ? {
                    status: { [Op.in]: ['Pending', 'Order'] },
                    businessDayId: businessDay.id
                } : undefined,
                attributes: ['id', 'dayOrderNumber', 'tableId', 'businessDayId', 'createdAt', 'createdBy'],
                include: [{
                    model: Table,
                    as: 'table',
                    attributes: ['id', 'name', 'guestCount', 'nationality', 'guestLanguage', 'guestAllergies', 'allergyNote', 'specialNote']
                }, { model: User, as: 'creator', attributes: ['id', 'fullName'], required: false }]
            },
            {
                model: Product,
                as: 'product',
                attributes: ['id', 'name', 'internalName', 'displayName', 'categoryId'],
                include: [{ model: Category, as: 'category', attributes: ['id', 'name'] }]
            }
        ],
        order: [['createdAt', 'ASC'], ['id', 'ASC']]
    });

    return items.map(item => {
        const stationCode = stationForCategory(item.product?.category?.name);
        const station = stationConfig(stationCode);
        const createdAt = new Date(item.createdAt);
        const prepMinutes = Number(item.prepMinutes || station.prepMinutes);
        // Compatibility for Cooking rows created by the legacy generic status endpoint,
        // which changed the status without persisting cookingAt.
        const timing = getKitchenTiming({
            status: item.status,
            cookingAt: item.cookingAt,
            updatedAt: item.updatedAt,
            prepMinutes
        });
        const effectiveCookingAt = timing.processStartedAt;
        const expectedAt = timing.expectedAt;
        return {
            id: item.id,
            orderId: item.orderId,
            orderNumber: item.order?.dayOrderNumber,
            businessDayId: item.order?.businessDayId,
            tableId: item.order?.tableId,
            tableName: item.order?.table?.name || 'Unknown',
            productId: item.productId,
            productName: item.product?.internalName || item.product?.name || item.product?.displayName || `Product ${item.productId}`,
            displayName: item.product?.displayName || item.product?.name,
            categoryName: item.product?.category?.name || 'Kitchen',
            quantity: Number(item.quantity),
            status: item.status,
            previousStatus: item.previousStatus,
            courseTiming: item.courseTiming,
            orderSource: item.orderSource,
            orderedByName: item.orderedByName || item.order?.creator?.fullName || (item.orderSource === 'CUSTOMER' ? 'Customer' : 'Staff'),
            priority: item.priority,
            prepMinutes,
            firedAt: item.firedAt,
            cookingAt: effectiveCookingAt,
            pickupAt: item.pickupAt,
            servedAt: item.servedAt,
            note: item.note,
            stationCode,
            stationName: station.name,
            stationColor: station.color,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            expectedAt,
            overdue: timing.overdue,
            guestLanguage: item.order?.table?.guestLanguage,
            nationality: item.order?.table?.nationality || item.order?.table?.guestLanguage,
            guestCount: item.order?.table?.guestCount,
            billCreatedAt: item.order?.createdAt,
            allergies: item.order?.table?.guestAllergies || [],
            allergyNote: item.order?.table?.allergyNote,
            tableNote: item.order?.table?.specialNote
        };
    });
};

const snapshotCompletedOrders = async orderIds => {
    const uniqueOrderIds = [...new Set(orderIds.map(Number).filter(Number.isInteger))];
    if (!uniqueOrderIds.length) return;
    const incomplete = await OrderItem.findAll({
        where: {
            orderId: { [Op.in]: uniqueOrderIds },
            status: { [Op.notIn]: TERMINAL_ITEM_STATUSES }
        },
        attributes: ['orderId'],
        raw: true
    });
    const incompleteIds = new Set(incomplete.map(item => Number(item.orderId)));
    const completedIds = uniqueOrderIds.filter(id => !incompleteIds.has(id));
    await KitchenBillHistory.destroy({ where: { orderId: { [Op.in]: [...incompleteIds] } } });
    if (!completedIds.length) return;

    const terminalItems = await loadKitchenItems(TERMINAL_ITEM_STATUSES, false, completedIds);
    const grouped = terminalItems.reduce((groups, item) => {
        (groups[item.orderId] ||= []).push(item);
        return groups;
    }, {});
    for (const [orderIdValue, items] of Object.entries(grouped)) {
        if (!items.length) continue;
        const first = items[0];
        const completedAt = new Date(Math.max(...items.map(item =>
            new Date(item.servedAt || item.updatedAt).getTime()
        )));
        const snapshot = {
            billId: Number(orderIdValue),
            orderId: Number(orderIdValue),
            tableId: first.tableId,
            tableName: first.tableName,
            orderNumber: first.orderNumber,
            guestLanguage: first.guestLanguage,
            nationality: first.nationality,
            guestCount: first.guestCount,
            allergies: first.allergies,
            tableNote: first.tableNote,
            billCreatedAt: first.billCreatedAt,
            completedAt,
            durationMinutes: Math.max(0, Math.floor((completedAt.getTime() - new Date(first.billCreatedAt).getTime()) / 60000)),
            orderedByName: items[items.length - 1].orderedByName,
            courseTiming: first.courseTiming,
            earliestExpectedAt: first.expectedAt,
            items
        };
        await KitchenBillHistory.findOrCreate({
            where: { orderId: Number(orderIdValue) },
            defaults: {
                tableId: first.tableId,
                tableName: first.tableName,
                orderNumber: first.orderNumber,
                completedAt,
                snapshot
            }
        });
    }
};

// The kitchen screen polls its history, so load only the newest bills and take
// snapshots only where one is missing or an open order may have changed.
const HISTORY_LIMIT = 200;
const loadCompletedBills = async () => {
    const candidates = await Order.findAll({
        attributes: ['id'],
        where: { [Op.or]: [{ status: { [Op.in]: ['Pending', 'Order'] } }, { '$kitchenHistory.id$': null }] },
        include: [{ model: KitchenBillHistory, as: 'kitchenHistory', attributes: [], required: false }],
        order: [['id', 'DESC']],
        limit: HISTORY_LIMIT,
        subQuery: false,
        raw: true
    });
    await snapshotCompletedOrders(candidates.map(order => order.id));
    const records = await KitchenBillHistory.findAll({ order: [['completedAt', 'DESC']], limit: HISTORY_LIMIT });
    return records.map(record => record.snapshot);
};

module.exports = { ACTIVE_ITEM_STATUSES, TERMINAL_ITEM_STATUSES, loadKitchenItems, snapshotCompletedOrders, loadCompletedBills };
