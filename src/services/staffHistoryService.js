// Service file: tells whether any saved record still names a staff member.
const {
    Order, Receipt, ShiftRecord, PaymentTransaction, CashMovement, BusinessDay,
    KitchenEvent, InventoryMovement, OperationalTransfer, OrderTransfer, Table
} = require('../models');

const HISTORY = [
    [Order, 'createdBy'], [Order, 'paidBy'], [Receipt, 'paidBy'], [ShiftRecord, 'cashierId'],
    [PaymentTransaction, 'createdBy'], [CashMovement, 'createdBy'], [BusinessDay, 'startedBy'],
    [KitchenEvent, 'performedBy'], [InventoryMovement, 'performedBy'], [OrderTransfer, 'transferredBy'],
    [OperationalTransfer, 'performedBy'], [OperationalTransfer, 'fromStaffId'], [OperationalTransfer, 'toStaffId'],
    [Table, 'billDiscountApprovedBy']
];

// Business rule: checks each record type in turn and stops at the first match.
const hasStaffHistory = async (userId, transaction) => {
    for (const [model, field] of HISTORY) {
        if (await model.count({ where: { [field]: userId }, transaction })) return true;
    }
    return false;
};

module.exports = { hasStaffHistory };
