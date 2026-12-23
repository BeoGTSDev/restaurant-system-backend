// Service file: decides which bill discount applies and who may change it.
const ALLOWED_PERCENTS = [0, 5, 10, 15, 20];
const ALLOWED_REASONS = ['Guest complaint', 'Service recovery', 'Quality issue', 'Manager courtesy'];
const fail = (message, status) => { throw Object.assign(new Error(message), { status }); };

// Business rule: the discount saved on the table is already approved, so staff without
// approve_bill_discount may keep it but may not add, change or remove one.
// The caller must hold the table row lock.
const resolveBillDiscount = ({ table, body, user }) => {
    const stored = {
        percent: Number(table.billDiscountPercent || 0),
        reason: table.billDiscountPercent ? table.billDiscountReason : null,
        approvedBy: table.billDiscountPercent ? table.billDiscountApprovedBy : null
    };
    if (body?.billDiscountPercent === undefined) return stored;

    const percent = Number(body.billDiscountPercent || 0);
    const reason = String(body.billDiscountReason || '').trim();
    if (!ALLOWED_PERCENTS.includes(percent)) fail('Invalid bill discount percentage.', 400);
    if (percent === stored.percent && (!percent || !reason || reason === stored.reason)) return stored;

    if (user.role !== 'Admin' && !user.permissions.includes('approve_bill_discount')) {
        fail(stored.percent
            ? `This bill has an approved ${stored.percent}% discount. Only a supervisor can change it.`
            : 'Bill discount requires manager approval permission.', 403);
    }
    if (percent && !ALLOWED_REASONS.includes(reason)) fail('Select an approved bill discount reason.', 400);
    return { percent, reason: percent ? reason : null, approvedBy: percent ? user.id : null };
};

module.exports = { resolveBillDiscount };
