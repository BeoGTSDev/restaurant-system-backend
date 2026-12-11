// HTTP authorization boundary. Transaction coordination stays in the service layer.
const { User } = require('../models');
const { permissionsResolved, hasPermission } = require('../utils/accessPolicy');
const { ValidationError } = require('sequelize');
const sanitizeValidationMetadata = require('../utils/validationMetadata');
const { withRbacTransaction } = require('../services/authorizationTransaction');
const jwt = require('jsonwebtoken');
const { extractToken } = require('./authMiddleware');
const { VERSION, validateSessionClaims } = require('../utils/impersonationSession');

const deny = (status, message) => { throw Object.assign(new Error(message), { status }); };

function assertCurrentSession(token, context) {
    try {
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        validateSessionClaims(payload);
        if (Number(payload.id) !== context.effectiveUserId
            || payload.impersonatedBy !== context.originalActorId
            || payload.impersonationTokenVersion !== context.impersonationTokenVersion) throw new Error('Identity mismatch');
    } catch {
        deny(401, 'Invalid impersonation session');
    }
}

// Only JSON management handlers use this boundary. Buffer their response until
// commit succeeds; next(error), thrown errors and denied responses roll back.
function authorizationWrite(required, handler) {
    return async (req, res, next) => {
        const savedEffectiveUser = req.user;
        const context = req.authContext;
        try {
            const sessionToken = context?.isImpersonated ? extractToken(req) : null;
            const result = await withRbacTransaction(async transaction => {
                if (context?.isImpersonated) assertCurrentSession(sessionToken, context);
                const actor = await User.findByPk(savedEffectiveUser?.id, {
                    transaction, include: [{ association: 'role', include: [{ association: 'Permissions' }] }]
                });
                if (!actor) deny(401, 'Invalid Token: user not found');
                if (!actor.isActive) deny(403, 'Account is disabled');
                if (actor.role === undefined || (actor.roleId != null && !actor.role)
                    || (actor.role && !Array.isArray(actor.role.Permissions))) deny(503, 'Authorization data unavailable');
                const permissions = actor.role ? actor.role.Permissions.map(permission => permission?.name) : [];
                if (!permissionsResolved({ permissions })) deny(503, 'Authorization data unavailable');
                if (context?.isImpersonated) {
                    if (context.effectiveUserId !== actor.id || context.impersonationTokenVersion !== VERSION
                        || !Number.isSafeInteger(context.originalActorId) || context.originalActorId <= 0
                        || context.originalActorId === actor.id) deny(401, 'Invalid authentication identity claims');
                    if (actor.role?.name === 'Admin') deny(403, 'Impersonation session is no longer eligible');
                    const administrator = await User.findByPk(context.originalActorId, {
                        transaction, include: [{ association: 'role' }]
                    });
                    if (!administrator || !administrator.isActive) deny(403, 'Impersonation session is no longer eligible');
                    if (administrator.role === undefined || (administrator.roleId != null && !administrator.role)) {
                        deny(503, 'Authorization data unavailable');
                    }
                    if (administrator.role?.name !== 'Admin') deny(403, 'Impersonation session is no longer eligible');
                }
                req.user = { id: actor.id, fullName: actor.fullName, roleId: actor.roleId, role: actor.role?.name || null, permissions };
                if (required && !hasPermission(req.user, required)) deny(403, 'Forbidden: insufficient permissions');
                req.authorizationTransaction = transaction;
                let body;
                let sent = false;
                const buffered = {
                    statusCode: 200,
                    status(code) { this.statusCode = code; return this; },
                    json(value) { body = value; sent = true; return this; }
                };
                try {
                    await handler(req, buffered, error => { throw error || new Error('Unexpected management handler continuation'); });
                } catch (error) {
                    // Only controller validation is a client error. Do not expose
                    // Sequelize instances, rejected values, SQL or driver details.
                    if (error instanceof ValidationError && !error.status && !error.statusCode) {
                        throw Object.assign(new Error('Validation error'), {
                            status: 400,
                            errors: sanitizeValidationMetadata(error)
                        });
                    }
                    throw error;
                }
                if (!sent) throw new Error('Management handler did not produce JSON');
                if (buffered.statusCode >= 400) throw Object.assign(new Error('Management request rejected'), { status: buffered.statusCode, responseBody: body });
                if (context?.isImpersonated) assertCurrentSession(sessionToken, context);
                return { status: buffered.statusCode, body };
            });
            return res.status(result.status).json(result.body);
        } catch (error) {
            const code = error.original?.code || error.parent?.code || error.code;
            if (['55P03', '40P01', '40001'].includes(code)) {
                return next(Object.assign(new Error('Authorization state is busy; refresh and retry'), { status: 409 }));
            }
            if (error.responseBody) return res.status(error.status).json(error.responseBody);
            if (!error.status && !error.statusCode) return next(Object.assign(new Error('Authorization transaction unavailable'), { status: 503 }));
            return next(error);
        } finally {
            req.user = savedEffectiveUser;
            delete req.authorizationTransaction;
        }
    };
}

module.exports = { authorizationWrite };
