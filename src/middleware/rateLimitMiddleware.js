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

// Strict rate limiter for login/register (5 attempts per 15 minutes)
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // Limit each IP to 5 requests per windowMs
    message: 'Too many login attempts, please try again after 15 minutes.',
    skipSuccessfulRequests: true, // Don't count successful requests
    keyGenerator: (req, res) => {
        // Use email as additional identifier to prevent bypass
        return req.body?.email ? `${req.ip}-${req.body.email}` : req.ip;
    }
});

module.exports = { apiLimiter, authLimiter };
