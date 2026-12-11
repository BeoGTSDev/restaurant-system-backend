const bcrypt = require('bcryptjs');
const { Op } = require('sequelize');
const { User, Order, OrderItem, Table, KitchenEvent } = require('../models');
const { withRbacTransaction } = require('./authorizationTransaction');
const { permissionsResolved, hasPermission } = require('../utils/accessPolicy');

const APPROVERS = new Set(['Admin', 'RM', 'AssistantManager', 'Leader']);
const CANCELLABLE = new Set(['Pending', 'Fired', 'Cooking', 'Ready', 'Pickup', 'Remake']);
const deny = (status, message) => { throw Object.assign(new Error(message), { status }); };

function rejectImpersonation(req) {
    if (!req.authContext || req.authContext.effectiveUserId !== req.user?.id) deny(401, 'Trusted authentication context required');
    if (req.authContext.isImpersonated) deny(403, 'Impersonated sessions cannot cancel orders');
}

// One approval applies only to these exact item IDs in this invocation. No approval
// token or PIN is persisted. The existing RBAC lock is taken first to coordinate
// current requester/approver eligibility; unrelated business writers are unchanged.
async function cancelItems(req, itemIds) {
    rejectImpersonation(req);
    const { approverStaffCode, approverPin, reason } = req.body || {};
    if (typeof approverStaffCode !== 'string' || !approverStaffCode.trim() || approverStaffCode.length > 255
        || typeof approverPin !== 'string' || !/^\d{4}$/.test(approverPin)
        || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 160) deny(400, 'Approver staff code, four-digit PIN and cancellation reason (maximum 160 characters) are required');
    if (!Array.isArray(itemIds) || !itemIds.length
        || itemIds.some(id => !/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id)))) deny(400, 'Invalid cancellation items');
    const ids = [...new Set(itemIds.map(Number))].sort((a, b) => a - b);
    if (ids.length !== itemIds.length) deny(400, 'Duplicate cancellation items');
    try {
        return await withRbacTransaction(async transaction => {
            const requester = await User.findByPk(req.user.id, {
                transaction, include: [{ association: 'role', include: [{ association: 'Permissions' }] }]
            });
            if (!requester || !requester.isActive) deny(403, 'Cancellation requester is not active');
            if (requester.role === undefined || (requester.roleId != null && !requester.role)
                || (requester.role && !Array.isArray(requester.role.Permissions))) deny(503, 'Authorization data unavailable');
            const actor = { role: requester.role?.name || null, permissions: (requester.role?.Permissions || []).map(p => p?.name) };
            if (!permissionsResolved(actor)) deny(503, 'Authorization data unavailable');
            if (!hasPermission(actor, 'create_order') && !hasPermission(actor, 'update_order')) deny(403, 'Cancellation permission required');
            const approvers = await User.findAll({
                where: { staffCode: approverStaffCode.trim() }, include: [{ association: 'role' }], transaction
            });
            const approver = approvers.length === 1 ? approvers[0] : null;
            if (!approver || !approver.isActive || !APPROVERS.has(approver.role?.name)
                || approver.id === requester.id) deny(403, 'Supervisor approval denied');
            if (!(await bcrypt.compare(approverPin, approver.password))) deny(403, 'Supervisor approval denied');

            // Discover ownership without locks, then acquire business locks in the
            // settlement order: tables -> orders -> items. Verify ownership again
            // after locking because a transfer may have raced the discovery reads.
            const discovered = await OrderItem.findAll({ where: { id: ids }, include: [{ association: 'product' }], transaction });
            if (discovered.length !== ids.length) deny(409, 'Order item is missing or already cancelled');
            const orderIds = [...new Set(discovered.map(item => item.orderId))].sort((a, b) => a - b);
            const owners = await Order.findAll({ where: { id: orderIds }, transaction });
            if (owners.length !== orderIds.length) deny(409, 'Cancellation order is unavailable');
            const tableIds = [...new Set(owners.map(order => order.tableId))].sort((a, b) => a - b);
            const tables = await Table.findAll({ where: { id: tableIds }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
            const orders = await Order.findAll({ where: { id: orderIds }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
            const items = await OrderItem.findAll({ where: { id: ids }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
            const tableMap = new Map(tables.map(table => [table.id, table]));
            const orderMap = new Map(orders.map(order => [order.id, order]));
            if (items.length !== ids.length || orders.length !== orderIds.length) deny(409, 'Cancellation target changed; refresh and retry');
            for (const item of items) {
                const order = orderMap.get(item.orderId);
                const table = order && tableMap.get(order.tableId);
                if (!order || !table || !['Pending', 'Order'].includes(order.status)
                    || !['Escort', 'Order', 'OrderCheck'].includes(table.status)
                    || !CANCELLABLE.has(item.status) || item.cancelledAt != null || item.servedAt != null
                    || item.previousStatus === 'Served') deny(409, 'Order item cannot be cancelled in its current state');
            }
            // A1 is approved, but current source cannot prove complete historical
            // Served/BillCheck/Paid eligibility. Stop before writes at its
            // compatibility gate instead of inventing historical evidence.
            for (const order of orders) {
                const remaining = await OrderItem.count({
                    where: { orderId: order.id, status: { [Op.ne]: 'Cancelled' }, id: { [Op.notIn]: ids } }, transaction
                });
                if (!remaining) deny(409, 'Final-item cancellation is blocked pending verified order-history and billing compatibility');
            }
            const now = new Date();
            for (const item of items) {
                const fromStatus = item.status;
                item.previousStatus = fromStatus;
                item.status = 'Cancelled';
                item.cancelledBy = requester.id;
                item.cancellationApprovedBy = approver.id;
                item.cancellationReason = reason.trim();
                item.cancelledAt = now;
                if (typeof req.body.note === 'string' && req.body.note) item.note = req.body.note;
                await item.save({ transaction });
                const order = orderMap.get(item.orderId);
                order.totalPrice = Math.max(0, Number(order.totalPrice) - Number(item.price) * Number(item.quantity));
                await KitchenEvent.create({
                    orderItemId: item.id, orderId: order.id, tableId: order.tableId, businessDayId: order.businessDayId,
                    fromStatus, toStatus: 'Cancelled', action: 'CANCEL', reason: reason.trim(),
                    performedBy: requester.id, performerName: requester.fullName || actor.role
                }, { transaction });
            }
            for (const order of orders) await order.save({ transaction });
            // Inventory reversal is intentionally not implemented: historical
            // consumption/recipe snapshots do not prove exact restoration. Never
            // infer unused stock from a mutable preparation status (CAN-POL C4/G5).
            return { items, notifications: items.map(item => {
                const order = orderMap.get(item.orderId);
                const original = discovered.find(row => row.id === item.id);
                return { orderId: item.orderId, itemId: item.id, tableId: order.tableId,
                    tableName: tableMap.get(order.tableId).name,
                    productName: original?.product?.name || 'Unknown', status: 'Cancelled',
                    note: typeof req.body.note === 'string' ? req.body.note : '', updatedAt: now, tableRefresh: true };
            }) };
        });
    } catch (error) {
        const code = error.original?.code || error.parent?.code || error.code;
        if (['55P03', '40P01', '40001'].includes(code)) deny(409, 'Cancellation state is busy; refresh and retry');
        if (error.status || error.statusCode) throw error;
        deny(503, 'Cancellation transaction unavailable');
    }
}

module.exports = { cancelItems, rejectImpersonation };
