// Controller file: receives request data, applies kitchenController rules, and returns JSON.
// Kitchen flow: load items -> show queue -> save safe status move -> write event history.
const { Op } = require('sequelize');
const { Order, OrderItem, Product, KitchenEvent, KitchenBillHistory, BusinessDay } = require('../models');
const { KITCHEN_STATIONS, stationConfig } = require('../constants/kitchenStations');
const { getKitchenAction } = require('../services/kitchenWorkflowService');

const { TERMINAL_ITEM_STATUSES, loadKitchenItems, snapshotCompletedOrders } = require('../services/kitchenQueueService');

// HTTP handler: loads get kitchen config data. It reads req data, uses models/services, and sends JSON with res.
const getKitchenConfig = async (req, res) => {
    res.json({ success: true, data: { stations: KITCHEN_STATIONS } });
};

// HTTP handler: loads get expected queue data. It reads req data, uses models/services, and sends JSON with res.
const getExpectedQueue = async (req, res) => {
    const items = await loadKitchenItems();
    const tables = Object.values(items.reduce((groups, item) => {
        const key = item.tableId;
        if (!groups[key]) {
            groups[key] = {
                tableId: item.tableId,
                tableName: item.tableName,
                orderNumber: item.orderNumber,
                guestLanguage: item.guestLanguage,
                allergies: item.allergies,
                tableNote: item.tableNote,
                nationality: item.nationality,
                guestCount: item.guestCount,
                billCreatedAt: item.billCreatedAt,
                orderedByName: item.orderedByName,
                courseTiming: item.courseTiming,
                earliestExpectedAt: item.expectedAt,
                items: []
            };
        }
        groups[key].items.push(item);
        if (item.expectedAt && (!groups[key].earliestExpectedAt
            || new Date(item.expectedAt) < new Date(groups[key].earliestExpectedAt))) {
            groups[key].earliestExpectedAt = item.expectedAt;
        }
        return groups;
    }, {})).sort((a, b) => new Date(a.billCreatedAt) - new Date(b.billCreatedAt) || a.tableId - b.tableId);
    res.json({ success: true, data: { generatedAt: new Date(), tables, items } });
};

// HTTP handler: loads get station queue data. It reads req data, uses models/services, and sends JSON with res.
const getStationQueue = async (req, res) => {
    const stationCode = String(req.params.code || '').toUpperCase();
    if (!KITCHEN_STATIONS.some(station => station.code === stationCode)) {
        return res.status(404).json({ success: false, message: 'Kitchen station not found.' });
    }
    const items = (await loadKitchenItems()).filter(item => item.stationCode === stationCode && item.status !== 'Pending')
        .sort((a, b) => (b.priority !== 'NORMAL') - (a.priority !== 'NORMAL') || new Date(a.createdAt) - new Date(b.createdAt));
    res.json({
        success: true,
        data: {
            station: stationConfig(stationCode),
            generatedAt: new Date(),
            items
        }
    });
};

// HTTP handler: runs the bulk action step. It reads req data, uses models/services, and sends JSON with res.
const bulkAction = async (req, res) => {
    const action = String(req.body.action || '').toUpperCase();
    if (action === 'CANCEL') {
        const { items, notifications } = await require('../services/cancellationService').cancelItems(req, req.body.itemIds);
        for (const payload of notifications) req.io.emit('order_item_updated', { ...payload, action });
        return res.json({ success: true, data: { action, updated: items.length } });
    }
    const itemIds = [...new Set((req.body.itemIds || []).map(Number).filter(Number.isInteger))];
    const definition = getKitchenAction(action);
    if (!definition || !itemIds.length) return res.status(400).json({ success: false, message: 'Choose items and a valid kitchen action.' });
    const items = await OrderItem.findAll({ where: { id: itemIds }, include: [{ model: Order, as: 'order' }] });
    if (items.length !== itemIds.length || items.some(item => !definition.allowed.includes(item.status))) {
        return res.status(409).json({ success: false, message: 'Selected items must share a compatible status for this action.' });
    }
    const now = new Date();
    for (const item of items) {
        const fromStatus = item.status;
        const changes = { previousStatus: fromStatus, status: definition.status };
        if ((fromStatus === 'Served' || item.previousStatus === 'Served') && !item.servedAt) changes.servedAt = item.updatedAt || now;
        if (definition.priority) changes.priority = definition.priority;
        if (definition.timestamp) changes[definition.timestamp] = now;
        if (action === 'FAIL') changes.failReason = String(req.body.reason || 'Quality fail');
        const [changed] = await OrderItem.update(changes, { where: { id: item.id, status: fromStatus } });
        if (changed !== 1) throw Object.assign(new Error('Item state changed; refresh and retry'), { status: 409 });
        item.previousStatus = fromStatus;
        item.status = definition.status;
        if (definition.priority) item.priority = definition.priority;
        if (definition.timestamp) item[definition.timestamp] = now;
        if (action === 'FAIL') item.failReason = String(req.body.reason || 'Quality fail');
        await KitchenEvent.create({
            orderItemId: item.id, orderId: item.orderId, tableId: item.order.tableId, businessDayId: item.order.businessDayId,
            fromStatus, toStatus: item.status, action, reason: req.body.reason || null,
            performedBy: req.user.id, performerName: req.user.fullName || req.user.role
        });
        req.io.emit('order_item_updated', { itemId: item.id, tableId: item.order.tableId, status: item.status, action });
    }
    await snapshotCompletedOrders(items.map(item => item.orderId));
    res.json({ success: true, data: { action, updated: items.length } });
};

// HTTP handler: runs the return items step. It reads req data, uses models/services, and sends JSON with res.
const returnItems = async (req, res) => {
    const itemIds = (req.body.itemIds || []).map(Number);
    const items = await OrderItem.findAll({ where: { id: itemIds }, include: [{ model: Order, as: 'order' }] });
    if (items.some(item => item.status === 'Cancelled' || item.previousStatus === 'Cancelled')) {
        throw Object.assign(new Error('Cancelled items cannot be reopened through kitchen return'), { status: 409 });
    }
    for (const item of items) {
        const fromStatus = item.status;
        const restoredStatus = item.previousStatus || 'Pending';
        const [changed] = await OrderItem.update({ status: restoredStatus, previousStatus: fromStatus,
            ...((fromStatus === 'Served' || item.previousStatus === 'Served') && !item.servedAt ? { servedAt: item.updatedAt || new Date() } : {}) }, {
            where: { id: item.id, status: fromStatus, previousStatus: item.previousStatus }
        });
        if (changed !== 1) throw Object.assign(new Error('Item state changed; refresh and retry'), { status: 409 });
        item.status = item.previousStatus || 'Pending';
        item.previousStatus = fromStatus;
        await KitchenEvent.create({ orderItemId: item.id, orderId: item.orderId, tableId: item.order.tableId, businessDayId: item.order.businessDayId, fromStatus, toStatus: item.status, action: 'RETURN', performedBy: req.user.id, performerName: req.user.fullName || req.user.role });
    }
    await snapshotCompletedOrders(items.map(item => item.orderId));
    res.json({ success: true, data: { updated: items.length } });
};

// HTTP handler: loads get history data. It reads req data, uses models/services, and sends JSON with res.
const getHistory = async (req, res) => {
    const businessDay = await BusinessDay.findOne({ where: { status: 'open' }, order: [['startedAt', 'DESC']] });
    const eventRecords = businessDay
        ? await KitchenEvent.findAll({
            where: { businessDayId: businessDay.id },
            order: [['createdAt', 'DESC']],
            limit: Math.min(Number(req.query.limit) || 300, 1000)
        })
        : [];
    const itemIds = [...new Set(eventRecords.map(event => event.orderItemId))];
    const orderItems = itemIds.length
        ? await OrderItem.findAll({
            where: { id: itemIds },
            attributes: ['id'],
            include: [{ model: Product, as: 'product', attributes: ['internalName', 'name', 'displayName'] }]
        })
        : [];
    const itemNames = new Map(orderItems.map(item => [
        item.id,
        item.product?.internalName || item.product?.name || item.product?.displayName || `Item #${item.id}`
    ]));
    const events = eventRecords.map(event => ({
        ...event.toJSON(),
        productName: itemNames.get(event.orderItemId) || `Item #${event.orderItemId}`
    }));
    res.json({ success: true, data: { events } });
};

// HTTP handler: loads get completed queue data. It reads req data, uses models/services, and sends JSON with res.
const getCompletedQueue = async (req, res) => {
    const terminalOrderIds = await OrderItem.findAll({
        where: { status: { [Op.in]: TERMINAL_ITEM_STATUSES } },
        attributes: [[require('sequelize').fn('DISTINCT', require('sequelize').col('orderId')), 'orderId']],
        raw: true
    });
    await snapshotCompletedOrders(terminalOrderIds.map(item => Number(item.orderId)));
    const records = await KitchenBillHistory.findAll({ order: [['completedAt', 'DESC']] });
    const tables = records.map(record => record.snapshot);
    const items = tables.flatMap(table => table.items || []);
    res.json({ success: true, data: { tables, items } });
};

module.exports = { getKitchenConfig, getExpectedQueue, getStationQueue, bulkAction, returnItems, getHistory, getCompletedQueue };
