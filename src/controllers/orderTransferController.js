// Controller file: receives request data, applies orderTransferController rules, and returns JSON.
const { Order, OrderItem, Table, OrderTransfer, BusinessDay, ShiftRecord, User, sequelize } = require('../models');
const { Op } = require('sequelize');

// Transfers must not move a bill-locked/settled item into a fresh cancellable
// parent. Follow cancellation's table -> order lock order and recheck ownership.
async function lockTransferTargets(ids, transaction, additionalTableIds = []) {
    const uniqueIds = [...new Set(ids.map(Number))].sort((a, b) => a - b);
    const discovered = await Order.findAll({ where: { id: uniqueIds }, transaction });
    if (discovered.length !== uniqueIds.length) throw Object.assign(new Error('Associated orders not found'), { status: 404 });
    const tableIds = [...new Set([...discovered.map(order => order.tableId), ...additionalTableIds.map(Number)])].sort((a, b) => a - b);
    const tables = await Table.findAll({ where: { id: tableIds }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
    const orders = await Order.findAll({ where: { id: uniqueIds }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
    const tableMap = new Map(tables.map(table => [table.id, table]));
    if (tables.length !== tableIds.length) throw Object.assign(new Error('Table not found'), { status: 404 });
    if (orders.length !== uniqueIds.length || orders.some(order => !tableMap.has(order.tableId))) {
        throw Object.assign(new Error('Transfer target changed; refresh and retry'), { status: 409 });
    }
    if (tables.some(table => !['Escort', 'Order', 'OrderCheck'].includes(table.status))) {
        throw Object.assign(new Error('Bill-locked or settled tables cannot have items transferred'), { status: 409 });
    }
    return new Map(orders.map(order => [order.id, order]));
}

// HTTP handler: runs the transfer items step. It reads req data, uses models/services, and sends JSON with res.
const transferItems = async (req, res, next) => {
    const transaction = await sequelize.transaction();
    try {
        const { orderId } = req.params;
        const { orderItemIds, targetTableId, reason } = req.body;
        const transferredBy = req.user?.id;
        const businessDay = await BusinessDay.findOne({ where: { status: 'open' }, transaction });
        const shift = transferredBy
            ? await ShiftRecord.findOne({ where: { cashierId: transferredBy, status: { [Op.in]: ['open', 'break'] } }, transaction })
            : null;

        // Validate inputs
        if (!Array.isArray(orderItemIds) || orderItemIds.length === 0) {
            await transaction.rollback();
            const err = new Error('orderItemIds must be a non-empty array');
            err.status = 400;
            return next(err);
        }

        if (!targetTableId) {
            await transaction.rollback();
            const err = new Error('targetTableId is required');
            err.status = 400;
            return next(err);
        }

        // Fetch original order
        const originalOrder = (await lockTransferTargets([orderId], transaction, [targetTableId])).get(Number(orderId));
        if (!originalOrder) {
            await transaction.rollback();
            const err = new Error('Original order not found');
            err.status = 404;
            return next(err);
        }

        // Fetch target table
        if (!['Pending', 'Order'].includes(originalOrder.status)) {
            throw Object.assign(new Error('Settled or inactive orders cannot be transferred'), { status: 409 });
        }
        const targetTable = await Table.findByPk(targetTableId, { transaction });
        if (!targetTable) {
            await transaction.rollback();
            const err = new Error('Target table not found');
            err.status = 404;
            return next(err);
        }
        if (!['Escort', 'Order', 'OrderCheck'].includes(targetTable.status)) {
            await transaction.rollback();
            const err = new Error('Items can only be transferred to an open table that has not reached Bill Check');
            err.status = 400;
            return next(err);
        }

        // Fetch all order items to transfer
        const itemsToTransfer = await OrderItem.findAll({
            where: {
                id: { [Op.in]: orderItemIds },
                orderId: orderId
            },
            transaction
        });

        if (itemsToTransfer.some(item => item.status === 'Cancelled')) {
            throw Object.assign(new Error('Cancelled items cannot be transferred'), { status: 409 });
        }

        if (itemsToTransfer.length !== orderItemIds.length) {
            await transaction.rollback();
            const err = new Error('Some order items not found or do not belong to this order');
            err.status = 400;
            return next(err);
        }

        // Calculate transferred amount
        const transferredAmount = itemsToTransfer.reduce((sum, item) => 
            sum + (parseFloat(item.price) * item.quantity), 0
        );

        // Create new order for target table
        const newOrder = await Order.create({
            tableId: targetTableId,
            totalPrice: transferredAmount,
            status: 'Pending',
            businessDayId: businessDay?.id || originalOrder.businessDayId || null,
            shiftId: shift?.id || originalOrder.shiftId || null,
            createdBy: transferredBy || null
        }, { transaction });
        if (targetTable.status === 'Ready') {
            targetTable.status = 'Order';
            await targetTable.save({ transaction });
        }

        // Move items to new order
        await OrderItem.update(
            { orderId: newOrder.id },
            {
                where: { id: { [Op.in]: orderItemIds } },
                transaction
            }
        );

        // Recalculate original order total from the items that still have to be paid
        const remainingItems = (await OrderItem.findAll({
            where: { orderId: orderId },
            transaction
        })).filter(item => item.status !== 'Cancelled');

        const newOriginalTotal = remainingItems.reduce((sum, item) => 
            sum + (parseFloat(item.price) * item.quantity), 0
        );

        await originalOrder.update(
            { totalPrice: newOriginalTotal },
            { transaction }
        );

        // If original order has no live items left, mark as cancelled
        if (remainingItems.length === 0) {
            await originalOrder.update(
                { status: 'Cancelled' },
                { transaction }
            );
        }

        // Create OrderTransfer record (audit trail)
        const orderTransfer = await OrderTransfer.create({
            originalOrderId: orderId,
            newOrderId: newOrder.id,
            transferredItemCount: itemsToTransfer.length,
            transferredAmount: transferredAmount,
            transferredBy: transferredBy,
            itemIds: orderItemIds,
            reason: reason || 'Customer split payment preference'
            ,
            businessDayId: businessDay?.id || null,
            shiftId: shift?.id || null
        }, { transaction });

        await transaction.commit();

        // Emit Socket.io events
        if (req.io) {
            req.io.emit('order:items-transferred', {
                originalOrderId: orderId,
                newOrderId: newOrder.id,
                transferredItemCount: itemsToTransfer.length,
                originalTableId: originalOrder.tableId,
                newTableId: targetTableId,
                timestamp: new Date()
            });

            req.io.emit('order:created', {
                orderId: newOrder.id,
                tableId: targetTableId,
                totalPrice: transferredAmount,
                itemCount: itemsToTransfer.length,
                timestamp: new Date()
            });
        }

        res.status(200).json({
            success: true,
            message: 'Items transferred successfully',
            transfer: {
                transferId: orderTransfer.id,
                originalOrder: {
                    id: originalOrder.id,
                    tableId: originalOrder.tableId,
                    newTotal: newOriginalTotal,
                    itemsRemaining: remainingItems.length,
                    status: remainingItems.length === 0 ? 'Cancelled' : originalOrder.status
                },
                newOrder: {
                    id: newOrder.id,
                    tableId: targetTableId,
                    total: transferredAmount,
                    itemCount: itemsToTransfer.length,
                    status: 'Pending'
                },
                itemsTransferred: itemsToTransfer.map(item => ({
                    id: item.id,
                    productId: item.productId,
                    quantity: item.quantity,
                    price: item.price
                }))
            }
        });

    } catch (error) {
        await transaction.rollback();
        next(error);
    }
};

// HTTP handler: loads get transfer history data. It reads req data, uses models/services, and sends JSON with res.
const getTransferHistory = async (req, res, next) => {
    const { orderId } = req.params;

    const transfers = await OrderTransfer.findAll({
        where: {
            [Op.or]: [
                { originalOrderId: orderId },
                { newOrderId: orderId }
            ]
        },
        include: [
            {
                model: Order,
                as: 'originalOrder',
                attributes: ['id', 'tableId', 'totalPrice', 'status']
            },
            {
                model: Order,
                as: 'newOrder',
                attributes: ['id', 'tableId', 'totalPrice', 'status']
            },
            { model: User, as: 'staff', attributes: ['id', 'fullName', 'staffCode'] },
            { model: ShiftRecord, as: 'shift', attributes: ['id', 'shiftName', 'position', 'area'] },
            { model: BusinessDay, as: 'businessDay', attributes: ['id', 'businessDate'] }
        ],
        order: [['createdAt', 'DESC']]
    });

    res.status(200).json({
        success: true,
        message: 'Transfer history retrieved',
        total: transfers.length,
        data: transfers
    });
};

// HTTP handler: runs the reverse transfer step. It reads req data, uses models/services, and sends JSON with res.
const reverseTransfer = async (req, res, next) => {
    const transaction = await sequelize.transaction();
    try {
        const { transferId } = req.params;

        const transfer = await OrderTransfer.findByPk(transferId, { transaction });
        if (!transfer) {
            await transaction.rollback();
            const err = new Error('Transfer not found');
            err.status = 404;
            return next(err);
        }

        if (transfer.status === 'reversed') {
            await transaction.rollback();
            const err = new Error('Transfer already reversed');
            err.status = 400;
            return next(err);
        }

        // Get original and new orders
        const lockedOrders = await lockTransferTargets([transfer.originalOrderId, transfer.newOrderId], transaction);
        const originalOrder = lockedOrders.get(Number(transfer.originalOrderId));
        const newOrder = lockedOrders.get(Number(transfer.newOrderId));

        if (!originalOrder || !newOrder) {
            await transaction.rollback();
            const err = new Error('Associated orders not found');
            err.status = 404;
            return next(err);
        }

        if (!['Pending', 'Order', 'Cancelled'].includes(originalOrder.status)
            || !['Pending', 'Order'].includes(newOrder.status)) {
            throw Object.assign(new Error('Settled orders cannot have transfers reversed'), { status: 409 });
        }

        // Move items back to original order
        await OrderItem.update(
            { orderId: transfer.originalOrderId },
            {
                where: { id: { [Op.in]: transfer.itemIds } },
                transaction
            }
        );

        // Recalculate totals
        const allOriginalItems = (await OrderItem.findAll({
            where: { orderId: transfer.originalOrderId },
            transaction
        })).filter(item => item.status !== 'Cancelled');
        const originalStatus = allOriginalItems.length ? 'Pending' : 'Cancelled';

        const newOriginalTotal = allOriginalItems.reduce((sum, item) => 
            sum + (parseFloat(item.price) * item.quantity), 0
        );

        await originalOrder.update(
            { 
                totalPrice: newOriginalTotal,
                status: originalStatus
            },
            { transaction }
        );

        // Delete new order if now empty
        const remainingNewItems = await OrderItem.findAll({
            where: { orderId: transfer.newOrderId },
            transaction
        });

        if (remainingNewItems.length === 0) {
            await newOrder.destroy({ transaction });
        }

        // Mark transfer as reversed
        await transfer.update(
            { status: 'reversed' },
            { transaction }
        );

        await transaction.commit();

        if (req.io) {
            req.io.emit('order:transfer-reversed', {
                transferId: transferId,
                originalOrderId: transfer.originalOrderId,
                newOrderId: transfer.newOrderId,
                timestamp: new Date()
            });
        }

        res.status(200).json({
            success: true,
            message: 'Transfer reversed successfully',
            originalOrder: {
                id: originalOrder.id,
                tableId: originalOrder.tableId,
                totalPrice: newOriginalTotal,
                status: originalStatus
            }
        });

    } catch (error) {
        await transaction.rollback();
        next(error);
    }
};



// HTTP handler: loads get all transfers data. It reads req data, uses models/services, and sends JSON with res.
const getAllTransfers = async (req, res, next) => {
    const transfers = await OrderTransfer.findAll({
        include: [
            {
                model: Order,
                as: 'originalOrder',
                attributes: ['id', 'tableId', 'totalPrice', 'status']
            },
            {
                model: Order,
                as: 'newOrder',
                attributes: ['id', 'tableId', 'totalPrice', 'status']
            },
            { model: User, as: 'staff', attributes: ['id', 'fullName', 'staffCode'] },
            { model: ShiftRecord, as: 'shift', attributes: ['id', 'shiftName', 'position', 'area'] },
            { model: BusinessDay, as: 'businessDay', attributes: ['id', 'businessDate'] }
        ],
        order: [['createdAt', 'DESC']]
    });

    res.status(200).json({ success: true, message: 'All transfers', total: transfers.length, data: transfers });
};

module.exports = { transferItems, getTransferHistory, reverseTransfer, getAllTransfers };
