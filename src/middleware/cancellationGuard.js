const rateLimit = require('express-rate-limit');
const { rejectImpersonation } = require('../services/cancellationService');

// Dedicated failed-attempt limits. No email/body-controlled bucket selection.
// MemoryStore is per process: shared-store production rollout remains a gate.
const limits = [
    rateLimit({ windowMs: 15 * 60 * 1000, max: 5, skipSuccessfulRequests: true,
        standardHeaders: true, legacyHeaders: false,
        message: { message: 'Too many cancellation attempts; try again later' } }),
    rateLimit({ windowMs: 15 * 60 * 1000, max: 5, skipSuccessfulRequests: true,
        keyGenerator: req => String(req.user.id), standardHeaders: true, legacyHeaders: false,
        message: { message: 'Too many cancellation attempts; try again later' } })
];

function rejectImpersonatedCancellation(req, res, next) {
    try { rejectImpersonation(req); } catch (error) { return next(error); }
    return next();
}

function cancellationGuard(req, res, next) {
    try { rejectImpersonation(req); } catch (error) { return next(error); }
    let index = 0;
    const run = error => error ? next(error) : index < limits.length ? limits[index++](req, res, run) : next();
    return run();
}

const forStatus = (req, res, next) => req.body?.status === 'Cancelled' ? cancellationGuard(req, res, next) : next();
const forKitchen = (req, res, next) => String(req.body?.action || '').toUpperCase() === 'CANCEL' ? cancellationGuard(req, res, next) : next();
module.exports = { cancellationGuard, rejectImpersonatedCancellation, forStatus, forKitchen };
