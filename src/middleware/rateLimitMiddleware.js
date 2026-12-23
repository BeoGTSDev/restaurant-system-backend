// Middleware: checks or prepares a request before its controller runs.
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');

const ANONYMOUS_LIMIT = 1000;
const STAFF_LIMIT = 6000;

// Several screens can share one address (POS, kitchen display and guest phones),
// so callers with a validly signed token get their own bucket. This only selects
// the bucket; route middleware still decides whether the token grants access.
const identify = (req) => {
    if (req.rateLimitIdentity) return req.rateLimitIdentity;
    let identity = { key: `ip:${req.ip}`, max: ANONYMOUS_LIMIT };
    const authorization = req.get('Authorization') || '';
    const staffToken = req.get('auth-token') || (authorization.startsWith('Bearer ') ? authorization.slice(7) : '');
    const tableToken = req.get('x-table-session');
    try {
        const payload = jwt.verify(staffToken || tableToken || '', process.env.JWT_SECRET);
        if (staffToken && payload.id) identity = { key: `staff:${payload.id}`, max: STAFF_LIMIT };
        else if (payload.type === 'customer-table' && payload.tableId) identity = { key: `table:${payload.tableId}`, max: ANONYMOUS_LIMIT };
    } catch { /* missing, expired or forged token: count against the address */ }
    req.rateLimitIdentity = identity;
    return identity;
};

// General API rate limiter
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: req => identify(req).max,
    keyGenerator: req => identify(req).key,
    message: 'Too many requests from this IP, please try again later.',
    standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
    legacyHeaders: false, // Disable the `X-RateLimit-*` headers
});

// Failed logins and staff-code checks. Each account gets 5 failures, and each address
// gets a wider cap so trying many accounts is stopped without locking out a whole
// restaurant after one person mistypes a PIN.
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const ACCOUNT_FAILURES = 5;
const ADDRESS_FAILURES = 30;

// Use the route pattern, not req.path: Express also matches /Staff-Login and
// /staff-login/, and each spelling would otherwise get its own failure count.
const routeOf = req => req.route.path;

// Only the field that the route really uses counts, so unrelated body fields cannot
// create a fresh bucket.
const accountOf = req => {
    const value = routeOf(req) === '/login' ? req.body?.email : req.body?.staffCode;
    return String(value ?? '').trim().toLowerCase().slice(0, 254);
};
const authFailureLimiter = (max, keyGenerator) => rateLimit({
    windowMs: AUTH_WINDOW_MS,
    max,
    message: { success: false, message: 'Too many failed attempts, please try again after 15 minutes.' },
    skipSuccessfulRequests: true,
    keyGenerator
});
const authLimiter = [
    authFailureLimiter(ADDRESS_FAILURES, req => `${req.ip}:${routeOf(req)}`),
    authFailureLimiter(ACCOUNT_FAILURES, req => `${req.ip}:${routeOf(req)}:${accountOf(req)}`)
];

// Voucher codes are short, so stop a guest from trying them one after another. A new
// count starts only when staff open the table again.
const voucherLimiter = rateLimit({
    windowMs: AUTH_WINDOW_MS,
    max: ACCOUNT_FAILURES,
    message: { success: false, message: 'Too many voucher attempts. Please ask a staff member for help.' },
    skipSuccessfulRequests: true,
    keyGenerator: req => `table:${req.customerTable.id}:${req.customerTable.qrSessionVersion}`
});

module.exports = { apiLimiter, authLimiter, voucherLimiter };
