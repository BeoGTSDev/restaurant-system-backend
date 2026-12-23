// Route file: maps URLs to checks and controller functions.
const express = require('express');
const router = express.Router();
const {
    createOrder,
    getAllOrders,
    getCustomerOrder,
    payBillByTable,
    checkBillByTable,
    setBillAdjustments,
    unlockBillByTable,
    updateOrderItemStatus,
    cancelOrderItem
} = require('../controllers/orderController');
const { verifyToken } = require('../middleware/authMiddleware');
const authorize = require('../middleware/authorize');
const { requireOpenBusinessDay } = require('../middleware/businessDayMiddleware');
const verifyCustomerTableSession = require('../middleware/customerTableSession');
const idempotency = require('../middleware/idempotency');
const { cancellationGuard, forStatus } = require('../middleware/cancellationGuard');

router.post('/create', verifyToken, authorize('create_order'), requireOpenBusinessDay, idempotency, createOrder);

// QR/customer menu: the controller still validates that the table exists and
// has been opened by staff before accepting an order.
router.post('/customer', requireOpenBusinessDay, verifyCustomerTableSession, createOrder);
router.get('/customer/table/:tableId', verifyCustomerTableSession, getCustomerOrder);

router.get('/', verifyToken, authorize('view_orders'), getAllOrders);

router.get('/table/:tableId/bill', verifyToken, authorize('view_orders'), checkBillByTable);
router.post('/table/:tableId/bill-adjustments', verifyToken, authorize('view_orders'), idempotency, setBillAdjustments);
router.post('/table/:tableId/bill-unlock', verifyToken, authorize(['create_order', 'update_order', 'cashout']), idempotency, unlockBillByTable);

router.put('/table/:tableId/pay', verifyToken, authorize('cashout'), idempotency, payBillByTable);

router.put('/items/:itemId/status', verifyToken, authorize(['update_order_status', 'work_kitchen_station']), forStatus, idempotency, updateOrderItemStatus);
router.post('/items/:itemId/cancel', verifyToken, authorize(['create_order', 'update_order']), cancellationGuard, idempotency, cancelOrderItem);

module.exports = router;
