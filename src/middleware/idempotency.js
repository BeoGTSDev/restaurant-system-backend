const crypto = require('node:crypto');
const { UniqueConstraintError } = require('sequelize');
const { IdempotencyRecord } = require('../models');

const VERSION = 'MLS-IDEMPOTENCY-2';
const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SENSITIVE_FIELD = /token|password|secret|authorization|cookie|^pin$|^totp$/i;
const SENSITIVE_HEADERS = ['set-cookie', 'authorization', 'auth-token', 'x-table-session'];
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

// Stable object ordering; array order and value types remain significant.
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function containsCredential(value) {
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, child]) => SENSITIVE_FIELD.test(key) || containsCredential(child));
}

// `code` tells the POS offline queue whether to wait, set the action aside, or check it by hand.
const conflict = (res, message, code) => res.status(409).json({ success: false, message, ...(code ? { code } : {}) });
const unfinishedCode = record => {
    if (!record.completed) return 'IDEMPOTENCY_PENDING';
    return record.statusCode >= 400 && record.statusCode < 500 ? 'IDEMPOTENCY_REFUSED' : 'IDEMPOTENCY_UNKNOWN';
};

// Explicit staff business routes only, AFTER verifyToken and authorize.
// No auth/session/user/role/payment-provider endpoint registers this middleware.
module.exports = async function idempotency(req, res, next) {
    const rawKey = req.get('Idempotency-Key');
    if (!rawKey || !METHODS.has(req.method)) return next();
    if (!req.user || !Number.isSafeInteger(req.user.id) || req.user.id <= 0) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    if (typeof rawKey !== 'string' || !/^[\x21-\x7e]{1,64}$/.test(rawKey)) {
        return res.status(400).json({ success: false, message: 'Invalid Idempotency-Key' });
    }

    const actorId = req.user.id;
    const method = req.method;
    const path = req.originalUrl;
    const key = digest(JSON.stringify([VERSION, actorId, rawKey]));

    try {
        const fingerprint = digest(canonical({ method, path, body: req.body ?? null }));
        const existing = await IdempotencyRecord.findOne({ where: { key } });
        if (existing) {
            const envelope = existing.responseBody;
            if (envelope?.version !== VERSION || envelope.actorId !== actorId
                || envelope.fingerprint !== fingerprint || existing.method !== method || existing.path !== path) {
                return conflict(res, 'Idempotency-Key does not match this request');
            }
            if (!Number.isFinite(envelope.expiresAt) || Date.now() >= envelope.expiresAt) {
                return conflict(res, 'Idempotency replay expired; reconcile the original operation', 'IDEMPOTENCY_UNKNOWN');
            }
            if (!existing.completed || envelope.state !== 'complete') {
                return conflict(res, 'Operation pending or not replayable; reconcile before retrying', unfinishedCode(existing));
            }
            if (!Number.isInteger(existing.statusCode) || existing.statusCode < 200 || existing.statusCode >= 300
                || containsCredential(envelope.body)) {
                return conflict(res, 'Operation response is not replayable');
            }
            return res.status(existing.statusCode).json(envelope.body);
        }

        // Never replay or re-execute legacy records whose owner/payload is unknown.
        if (await IdempotencyRecord.findOne({ where: { key: rawKey } })) {
            return conflict(res, 'Legacy idempotency key requires reconciliation');
        }

        const metadata = { version: VERSION, actorId, fingerprint, expiresAt: Date.now() + REPLAY_WINDOW_MS };
        // Existing UNIQUE(key) provides the cross-process reservation boundary.
        const record = await IdempotencyRecord.create({
            key, method, path, completed: false, responseBody: { ...metadata, state: 'pending' },
        });
        const originalJson = res.json.bind(res);
        let responding = false;
        res.json = (body) => {
            if (responding) return res;
            responding = true;
            const statusCode = res.statusCode;
            // Match Express JSON serialization, including Sequelize instances/Dates.
            Promise.resolve().then(async () => {
                const snapshot = JSON.parse(JSON.stringify(body));
                const sensitiveHeaders = SENSITIVE_HEADERS.some(header => res.getHeader(header) !== undefined);
                const replayable = statusCode >= 200 && statusCode < 300
                    && !sensitiveHeaders && !containsCredential(snapshot);
                await record.update({
                    completed: true, statusCode,
                    responseBody: { ...metadata, state: replayable ? 'complete' : 'blocked', ...(replayable ? { body: snapshot } : {}) },
                });
                originalJson(snapshot);
            }).catch(() => {
                // The action may have committed. Retain the claim; never reclaim it.
                res.status(503);
                originalJson({ success: false, message: 'Operation result unavailable; reconcile before retrying' });
            });
            return res;
        };
        // Non-JSON responses/disconnects/crashes leave a non-replayable claim.
        // Persist completion before sending the successful response.
        next();
    } catch (error) {
        if (error instanceof UniqueConstraintError) {
            return conflict(res, 'Operation is already being processed; retry the same request later', 'IDEMPOTENCY_PENDING');
        }
        next(error);
    }
};
