// Middleware: checks or prepares a request before its controller runs.
// Change a staff token into a current active user before a protected controller runs.
const jwt = require('jsonwebtoken');
const { User } = require('../models');
const { permissionsResolved, hasPermission } = require('../utils/accessPolicy');
const createAuthContext = require('../utils/authContext');
const { prepareAuthContext, bindAuthContext } = require('../utils/authContextBinding');
const { validateSessionClaims } = require('../utils/impersonationSession');

// Support both 'auth-token' and 'Authorization: Bearer <token>' formats
// Request check: runs the extract token step. It calls next() only when the request may continue.
const extractToken = (req) => {
    let token = req.header('auth-token');
    if (!token) {
        const authHeader = req.header('Authorization');
        if (authHeader && authHeader.startsWith('Bearer ')) token = authHeader.slice(7);
    }
    return token;
};

// Request check: checks verify token and returns a safe yes/no result. It calls next() only when the request may continue.
const verifyToken = async (req, res, next) => {
    try {
        prepareAuthContext(req);
    } catch {
        return res.status(503).json({ message: 'Authorization data unavailable' });
    }
    const token = extractToken(req);
    if (!token) return res.status(401).json({ message: 'Access Denied: No Token Provided' });

    let payload;
    try {
        payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch (error) {
        const expired = error?.name === 'TokenExpiredError';
        return res.status(401).json({
            message: expired ? 'Session expired. Please log in again.' : 'Invalid authentication token.'
        });
    }

    try {
        validateSessionClaims(payload);
    } catch {
        return res.status(401).json({ message: 'Invalid impersonation session' });
    }

    try {
        // load fresh user with role + permissions
        const user = await User.findByPk(payload.id, {
            include: [{ association: 'role', include: [{ association: 'Permissions' }] }]
        });

        if (!user) return res.status(401).json({ message: 'Invalid Token: user not found' });
        if (!user.isActive) {
            return res.status(403).json({ message: 'Account is disabled' });
        }

        if (user.role === undefined || (user.roleId != null && !user.role)
            || (user.role && !Array.isArray(user.role.Permissions))) {
            return res.status(503).json({ message: 'Authorization data unavailable' });
        }
        const permissions = user.role ? user.role.Permissions.map(p => p?.name) : [];
        if (!permissionsResolved({ permissions })) {
            return res.status(503).json({ message: 'Authorization data unavailable' });
        }

        let authContext;
        try {
            authContext = createAuthContext(payload, user.id);
        } catch (error) {
            if (error.status === 401) return res.status(401).json({ message: 'Invalid authentication identity claims' });
            throw error;
        }
        if (authContext.isImpersonated) {
            if (user.role?.name === 'Admin') {
                return res.status(403).json({ message: 'Impersonation session is no longer eligible' });
            }
            const originalActor = await User.findByPk(authContext.originalActorId, {
                include: [{ association: 'role' }]
            });
            if (!originalActor || !originalActor.isActive) {
                return res.status(403).json({ message: 'Impersonation session is no longer eligible' });
            }
            if (originalActor.role === undefined || (originalActor.roleId != null && !originalActor.role)) {
                return res.status(503).json({ message: 'Authorization data unavailable' });
            }
            if (originalActor.role?.name !== 'Admin') {
                return res.status(403).json({ message: 'Impersonation session is no longer eligible' });
            }
            // Database resolution can span the expiry boundary. Do not publish
            // an already expired impersonation context after those awaits.
            try {
                validateSessionClaims(payload);
            } catch {
                return res.status(401).json({ message: 'Invalid impersonation session' });
            }
        }
        bindAuthContext(req, authContext);
        req.user = {
            id: user.id,
            fullName: user.fullName,
            roleId: user.roleId,
            role: user.role ? user.role.name : null,
            permissions,
        };
        next();
    } catch (error) {
        res.status(503).json({ message: 'Authorization data unavailable' });
    }
};

// Request check: checks verify admin and returns a safe yes/no result. It calls next() only when the request may continue.
const verifyAdmin = (req, res, next) => {
    if (req.user && req.user.role === 'Admin') return next();
    return res.status(403).json({ message: 'Admin role required' });
};

// authorize by permission name (string) or allow array of permissions
// Request check: runs the authorize step. It calls next() only when the request may continue.
const authorize = (required) => {
    return (req, res, next) => {
        if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

        if (!permissionsResolved(req.user)) {
            return res.status(503).json({ message: 'Authorization data unavailable' });
        }

        const requiredList = Array.isArray(required) ? required : [required];
        const has = requiredList.some(permission => hasPermission(req.user, permission));
        if (!has) return res.status(403).json({ message: 'Forbidden: insufficient permissions' });
        next();
    };
};

const rejectNestedImpersonation = (req, res, next) => {
    if (req.authContext?.isImpersonated) {
        return res.status(403).json({ message: 'Nested impersonation is not allowed' });
    }
    return next();
};

module.exports = { extractToken, verifyToken, verifyAdmin, authorize, rejectNestedImpersonation };
